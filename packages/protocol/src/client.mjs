// The printer's LAN protocol: signed handshake, a minimal MQTT 3.1.1 client over TLS, and one session object with
// send / ask / control helpers. No locking here: whoever opens a session (the bridge, the direct CLI) owns the lock.
import http from "node:http";
import tls from "node:tls";
import crypto from "node:crypto";
import { HTTP_PORT, DID, TOPIC_BASE, ALLOWED, OK_CODES } from "./constants.mjs";
import { codeText } from "./codes.mjs";
import { addSecret } from "./redact.mjs";

const md5 = (s) => crypto.createHash("md5").update(s).digest("hex");
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function httpJson(method, url, timeout = 8000) {
  return new Promise((res, rej) => {
    const where = url.split("?")[0].replace(/\/\/[^/]+/, "//printer");
    const req = http.request(url, { method, timeout, headers: { "Content-Length": 0 } }, (r) => {
      let b = ""; r.on("data", (d) => { b += d; if (b.length > 1e6) r.destroy(new Error(`answer too large from ${where}`)); }); r.on("error", rej); r.on("end", () => {
        if (r.statusCode !== 200) return rej(new Error(`HTTP ${r.statusCode} from ${where}`));
        try { res(JSON.parse(b)); } catch { rej(new Error(`bad JSON from ${where}: ${b.slice(0, 200)}`)); }
      });
    });
    req.on("timeout", () => req.destroy(new Error(`timeout talking to ${where}`)));
    req.on("error", rej); req.end();
  });
}

/** GET /info only: model, firmware, LAN mode. Safe to call (no login). */
export async function getInfo(ip, httpPort = HTTP_PORT) {
  const info = await httpJson("GET", `http://${ip}:${httpPort}/info`);
  addSecret(info.token); addSecret(info.cn);
  return info;
}

/** Full handshake: /info -> signed /ctrl -> AES-decrypted MQTT credentials. The token changes every time. */
export async function handshake(ip, { httpPort = HTTP_PORT, did = DID } = {}) {
  if (!/^(127\.|::1$|localhost$)/.test(ip)) addSecret(ip);
  const info = await getInfo(ip, httpPort);
  if (!info.token) throw new Error("/info gave no token (is LAN mode on?)");
  const ts = String(Date.now()), nonce = crypto.randomBytes(8).toString("hex").slice(0, 15);
  // md5(md5(token[:16]) + ts + nonce): the order the working integration uses (the doc's prose says nonce+ts; wrong)
  const sign = md5(md5(info.token.slice(0, 16)) + ts + nonce);
  const ctrl = await httpJson("POST", `http://${ip}:${httpPort}/ctrl?ts=${ts}&nonce=${nonce}&did=${encodeURIComponent(did)}&sign=${sign}`);
  if (ctrl.code !== 200) throw new Error(`/ctrl refused: code ${ctrl.code} ${codeText(ctrl.code)}`);
  const d = crypto.createDecipheriv("aes-128-cbc", Buffer.from(info.token.slice(16, 32)), Buffer.from(ctrl.data.token));
  d.setAutoPadding(false);
  let raw = Buffer.concat([d.update(Buffer.from(ctrl.data.info, "base64")), d.final()]);
  const pad = raw[raw.length - 1];                          // strip PKCS7 padding if present, then trailing NULs
  if (pad > 0 && pad <= 16 && raw.subarray(raw.length - pad).every((x) => x === pad)) raw = raw.subarray(0, raw.length - pad);
  const text = raw.toString("utf8").replace(/\0+$/, "");
  let creds;
  try { creds = JSON.parse(text); } catch { creds = JSON.parse(text.slice(0, text.lastIndexOf("}") + 1)); }
  for (const k of ["password", "username", "deviceId"]) addSecret(creds[k]);
  return { info, creds };
}

// ---- minimal MQTT 3.1.1 over TLS, QoS 0 only ----
const varint = (n) => { const o = []; do { let b = n % 128; n = Math.floor(n / 128); if (n) b |= 128; o.push(b); } while (n); return Buffer.from(o); };
const str = (s) => { const b = Buffer.from(s, "utf8"); return Buffer.concat([Buffer.from([b.length >> 8, b.length & 255]), b]); };
const packet = (type, body) => Buffer.concat([Buffer.from([type]), varint(body.length), body]);
const KEEP = 4000;   // messages kept in memory (a long-lived session would otherwise grow forever)

export class Mqtt {
  constructor(creds, ip) {
    this.c = creds; this.ip = ip; this.buf = Buffer.alloc(0); this.msgs = []; this.base = 0;
    this.listeners = new Set(); this.closeListeners = new Set(); this.err = null; this.subacks = [];
  }
  /** Total messages ever received (use as a cursor for waitFor). */
  get count() { return this.base + this.msgs.length; }
  connect() {
    // Only the port comes from the printer's answer; the host is always the address we were given.
    const host = this.ip, port = String(this.c.broker || "").split(":").pop();
    return new Promise((res, rej) => {
      // The printer's broker uses a self-signed RSA-1024/SHA1 certificate: verification off, SECLEVEL 0.
      this.s = tls.connect({ host, port: Number(port || 8883), rejectUnauthorized: false, ciphers: "DEFAULT:@SECLEVEL=0", minVersion: "TLSv1.2" }, () => {
        const vh = Buffer.concat([str("MQTT"), Buffer.from([4, 0x80 | 0x40 | 0x02, 0, 60])]);
        this.s.write(packet(0x10, Buffer.concat([vh, str(this.c.clientId), str(this.c.username), str(this.c.password)])));
      });
      const t = setTimeout(() => { this.s.destroy(); rej(new Error("MQTT connect timeout")); }, 8000);
      // Keepalive is 60 s: ping every 20 s.
      const ok = () => {
        clearTimeout(t);
        this.ping = setInterval(() => { if (this.s.writable && !this.s.destroyed) this.s.write(Buffer.from([0xc0, 0])); }, 20000);
        this.ping.unref(); res();
      };
      const bad = (e) => { clearTimeout(t); rej(e); };
      this.s.on("data", (d) => this.onData(d, ok, bad));
      // Errors AFTER connect (printer kicks us, Wi-Fi drops) are kept so waitFor() fails instead of hanging.
      this.s.on("error", (e) => { clearInterval(this.ping); this.err = e; bad(e); });
      this.s.on("close", () => {
        clearInterval(this.ping);
        this.err ||= new Error("connection closed by the printer (another app connected?)");
        bad(this.err);
        for (const f of this.closeListeners) { try { f(this.err); } catch {} }
      });
    });
  }
  /** Wait for a printer message matching pred, received at or after cursor `from`. */
  waitFor(pred, ms = 6000, from = 0) {
    return new Promise((res, rej) => {
      const find = () => this.msgs.slice(Math.max(0, from - this.base)).find((x) => pred(x.msg));
      const hit = find(); if (hit) return res(hit.msg);
      const t0 = Date.now();
      const iv = setInterval(() => {
        const h = find();
        if (h) { clearInterval(iv); res(h.msg); }
        else if (this.err) { clearInterval(iv); rej(this.err); }
        else if (Date.now() - t0 > ms) { clearInterval(iv); rej(new Error("no answer from the printer")); }
      }, 100);
    });
  }
  since(from) { return this.msgs.slice(Math.max(0, from - this.base)); }
  onData(d, res, rej) {
    this.buf = Buffer.concat([this.buf, d]);
    for (;;) {
      if (this.buf.length < 2) return;
      let mult = 1, len = 0, i = 1, b;
      do { if (i >= this.buf.length) return; if (i > 4) { this.err = new Error("bad MQTT length"); this.s.destroy(); return; } b = this.buf[i++]; len += (b & 127) * mult; mult *= 128; } while (b & 128);
      if (this.buf.length < i + len) return;
      const type = this.buf[0] >> 4, qos = (this.buf[0] >> 1) & 3, body = this.buf.subarray(i, i + len);
      this.buf = this.buf.subarray(i + len);
      if (type === 9) { this.subacks.push(body[2]); continue; }   // SUBACK: 0-2 granted, 0x80 refused
      if (type === 2) body.length >= 2 && body[1] === 0 ? res() : rej(new Error(`MQTT refused, code ${body[1]} (another app connected? close the maker's desktop app)`));
      else if (type === 3) {
        if (body.length < 2 || 2 + body.readUInt16BE(0) + (qos > 0 ? 2 : 0) > body.length) continue;   // malformed: skip
        const tl = body.readUInt16BE(0), topic = body.subarray(2, 2 + tl).toString();
        const payload = body.subarray(2 + tl + (qos > 0 ? 2 : 0)).toString("utf8");
        let msg; try { msg = JSON.parse(payload); } catch { msg = { raw: payload }; }
        this.msgs.push({ topic, msg, at: Date.now() });
        if (this.msgs.length > KEEP) { const drop = this.msgs.length - KEEP / 2; this.msgs.splice(0, drop); this.base += drop; }
        for (const f of this.listeners) { try { f(topic, msg); } catch {} }
      }
    }
  }
  subscribe(topic) { this.s.write(packet(0x82, Buffer.concat([Buffer.from([0, 1]), str(topic), Buffer.from([0])]))); }
  publish(topic, obj) { this.s.write(packet(0x30, Buffer.concat([str(topic), Buffer.from(JSON.stringify(obj))]))); }
  close() { clearInterval(this.ping); try { this.s.write(Buffer.from([0xe0, 0])); this.s.end(); } catch {} }
}

/**
 * Open one MQTT session: handshake, connect, subscribe, and return helpers. Every send passes the allowlist.
 * The caller must call close().
 */
export async function openSession(ip, { httpPort = HTTP_PORT, did = DID } = {}) {
  const { info, creds } = await handshake(ip, { httpPort, did });
  const m = new Mqtt(creds, ip);
  await m.connect();
  m.subscribe(`${TOPIC_BASE}/printer/+/${info.modelId}/${creds.deviceId}/+/report`);
  for (let i = 0; i < 30 && !m.subacks.length && !m.err; i++) await sleep(100);   // wait for SUBACK (3 s at most)
  if (m.err) { m.close(); throw m.err; }
  if (m.subacks[0] === 0x80) { m.close(); throw new Error("The printer refused our subscription: we could not hear its answers."); }

  const send = (sub, type, action, data = null) => {
    if (!ALLOWED.has(`${sub}/${type}/${action}`)) throw new Error(`refused: ${sub}/${type}/${action} is not on the allowlist`);
    if (type === "light" && action === "control" && data?.type !== 3) throw new Error("refused: only the white camera light (type 3) may be switched");
    if (m.err) throw m.err;
    const msgid = crypto.randomUUID();
    m.publish(`${TOPIC_BASE}/pc/printer/${info.modelId}/${creds.deviceId}/${sub}`, { type, action, timestamp: Date.now(), msgid, data });
    return msgid;
  };
  // Request / answer: waits for the printer's own reply to this type/action.
  const ask = (sub, type, action, data, pred, ms = 8000) => {
    const t0 = m.count; send(sub, type, action, data);
    return m.waitFor((x) => x.type === type && x.action === action && (!pred || pred(x)), ms, t0);
  };
  // Control commands: wait for the reply to THIS action and check its code (no silent "sent").
  const control = async (sub, type, action, data = null) => {
    const t0 = m.count; send(sub, type, action, data);
    const r = await m.waitFor((x) => x.type === type && x.action === action, 8000, t0);
    const good = OK_CODES[`${type}/${action}`] || [0, 200];
    if (r.code != null && !good.includes(r.code)) throw new Error(`printer refused ${type}/${action}: code ${r.code} ${codeText(r.code)} ${r.msg || ""}`);
    return r;
  };
  const s = { m, info, creds, ip, httpPort, send, ask, control, close: () => m.close() };
  return s;
}

// ---- small request/answer helpers ----

// which: "listLocal" (printer storage) | "listUdisk" (USB stick). An error reply throws: never read it as "empty"
// (an empty-looking list would switch off the no-overwrite check).
export async function listFiles(s, which) {
  const r = await s.ask("file", "file", which, { path: "/" });
  if ((r.code != null && r.code !== 200) || !Array.isArray(r.data?.records)) throw new Error(`file list failed: code ${r.code ?? "?"} ${codeText(r.code)}`);
  return r.data.records;
}
// Current job's task id; pause/resume/stop carry it like the official clients do. 1.5 s at most, so an emergency
// pause is never held up; "" or nothing means "send no taskid".
export async function currentTaskId(s) {
  const t0 = s.m.count; s.send("print", "print", "query");
  try { const r = await s.m.waitFor((x) => x.type === "print" && x.data && "taskid" in x.data, 1500, t0); return String(r.data.taskid ?? "").trim() === "" ? null : r.data.taskid; }
  catch { return null; }
}
export async function readProps(s, keys) {
  return (await s.ask("properties", "properties", "read", keys, (x) => x.data && keys.some((k) => k in x.data))).data;
}
// The printer answers a status query with action "workReport", not "query".
export async function printerState(s) {
  const t0 = s.m.count; s.send("status", "status", "query");
  return (await s.m.waitFor((x) => x.type === "status" && x.state, 8000, t0)).state;
}
// The full "refresh" burst the maker's app sends; answers arrive within about 300 ms.
export const EXTRA_PROPS = ["resin_target_temp", "times", "layers", "exposure_usage", "light_usage", "device_state", "free_space", "total_space"];
export function queryAll(s) {
  const { send } = s;
  send("status", "status", "query"); send("status", "lanInfo", "query"); send("status", "autoOperation", "getStatus");
  send("print", "print", "query"); send("light", "light", "query"); send("peripherie", "peripherie", "query");
  send("releaseFilm", "releaseFilm", "get"); send("properties", "properties", "read", ["connect"]);
  send("properties", "properties", "read", ["signal_strength"]); send("properties", "properties", "read", ["resin_temp"]);
  for (const k of EXTRA_PROPS) send("properties", "properties", "read", [k]);   // one name per message
}

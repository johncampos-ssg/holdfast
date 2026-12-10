// A FAKE Photon P1 on 127.0.0.1, for tests and demo mode. No real printer is ever contacted.
// It speaks the same LAN protocol: HTTP /info, signed /ctrl (AES), /upload/<name>, an MQTT 3.1.1 broker over TLS
// that answers like real P1 / P1 Max captures, and (when ffmpeg is installed) a camera that streams FLV like the
// real one while a client holds `startCapture`.
//
// Everything that identifies a printer here is an obvious fake (FAKEDEVICE, FAKE-SERIAL-0000).
import http from "node:http";
import tls from "node:tls";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";

const md5 = (b) => crypto.createHash("md5").update(b).digest("hex");
export const TOKEN = "ABCDEFGHIJKLMNOPQRSTUVWXYZ012345";   // 32 chars: [0:16] signs /ctrl, [16:32] is the AES key
export const DEV = "FAKEDEVICE";
export const MODEL_ID = 131;
// Print options as a real P1 reported them (supported + editable ones get sent at start).
export const OPTS = [
  { name: "FileVerification", support: 1, editable: 0, status: 1 }, { name: "autoTop", support: 1, editable: 1, status: 1 },
  { name: "camera_timelapse", support: 1, editable: 1, status: 1 }, { name: "dynamicRelease", support: 1, editable: 1, status: 1 },
  { name: "failDetection", support: 1, editable: 1, status: 1 }, { name: "offLightCompensation", support: 1, editable: 1, status: 1 },
  { name: "platformOffsetComp", support: 1, editable: 1, status: 1 }, { name: "resinHeat", support: 1, editable: 1, status: 1 },
  { name: "smartSpeed", support: 0, editable: 0, status: 0 },
];

const vint = (n) => { const o = []; do { let b = n % 128; n = Math.floor(n / 128); if (n) b |= 128; o.push(b); } while (n); return Buffer.from(o); };
const pkt = (h, body) => Buffer.concat([Buffer.from([h]), vint(body.length), body]);
const mstr = (s) => { const b = Buffer.from(s); return Buffer.concat([Buffer.from([b.length >> 8, b.length & 255]), b]); };

const freshState = () => ({
  state: "free",                    // status/workReport: "free" | "busy"
  parts: { tension_sensor: 1, screen: 1, print_platform: 1, resin_tank: 1 },
  listFails: false, posts: 0,
  published: [],                    // every message a client sent: {sub, type, action, data}
  onStart: null,                    // (data) => [[delayMs, sub, msg], ...]  (scripted start, for tests)
  autoStart: null,                  // demo mode: { total, layerMs, timeScale } to run a whole print on start
  light: 0, resinTemp: 33.1, resinTarget: 0, signal: 49, freeSpace: 7.8e9, totalSpace: 8.4e9,
  film: { times: 3, layers: 1131 },
  job: null,                        // the running print (demo mode), see runPrint()
  // The printer's own time-lapses, in the shape firmware 5.0.7.5 reports (list only; they can't be downloaded).
  videos: [1, 2, 3].map((i) => ({ filename: `timelapse-${i}.mp4`, createTime: 1796000000 + i * 86400, duration: 40 + i, fileSize: 180e6 + i * 1e7, fileKey: `fake-${i}` })),
  capture: false,                   // a client holds startCapture
});

/**
 * Start the fake printer. Ports default to random free ones.
 * Returns { printer, reset, ports, report, runPrint, kick, close }.
 */
export async function startFakePrinter({ host = "127.0.0.1", httpPort = 0, mqttPort = 0, cameraPort = 0, camera = true } = {}) {
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "holdfast-fake-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", `${TMP}/key.pem`, "-out", `${TMP}/cert.pem`, "-days", "2", "-subj", "/CN=fake-printer"], { stdio: "ignore" });
  const printer = { ...freshState(), files: new Map(), udisk: [{ filename: "TEST.pp1", size: 17483754, is_dir: false, timestamp: 1 }] };
  const reset = (over = {}) => { stopJob(); Object.assign(printer, { ...freshState(), files: printer.files, udisk: printer.udisk }, over); };
  const ports = {};
  const sockets = new Set();

  // ---------- HTTP (port 18910 on a real printer) ----------
  const httpSrv = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    const send = (o) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
    if (req.method === "GET" && url.pathname === "/info") return send({ token: TOKEN, modelId: printer.modelId ?? MODEL_ID, modelName: printer.modelId === 132 ? "Anycubic Photon P1 Max" : "Anycubic Photon P1", ctrlType: printer.ctrlType ?? "lan", cn: "FAKE-SERIAL-0000", firmware: "5.0.7.5" });
    if (req.method === "POST" && url.pathname === "/ctrl") {
      const ts = url.searchParams.get("ts"), nonce = url.searchParams.get("nonce");
      if (url.searchParams.get("sign") !== md5(md5(TOKEN.slice(0, 16)) + ts + nonce)) return send({ code: 19001 });
      const iv = crypto.randomBytes(8).toString("hex");    // 16 ASCII chars, as the printer sends
      const c = crypto.createCipheriv("aes-128-cbc", Buffer.from(TOKEN.slice(16)), Buffer.from(iv));
      const creds = { broker: `127.0.0.1:${ports.mqtt}`, clientId: "clientId", username: "fake-user", password: "fake-password", deviceId: DEV, fileUploadUrl: `http://127.0.0.1:${ports.http}/upload/` };
      const info = Buffer.concat([c.update(JSON.stringify(creds)), c.final()]).toString("base64");
      return send({ code: 200, data: { token: iv, info } });
    }
    if (req.method === "POST" && url.pathname.startsWith("/upload/")) {
      printer.posts++;
      const parts = []; req.on("data", (d) => parts.push(d));
      req.on("end", () => {
        const name = decodeURIComponent(url.pathname.slice(8)), body = Buffer.concat(parts);
        printer.files.set(name, body);
        send({ code: 200, filePath: name, message: "OK", _md5ok: req.headers.md5 === md5(body) });
      });
      return;
    }
    res.writeHead(404); res.end();
  });

  // ---------- MQTT broker over TLS (port 8883 on a real printer) ----------
  const report = (sub, msg) => {
    const buf = pkt(0x30, Buffer.concat([mstr(`anycubic/anycubicCloud/v1/printer/public/${MODEL_ID}/${DEV}/${sub}/report`), Buffer.from(JSON.stringify(msg))]));
    for (const s of sockets) if (!s.destroyed && s.connected) s.write(buf);
  };
  const broker = tls.createServer({ key: fs.readFileSync(`${TMP}/key.pem`), cert: fs.readFileSync(`${TMP}/cert.pem`) }, (sock) => {
    // The real printer takes ONE client: a new connection kicks the old one off.
    for (const s of sockets) s.destroy();
    sockets.add(sock);
    let buf = Buffer.alloc(0);
    sock.on("error", () => {});
    sock.on("close", () => { sockets.delete(sock); if (!sockets.size) stopCapture(); });
    sock.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (buf.length < 2) return;
        let mult = 1, len = 0, i = 1, b;
        do { if (i >= buf.length) return; b = buf[i++]; len += (b & 127) * mult; mult *= 128; } while (b & 128);
        if (buf.length < i + len) return;
        const type = buf[0] >> 4, body = buf.subarray(i, i + len); buf = buf.subarray(i + len);
        if (type === 1) { sock.connected = true; sock.write(Buffer.from([0x20, 2, 0, 0])); }
        else if (type === 8) sock.write(Buffer.from([0x90, 3, body[0], body[1], 0]));
        else if (type === 12) sock.write(Buffer.from([0xd0, 0]));
        else if (type === 14) sock.end();
        else if (type === 3) {
          const tl = body.readUInt16BE(0), topic = body.subarray(2, 2 + tl).toString();
          let msg; try { msg = JSON.parse(body.subarray(2 + tl).toString()); } catch { continue; }
          const sub = topic.split("/").pop();
          printer.published.push({ sub, type: msg.type, action: msg.action, data: msg.data });
          answer(sub, msg);
        }
      }
    });
  });

  const jobData = () => {
    const j = printer.job; if (!j) return { taskid: "" };
    return {
      taskid: "0", task_mode: 1, filename: j.filename, curr_layer: j.layer, total_layers: j.total,
      progress: Math.floor((j.layer / j.total) * 100), remain_time: Math.max(0, Math.round(((j.total - j.layer) * j.layerMs) / 60000 * j.timeScale)),
      print_time: Math.round(((Date.now() - j.startedAt) / 60000) * j.timeScale), model_hight: +(j.total * 0.05).toFixed(2), z_thick: 0.05,
      supplies_usage: +(j.layer * 0.012).toFixed(3), tensile_value: j.peel, slicer: "fake-slicer",
      settings: { on_time: 2.5, off_time: 1, bottom_time: 30, bottom_layers: 6, z_up_height: 6, z_up_speed: 0.67, z_down_speed: 3 },
      task_settings: j.taskSettings,
    };
  };
  const printState = () => (printer.job ? printer.job.state : "free");

  function answer(sub, msg) {
    const base = { type: msg.type, action: msg.action, msgid: msg.msgid, timestamp: Date.now() };
    const k = `${msg.type}/${msg.action}`;
    if (k === "status/query") return report(sub, { ...base, action: "workReport", state: printer.state, code: 200, data: null });
    if (k === "lanInfo/query") return report(sub, { ...base, action: "report", state: "done", code: 200, data: { firmware: "5.0.7.5", modelId: MODEL_ID } });
    if (k === "autoOperation/getStatus") return report(sub, { ...base, action: "reportStatus", state: "done", code: 200, data: { currentStatus: OPTS } });
    if (k === "print/query") {
      if (printer.job) return report(sub, { ...base, action: "update", state: printState(), code: 200, data: jobData() });
      return report(sub, { ...base, state: printer.state === "free" ? "free" : "printing", code: 200, data: { taskid: printer.state === "free" ? "" : "0" } });
    }
    if (k === "light/query") return report(sub, { ...base, state: "done", code: 200, data: { lights: [{ type: 3, status: printer.light }] } });
    if (k === "light/control") { printer.light = msg.data?.status ? 1 : 0; return report(sub, { ...base, state: "done", code: 200, data: null }); }
    if (k === "peripherie/query") return report(sub, { ...base, state: "done", code: 200, data: { camera: 1, udisk: 0, smartResinVat: 1, airpure: 0 } });
    if (k === "releaseFilm/get") return report(sub, { ...base, state: "done", code: 0, data: { ...printer.film, status: 0 } });
    if (k === "properties/read") {
      const vals = { connect: printer.parts, resin_temp: printer.resinTemp, resin_target_temp: printer.resinTarget, signal_strength: printer.signal,
        free_space: printer.freeSpace, total_space: printer.totalSpace, times: printer.film.times, layers: printer.film.layers, exposure_usage: 4.04, light_usage: 0.8 };
      const data = Object.fromEntries((msg.data || []).filter((n) => n in vals).map((n) => [n, vals[n]]));
      return report(sub, { ...base, state: "done", code: 200, data });
    }
    if (k === "video/startCapture") { printer.capture = true; return report(sub, { ...base, state: "initSuccess", code: 200, msg: "LanStream start success", data: null }); }
    if (k === "video/stopCapture") { stopCapture(); return report(sub, { ...base, state: "done", code: 200, data: null }); }
    if (msg.type === "file") {
      if (printer.listFails) return report(sub, { ...base, state: "failed", code: 500, data: null });
      if (!msg.data?.path) return;   // the real printer stays silent without a folder
      const records = msg.action === "listLocal" ? [...printer.files].map(([filename, b]) => ({ filename, size: b.length, is_dir: false, timestamp: 1 }))
        : msg.action === "listUdisk" ? printer.udisk : msg.action === "listVideo" ? printer.videos : [];
      return report(sub, { ...base, state: "done", code: 200, data: { list_mode: 0, records } });
    }
    if (k === "print/start") {
      if (printer.onStart) { for (const [ms, s2, m2] of printer.onStart(msg.data)) setTimeout(() => report(s2, { msgid: msg.msgid, timestamp: Date.now(), ...m2 }), ms); }
      else if (printer.autoStart && printer.state === "free") {
        // Demo mode: behave like a real start (copying, then printing), echoing the options we were sent.
        printer.state = "busy";   // busy from the moment a start is taken, like the real printer
        report("print", { type: "print", action: "start", state: "copying", msgid: msg.msgid, timestamp: Date.now(), data: { taskid: "-1", progress: 50 } });
        setTimeout(() => runPrint({ ...printer.autoStart, filename: msg.data.filename, taskSettings: msg.data.task_settings }), 1500);
      }
      return;
    }
    if (k === "print/stop") { if (printer.job) { printer.job.state = "stoped"; finishJob("stopped"); } return report(sub, { ...base, state: "stoped", code: 601, data: { taskid: "0" } }); }
    if (k === "print/pause") { if (printer.job) printer.job.state = "paused"; return report(sub, { ...base, state: "paused", code: 401, data: { taskid: "0" } }); }
    if (k === "print/resume") { if (printer.job) printer.job.state = "printing"; return report(sub, { ...base, state: "printing", code: 501, data: { taskid: "0" } }); }
  }

  // ---------- a scripted print, for demo mode and bridge tests ----------
  function stopJob() { if (printer.job?.timer) clearInterval(printer.job.timer); }
  function finishJob(how) {
    const j = printer.job; if (!j) return;
    clearInterval(j.timer);
    report("print", { type: "print", action: "update", state: how === "finished" ? "finished" : "stoped", timestamp: Date.now(), code: 200, data: { ...jobData(), progress: how === "finished" ? 100 : jobData().progress } });
    printer.state = "free"; printer.job = null; printer.film.times++;
    report("status", { type: "status", action: "workReport", state: "free", timestamp: Date.now(), code: 200, data: null });
  }
  /**
   * Run a whole print: one print/update report per layer, a peel reading each layer, then "finished".
   * layerMs is real time per layer; timeScale makes the reported minutes look like a real print.
   */
  function runPrint({ filename = "demo-part.pp1", total = 120, layerMs = 1000, timeScale = 8, detachAt = 0, taskSettings = null } = {}) {
    stopJob();
    const j = printer.job = { filename, total, layer: 0, layerMs, timeScale, startedAt: Date.now(), state: "printing", peel: 0,
      taskSettings: taskSettings ?? Object.fromEntries(OPTS.filter((o) => o.editable).map((o) => [o.name, o.status])) };
    printer.state = "busy";
    report("status", { type: "status", action: "workReport", state: "busy", timestamp: Date.now() });
    report("print", { type: "print", action: "start", state: "printing", timestamp: Date.now(), code: 200, data: jobData() });
    j.timer = setInterval(() => {
      if (j.state !== "printing") return;
      j.layer++;
      // Peel force (no known unit), as a real P1 read on firmware 5.0.7.5: about -560 on wide base layers, about
      // -60 to -100 on thin normal layers, and the sign can flip within a layer cycle.
      const bottom = j.layer <= 6, detached = detachAt && j.layer >= detachAt;
      j.peel = Math.round(detached ? (Math.random() - 0.5) * 12 : bottom ? -(480 + Math.random() * 160) : -(60 + Math.random() * 40) * (Math.random() < 0.1 ? -1 : 1));
      // Resin about 91-93 °F (33-34 °C) while printing with the heater on.
      printer.resinTemp = +(33.3 + Math.sin(j.layer / 15) * 0.5 + Math.random() * 0.15).toFixed(2);
      report("print", { type: "print", action: "update", state: "printing", timestamp: Date.now(), code: 200, data: jobData() });
      if (j.layer >= j.total) finishJob("finished");
    }, layerMs);
    j.timer.unref?.();
    return j;
  }
  /** The printer drops every client, as when another app connects. */
  function kick() { for (const s of sockets) s.destroy(); }

  // ---------- camera (port 18088 on a real printer): FLV while capture is held ----------
  let ff = null;
  const viewers = new Set();
  function stopCapture() {
    printer.capture = false;
    for (const v of viewers) v.end();
    viewers.clear();
    if (ff) { try { ff.kill("SIGTERM"); } catch {} ff = null; }
  }
  const camSrv = http.createServer((req, res) => {
    if (!/^\/(flv|live\/0)$/.test(new URL(req.url, "http://x").pathname) || !printer.capture) { res.writeHead(200); return res.end("ok"); }
    res.writeHead(200, { "Content-Type": "text/plain", "Access-Control-Allow-Origin": "*" });
    viewers.add(res); res.on("close", () => viewers.delete(res));
    if (!ff) {
      // A test picture: H.264 baseline, 640x480, 10 fps, in FLV, like the real camera.
      ff = spawn("ffmpeg", ["-loglevel", "error", "-re", "-f", "lavfi", "-i", "testsrc2=size=640x480:rate=10", "-c:v", "libx264", "-profile:v", "baseline",
        "-pix_fmt", "yuv420p", "-g", "10", "-tune", "zerolatency", "-f", "flv", "pipe:1"], { stdio: ["ignore", "pipe", "ignore"] });
      ff.on("error", () => { for (const v of viewers) v.end(); ff = null; });
      ff.stdout.on("data", (c) => { for (const v of viewers) v.write(c); });
      ff.on("close", () => { ff = null; });
    }
  });

  const listen = (srv, port) => new Promise((r, j) => { srv.once("error", j); srv.listen(port, host, () => r(srv.address().port)); });
  ports.http = await listen(httpSrv, httpPort);
  ports.mqtt = await listen(broker, mqttPort);
  if (camera) ports.camera = await listen(camSrv, cameraPort);

  async function close() {
    stopJob(); stopCapture(); kick();
    await Promise.all([httpSrv, broker, ...(camera ? [camSrv] : [])].map((s) => new Promise((r) => { s.closeAllConnections?.(); s.close(() => r()); })));
    fs.rmSync(TMP, { recursive: true, force: true });
  }
  return { printer, reset, ports, report, runPrint, kick, close, clients: () => sockets.size };
}

// The bridge's HTTP server: the web app's files, the JSON API under /api/v1, Server-Sent Events, the camera.
// Only private-network callers are answered (loopback, home network, Tailscale). No CORS. Host and Origin are
// checked on every request (stops DNS rebinding and cross-site requests).
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sendFileWithRanges } from "./timelapse.mjs";
import { Agents, Pairings, createMcp } from "./mcp.mjs";
import { fileReport } from "./send.mjs";
import { Owner } from "./owner.mjs";
import { pushEndpointOk } from "./push.mjs";

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../web");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".webmanifest": "application/manifest+json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg",
  ".woff2": "font/woff2", ".ttf": "font/ttf", ".ico": "image/x-icon", ".txt": "text/plain; charset=utf-8" };
const CSP = "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; connect-src 'self'; worker-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

/** Is this a literal private or loopback IP address? Names are never private, however they start ("127.evil.example"). */
export function isPrivateCaller(addr) {
  const a = String(addr || "").toLowerCase().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, "");
  if (net.isIPv4(a)) {
    const [o1, o2] = a.split(".").map(Number);
    return o1 === 127 || o1 === 10 || (o1 === 172 && o2 >= 16 && o2 <= 31) || (o1 === 192 && o2 === 168) || (o1 === 100 && o2 >= 64 && o2 <= 127);
  }
  if (net.isIPv6(a)) return a === "::1" || /^f[cd][0-9a-f]{2}:/.test(a) || /^fe[89ab][0-9a-f]:/.test(a);
  return false;
}
/** The host part of a Host header ("[::1]:7100" -> "::1", "box:7100" -> "box"), or null if it's malformed. */
export function hostOf(h) {
  const s = String(h || "").toLowerCase();
  const m = /^\[([0-9a-f:.]+)\](?::\d{1,5})?$/.exec(s) || /^([a-z0-9.-]+)(?::\d{1,5})?$/.exec(s);
  return m ? m[1] : null;
}

/** ctx: { model, link, camera, store, lib, requests, push, config, log, endPhoto } */
export function createServer(ctx) {
  const { model, link, camera, store, lib, requests, config } = ctx;
  const agents = new Agents(store), pairings = new Pairings(agents, model), mcp = createMcp(ctx), owner = new Owner(store, { demo: !!config.demo });
  let uploading = 0;   // file uploads are held in memory while checked: one at a time
  const sse = new Set();
  const broadcast = (event, data) => { const line = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`; for (const r of sse) r.write(line); };
  model.on("change", (snap) => broadcast("state", { ...snap, peel: undefined, tempHistory: undefined }));
  model.on("layer", (l) => broadcast("layer", l));
  model.on("alert", (a) => broadcast("alert", a));
  setInterval(() => { for (const r of sse) r.write(": keepalive\n\n"); }, 20000).unref();

  // DNS rebinding guard: the browser must have asked for this bridge by a literal private address, "localhost", or a
  // name the owner listed with --host. Anything else (a website's own name pointed at us) is refused.
  const allowedHost = (h) => {
    const host = hostOf(h);
    return !!host && (host === "localhost" || (config.hosts || []).includes(host) || isPrivateCaller(host));
  };
  const decode = (s) => { try { return decodeURIComponent(s); } catch { return null; } };
  // Behind a local HTTPS proxy (tailscale serve, Caddy on this computer), cookies and links use https.
  const viaHttps = (req) => req.headers["x-forwarded-proto"] === "https" && /^(127\.|::1$|::ffff:127\.)/.test(req.socket.remoteAddress || "");
  ctx.ownerSetupCode = () => owner.setupCode;

  const json = (res, code, obj) => { const b = Buffer.from(JSON.stringify(obj)); res.writeHead(code, { "Content-Type": "application/json", "Content-Length": b.length, "Cache-Control": "no-store" }); res.end(b); };
  const fail = (res, code, message) => json(res, code, { error: message });
  const body = (req, limit = 1e6) => new Promise((resolve, reject) => {
    const parts = []; let n = 0;
    req.on("data", (c) => { n += c.length; if (n > limit) { reject(new Error("Too large.")); req.destroy(); } else parts.push(c); });
    req.on("end", () => resolve(Buffer.concat(parts))); req.on("error", reject);
  });
  const jsonBody = async (req) => { const b = await body(req); if (!b.length) return {}; try { return JSON.parse(b); } catch { throw new Error("Bad JSON."); } };

  function serveStatic(req, res, p) {
    let rel = decode(p.split("?")[0]);
    if (rel == null) { res.writeHead(400); return res.end(); }
    if (rel === "/" || rel === "") rel = "/index.html";
    const full = path.resolve(WEB, "." + rel);
    if (!full.startsWith(WEB + path.sep) || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
      // Single-page app: unknown paths without a dot get the app.
      if (!path.extname(rel)) return serveStatic(req, res, "/index.html");
      res.writeHead(404, { "Content-Type": "text/plain" }); return res.end("Not found");
    }
    const ext = path.extname(full);
    const immutable = rel.startsWith("/vendor/") || rel.startsWith("/fonts/");
    res.writeHead(200, { "Content-Type": TYPES[ext] || "application/octet-stream", "Cache-Control": immutable ? "public, max-age=604800" : "no-cache",
      ...(ext === ".html" && { "Content-Security-Policy": CSP }) , ...(rel === "/sw.js" && { "Service-Worker-Allowed": "/" }) });
    fs.createReadStream(full).pipe(res);
  }

  const routes = [];
  // write: needs the app's own Origin (stops other websites). agent: an agent key works too. person: also needs the owner's
  // session (the PIN, once per device), because any program can fake an Origin header.
  const route = (method, pattern, fn, { write = false, agent = false, person = false } = {}) => routes.push({ method, re: new RegExp(`^${pattern.replace(/:(\w+)/g, "(?<$1>[^/]+)")}$`), fn, write, agent, person });

  // ---- the owner (a person) ----
  route("GET", "/api/v1/owner", (req, res) => json(res, 200, { pinSet: owner.pinSet, signedIn: owner.isOwner(req.headers.cookie), demo: !!config.demo, needsSetupCode: !owner.pinSet }));
  for (const [act, fn] of [["pin", (b) => { if (Date.now() < owner.lockedUntil) throw new Error("Too many wrong tries. Wait a minute."); return owner.setPin(b.pin, b.code); }], ["unlock", (b) => owner.unlock(b.pin)]]) route("POST", `/api/v1/owner/${act}`, async (req, res) => {
    if (req.headers.authorization) return fail(res, 403, "Only a person in the Holdfast app can do this.");
    try { const token = fn(await jsonBody(req)); res.setHeader("Set-Cookie", owner.cookie(token, { secure: viaHttps(req) })); store.event("owner", act === "pin" ? "Owner PIN set" : "Owner signed in on a device"); json(res, 200, { ok: true }); }
    catch (e) { fail(res, 400, e.message); }
  }, { write: true });

  // ---- live state ----
  route("GET", "/api/v1/health", (req, res) => json(res, 200, { ok: true, connection: model.s.connection.state, phase: model.s.phase }));
  route("GET", "/api/v1/state", (req, res) => json(res, 200, model.snapshot()));
  route("GET", "/api/v1/events", (req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    res.write(`retry: 3000\nevent: state\ndata: ${JSON.stringify(model.snapshot())}\n\n`);
    if (sse.size >= 30) return res.end();   // plenty for a household; stops a runaway page from holding sockets
    sse.add(res); req.on("close", () => sse.delete(res)); res.on("error", () => sse.delete(res));
  });
  route("GET", "/api/v1/events/log", (req, res) => json(res, 200, store.events(60)));

  // ---- camera and light ----
  route("GET", "/api/v1/camera/live.mjpeg", (req, res) => camera.view(req, res));
  route("GET", "/api/v1/camera/still.jpg", async (req, res) => {
    try { const jpg = await camera.still(); res.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "no-store", "Content-Length": jpg.length }); res.end(jpg); }
    catch (e) { fail(res, 503, e.message); }
  });
  route("POST", "/api/v1/light", async (req, res) => {
    const { on } = await jsonBody(req);
    await link.run((s) => s.control("light", "light", "control", { type: 3, status: on ? 1 : 0 }));
    model.s.printer.light = on ? 1 : 0; model.changed();
    json(res, 200, { light: on ? 1 : 0 });
  }, { write: true, agent: true });

  // ---- print control: pause is always allowed; resume and stop need a person's explicit confirm ----
  route("POST", "/api/v1/print/pause", async (req, res) => {
    const { currentTaskId } = await import("../../protocol/src/index.mjs");
    const r = await link.run(async (s) => { const taskid = await currentTaskId(s); return s.control("print", "print", "pause", taskid != null ? { taskid } : null); }, { urgent: true });
    store.event("pause", "Paused from the app"); json(res, 200, { state: r.state, code: r.code });
  }, { write: true, agent: true });
  for (const action of ["resume", "stop"]) route("POST", `/api/v1/print/${action}`, async (req, res) => {
    const { confirm } = await jsonBody(req);
    if (confirm !== action) return fail(res, 400, `To ${action}, confirm with {"confirm":"${action}"}.`);
    const { currentTaskId } = await import("../../protocol/src/index.mjs");
    const r = await link.run(async (s) => { const taskid = await currentTaskId(s); return s.control("print", "print", action, taskid != null ? { taskid } : null); });
    store.event(action, `${action === "stop" ? "Stopped" : "Resumed"} from the app`); json(res, 200, { state: r.state, code: r.code });
  }, { write: true, person: true });

  // ---- setup ----
  const reply = (res, r) => (r.error ? fail(res, r.status, r.error) : json(res, r.status, r.result));
  route("POST", "/api/v1/setup/check", async (req, res) => reply(res, await ctx.setup.check((await jsonBody(req)).address)), { write: true, person: true });
  route("POST", "/api/v1/setup/printer", async (req, res) => reply(res, await ctx.setup.use((await jsonBody(req)).address)), { write: true, person: true });

  // ---- connection ----
  route("POST", "/api/v1/connection/release", async (req, res) => {
    const { minutes = null } = await jsonBody(req);
    if (minutes !== null && ![5, 15, 60].includes(minutes)) return fail(res, 400, "Disconnect until you reconnect, or for 5, 15 or 60 minutes.");
    const until = minutes ? Date.now() + minutes * 60000 : null;
    link.releaseFor(minutes); store.set("release", { until });   // remembered, so a restart doesn't knock the other app off
    store.event("release", minutes ? `Disconnected for ${minutes} min` : "Disconnected until reconnected");
    json(res, 200, { until });
  }, { write: true, person: true });
  route("POST", "/api/v1/connection/return", (req, res) => { store.set("release", null); link.endRelease(); json(res, 200, { ok: true }); }, { write: true, person: true });
  route("POST", "/api/v1/connection/retry", (req, res) => { link.retryNow(); json(res, 200, { ok: true }); }, { write: true, person: true });
  route("POST", "/api/v1/refresh", (req, res) => { link.refreshAll(); json(res, 200, { ok: true }); }, { write: true });

  // ---- files ----
  route("GET", "/api/v1/files", (req, res) => json(res, 200, lib.list()));
  route("GET", "/api/v1/files/printer", async (req, res) => {
    const { listFiles } = await import("../../protocol/src/index.mjs");
    const out = await link.run(async (s) => ({ printer: await listFiles(s, "listLocal").catch((e) => ({ error: e.message })), usb: await listFiles(s, "listUdisk").catch((e) => ({ error: e.message })) }));
    json(res, 200, out);
  });
  route("POST", "/api/v1/files", async (req, res) => {
    const name = new URL(req.url, "http://x").searchParams.get("name") || "";
    if (uploading) return fail(res, 429, "Another file is being added. Try again in a moment.");
    uploading++;
    let buf; try { buf = await body(req, 600e6); } catch (e) { return fail(res, e.message === "Too large." ? 413 : 400, e.message === "Too large." ? "That file is over 600 MB." : "The upload stopped."); } finally { uploading--; }
    try { json(res, 200, lib.add(name, buf)); } catch (e) { fail(res, 400, e.message); }
  }, { write: true, agent: true });
  route("GET", "/api/v1/files/:name/preview.png", (req, res, p) => {
    const png = lib.preview(decode(p.name));
    if (!png) return fail(res, 404, "No preview.");
    res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "public, max-age=3600" }); res.end(png);
  });
  route("GET", "/api/v1/files/:name/model.bin", (req, res, p) => {
    const bin = lib.modelFor(decode(p.name));
    if (!bin) return fail(res, 404, "No 3D model for this file.");
    res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Encoding": "gzip", "Cache-Control": "public, max-age=3600", "Content-Length": bin.length }); res.end(bin);
  });

  // ---- start requests: anyone asks, a person approves ----
  route("POST", "/api/v1/requests", async (req, res) => {
    const b = await jsonBody(req);
    try { json(res, 200, requests.create({ file: String(b.file || ""), usb: !!b.usb, preset: b.preset || "safe", by: req.agent ? "agent" : "person" })); } catch (e) { fail(res, 400, e.message); }
  }, { write: true, agent: true });
  route("GET", "/api/v1/requests/:id", (req, res, p) => { const r = requests.get(p.id); return r ? json(res, 200, r) : fail(res, 404, "No such request."); });
  route("POST", "/api/v1/requests/:id/approve", async (req, res, p) => {
    const b = await jsonBody(req);
    try { json(res, 200, await requests.approve(p.id, { ticked: b.ticked || [], typedName: b.typedName || "", preset: b.preset })); } catch (e) { fail(res, 409, e.message); }
  }, { write: true, person: true });
  route("POST", "/api/v1/requests/:id/deny", (req, res, p) => { try { json(res, 200, requests.deny(p.id)); } catch (e) { fail(res, 409, e.message); } }, { write: true });

  // ---- history, verdict, vat ----
  route("GET", "/api/v1/prints", (req, res) => json(res, 200, store.prints(40)));
  route("GET", "/api/v1/prints/:id", (req, res, p) => { const pr = store.print(Number(p.id)); return pr ? json(res, 200, { ...pr, layers: store.layers(pr.id) }) : fail(res, 404, "No such print."); });
  route("GET", "/api/v1/prints/:id/photo.jpg", (req, res, p) => {
    const pr = store.print(Number(p.id));
    const f = pr?.photo && path.join(config.dataDir, "photos", path.basename(pr.photo));
    if (!f || !fs.existsSync(f)) return fail(res, 404, "No photo.");
    res.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=86400" }); fs.createReadStream(f).pipe(res);
  });
  route("GET", "/api/v1/prints/:id/timelapse.mp4", (req, res, p) => {
    const id = Number(p.id);
    if (!ctx.timelapse?.has(id)) return fail(res, 404, "No time-lapse for this print yet.");
    sendFileWithRanges(req, res, ctx.timelapse.file(id), "video/mp4");
  });
  route("POST", "/api/v1/verdict", async (req, res) => {
    const { verdict } = await jsonBody(req);
    try { model.verdict(verdict); json(res, 200, { phase: model.s.phase, vatLock: model.s.vatLock }); } catch (e) { fail(res, 400, e.message); }
  }, { write: true, person: true });
  route("POST", "/api/v1/vat/checked", (req, res) => { try { model.vatChecked(); json(res, 200, { vatLock: model.s.vatLock }); } catch (e) { fail(res, 409, e.message); } }, { write: true, person: true });
  route("POST", "/api/v1/end-photo", async (req, res) => {
    try { json(res, 200, await ctx.endPhoto(model.s.lastPrint?.id ?? null, { wait: 0 })); } catch (e) { fail(res, 503, e.message); }
  }, { write: true });

  // ---- alerts (Web Push) ----
  route("GET", "/api/v1/push/key", (req, res) => json(res, 200, { publicKey: ctx.push.publicKey }));
  route("POST", "/api/v1/push/subscribe", async (req, res) => {
    const { subscription, label } = await jsonBody(req);
    if (!pushEndpointOk(subscription?.endpoint) || !subscription?.keys?.p256dh || !subscription?.keys?.auth) return fail(res, 400, "Bad subscription.");
    if (store.pushSubs().length >= 20 && !store.pushSubs().some((s) => s.endpoint === subscription.endpoint)) return fail(res, 409, "Alerts are already on for 20 devices. Remove one first.");
    store.addPushSub(subscription, String(label || "").slice(0, 60)); json(res, 200, { ok: true });
  }, { write: true });
  route("POST", "/api/v1/push/test", async (req, res) => json(res, 200, await ctx.push.send({ title: "Holdfast", body: "Alerts work on this device.", tag: "test" })), { write: true });

  // ---- agents (Claude): a person makes and removes keys; agents use them on /mcp ----
  route("GET", "/api/v1/agents", (req, res) => json(res, 200, agents.list()));
  route("POST", "/api/v1/agents", async (req, res) => {
    const { label } = await jsonBody(req);
    const out = agents.create(label); store.event("agent", `Key made for ${out.agent.label}`); json(res, 200, out);
  }, { write: true, person: true });
  route("POST", "/api/v1/agents/:id/remove", (req, res, p) => (agents.remove(p.id) ? json(res, 200, { ok: true }) : fail(res, 404, "No such key.")), { write: true, person: true });

  // Pairing: Claude (the plugin) asks; the owner sees the same code in the app and allows it. No key is ever typed.
  route("POST", "/api/v1/pair", async (req, res) => {
    if (req.headers.origin && !req.sameOrigin) return fail(res, 403, "Cross-site requests are refused.");   // a web page can't spam pairing prompts
    try { json(res, 200, pairings.start((await jsonBody(req)).label)); } catch (e) { fail(res, 429, e.message); }
  });
  route("GET", "/api/v1/pair/:id", (req, res, p) => json(res, 200, pairings.poll(p.id, req.headers["x-holdfast-poll"])));
  for (const [act, allow] of [["allow", true], ["deny", false]]) route("POST", `/api/v1/pair/:id/${act}`, (req, res, p) => {
    try { const r = pairings.decide(p.id, allow); store.event("agent", `${allow ? "Allowed" : "Refused"} ${r.label}`); json(res, 200, r); } catch (e) { fail(res, 409, e.message); }
  }, { write: true, person: true });

  // Check a file Claude sends from its own computer, without keeping it.
  route("POST", "/api/v1/files/check", async (req, res) => {
    const name = new URL(req.url, "http://x").searchParams.get("name") || "file.pp1";
    if (uploading) return fail(res, 429, "Another file is being checked. Try again in a moment.");
    uploading++;
    try { json(res, 200, fileReport(await body(req, 600e6), name)); } catch (e) { fail(res, 400, e.message); } finally { uploading--; }
  }, { write: true, agent: true });

  async function handleMcp(req, res, sameOrigin) {
    if (req.method !== "POST") { res.writeHead(405, { Allow: "POST" }); return res.end(); }   // no server-sent stream
    if (req.headers.origin && !sameOrigin) return fail(res, 403, "Cross-site requests are refused.");
    // Listing tools and prompts needs no key (nothing private in them); calling a tool does. A key that was removed
    // gets 401, so Claude's side knows to connect again.
    const agent = agents.check(req.headers.authorization);
    if (!agent && req.headers.authorization) { res.setHeader("WWW-Authenticate", 'Bearer realm="holdfast"'); return fail(res, 401, "Holdfast no longer accepts this key. Connect Claude again."); }
    let msg;
    try { msg = JSON.parse(await body(req, 1e6)); } catch { return json(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); }
    // Links Claude gives the owner use https when a local HTTPS proxy (tailscale serve, Caddy) sits in front of us.
    const proto = viaHttps(req) ? "https" : "http";
    const [code, out] = await mcp(msg, { host: req.headers.host, agent, proto });
    if (!out) { res.writeHead(code); return res.end(); }
    json(res, code, out);
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (!isPrivateCaller(req.socket.remoteAddress)) { res.writeHead(403); return res.end("Holdfast only answers your own network."); }
      if (req.headers["tailscale-funnel-request"]) { res.writeHead(403); return res.end("Holdfast is never served on the public internet."); }
      if (!allowedHost(req.headers.host)) { res.writeHead(421); return res.end("Unknown host."); }
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader("X-Frame-Options", "DENY");
      const url = new URL(req.url, "http://x");
      const sameOrigin = (() => { try { return new URL(req.headers.origin).host === req.headers.host; } catch { return false; } })();
      if (url.pathname === "/mcp") return handleMcp(req, res, sameOrigin);
      if (!url.pathname.startsWith("/api/")) return serveStatic(req, res, url.pathname);
      const r = routes.find((x) => x.method === req.method && x.re.test(url.pathname));
      if (!r) return fail(res, 404, "No such endpoint.");
      if (r.write) {
        // A write comes from a page served by this bridge (a person), or, on the few routes that allow it, from an
        // agent with its token. Approving, verdicts, setup and keys are never open to agents.
        req.agent = !sameOrigin && r.agent ? agents.check(req.headers.authorization) : null;
        if (!sameOrigin && !req.agent) return fail(res, 403, r.agent ? "Writes need the Holdfast app itself, or an agent token." : "Writes must come from the Holdfast app itself.");
      }
      if (r.person) {
        if (req.headers.authorization) return fail(res, 403, "Agent keys can't do this. Only a person in the Holdfast app can.");
        if (!owner.isOwner(req.headers.cookie)) return json(res, 401, { error: owner.pinSet ? "Enter your owner PIN to do this." : "Choose an owner PIN first.", code: "owner", pinSet: owner.pinSet });
      }
      req.sameOrigin = sameOrigin;
      const params = url.pathname.match(r.re).groups || {};
      if (Object.values(params).some((v) => decode(v) == null)) return fail(res, 400, "Bad address.");
      await r.fn(req, res, params);
    } catch (e) {
      ctx.log?.(`request ${req.method} ${req.url.split("?")[0]} failed: ${e.message}`);
      if (!res.headersSent) fail(res, e.message.includes("offline") ? 503 : 500, e.message);
      else try { res.end(); } catch {}
    }
  });
  server.requestTimeout = 15 * 60000;   // a 600 MB upload over slow Wi-Fi; responses (camera, events) are not limited by this
  return server;
}

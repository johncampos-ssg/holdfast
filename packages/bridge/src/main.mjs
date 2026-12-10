#!/usr/bin/env node
// Holdfast bridge: the one always-on program that talks to the printer and serves the app.
//
//   node packages/bridge/src/main.mjs --demo                   run against the built-in fake printer
//   node packages/bridge/src/main.mjs                          open the app and set up the printer there
//   node packages/bridge/src/main.mjs --printer <address>      or give the printer's address here (LAN mode on)
//
// Options (or environment):
//   --listen <host>     address to listen on (HOLDFAST_LISTEN, default 127.0.0.1). Private networks only.
//   --port <n>          port (HOLDFAST_PORT, default 7100)
//   --data <dir>        data folder (HOLDFAST_DATA)
//   --host <name>       extra host name the app is reached by (repeatable; HOLDFAST_HOSTS, comma separated)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { redact, sleep, PROVEN } from "../../protocol/src/index.mjs";
import { openStore } from "./store.mjs";
import { PrinterLink } from "./link.mjs";
import { Model } from "./model.mjs";
import { Camera } from "./camera.mjs";
import { Library, Requests } from "./send.mjs";
import { vapidKeys, pushAll } from "./push.mjs";
import { createServer, isPrivateCaller } from "./server.mjs";
import { Timelapse } from "./timelapse.mjs";
import { addressProblem, checkPrinter } from "./setup.mjs";

const { values: a } = parseArgs({ options: {
  demo: { type: "boolean" }, printer: { type: "string" }, listen: { type: "string" }, port: { type: "string" },
  data: { type: "string" }, host: { type: "string", multiple: true }, "demo-speed": { type: "string" }, "reset-pin": { type: "boolean" },
} });
const defaultData = () => process.platform === "darwin" ? path.join(os.homedir(), "Library/Application Support/Holdfast") : path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local/share"), "holdfast");
const config = {
  demo: !!a.demo,
  listen: a.listen || process.env.HOLDFAST_LISTEN || "127.0.0.1",
  port: Number(a.port || process.env.HOLDFAST_PORT || 7100),
  dataDir: a.data || process.env.HOLDFAST_DATA || defaultData(),
  hosts: [...(a.host || []), ...(process.env.HOLDFAST_HOSTS || "").split(",")].map((h) => h.trim().toLowerCase()).filter(Boolean),
  printer: a.printer || process.env.HOLDFAST_PRINTER || null,
  pushSubject: process.env.HOLDFAST_PUSH_SUBJECT || "mailto:holdfast@localhost",
};
if (config.demo) config.dataDir = path.join(config.dataDir, "demo");
const log = (...x) => console.log(`${new Date().toISOString()} ${redact(x.join(" "))}`);

if (!["127.0.0.1", "::1", "localhost"].includes(config.listen) && !isPrivateCaller(config.listen)) {
  console.error("Holdfast only listens on loopback or a private-network address. It is never put on the public internet.");
  process.exit(2);
}

fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(path.join(config.dataDir, "photos"), { recursive: true });
const store = openStore(config.dataDir);
// Forgot the owner PIN? Whoever can run the bridge can clear it; the app then asks for a new one.
if (a["reset-pin"]) { store.set("owner", { pin: null, sessions: [] }); console.log("Owner PIN cleared. Restart Holdfast: it shows a setup code, and the app asks for a new PIN."); process.exit(0); }

// ---- the printer (or the fake one) ----
// Where the address comes from: --printer (or HOLDFAST_PRINTER), else the one saved by the setup page.
// With neither, the bridge starts anyway and the app opens on its setup page.
let ip = null, httpPort, cameraPort, fake = null, demoLoop = null;
const legacy = () => { try { return JSON.parse(fs.readFileSync(path.join(config.dataDir, "printer.json"), "utf8")); } catch { return null; } };
if (config.demo) {
  const { startFakePrinter, demoPp1 } = await import("../../fake-printer/src/index.mjs");
  fake = await startFakePrinter();
  ip = "127.0.0.1"; httpPort = fake.ports.http; cameraPort = fake.ports.camera;
  const speed = Number(a["demo-speed"] || 1);
  fake.printer.autoStart = { total: 300, layerMs: 1200 / speed, timeScale: 9 };
  demoLoop = { fake, demoPp1, speed };
  log(`demo mode: fake printer on 127.0.0.1 (http ${httpPort}, camera ${cameraPort})`);
} else {
  const saved = store.get("printer") ?? (legacy()?.ip ? { ip: legacy().ip } : null);
  if (config.printer) {
    const why = addressProblem(config.printer, { allowLoopback: true });
    if (why) { console.error(`--printer: ${why}`); process.exit(2); }
    ip = config.printer; if (saved?.ip !== ip) store.set("printer", { ip, at: Date.now(), from: "command line" }); }
  else ip = saved?.ip ?? null;
  if (!ip) log("no printer set up yet: open the app to connect one");
  // For tests against the fake printer only (it listens on random ports).
  httpPort = Number(process.env.HOLDFAST_PRINTER_HTTP_PORT) || undefined;
  cameraPort = Number(process.env.HOLDFAST_PRINTER_CAMERA_PORT) || undefined;
}

const model = new Model(store);
model.s.demo = config.demo;
model.s.proven = PROVEN;   // the one printer and firmware Holdfast is tested on; the app says so when yours differs
model.s.pluginSource = process.env.HOLDFAST_PLUGIN_SOURCE || "johncampos-ssg/holdfast";   // where people get the Claude plugin (shown on Connect Claude)
const savedPrinter = store.get("printer");
model.s.setup = config.demo ? { configured: true, demo: true, model: "Anycubic Photon P1" } : { configured: !!ip, address: ip, model: savedPrinter?.model ?? null };
const envMs = (k) => (Number(process.env[k]) > 0 ? Number(process.env[k]) : undefined);   // test-only timing overrides
const link = new PrinterLink({ ip, httpPort, lockFile: path.join(config.dataDir, "holdfast.lock"), log,
  ...(envMs("HOLDFAST_KICK_WAIT_MS") && { kickWait: envMs("HOLDFAST_KICK_WAIT_MS") }), ...(envMs("HOLDFAST_MIN_BACKOFF_MS") && { minBackoff: envMs("HOLDFAST_MIN_BACKOFF_MS") }) });
link.on("status", (st) => { model.setConnection(st); if (st.state !== "online") model.setCamera({ live: false }); });
link.on("message", (msg) => model.onMessage(msg));
link.on("dropped", (why) => log("printer dropped the connection:", why));
const camera = new Camera({ link, model, port: cameraPort, log });
const lib = new Library(config.dataDir, store, model);
const timelapse = new Timelapse({ dir: config.dataDir, camera, model, store, log });
const requests = new Requests(store, model, link, lib, { log, watchMs: Number(process.env.HOLDFAST_START_WATCH_MS) || undefined });
const keys = vapidKeys(store);
const push = { publicKey: keys.publicKey, send: (p) => pushAll(store, p, { subject: config.pushSubject, log }) };

// ---- the end photo: wait for the plate to rise, light on, 3 frames, keep the most detailed, light back ----
async function endPhoto(printId, { wait = 45000 } = {}) {
  await sleep(wait);
  const lightBefore = model.s.printer.light;
  const setLight = (on) => link.run((s) => s.control("light", "light", "control", { type: 3, status: on ? 1 : 0 })).catch(() => {});
  if (!lightBefore) { await setLight(true); await sleep(1500); }
  let best = null;
  try {
    for (let i = 0; i < 3; i++) {
      const jpg = await camera.still({ fresherThan: 0 });
      if (!best || jpg.length > best.length) best = jpg;   // more detail -> larger JPEG: a cheap sharpness proxy
      await sleep(2000);
    }
  } finally { if (!lightBefore) await setLight(false); }
  const file = `print-${printId ?? "x"}-${Date.now()}.jpg`;
  fs.writeFileSync(path.join(config.dataDir, "photos", file), best);
  model.setPhoto(printId, file);
  return { photo: file };
}

model.on("finished", async ({ printId, file }) => {
  let photo = null;
  try { photo = (await endPhoto(printId, { wait: config.demo ? 3000 : 45000 })).photo; } catch (e) { log("end photo failed:", e.message); }
  // The time-lapse is built after the end photo, so it can close on it.
  timelapse.build(printId).catch((e) => log(`time-lapse failed: ${e.message}`));
  push.send({ title: "Did it stick?", body: `${file}: the printer says finished. That isn't the same thing. Look at the photo.`, tag: "finished", url: "/", urgent: true, ...(photo && { image: `/api/v1/prints/${printId}/photo.jpg` }) });
});
const PUSH_KINDS = { stopped: "Print stopped", error: "Print ended with an error", problem: "The printer needs you", paused: "Print paused", "bottom-done": "Look under the plate", request: "Waiting for you", "agent-ask": "Claude is asking", pair: "Claude wants to connect" };
model.on("alert", (al) => { if (PUSH_KINDS[al.kind]) push.send({ title: PUSH_KINDS[al.kind], body: al.text, tag: al.kind, url: "/" }); });

// ---- setup: check an address, then use it ----
const allowLoopback = process.env.HOLDFAST_ALLOW_LOOPBACK_PRINTER === "1";   // tests against the fake printer only
let checking = false;
const setup = {
  async check(address) {
    // The demo never contacts the typed address: it always asks its own pretend printer.
    const why = addressProblem(address, { allowLoopback }); if (why) return { status: 400, error: why };
    if (checking) return { status: 429, error: "One check at a time. Try again in a moment." };
    checking = true;
    try {
      const r = await checkPrinter(config.demo ? "127.0.0.1" : String(address).trim(), { httpPort });
      return { status: 200, result: config.demo ? { ...r, demo: true, text: `${r.text} (This is the demo: it asked the pretend printer, not that address.)` } : r };
    } finally { checking = false; }
  },
  async use(address) {
    if (config.demo) return { status: 409, error: "The demo always uses its pretend printer. Nothing was saved." };
    if (["starting", "printing", "paused"].includes(model.s.phase)) return { status: 409, error: "A print is running. Change the printer after it ends." };
    const c = await setup.check(address);
    if (c.error) return c;
    if (!c.result.ok) return { status: 409, error: c.result.text };
    ip = String(address).trim();
    store.set("printer", { ip, model: c.result.model, at: Date.now(), from: "setup page" });
    store.event("setup", `Printer set up: ${c.result.model}`);
    model.s.setup = { configured: true, address: ip, model: c.result.model };
    link.setTarget(ip);
    model.changed();
    return { status: 200, result: c.result };
  },
};

const ctx = { model, link, camera, store, lib, requests, push, config, log, endPhoto, timelapse, setup };
const server = createServer(ctx);
server.listen(config.port, config.listen, () => {
  log(`Holdfast is listening on http://${config.listen}:${config.port}`);
  // Shown only here (this terminal, or the service log): it proves the person choosing the PIN can see this computer.
  if (ctx.ownerSetupCode?.()) log(`First time? In the app, choose your owner PIN with this setup code: ${ctx.ownerSetupCode()}`);
});
// Demo: the demo part is made once (it takes a few seconds) and kept, before connecting.
if (demoLoop && !lib.get("demo-part.pp1")) lib.add("demo-part.pp1", demoLoop.demoPp1());
// Still disconnected from before a restart? Stay that way until a person reconnects (or the timer runs out).
const rel = store.get("release");
if (rel && (rel.until == null || rel.until > Date.now())) link.release = { until: rel.until ?? Infinity };
await link.start();

// Demo: keep the fake printer busy, so the app always has something to show.
if (demoLoop) {
  const tick = async () => {
    const free = !demoLoop.fake.printer.job && demoLoop.fake.printer.state === "free";
    if (free && link.online) {
      // After a finish, answer "held" by itself after a while (only in demo mode), then start the next print.
      if (model.s.phase === "unchecked" && Date.now() - (model.s.lastPrint?.at || 0) > 90000 / demoLoop.speed) model.verdict("held");
      if (!["unchecked", "starting", "printing", "paused"].includes(model.s.phase) && !model.s.vatLock.on) {
        if (Date.now() - (model.s.lastPrint?.at || 0) > 20000 / demoLoop.speed) demoLoop.fake.runPrint({ ...demoLoop.fake.printer.autoStart, filename: "demo-part.pp1" });
      } else if (model.s.vatLock.on && model.s.phase !== "unchecked") model.vatChecked();
    }
  };
  setInterval(() => tick().catch(() => {}), 3000);
}

const shutdown = async (sig) => {
  log(`stopping (${sig})`);
  camera.shutdown({ force: true });
  await link.stop();
  server.close();
  await fake?.close();
  store.close();
  process.exit(0);
};
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

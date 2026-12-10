// First-run setup, end to end against the fake printer: the bridge starts with no printer, refuses addresses
// that can't be a home printer, spots LAN mode being off, then connects and remembers the printer.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startFakePrinter } from "../../fake-printer/src/index.mjs";
import { addressProblem } from "../src/setup.mjs";

const MAIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/main.mjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });

const fake = await startFakePrinter({ camera: false });
const port = await freePort(), base = `http://127.0.0.1:${port}`;
const data = fs.mkdtempSync(path.join(os.tmpdir(), "holdfast-setup-"));
let logs = "", bridge = null;
function startBridge() {
  bridge = spawn(process.execPath, [MAIN, "--port", String(port), "--data", data], {
    env: { ...process.env, HOLDFAST_PRINTER: "", HOLDFAST_ALLOW_LOOPBACK_PRINTER: "1", HOLDFAST_PRINTER_HTTP_PORT: String(fake.ports.http), HOLDFAST_MIN_BACKOFF_MS: "500" } });
  bridge.stdout.on("data", (d) => (logs += d)); bridge.stderr.on("data", (d) => (logs += d));
}
const stopBridge = () => new Promise((r) => { bridge.once("exit", r); bridge.kill("SIGTERM"); });
const get = async (p) => (await fetch(base + p)).json();
// Like the app: a person-only action asks for the owner PIN once (here 2468), then goes ahead with the session cookie.
let cookie = "";
async function asPerson(go) {
  let r = await go();
  if (r.status !== 401) return r;
  const j = await r.clone().json().catch(() => ({}));
  if (j.code !== "owner") return r;
  const s = await fetch(`${base}/api/v1/owner/${j.pinSet ? "unlock" : "pin"}`, { method: "POST", headers: { Origin: base, "Content-Type": "application/json" }, body: JSON.stringify({ pin: "2468", code: (logs.match(/setup code: (\S+)/) || [])[1] }) });
  cookie = (s.headers.get("set-cookie") || "").split(";")[0];
  return go();
}
const post = (p, body) => asPerson(() => fetch(base + p, { method: "POST", headers: { Origin: base, ...(cookie && { Cookie: cookie }), "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) }));
async function until(fn, ms = 10000, what = "condition") { const t0 = Date.now(); for (;;) { let v; try { v = await fn(); } catch {} if (v) return v; if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}\n${logs}`); await sleep(100); } }

startBridge();
test.after(async () => { if (bridge.exitCode == null) await stopBridge(); await fake.close(); fs.rmSync(data, { recursive: true, force: true }); });

test("addresses that can't be a home printer are refused before anything is contacted", () => {
  for (const a of ["192.168.1.50", "10.0.0.7", "172.16.4.2", "172.31.255.1"]) assert.equal(addressProblem(a), null, a);
  for (const a of ["8.8.8.8", "172.32.0.1", "127.0.0.1", "192.168.1.256", "printer.local", "http://192.168.1.5", "", null, "192.168.1"]) assert.ok(addressProblem(a), String(a));
  assert.equal(addressProblem("127.0.0.1", { allowLoopback: true }), null);
});

test("with no printer, the bridge starts and says it needs setting up", async () => {
  const s = await until(async () => { const s = await get("/api/v1/state"); return s.connection.state === "setup" && s; }, 15000, "setup state");
  assert.equal(s.setup.configured, false);
  const bad = await post("/api/v1/setup/check", { address: "8.8.8.8" });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /home-network/);
  assert.equal((await fetch(base + "/api/v1/setup/check", { method: "POST", body: "{}" })).status, 403, "writes need the app's Origin");
});

test("LAN mode off is spotted, and such a printer can't be used", async () => {
  fake.printer.ctrlType = "net";
  const r = await (await post("/api/v1/setup/check", { address: "127.0.0.1" })).json();
  assert.equal(r.ok, false);
  assert.equal(r.reason, "lan-off");
  assert.equal((await post("/api/v1/setup/printer", { address: "127.0.0.1" })).status, 409);
  assert.equal((await get("/api/v1/state")).setup.configured, false);
  fake.printer.ctrlType = "lan";
});

test("any printer but the Photon P1 is refused, even another Anycubic model", async () => {
  fake.printer.modelId = 132;
  const r = await (await post("/api/v1/setup/check", { address: "127.0.0.1" })).json();
  assert.equal(r.ok, false);
  assert.equal(r.reason, "other-model");
  assert.match(r.text, /Photon P1 only/);
  assert.equal((await post("/api/v1/setup/printer", { address: "127.0.0.1" })).status, 409);
  delete fake.printer.modelId;
});

test("a checked printer is used, connected, and remembered after a restart", async () => {
  const r = await (await post("/api/v1/setup/check", { address: "127.0.0.1" })).json();
  assert.equal(r.ok, true);
  assert.equal(r.model, "Anycubic Photon P1");
  assert.equal(fake.clients(), 0, "a check never takes the printer's one connection");
  assert.equal((await post("/api/v1/setup/printer", { address: "127.0.0.1" })).status, 200);
  await until(async () => (await get("/api/v1/health")).connection === "online", 15000, "online after setup");
  assert.equal((await get("/api/v1/state")).setup.configured, true);
  await stopBridge();
  startBridge();
  await until(async () => (await get("/api/v1/health")).connection === "online", 15000, "online after restart");
  assert.equal(fake.printer.published.filter((x) => x.type === "print" && x.action === "start").length, 0, "setup never starts anything");
});

test("Disconnect lets go until a person reconnects, even across a restart", async () => {
  assert.equal((await post("/api/v1/connection/release", {})).status, 200);
  await until(async () => (await get("/api/v1/health")).connection === "released" && fake.clients() === 0, 8000, "released");
  assert.equal((await get("/api/v1/state")).connection.until, null, "no timer: it never comes back by itself");
  await stopBridge();
  startBridge();
  await until(async () => (await get("/api/v1/health")).connection === "released", 15000, "still released after restart");
  await sleep(1500);
  assert.equal(fake.clients(), 0, "a restart doesn't knock another app off");
  assert.equal((await post("/api/v1/connection/return", {})).status, 200);
  await until(async () => (await get("/api/v1/health")).connection === "online", 15000, "online after Reconnect");
});

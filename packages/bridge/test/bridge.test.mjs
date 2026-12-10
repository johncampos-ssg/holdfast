// The bridge end to end, over HTTP, against the fake printer: live state, the cross-site guard, the file library,
// and the start approval that only a person can give. No real printer is ever contacted.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startFakePrinter, safePp1, weakPp1 } from "../../fake-printer/src/index.mjs";

const MAIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/main.mjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });

const fake = await startFakePrinter({ camera: false });
fake.printer.autoStart = { total: 8, layerMs: 250, timeScale: 1 };
const port = await freePort(), base = `http://127.0.0.1:${port}`;
const data = fs.mkdtempSync(path.join(os.tmpdir(), "holdfast-bridge-"));
let logs = "";
const bridge = spawn(process.execPath, [MAIN, "--printer", "127.0.0.1", "--port", String(port), "--data", data], {
  env: { ...process.env, HOLDFAST_PRINTER_HTTP_PORT: String(fake.ports.http), HOLDFAST_START_WATCH_MS: "8000", HOLDFAST_KICK_WAIT_MS: "1500", HOLDFAST_MIN_BACKOFF_MS: "500" } });
bridge.stdout.on("data", (d) => (logs += d)); bridge.stderr.on("data", (d) => (logs += d));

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
const post = (p, body, { origin = base, raw } = {}) => asPerson(() => fetch(base + p, { method: "POST", headers: { ...(origin && { Origin: origin }), ...(cookie && { Cookie: cookie }), "Content-Type": raw ? "application/octet-stream" : "application/json" }, body: raw ?? JSON.stringify(body ?? {}) }));
async function until(fn, ms = 10000, what = "condition") { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}\n${logs}`); await sleep(100); } }
const starts = () => fake.printer.published.filter((x) => x.type === "print" && x.action === "start");
const TICKS = [true, true, true, true];

test.after(async () => { bridge.kill("SIGTERM"); await sleep(300); await fake.close(); fs.rmSync(data, { recursive: true, force: true }); });

test("comes online and reports the printer", async () => {
  await until(async () => { try { return (await get("/api/v1/health")).connection === "online"; } catch { return false; } }, 15000, "online");
  const s = await until(async () => { const s = await get("/api/v1/state"); return s.printer.status && s.options.length && s.temps.resin != null && s; }, 8000, "first readings");
  assert.equal(s.phase, "idle");
  assert.equal(s.printer.status, "free");
});

test("writes without the app's own Origin are refused", async () => {
  assert.equal((await post("/api/v1/light", { on: true }, { origin: null })).status, 403);
  assert.equal((await post("/api/v1/light", { on: true }, { origin: "http://evil.example" })).status, 403);
  assert.equal(fake.printer.published.filter((x) => x.action === "control").length, 0);
});

test("the library checks files: whole, safe bottom, and a 3D model", async () => {
  const ok = await (await post("/api/v1/files?name=part.pp1", null, { raw: safePp1() })).json();
  assert.equal(ok.bottomOk, true);
  const weak = await (await post("/api/v1/files?name=weak.pp1", null, { raw: weakPp1() })).json();
  assert.equal(weak.bottomOk, false);
  const cut = await post("/api/v1/files?name=cut.pp1", null, { raw: safePp1().subarray(0, 200000) });
  assert.equal(cut.status, 400);
  assert.equal((await post("/api/v1/files?name=../evil.pp1", null, { raw: safePp1() })).status, 400);
});

test("a start needs every checklist line ticked, then sends ONE start", async () => {
  const r = await (await post("/api/v1/requests", { file: "part.pp1" })).json();
  assert.equal(r.status, "pending");
  const half = await post(`/api/v1/requests/${r.id}/approve`, { ticked: [true, true, false, true] });
  assert.equal(half.status, 409);
  assert.equal(starts().length, 0, "nothing may start on a half-ticked checklist");
  const ok = await post(`/api/v1/requests/${r.id}/approve`, { ticked: TICKS });
  assert.equal(ok.status, 200);
  await until(() => starts().length === 1, 10000, "the start message");
  assert.ok(fake.printer.files.has("part.pp1"), "the file was sent to the printer first");
  const d = starts()[0].data;
  assert.equal(d.task_settings.dynamicRelease, 0); assert.equal(d.task_settings.platformOffsetComp, 0);
  assert.equal((await post(`/api/v1/requests/${r.id}/approve`, { ticked: TICKS })).status, 409, "an approval works once");
});

test("pause is always allowed while printing", async () => {
  await until(async () => (await get("/api/v1/state")).phase === "printing", 8000, "printing");
  assert.equal((await post("/api/v1/print/pause", {})).status, 200);
  assert.ok(fake.printer.published.some((x) => x.action === "pause"));
  assert.equal((await post("/api/v1/print/resume", {})).status, 400, "resume needs an explicit confirm");
  assert.equal((await post("/api/v1/print/resume", { confirm: "resume" })).status, 200);
});

test("finished is never success: the vat lock blocks the next start until a person answers", async () => {
  const s = await until(async () => { const s = await get("/api/v1/state"); return s.phase === "unchecked" && s; }, 15000, "finished, not checked");
  assert.equal(s.vatLock.on, true);
  const r = await (await post("/api/v1/requests", { file: "part.pp1" })).json();
  const res = await post(`/api/v1/requests/${r.id}/approve`, { ticked: TICKS });
  assert.equal(res.status, 409);
  assert.match((await res.json()).error, /Vat lock/);
  assert.equal(starts().length, 1);
  await post("/api/v1/verdict", { verdict: "held" });
  assert.equal((await get("/api/v1/state")).vatLock.on, false);
});

test("a weak-bottom file needs its name typed to start", async () => {
  const r = await (await post("/api/v1/requests", { file: "weak.pp1" })).json();
  assert.equal(r.detail.needsTypedName, true);
  assert.equal((await post(`/api/v1/requests/${r.id}/approve`, { ticked: TICKS })).status, 409);
  assert.equal((await post(`/api/v1/requests/${r.id}/approve`, { ticked: TICKS, typedName: "weak.pp" })).status, 409);
  assert.equal(starts().length, 1);
});

test("kicked off by another app, it waits and comes back by itself", async () => {
  fake.kick();
  await until(async () => (await get("/api/v1/state")).connection.state === "kicked", 5000, "kicked");
  await until(async () => (await get("/api/v1/state")).connection.state === "online", 10000, "back online");
});

test("no private values in the bridge's log", () => {
  assert.ok(!/fake-password|FAKE-SERIAL-0000|FAKEDEVICE/.test(logs), logs);
});

test("a print that ended while the bridge was away is 'not checked', never success", async () => {
  const { Model } = await import("../src/model.mjs");
  const { openStore } = await import("../src/store.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "holdfast-model-"));
  const st = openStore(dir);
  const m1 = new Model(st);
  m1.onMessage({ type: "print", action: "update", state: "printing", data: { filename: "x.pp1", curr_layer: 40, total_layers: 100 } });
  assert.equal(m1.s.phase, "printing");
  const m2 = new Model(st);                     // the bridge restarts
  assert.equal(m2.s.phase, "printing");
  m2.onMessage({ type: "status", action: "workReport", state: "free" });
  assert.equal(m2.s.phase, "unchecked");
  assert.equal(m2.s.vatLock.on, true);
  st.close(); fs.rmSync(dir, { recursive: true, force: true });
});

// The public-release review's findings, each pinned by a test so it can't come back.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import zlib from "node:zlib";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isPrivateCaller, hostOf } from "../src/server.mjs";
import { addressProblem } from "../src/setup.mjs";
import { openStore } from "../src/store.mjs";
import { Model } from "../src/model.mjs";
import { badArgs, TOOLS } from "../src/mcp.mjs";
import { readEntry, makeZip, bottomCheck, buildModel } from "../../protocol/src/index.mjs";

const MAIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/main.mjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });

// ---- pure checks ----
test("only literal private addresses count as private; names never do", () => {
  for (const a of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.5", "100.64.0.1", "::1", "fd00::1", "fe80::1", "::ffff:192.168.1.2"]) assert.equal(isPrivateCaller(a), true, a);
  for (const a of ["127.attacker.example", "127.0.0.1.nip.io", "10.999.0.1", "010.0.0.1", "fcfe.example", "8.8.8.8", "", null]) assert.equal(isPrivateCaller(a), false, String(a));
  assert.equal(hostOf("[::1]:7100"), "::1");
  assert.equal(hostOf("evil host"), null);
});

test("setup refuses octal-looking addresses that a URL parser would send to the internet", () => {
  assert.ok(addressProblem("010.010.010.010"));
  assert.ok(addressProblem("192.168.01.5"));
  assert.equal(addressProblem("192.168.1.50"), null);
});

test("a crafted .pp1 can't inflate into gigabytes or ask for a giant grid", () => {
  // 64 MB of zeros deflates to about 64 KB: over the cap, refused before it is built.
  const big = zlib.deflateRawSync(Buffer.alloc(65 * 1024 * 1024));
  const zip = makeZip({ "x.bin": Buffer.alloc(1) });
  // Rewrite the single entry as a deflated one with the big payload.
  const name = Buffer.from("x.bin");
  const loc = Buffer.alloc(30); loc.writeUInt32LE(0x04034b50, 0); loc.writeUInt16LE(8, 8); loc.writeUInt32LE(big.length, 18); loc.writeUInt32LE(1, 22); loc.writeUInt16LE(name.length, 26);
  const cen = Buffer.alloc(46); cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(8, 10); cen.writeUInt32LE(big.length, 20); cen.writeUInt32LE(1, 24); cen.writeUInt16LE(name.length, 28);
  const body = Buffer.concat([loc, name, big]), cd = Buffer.concat([cen, name]);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(body.length, 16);
  const bomb = Buffer.concat([body, cd, end]);
  assert.throws(() => readEntry(bomb, "x.bin"), /too large|damaged/);
  assert.ok(zip.length > 0);
  const huge = makeZip({ "anycubic_photon_resins.pwsp": JSON.stringify({ machine_type: { res_x: 9e9, res_y: 9e9, xy_pixel: 0.0001 } }), "layers_controller.conf": JSON.stringify({ paras: [{}] }) });
  assert.equal(buildModel(huge), null);
  // Each slice small enough, but 220 of them together far too big: refused before allocating.
  const paras = Array.from({ length: 220 }, () => ({ exposure_time: 2 }));
  const wide = makeZip({ "anycubic_photon_resins.pwsp": JSON.stringify({ machine_type: { res_x: 2000, res_y: 2000, xy_pixel: 10000 } }), "layers_controller.conf": JSON.stringify({ paras }) });
  const before = process.memoryUsage().rss;
  assert.equal(buildModel(wide), null);
  assert.ok(process.memoryUsage().rss - before < 100e6, "no big allocation");
});

test("a file whose bottom lift speed can't be read is not called safe", () => {
  const paras = Array.from({ length: 10 }, (_, i) => ({ exposure_time: i < 6 ? 30 : 2.5 }));
  assert.match(bottomCheck(makeZip({ "layers_controller.conf": JSON.stringify({ paras }) })).join(" "), /lift speed/);
});

test("tool arguments are checked against the schema", () => {
  const schema = (n) => TOOLS.find((t) => t.name === n).inputSchema;
  assert.ok(badArgs(schema("list_prints"), { limit: -1 }));
  assert.ok(badArgs(schema("list_files"), { where: "bogus" }));
  assert.ok(badArgs(schema("set_light"), { on: "yes" }));
  assert.ok(badArgs(schema("set_light"), {}));
  assert.ok(badArgs(schema("get_status"), { extra: 1 }));
  assert.equal(badArgs(schema("list_prints"), { limit: 5 }), null);
});

test("print records: no duplicate 'finished', no verdict mid-print, no skipping 'Did it stick?'", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "holdfast-model-"));
  const store = openStore(dir), m = new Model(store);
  const rep = (state, extra = {}) => m.onMessage({ type: "print", action: "update", state, data: { filename: "a.pp1", curr_layer: 5, total_layers: 5, ...extra } });
  rep("printing");
  assert.throws(() => m.verdict("held"), /running/);
  rep("finished");
  assert.equal(m.s.phase, "unchecked");
  assert.throws(() => m.vatChecked(), /Did it stick/);
  const before = store.prints().length;
  rep("finished"); rep("finished");   // the printer repeats the last job on every query
  assert.equal(store.prints().length, before, "no new print rows");
  assert.equal(m.s.phase, "unchecked");
  store.saveRequest({ id: "r1", kind: "start", file: "a.pp1", createdAt: 1234, status: "pending", detail: {} });
  assert.equal(store.request("r1").createdAt, 1234, "requests keep their time after a restart, so they still expire");
  store.close(); fs.rmSync(dir, { recursive: true, force: true });
});

// ---- the running bridge ----
const port = await freePort(), base = `http://127.0.0.1:${port}`;
const data = fs.mkdtempSync(path.join(os.tmpdir(), "holdfast-sec-"));
const bridge = spawn(process.execPath, [MAIN, "--port", String(port), "--data", data], { env: { ...process.env, HOLDFAST_PRINTER: "" } });
let logs = ""; bridge.stdout.on("data", (d) => (logs += d)); bridge.stderr.on("data", (d) => (logs += d));
test.after(async () => { bridge.kill("SIGTERM"); await sleep(300); fs.rmSync(data, { recursive: true, force: true }); });
const req = (p, { method = "GET", headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const r = http.request({ host: "127.0.0.1", port, path: p, method, headers }, (res) => { let b = ""; res.on("data", (d) => (b += d)); res.on("end", () => resolve({ status: res.statusCode, body: b, headers: res.headers })); });
  r.on("error", reject); r.end(body);
});
const ready = async () => { for (let i = 0; i < 100; i++) { try { if ((await req("/api/v1/health")).status === 200) return; } catch {} await sleep(100); } throw new Error(logs); };

test("DNS rebinding: a website's own name pointed at the bridge is refused", async () => {
  await ready();
  assert.equal((await req("/api/v1/state", { headers: { Host: `127.attacker.example:${port}` } })).status, 421);
  assert.equal((await req("/api/v1/state", { headers: { Host: `127.0.0.1:${port}` } })).status, 200);
});

test("a faked Origin isn't a person: person-only actions need the owner PIN session", async () => {
  const forged = { Origin: base, Host: `127.0.0.1:${port}`, "Content-Type": "application/json" };
  const r = await req("/api/v1/verdict", { method: "POST", headers: forged, body: JSON.stringify({ verdict: "held" }) });
  assert.equal(r.status, 401);
  assert.equal(JSON.parse(r.body).code, "owner");
  assert.equal((await req("/api/v1/agents", { method: "POST", headers: forged, body: "{}" })).status, 401, "no keys without the owner");
  // Set the PIN once, then a bearer header on a person route is refused even with the cookie.
  // Choosing the first PIN needs the setup code shown only in the bridge's own log: a program on the network can't.
  assert.equal((await req("/api/v1/owner/pin", { method: "POST", headers: forged, body: JSON.stringify({ pin: "9999" }) })).status, 400);
  const code = logs.match(/setup code: (\S+)/)[1];
  const set = await req("/api/v1/owner/pin", { method: "POST", headers: forged, body: JSON.stringify({ pin: "1357", code }) });
  const cookie = set.headers["set-cookie"][0].split(";")[0];
  assert.match(set.headers["set-cookie"][0], /HttpOnly; SameSite=Strict/);
  assert.equal((await req("/api/v1/owner/pin", { method: "POST", headers: forged, body: JSON.stringify({ pin: "2468", code }) })).status, 400, "the PIN can't be replaced by whoever asks next");
  assert.equal((await req("/api/v1/agents", { method: "POST", headers: { ...forged, Cookie: cookie, Authorization: "Bearer hf_xxxxxxxxxxxxxxxxxxxxxxxx" }, body: "{}" })).status, 403);
  assert.equal((await req("/api/v1/agents", { method: "POST", headers: { ...forged, Cookie: cookie }, body: "{}" })).status, 200);
});

test("PIN guessing slows down after five wrong tries", async () => {
  const h = { Origin: base, "Content-Type": "application/json" };
  for (let i = 0; i < 5; i++) await req("/api/v1/owner/unlock", { method: "POST", headers: h, body: JSON.stringify({ pin: "0000" }) });
  const r = await req("/api/v1/owner/unlock", { method: "POST", headers: h, body: JSON.stringify({ pin: "1357" }) });
  assert.match(JSON.parse(r.body).error, /Wait/, "even the right PIN waits during the lockout");
});

test("no path tricks: encoded slashes and bad encodings get nothing", async () => {
  assert.equal((await req("/api/v1/files/..%2F..%2F..%2Fetc%2Fpasswd/preview.png")).status, 404);
  assert.equal((await req("/api/v1/files/%ZZ/model.bin")).status, 400);
  assert.equal((await req("/%ZZ")).status, 400);
});

test("other websites can't raise pairing prompts, and push only goes to browser push services", async () => {
  assert.equal((await req("/api/v1/pair", { method: "POST", headers: { Origin: "http://evil.example", "Content-Type": "text/plain" }, body: "{}" })).status, 403);
  const sub = { endpoint: "https://192.168.1.50/push", keys: { p256dh: "x", auth: "y" } };
  assert.equal((await req("/api/v1/push/subscribe", { method: "POST", headers: { Origin: base, "Content-Type": "application/json" }, body: JSON.stringify({ subscription: sub }) })).status, 400);
});

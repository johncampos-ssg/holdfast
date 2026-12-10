// The Claude Code plugin's connector, end to end: it starts unconnected, pairs by code (the owner allows it in the
// app), then forwards tools to the bridge and sends files from Claude's own computer. Against the fake printer.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import readline from "node:readline";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startFakePrinter, safePp1 } from "../../fake-printer/src/index.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MAIN = path.resolve(HERE, "../src/main.mjs"), SHIM = path.resolve(HERE, "../../../plugin/server/holdfast-mcp.mjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });

const fake = await startFakePrinter({ camera: false });
const port = await freePort(), base = `http://127.0.0.1:${port}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "holdfast-plugin-"));
const conf = path.join(dir, "claude", "claude.json"), part = path.join(dir, "from-claude.pp1");
fs.writeFileSync(part, safePp1());
let logs = "";
const bridge = spawn(process.execPath, [MAIN, "--printer", "127.0.0.1", "--port", String(port), "--data", path.join(dir, "bridge")], {
  env: { ...process.env, HOLDFAST_PRINTER_HTTP_PORT: String(fake.ports.http), HOLDFAST_MIN_BACKOFF_MS: "500" } });
bridge.stdout.on("data", (d) => (logs += d)); bridge.stderr.on("data", (d) => (logs += d));

// The connector, talking JSON lines on stdio like Claude Code does.
const shim = spawn(process.execPath, [SHIM], { env: { ...process.env, HOLDFAST_CLAUDE_CONFIG: conf, HOLDFAST_URL: "", HOLDFAST_KEY: "" } });
const waiting = new Map(), notes = [];
readline.createInterface({ input: shim.stdout }).on("line", (l) => { const m = JSON.parse(l); if (m.id != null && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); } else notes.push(m); });
let n = 0;
const ask = (method, params) => new Promise((r) => { const id = ++n; waiting.set(id, r); shim.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`); });
const call = async (name, args = {}) => (await ask("tools/call", { name, arguments: args })).result;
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
const app = (p, b) => asPerson(() => fetch(base + p, { method: "POST", headers: { Origin: base, ...(cookie && { Cookie: cookie }), "Content-Type": "application/json" }, body: JSON.stringify(b ?? {}) }));
async function until(fn, ms = 10000, what = "condition") { const t0 = Date.now(); for (;;) { let v; try { v = await fn(); } catch {} if (v) return v; if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}\n${logs}`); await sleep(100); } }

test.after(async () => { shim.kill(); bridge.kill("SIGTERM"); await sleep(300); await fake.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test("before connecting, Claude has only connect_holdfast and a plain way forward", async () => {
  await until(async () => (await get("/api/v1/health")).connection === "online", 15000, "online");
  const init = (await ask("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } })).result;
  assert.equal(init.serverInfo.name, "holdfast");
  assert.match(init.instructions, /connect_holdfast/);
  assert.deepEqual((await ask("tools/list")).result.tools.map((t) => t.name), ["connect_holdfast"]);
  const r = await call("get_status");
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /isn't connected/);
});

test("pairing: Claude shows a code, the owner allows the same code in the app, no key is ever typed", async () => {
  assert.equal((await call("connect_holdfast", { address: "example.invalid:1" })).isError, true, "a wrong address is explained");
  const first = await call("connect_holdfast", { address: `127.0.0.1:${port}` });
  const code = first.content[0].text.match(/code ([A-Z0-9]{3}-[A-Z0-9]{3})/)[1];
  const shown = (await get("/api/v1/state")).pairing;
  assert.equal(shown.length, 1);
  assert.equal(shown[0].code, code, "the app shows the same code Claude shows");
  assert.equal((await fetch(`${base}/api/v1/pair/${shown[0].id}/allow`, { method: "POST" })).status, 403, "only the app can allow");
  assert.equal((await fetch(`${base}/api/v1/pair/${shown[0].id}`, { headers: { "X-Holdfast-Poll": "guess" } })).status, 200);
  assert.equal((await (await fetch(`${base}/api/v1/pair/${shown[0].id}`, { headers: { "X-Holdfast-Poll": "guess" } })).json()).key, undefined, "a guesser gets no key");
  const finishing = call("connect_holdfast");
  await sleep(500);
  assert.equal((await app(`/api/v1/pair/${shown[0].id}/allow`)).status, 200);
  const done = await finishing;
  assert.match(done.content[0].text, /Connected to Holdfast/);
  assert.ok(notes.some((m) => m.method === "notifications/tools/list_changed"));
  assert.equal((fs.statSync(conf).mode & 0o777).toString(8), "600", "the saved key is private to this user");
  assert.equal((await get("/api/v1/state")).pairing.length, 0);
  assert.equal((await get("/api/v1/agents")).length, 1);
});

test("connected: the tools and shortcuts come through, and a file goes from Claude's computer", async () => {
  const tools = (await ask("tools/list")).result.tools.map((t) => t.name);
  assert.equal(tools.length, 14);
  assert.ok((await ask("prompts/list")).result.prompts.some((p) => p.name === "check-print"));
  assert.match((await ask("prompts/get", { name: "print-finished" })).result.messages[0].content.text, /Did it stick/);
  assert.match((await call("get_status")).content[0].text, /Idle/);
  const checked = await call("check_file", { path: part });
  assert.match(checked.content[0].text, /Bottom layers look safe/);
  assert.equal((await get("/api/v1/files")).length, 0, "checking keeps nothing");
  const added = await call("add_file", { path: part });
  assert.match(added.content[0].text, /Added from-claude\.pp1/);
  assert.equal((await get("/api/v1/files"))[0].name, "from-claude.pp1");
});

test("a key removed in the app: Claude says so and knows how to reconnect", async () => {
  const [a] = await get("/api/v1/agents");
  assert.equal((await app(`/api/v1/agents/${a.id}/remove`)).status, 200);
  const r = await call("get_status");
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /connect_holdfast to connect again/);
  assert.equal(JSON.parse(fs.readFileSync(conf, "utf8")).key, null, "the dead key is forgotten");
});

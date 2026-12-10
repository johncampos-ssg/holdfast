// Claude's door (MCP at /mcp), end to end against the fake printer, while the app's own API keeps working.
// The agent can look, pause and ask; it can never approve a start.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startFakePrinter, safePp1 } from "../../fake-printer/src/index.mjs";

const MAIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/main.mjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });

const fake = await startFakePrinter({ camera: false });
const port = await freePort(), base = `http://127.0.0.1:${port}`;
const data = fs.mkdtempSync(path.join(os.tmpdir(), "holdfast-mcp-"));
const part = path.join(data, "agent-part.pp1"); fs.writeFileSync(part, safePp1());
let logs = "";
const bridge = spawn(process.execPath, [MAIN, "--printer", "127.0.0.1", "--port", String(port), "--data", path.join(data, "bridge")], {
  env: { ...process.env, HOLDFAST_PRINTER_HTTP_PORT: String(fake.ports.http), HOLDFAST_MIN_BACKOFF_MS: "500", HOLDFAST_IMPORT_DIR: data } });
bridge.stdout.on("data", (d) => (logs += d)); bridge.stderr.on("data", (d) => (logs += d));
test.after(async () => { bridge.kill("SIGTERM"); await sleep(300); await fake.close(); fs.rmSync(data, { recursive: true, force: true }); });

const get = async (p) => (await fetch(base + p)).json();
const app = (p, b) => fetch(base + p, { method: "POST", headers: { Origin: base, "Content-Type": "application/json" }, body: JSON.stringify(b ?? {}) });
async function until(fn, ms = 10000, what = "condition") { const t0 = Date.now(); for (;;) { let v; try { v = await fn(); } catch {} if (v) return v; if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}\n${logs}`); await sleep(100); } }
let sid = null, n = 0;
const rpc = async (method, params, { origin, session = sid } = {}) => {
  const r = await fetch(`${base}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(session && { "Mcp-Session-Id": session }), ...(origin && { Origin: origin }) }, body: JSON.stringify({ jsonrpc: "2.0", id: ++n, method, params }) });
  return { status: r.status, body: await r.json().catch(() => null), sid: r.headers.get("mcp-session-id") };
};
const call = async (name, args = {}) => (await rpc("tools/call", { name, arguments: args })).body.result;

test("an agent connects with just the address, and the app shows it by name", async () => {
  await until(async () => (await get("/api/v1/health")).connection === "online", 15000, "online");
  const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-code", version: "2.1" } });
  sid = init.sid;
  assert.ok(sid, "a session id comes back");
  const agents = (await get("/api/v1/state")).agents;
  assert.equal(agents[0].name, "claude-code");
  assert.ok(Date.now() - agents[0].lastSeen < 5000, "seen just now");
  assert.equal((await rpc("tools/list", {}, { session: "not-a-session" })).status, 404, "an unknown session is told to connect again");
});

test("initialize, and the tool list has no way to approve, delete or move anything", async () => {
  const init = (await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } })).body.result;
  assert.equal(init.protocolVersion, "2025-06-18");
  assert.equal(init.serverInfo.name, "holdfast");
  assert.match(init.instructions, /end photo/);
  assert.equal((await rpc("notifications/initialized")).status, 200);   // has an id here, so it gets an answer
  const tools = (await rpc("tools/list")).body.result.tools.map((t) => t.name);
  assert.equal(tools.length, 11);
  assert.ok(!tools.includes("request_start"), "agents send files; a person picks what to print");
  for (const bad of tools) assert.doesNotMatch(bad, /approve|delete|verdict|firmware|move|home|exposure/);
});

test("Claude and the app use the printer at the same time", async () => {
  const st = await call("get_status");
  assert.match(st.content[0].text, /Idle/);
  assert.equal(st.structuredContent.connection, "online");
  assert.equal((await get("/api/v1/state")).connection.state, "online", "the app still sees the live state");
  await call("set_light", { on: true });
  assert.ok(fake.printer.published.some((x) => x.type === "light" && x.action === "control"));
  assert.equal((await get("/api/v1/health")).connection, "online", "no second connection, nobody kicked");
});

test("an agent sends a file: checked, put on the printer, and only a person can start it", async () => {
  assert.equal((await call("check_file", { path: "/etc/passwd.pp1" })).isError, true, "nothing outside the import folder");
  assert.match((await call("list_prints", { limit: -1 })).content[0].text, /whole number/, "arguments are checked against the schema");
  const added = await call("add_file", { path: part });
  assert.equal(added.isError, undefined, JSON.stringify(added));
  assert.match(added.content[0].text, /Bottom layers look safe/);
  assert.match(added.content[0].text, /going onto the printer now/);
  assert.doesNotMatch(added.content[0].text, /https?:/, "no link to pass on");
  await until(() => fake.printer.files.has("agent-part.pp1"), 15000, "the file on the printer");
  const f = await until(async () => (await get("/api/v1/files")).find((x) => x.name === "agent-part.pp1" && x.onPrinter && !x.sending), 10000, "marked on the printer");
  assert.equal(f.sendFailed, null);
  assert.match((await call("add_file", { path: part })).content[0].text, /already on the printer/, "never sent twice");
  // Starting comes only from the app's own page, never from an agent's connection.
  const r = await fetch(`${base}/api/v1/requests`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ file: "agent-part.pp1" }) });
  const approve = await fetch(`${base}/api/v1/requests/${(await r.json()).id}/approve`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ticked: [true, true, true, true] }) });
  assert.equal(approve.status, 403);
  assert.equal(fake.printer.published.filter((x) => x.type === "print" && x.action === "start").length, 0, "nothing started");
  assert.equal((await call("pause_print")).isError, true, "nothing to pause while idle");
});

test("several agents at once: Claude and ChatGPT both connected, neither knocks the other off", async () => {
  const claude = (await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-code", version: "2.1" } })).sid;
  const chatgpt = (await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "chatgpt", version: "1" } })).sid;
  const second = (await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-code", version: "2.1" } })).sid;   // Claude Code on another computer
  assert.ok(claude && chatgpt && second && new Set([claude, chatgpt, second]).size === 3);
  // Interleaved calls from all three, all answered, and the printer still has exactly one connection (Holdfast's).
  const answers = await Promise.all([claude, chatgpt, second, chatgpt, claude].map((session) => rpc("tools/call", { name: "get_status", arguments: {} }, { session })));
  for (const a of answers) { assert.equal(a.status, 200); assert.match(a.body.result.content[0].text, /Idle/); }
  assert.equal(fake.clients(), 1, "one printer connection, shared");
  const agents = (await get("/api/v1/state")).agents;
  assert.ok(agents.find((a) => a.name === "chatgpt")?.sessions >= 1);
  assert.ok(agents.find((a) => a.name === "claude-code")?.sessions >= 2, "two computers running Claude Code count as two connections");
});

test("maintenance: a person marks a job done; agents and other websites can't", async () => {
  const done = await app("/api/v1/maintenance", { task: "rails" });
  assert.equal(done.status, 200);
  assert.ok(Date.now() - (await done.json()).rails < 5000);
  assert.ok((await get("/api/v1/state")).maintenance.rails, "the app sees the date");
  assert.equal((await app("/api/v1/maintenance", { task: "firmware" })).status, 400, "only the known jobs");
  const agent = await fetch(`${base}/api/v1/maintenance`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ task: "screw" }) });
  assert.equal(agent.status, 403, "not from an agent's connection");
  const other = await fetch(`${base}/api/v1/maintenance`, { method: "POST", headers: { "Content-Type": "application/json", Origin: "http://evil.example" }, body: JSON.stringify({ task: "screw" }) });
  assert.equal(other.status, 403, "not from another website");
});

test("other websites are refused, and the app can forget an agent", async () => {
  assert.equal((await rpc("tools/list", {}, { origin: "http://evil.example" })).status, 403);
  assert.equal((await app("/api/v1/agents/forget", { name: "claude-code" })).status, 200);
  assert.equal((await get("/api/v1/state")).agents.some((a) => a.name === "claude-code"), false);
});

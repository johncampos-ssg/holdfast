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
let token, keyId, n = 0;
const rpc = async (method, params, { auth = token, origin } = {}) => {
  const r = await fetch(`${base}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(auth && { Authorization: `Bearer ${auth}` }), ...(origin && { Origin: origin }) }, body: JSON.stringify({ jsonrpc: "2.0", id: ++n, method, params }) });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const call = async (name, args = {}) => (await rpc("tools/call", { name, arguments: args })).body.result;

test("a person makes a key in the app; without it, no tool runs", async () => {
  await until(async () => (await get("/api/v1/health")).connection === "online", 15000, "online");
  assert.equal((await rpc("tools/list", {}, { auth: null })).body.result.tools.length, 13, "listing needs no key");
  const noKey = (await rpc("tools/call", { name: "set_light", arguments: { on: true } }, { auth: null })).body.result;
  assert.equal(noKey.isError, true);
  assert.equal(fake.printer.published.filter((x) => x.type === "light" && x.action === "control").length, 0, "nothing reached the printer");
  assert.equal((await rpc("tools/list", {}, { auth: "hf_not-a-real-key-at-all-000000" })).status, 401, "a wrong key is told to reconnect");
  assert.equal((await fetch(`${base}/api/v1/agents`, { method: "POST", body: "{}" })).status, 403, "only the app can make keys");
  const made = await (await app("/api/v1/agents", { label: "Claude test" })).json();
  token = made.token; keyId = made.agent.id;
  assert.match(token, /^hf_/);
  assert.equal(JSON.stringify(await get("/api/v1/agents")).includes(token), false, "the key is shown once, never listed");
});

test("initialize, and the tool list has no way to approve, delete or move anything", async () => {
  const init = (await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } })).body.result;
  assert.equal(init.protocolVersion, "2025-06-18");
  assert.equal(init.serverInfo.name, "holdfast");
  assert.match(init.instructions, /never success/);
  assert.equal((await rpc("notifications/initialized")).status, 200);   // has an id here, so it gets an answer
  const tools = (await rpc("tools/list")).body.result.tools.map((t) => t.name);
  assert.equal(tools.length, 13);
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

test("an agent can add a file and ask, but only a person can start", async () => {
  assert.equal((await call("check_file", { path: "/etc/passwd.pp1" })).isError, true, "nothing outside the import folder");
  assert.match((await call("list_prints", { limit: -1 })).content[0].text, /whole number/, "arguments are checked against the schema");
  const added = await call("add_file", { path: part });
  assert.equal(added.isError, undefined, JSON.stringify(added));
  assert.match(added.content[0].text, /Bottom layers look safe/);
  const asked = await call("request_start", { file: "agent-part.pp1" });
  const id = asked.structuredContent.request_id;
  assert.match(asked.structuredContent.approveAt, /\?request=/);
  assert.equal((await get("/api/v1/state")).requests[0].by, "agent", "the app shows Claude's request");
  // The agent's key is refused on approve, with or without a forged checklist.
  const approve = await fetch(`${base}/api/v1/requests/${id}/approve`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ ticked: [true, true, true, true] }) });
  assert.equal(approve.status, 403);
  assert.equal((await call("get_request", { request_id: id })).structuredContent.status, "pending");
  assert.equal(fake.printer.published.filter((x) => x.type === "print" && x.action === "start").length, 0, "nothing started");
  assert.equal((await call("pause_print")).isError, true, "nothing to pause while idle");
});

test("keys can be removed, and browsers from other sites are refused", async () => {
  assert.equal((await rpc("tools/list", {}, { origin: "http://evil.example" })).status, 403);
  assert.equal((await app(`/api/v1/agents/${keyId}/remove`)).status, 200);
  assert.equal((await rpc("tools/list")).status, 401);
  assert.doesNotMatch(logs, /hf_[A-Za-z0-9_-]{20}/, "keys never reach the log");
});

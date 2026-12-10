#!/usr/bin/env node
// Holdfast for Claude: a small MCP server (stdio) that Claude Code runs on its own computer. It forwards to the
// Holdfast bridge on the home network, so Claude and the Holdfast app share the printer's one connection.
// It adds three things the bridge can't do from where it sits:
//   - connect_holdfast: pairing by code (the owner presses Allow in the app; no key is ever typed or shown),
//   - files from this computer: add_file / check_file read the path here and send the bytes to the bridge,
//   - plain answers when the bridge is off or the key was removed.
// No dependencies. Node 18 or newer.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const CONF = process.env.HOLDFAST_CLAUDE_CONFIG || path.join(os.homedir(), ".config", "holdfast", "claude.json");
const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
let conf = (() => { try { return JSON.parse(fs.readFileSync(CONF, "utf8")); } catch { return {}; } })();
if (process.env.HOLDFAST_URL) conf.url = process.env.HOLDFAST_URL;
if (process.env.HOLDFAST_KEY) conf.key = process.env.HOLDFAST_KEY;
let pending = conf.pending ?? null;   // a pairing in progress: { url, id, poll, code }, kept across restarts

function save() {
  fs.mkdirSync(path.dirname(CONF), { recursive: true, mode: 0o700 });
  fs.writeFileSync(CONF, JSON.stringify({ url: conf.url, key: conf.key, pending }, null, 2), { mode: 0o600 });
}
const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const text = (t, isError = false) => ({ content: [{ type: "text", text: t }], ...(isError && { isError: true }) });

const CONNECT = {
  name: "connect_holdfast",
  title: "Connect to Holdfast",
  description: "Connect Claude to the owner's Holdfast (one time). Call it with the address shown on Holdfast's Connect Claude page (like 192.168.1.50:7100). It returns a code: show the code to the owner and ask them to press Allow in Holdfast. Then call it again with no address to finish.",
  inputSchema: { type: "object", properties: { address: { type: "string", description: "Holdfast's address, like 192.168.1.50:7100" } }, additionalProperties: false },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
};
const OFFLINE_INSTRUCTIONS = "Holdfast isn't connected yet. When the owner asks about their printer, ask for the address on Holdfast's Connect Claude page and call connect_holdfast. Never invent printer status.";

async function bridge(method, params, { key = conf.key, url = conf.url } = {}) {
  const r = await fetch(`${url}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(key && { Authorization: `Bearer ${key}` }) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(method === "tools/call" ? 120000 : 8000) });
  if (r.status === 401) { const e = new Error("unauthorized"); e.code = 401; throw e; }
  const j = await r.json();
  if (j.error) throw new Error(j.error.message);
  return j.result;
}
const unreachable = () => text(`Can't reach Holdfast at ${conf.url}. Check that the computer running Holdfast is on and on the same network (or Tailscale), then try again.`, true);

// "192.168.1.50" -> http://192.168.1.50:7100. An https address (a tailscale serve or Caddy proxy) is kept as given.
function normalize(address) {
  const raw = String(address || "").trim(), https = /^https:\/\//i.test(raw);
  const a = raw.replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
  if (!/^[A-Za-z0-9.-]+(:\d{1,5})?$/.test(a)) throw new Error("Give Holdfast's address like 192.168.1.50:7100.");
  if (https) return `https://${a}`;
  return `http://${/:\d+$/.test(a) ? a : `${a}:7100`}`;
}

async function connect({ address }) {
  if (address) {
    let url;
    try { url = normalize(address); } catch (e) { return text(e.message, true); }
    try {
      const h = await (await fetch(`${url}/api/v1/health`, { signal: AbortSignal.timeout(6000) })).json();
      if (!h || h.ok !== true) throw new Error();
    } catch { return text(`Nothing that looks like Holdfast answered at ${url}. Check the address on Holdfast's Connect Claude page.`, true); }
    const r = await fetch(`${url}/api/v1/pair`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ label: `Claude on ${os.hostname().split(".")[0]}` }) });
    const j = await r.json();
    if (!r.ok) return text(j.error || "Holdfast refused the connection request.", true);
    pending = { url, id: j.id, poll: j.poll, code: j.code }; save();
    return text(`Holdfast is asking the owner. Tell them: open Holdfast (${url}) and press Allow next to code ${j.code}. Make sure the code matches. Then call connect_holdfast again (no address) to finish.`);
  }
  if (pending) {
    const t0 = Date.now();
    while (Date.now() - t0 < 60000) {
      let j;
      try { j = await (await fetch(`${pending.url}/api/v1/pair/${pending.id}`, { headers: { "X-Holdfast-Poll": pending.poll }, signal: AbortSignal.timeout(6000) })).json(); }
      catch { return text(`Lost contact with Holdfast at ${pending.url}. Try again in a moment.`, true); }
      if (j.status === "allowed") {
        conf = { url: pending.url, key: j.key }; pending = null; save();
        send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
        send({ jsonrpc: "2.0", method: "notifications/prompts/list_changed" });
        let status = "";
        try { status = (await bridge("tools/call", { name: "get_status", arguments: {} })).content?.[0]?.text ?? ""; } catch {}
        return text(`Connected to Holdfast. The printer tools are ready.${status ? ` Right now: ${status}` : ""}`);
      }
      if (j.status === "denied") { pending = null; save(); return text("The owner pressed Deny in Holdfast. Nothing was connected.", true); }
      if (j.status === "expired") { pending = null; save(); return text("That code expired. Call connect_holdfast with the address again for a new one.", true); }
      await sleep(1500);
    }
    return text(`Still waiting for the owner to press Allow next to code ${pending.code} in Holdfast. Call connect_holdfast again to keep waiting.`);
  }
  if (conf.url && conf.key) {
    try { await bridge("tools/call", { name: "get_status", arguments: {} }); return text(`Already connected to Holdfast at ${conf.url}. To connect to a different one, call connect_holdfast with its address.`); }
    catch (e) { if (e.code !== 401) return unreachable(); }
  }
  return text("Ask the owner for the address shown on Holdfast's Connect Claude page, then call connect_holdfast with it.");
}

// add_file and check_file: when the path is on this computer, read it here and send the bytes to the bridge.
async function localFile(name, args) {
  const p = args?.path;
  if (typeof p !== "string" || !path.isAbsolute(p)) return text("Give the full path to the .pp1 file on this computer.", true);
  if (!/\.pp1$/i.test(p)) return text("That isn't a .pp1 file.", true);
  let st; try { st = fs.statSync(p); } catch { return text(`There's no file at ${p} on this computer.`, true); }
  if (!st.isFile()) return text(`${p} isn't a file.`, true);
  if (st.size > 600e6) return text("That file is over 600 MB, more than any real print needs. Check it's the right file.", true);
  const buf = fs.readFileSync(p), fileName = args.name || path.basename(p);
  const route = name === "add_file" ? "files" : "files/check";
  const r = await fetch(`${conf.url}/api/v1/${route}?name=${encodeURIComponent(fileName)}`, { method: "POST", headers: { Authorization: `Bearer ${conf.key}`, "Content-Type": "application/octet-stream" }, body: buf, signal: AbortSignal.timeout(300000) });
  if (r.status === 401 || r.status === 403) { const e = new Error("unauthorized"); e.code = 401; throw e; }
  const j = await r.json();
  if (!r.ok) return text(j.error || `Holdfast couldn't take that file (HTTP ${r.status}).`, true);
  const rep = `${j.layers} layers, ${j.heightMm} mm tall, about ${j.estimateMin} min, ${j.resinMl ?? "?"} mL. Bottom: ${j.bottomLayers} × ${j.bottomExposureS} s at ${j.bottomLiftMmS} mm/s. ${j.bottomOk ? "Bottom layers look safe." : `Weak bottom layers: ${(j.bottomWhy || []).join("; ")}.`}`;
  return { content: [{ type: "text", text: name === "add_file" ? `Added ${fileName} to Holdfast and checked it. ${rep} It goes to the printer only after the owner approves a start.` : rep }], structuredContent: j };
}

async function callTool(name, args) {
  if (name === "connect_holdfast") return connect(args || {});
  if (!conf.url || !conf.key) return text("Claude isn't connected to Holdfast yet. Ask the owner for the address on Holdfast's Connect Claude page and call connect_holdfast.", true);
  try {
    if (name === "add_file" || name === "check_file") return await localFile(name, args);   // always from this computer
    return await bridge("tools/call", { name, arguments: args || {} });
  } catch (e) {
    if (e.code === 401) { conf.key = null; save(); return text("Holdfast no longer accepts this Claude (its key was removed in the app). Call connect_holdfast to connect again.", true); }
    return unreachable();
  }
}

async function handle(msg) {
  const reply = (result) => send({ jsonrpc: "2.0", id: msg.id, result });
  const fail = (code, message) => send({ jsonrpc: "2.0", id: msg.id, error: { code, message } });
  if (msg.id === undefined) return;   // notifications
  switch (msg.method) {
    case "initialize": {
      let instructions = OFFLINE_INSTRUCTIONS;
      if (conf.url) try { instructions = (await bridge("initialize", msg.params, { key: null })).instructions + (conf.key ? "" : `\n${OFFLINE_INSTRUCTIONS}`); } catch {}
      const asked = msg.params?.protocolVersion;
      return reply({ protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[1], capabilities: { tools: { listChanged: true }, prompts: { listChanged: true } },
        serverInfo: { name: "holdfast", title: "Holdfast", version: "0.1.0" }, instructions });
    }
    case "ping": return reply({});
    case "tools/list": {
      let tools = [];
      if (conf.url) try { tools = (await bridge("tools/list", {}, { key: null })).tools; } catch {}
      return reply({ tools: [CONNECT, ...tools] });
    }
    case "prompts/list": {
      let prompts = [];
      if (conf.url) try { prompts = (await bridge("prompts/list", {}, { key: null })).prompts; } catch {}
      return reply({ prompts });
    }
    case "prompts/get":
      try { return reply(await bridge("prompts/get", msg.params, { key: null })); } catch (e) { return fail(-32602, conf.url ? e.message : "Holdfast isn't connected yet."); }
    case "tools/call": return reply(await callTool(msg.params?.name, msg.params?.arguments));
    default: return fail(-32601, `Method not found: ${msg.method}`);
  }
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg; try { msg = JSON.parse(line); } catch { return send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); }
  handle(msg).catch((e) => msg.id !== undefined && send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: e.message } }));
});
rl.on("close", () => process.exit(0));

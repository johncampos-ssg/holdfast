#!/usr/bin/env node
// Holdfast for Claude Code: a small MCP server (stdio) that runs on Claude's own computer and forwards to the
// Holdfast bridge on the home network, so Claude and the Holdfast app share the printer's one connection.
// It adds what the bridge can't do from where it sits:
//   - connect_holdfast: remembers Holdfast's address (from the prompt on Holdfast's Setup page),
//   - files from this computer: add_file / check_file read the path here and send the bytes to the bridge,
//   - plain answers when the bridge is off.
// It tells Holdfast who it is (Claude Code's own name), so the Setup page can list it as connected.
// No dependencies. Node 18 or newer.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const CONF = process.env.HOLDFAST_CLAUDE_CONFIG || path.join(os.homedir(), ".config", "holdfast", "claude.json");
const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
let conf = (() => { try { return JSON.parse(fs.readFileSync(CONF, "utf8")); } catch { return {}; } })();
if (process.env.HOLDFAST_URL) conf.url = process.env.HOLDFAST_URL;
let client = null;    // what Claude Code said about itself in "initialize": passed on to Holdfast
let session = null;   // Holdfast's session id for this connection

function save() {
  fs.mkdirSync(path.dirname(CONF), { recursive: true, mode: 0o700 });
  fs.writeFileSync(CONF, JSON.stringify({ url: conf.url }, null, 2), { mode: 0o600 });
}
const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const text = (t, isError = false) => ({ content: [{ type: "text", text: t }], ...(isError && { isError: true }) });

const CONNECT = {
  name: "connect_holdfast",
  title: "Connect to Holdfast",
  description: "Connect to the owner's Holdfast (one time), with the address from the prompt they copied on Holdfast's Setup page (like 192.168.1.50:7100).",
  inputSchema: { type: "object", properties: { address: { type: "string", description: "Holdfast's address, like 192.168.1.50:7100" } }, additionalProperties: false },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};
const OFFLINE_INSTRUCTIONS = "Holdfast isn't connected yet. When the owner asks about their printer, ask them to open Holdfast, press Connect another agent under Connections and paste that prompt, then call connect_holdfast with its address. Never invent printer status.";

async function post(url, method, params, sid) {
  return fetch(`${url}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(sid && { "Mcp-Session-Id": sid }) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(method === "tools/call" ? 120000 : 8000) });
}
/** One request to Holdfast. Opens a session first (saying who we are), and opens a new one if Holdfast restarted. */
async function bridge(method, params, url = conf.url, retried = false) {
  if (method === "initialize") {
    const r = await post(url, "initialize", params);
    session = r.headers.get("mcp-session-id");
    const j = await r.json(); if (j.error) throw new Error(j.error.message);
    return j.result;
  }
  if (!session || url !== conf.url) {
    const r = await post(url, "initialize", { protocolVersion: VERSIONS[1], capabilities: {}, clientInfo: client || { name: "Claude Code (Holdfast plugin)", version: "0.1.7" } });
    session = r.headers.get("mcp-session-id"); await r.json();
  }
  let r = await post(url, method, params, session);
  if (r.status === 404 && !retried) { session = null; return bridge(method, params, url, true); }   // Holdfast restarted: say hello again, once
  const j = await r.json();
  if (j.error) { const e = new Error(j.error.message); e.fromHoldfast = true; throw e; }
  return j.result;
}
// A file report in one plain paragraph; missing facts are left out rather than shown as "null".
const describe = (r) => {
  const ml = (v) => `${Number(v) >= 10 ? Math.round(Number(v)) : Number(v).toFixed(1)} mL`;
  const facts = [r.layers && `${r.layers} layers`, r.heightMm && `${r.heightMm} mm tall`, r.estimateMin && `about ${r.estimateMin} min`, r.resinMl && ml(r.resinMl)].filter(Boolean).join(", ");
  const bottom = r.bottomLayers ? ` Bottom: ${r.bottomLayers} × ${r.bottomExposureS} s at ${r.bottomLiftMmS} mm/s${r.transitionLayers ? `, then ${r.transitionLayers} transition layers stepping down` : ""}.` : "";
  const normal = r.exposureS != null ? ` Normal exposure ${r.exposureS} s.` : "";
  return `${facts || "Checked"}.${bottom}${normal} ${r.bottomOk ? "Bottom layers look safe." : `Weak bottom layers: ${(r.bottomWhy || []).join("; ")}.`}`;
};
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
  if (!address) {
    if (conf.url) {
      try { await bridge("tools/call", { name: "get_status", arguments: {} }); return text(`Already connected to Holdfast at ${conf.url}.`); }
      catch { return unreachable(); }
    }
    return text("Ask the owner to paste the prompt from step 2 of Holdfast's Setup page; it has the address.", true);
  }
  let url;
  try { url = normalize(address); } catch (e) { return text(e.message, true); }
  let status = "";
  try { session = null; status = (await bridge("tools/call", { name: "get_status", arguments: {} }, url)).content?.[0]?.text ?? ""; }
  catch { return text(`Nothing that looks like Holdfast answered at ${url}. Check the address.`, true); }
  conf = { url }; save();
  send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
  send({ jsonrpc: "2.0", method: "notifications/prompts/list_changed" });
  return text(`Connected to Holdfast. The printer tools are ready.${status ? ` Right now: ${status}` : ""}`);
}

// add_file and check_file: read the path on this computer and send the bytes to the bridge.
async function localFile(name, args) {
  const p = args?.path;
  if (typeof p !== "string" || !path.isAbsolute(p)) return text("Give the full path to the .pp1 file on this computer.", true);
  if (!/\.pp1$/i.test(p)) return text("That isn't a .pp1 file.", true);
  let st; try { st = fs.statSync(p); } catch { return text(`There's no file at ${p} on this computer.`, true); }
  if (!st.isFile()) return text(`${p} isn't a file.`, true);
  if (st.size > 600e6) return text("That file is over 600 MB, more than any real print needs. Check it's the right file.", true);
  const buf = fs.readFileSync(p), fileName = args.name || path.basename(p);
  const route = name === "add_file" ? "files" : "files/check";
  const r = await fetch(`${conf.url}/api/v1/${route}?name=${encodeURIComponent(fileName)}`, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: buf, signal: AbortSignal.timeout(300000) });
  const j = await r.json();
  if (!r.ok) return text(j.error || `Holdfast couldn't take that file (HTTP ${r.status}).`, true);
  const rep = describe(j);
  return { content: [{ type: "text", text: name === "add_file" ? `Added ${fileName} to Holdfast and checked it. ${rep} ${j.note || "The owner starts prints from Holdfast's Files page."}` : rep }], structuredContent: j };
}

async function callTool(name, args) {
  if (name === "connect_holdfast") return connect(args || {});
  if (!conf.url) return text("Claude isn't connected to Holdfast yet. Ask the owner to paste the prompt from step 2 of Holdfast's Setup page, then call connect_holdfast.", true);
  try {
    if (name === "add_file" || name === "check_file") return await localFile(name, args);   // always from this computer
    return await bridge("tools/call", { name, arguments: args || {} });
  } catch (e) { return e.fromHoldfast ? text(e.message, true) : unreachable(); }
}

async function handle(msg) {
  const reply = (result) => send({ jsonrpc: "2.0", id: msg.id, result });
  const fail = (code, message) => send({ jsonrpc: "2.0", id: msg.id, error: { code, message } });
  if (msg.id === undefined) return;   // notifications
  switch (msg.method) {
    case "initialize": {
      client = msg.params?.clientInfo ? { ...msg.params.clientInfo } : null;
      let instructions = OFFLINE_INSTRUCTIONS;
      if (conf.url) try { instructions = (await bridge("initialize", msg.params)).instructions; }
        catch { instructions = `Holdfast at ${conf.url} isn't answering right now. If the owner asks about the printer, say so and suggest checking that the computer running Holdfast is on. Never invent printer status.`; }
      const asked = msg.params?.protocolVersion;
      return reply({ protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[1], capabilities: { tools: { listChanged: true }, prompts: { listChanged: true } },
        serverInfo: { name: "holdfast", title: "Holdfast", version: "0.1.7" }, instructions });
    }
    case "ping": return reply({});
    case "tools/list": {
      let tools = [];
      if (conf.url) try { tools = (await bridge("tools/list", {})).tools; } catch {}
      return reply({ tools: [CONNECT, ...tools] });
    }
    case "prompts/list": {
      let prompts = [];
      if (conf.url) try { prompts = (await bridge("prompts/list", {})).prompts; } catch {}
      return reply({ prompts });
    }
    case "prompts/get":
      try { return reply(await bridge("prompts/get", msg.params)); } catch (e) { return fail(-32602, conf.url ? e.message : "Holdfast isn't connected yet."); }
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

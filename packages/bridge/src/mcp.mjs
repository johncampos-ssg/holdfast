// Claude's door into Holdfast: an MCP server built into the bridge (Streamable HTTP at /mcp, JSON responses).
// It never opens its own connection to the printer. It uses the bridge's one connection, so the app and Claude
// work at the same time. Agents can look, pause, switch the light and *ask* for a start; only a person approves.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileReport } from "./send.mjs";
import { currentTaskId, listFiles, sleep } from "../../protocol/src/index.mjs";

const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const F = (c) => (c == null ? null : Math.round((c * 9) / 5 + 32));

export const INSTRUCTIONS = `Holdfast watches and runs one resin printer (Anycubic Photon P1) on the owner's home network.
Rules:
- When a print finishes, look at the end photo (get_print_report or get_camera_image) and tell the owner what you see on the plate.
- Pause only when the owner asks you to. If something looks wrong, tell the owner plainly what you see and let them decide. Never pause to check on a print, and never suggest pausing to look at it.
- You can never start, resume or stop a print yourself. request_start asks the owner, who approves in the Holdfast app after a checklist. Then follow it with get_request.
- Never retry a failed upload or start on your own. Explain what happened and ask the owner.
- Temperatures are in °F. While printing, the P1's heater keeps the resin between about 68 and 86 °F; below 68 °F is worth mentioning, and so is a peel force spike. Between prints, resin above 104 °F should cool to room temperature before the next start.
- If get_status says DEMO, everything is a pretend printer. Say so; never present demo data as the owner's real printer.`;

const tool = (name, description, properties = {}, required = [], annotations = {}) =>
  ({ name, description, inputSchema: { type: "object", properties, required, additionalProperties: false }, annotations });
const READ = { readOnlyHint: true, openWorldHint: false };

export const TOOLS = [
  tool("get_status", "What the printer is doing now: state, file, layer, time left, resin temperature, peel, alerts, and any start request waiting for the owner.", {}, [], READ),
  tool("get_camera_image", "One live photo from inside the printer. light: auto turns the light on briefly if it is off and puts it back.", { light: { type: "string", enum: ["auto", "on", "off"], default: "auto" } }, [], { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }),
  tool("list_files", "Files: in Holdfast's checked library (default), on the printer, or on its USB stick.", { where: { type: "string", enum: ["library", "printer", "usb"], default: "library" } }, [], READ),
  tool("check_file", "Check a sliced .pp1 file without sending it anywhere: whole zip, bottom layers, exposure, lift speed, layers, height, resin, time. With the Holdfast plugin the path is on the computer Claude runs on.", { path: { type: "string", description: "Absolute path to the .pp1 file" } }, ["path"], READ),
  tool("add_file", "Check a .pp1 file and add it to Holdfast's library (never overwrites). It goes to the printer only after the owner approves a start. With the Holdfast plugin the path is on the computer Claude runs on.", { path: { type: "string", description: "Absolute path to the .pp1 file" }, name: { type: "string", description: "Plain name ending .pp1; defaults to the file's own name" } }, ["path"], { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }),
  tool("list_prints", "Past prints, newest first, with how each ended.", { limit: { type: "integer", minimum: 1, maximum: 50, default: 10 } }, [], READ),
  tool("get_print_report", "One print: settings, peel and temperature summary, how it ended, and the end photo.", { print_id: { type: "integer" } }, ["print_id"], READ),
  tool("pause_print", "Pause the running print now. Only when the owner asks you to.", {}, [], { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }),
  tool("set_light", "Switch the printer's white camera light.", { on: { type: "boolean" } }, ["on"], { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }),
  tool("request_start", "Ask the owner to start a library file. Starts nothing: the owner reviews the report, ticks the checklist and holds Start in the Holdfast app. Returns the request id and a link for the owner.", { file: { type: "string" }, preset: { type: "string", enum: ["safe", "smart"], default: "safe" } }, ["file"], { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }),
  tool("get_request", "Follow a start request: pending, approved, denied or expired, then sending and starting. wait_seconds waits for a change (up to 60).", { request_id: { type: "string" }, wait_seconds: { type: "integer", minimum: 0, maximum: 60, default: 0 } }, ["request_id"], READ),
  tool("request_resume", "Ask the owner to resume a paused print. Resuming is done by a person on the printer's screen.", {}, [], { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }),
  tool("request_stop", "Ask the owner to stop the print. Stopping is done by a person on the printer's screen.", {}, [], { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }),
];

// Shortcuts people can run in Claude ("/holdfast:check-print" and so on). Each one is a plain instruction.
export const PROMPTS = [
  { name: "check-print", title: "Check on my print", description: "How the print is going, with a live photo.",
    text: () => "Check on my 3D print with Holdfast. Call get_status, then get_camera_image (light auto). Tell me in two or three plain sentences how it's going: layer, time left, resin temperature in °F. If anything looks wrong (a problem, a peel spike, resin below 68 °F, nothing on the plate in the photo), say so plainly and let me decide what to do. Don't pause unless I ask." },
  { name: "start-print", title: "Start a print", description: "Check a file, ask the owner, follow the start.", arguments: [{ name: "file", description: "A .pp1 path or a file already in Holdfast", required: false }],
    text: ({ file: f }) => { const file = typeof f === "string" ? f.slice(0, 300) : ""; return `I want to start a print${file ? ` of ${file}` : ""}. Using Holdfast: ${file && file.includes("/") ? "add_file that path" : "list_files and find the file (ask me which if it's unclear)"}. Tell me the report in plain words and flag weak bottom layers. If the printer is busy or the vat lock is on, explain what I need to do first. Then request_start and give me the link. Remind me the checklist covers a clean, tight plate, a clean vat with no cured bits, stirred resin past the minimum line, and the lid closed. Then follow it with get_request (wait_seconds 60) and tell me when the first layer is under way.`; } },
  { name: "print-finished", title: "My print finished", description: "Look at the end photo together, then the after-print steps.",
    text: () => "My print finished. Using Holdfast: get_print_report for the last print. Look at the end photo and tell me what you see on the plate. Then walk me through the after-print steps one at a time: gloves on, remove the part with the plastic scraper, wash in alcohol, dry, then cure. Remind me to take the vat out and look at the film under it for leaked or cured resin. Remind me to take the vat out and look at the film under it for leaked or cured resin." },
  { name: "print-failed", title: "My print failed", description: "Make it safe, find out why, fix the next one.",
    text: () => "My print failed. Using Holdfast: get_status, get_camera_image (light on) and get_print_report for the last print. Help me one step at a time: if it's still running, ask me whether to pause it, then check the vat for a cured layer stuck to the film (free it from below with a plastic scraper only, never metal), filter the resin, and explain the likely cause from the bottom layers, the peel forces and the resin temperature. End with what to change before the next print." },
];

/** Check tool arguments against the tool's own schema: required, types, enums, ranges, nothing extra. */
export function badArgs(schema, args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return "arguments must be an object";
  for (const k of schema.required || []) if (args[k] === undefined) return `${k} is required`;
  for (const [k, v] of Object.entries(args)) {
    const s = Object.hasOwn(schema.properties || {}, k) ? schema.properties[k] : null;   // not "toString" and friends
    if (!s) return `unknown argument ${k}`;
    if (s.type === "string" && (typeof v !== "string" || v.length > 4096)) return `${k} must be text`;
    if (s.type === "boolean" && typeof v !== "boolean") return `${k} must be true or false`;
    if (s.type === "integer" && (!Number.isInteger(v) || (s.minimum != null && v < s.minimum) || (s.maximum != null && v > s.maximum))) return `${k} must be a whole number${s.minimum != null ? ` from ${s.minimum} to ${s.maximum}` : ""}`;
    if (s.enum && !s.enum.includes(v)) return `${k} must be one of ${s.enum.join(", ")}`;
  }
  return null;
}

/**
 * Which agents are connected. No keys: every MCP app says its own name when it connects (clientInfo in
 * "initialize"), and Holdfast gives that connection a session id (the Mcp-Session-Id header). The Setup page lists
 * them: "Claude Code, active now" or "last seen 2 h ago".
 */
export class Presence {
  constructor(store) { this.store = store; this.sessions = new Map(); this.onChange = null; }
  /** A new connection: remember its name; returns the session id to send back. */
  start(params) {
    const c = params?.clientInfo || {};
    const name = String(c.title || c.name || "An agent").replace(/[^\w .()'+-]/g, "").slice(0, 60) || "An agent";
    const id = crypto.randomUUID();
    if (this.sessions.size >= 200) this.sessions.delete(this.sessions.keys().next().value);
    this.sessions.set(id, { name, version: String(c.version || "").slice(0, 20), at: Date.now() });
    this.seen(this.sessions.get(id), true);
    return id;
  }
  /** A request in a known session: still here. False if the session is unknown (after a restart: reconnect). */
  touch(id) { const s = this.sessions.get(id); if (!s) return false; s.at = Date.now(); this.seen(s); return true; }
  seen({ name, version }, force = false) {
    const all = this.store.get("agentsSeen", {}), prev = all[name];
    if (!force && prev && Date.now() - prev.lastSeen < 30000) return;   // write at most every 30 s per agent
    // connectedAt changes only when the agent (re)connects: the app uses it to say "Claude Code is connected".
    all[name] = { name, version, firstSeen: prev?.firstSeen ?? Date.now(), lastSeen: Date.now(), connectedAt: force ? Date.now() : prev?.connectedAt ?? 0 };
    this.store.set("agentsSeen", all);
    this.onChange?.();
  }
  /** Every agent seen, newest first. Any number can be connected at once (Claude and ChatGPT together, or two
   * computers running Claude Code): `sessions` counts each one's connections active in the last 10 minutes. */
  list() {
    const live = {}, since = Date.now() - 10 * 60000;
    for (const s of this.sessions.values()) if (s.at > since) live[s.name] = (live[s.name] || 0) + 1;
    return Object.values(this.store.get("agentsSeen", {})).map((a) => ({ ...a, sessions: live[a.name] || 0 })).sort((a, b) => b.lastSeen - a.lastSeen);
  }
  /** Take an agent off the list, and end its sessions so it only comes back by connecting again. */
  forget(name) {
    const all = this.store.get("agentsSeen", {}); delete all[name]; this.store.set("agentsSeen", all);
    for (const [id, s] of this.sessions) if (s.name === name) this.sessions.delete(id);
    this.onChange?.();
  }
  nameOf(id) { return id ? this.sessions.get(id)?.name ?? null : null; }
}

/** A friendly name for what an agent's app calls itself ("claude-code" -> "Claude Code"). */
const AGENT_NAMES = { "claude-code": "Claude Code", "claude-ai": "Claude", chatgpt: "ChatGPT", "openai-mcp": "ChatGPT", codex: "Codex", "codex-mcp-client": "Codex", "gemini-cli": "Gemini CLI", "gemini-cli-mcp-client": "Gemini CLI", cursor: "Cursor", "cursor-vscode": "Cursor" };
export const agentLabel = (name) => (name ? AGENT_NAMES[name] || name : "Your agent");

export function createMcp(ctx) {
  const { model, link, camera, store, lib, requests, config } = ctx;
  const demo = () => (model.s.demo ? "DEMO (pretend printer, not the owner's real one). " : "");
  const text = (t, structured) => ({ content: [{ type: "text", text: demo() + t }], ...(structured && { structuredContent: structured }) });
  const refuse = (t) => ({ content: [{ type: "text", text: demo() + t }], isError: true });
  // Reading a path on the bridge's own computer is only allowed inside HOLDFAST_IMPORT_DIR, if the owner set one.
  // Otherwise the Holdfast plugin sends the file's bytes from Claude's computer (or POST /api/v1/files).
  const importDir = (() => { if (!process.env.HOLDFAST_IMPORT_DIR) return null; try { return fs.realpathSync(process.env.HOLDFAST_IMPORT_DIR); } catch { ctx.log?.("HOLDFAST_IMPORT_DIR does not exist; Claude can only send files through the plugin"); return null; } })();
  const readPp1 = (p) => {
    if (typeof p !== "string" || !path.isAbsolute(p) || !/\.pp1$/i.test(p)) throw new Error("Give an absolute path to a .pp1 file.");
    if (!importDir) throw new Error("This Holdfast doesn't read files from its own computer. Use the Holdfast plugin, which sends the file from Claude's computer.");
    let real; try { real = fs.realpathSync(p); } catch { throw new Error("No such file in Holdfast's import folder."); }
    if (!real.startsWith(importDir + path.sep)) throw new Error("No such file in Holdfast's import folder.");
    const st = fs.statSync(real);
    if (!st.isFile() || st.size > 600e6) throw new Error("That isn't a .pp1 file Holdfast can read.");
    return fs.readFileSync(real);
  };
  // A file report in one plain paragraph; missing facts are left out rather than shown as "null".
  const reportText = (r) => {
    const ml = (v) => `${Number(v) >= 10 ? Math.round(Number(v)) : Number(v).toFixed(1)} mL`;
    const facts = [r.layers && `${r.layers} layers`, r.heightMm && `${r.heightMm} mm tall`, r.estimateMin && `about ${r.estimateMin} min`, r.resinMl && ml(r.resinMl)].filter(Boolean).join(", ");
    const bottom = r.bottomLayers ? ` Bottom: ${r.bottomLayers} × ${r.bottomExposureS} s at ${r.bottomLiftMmS} mm/s${r.transitionLayers ? `, then ${r.transitionLayers} transition layers stepping down` : ""}.` : "";
    const normal = r.exposureS != null ? ` Normal exposure ${r.exposureS} s.` : "";
    return `${facts || "Checked"}.${bottom}${normal} ${r.bottomOk ? "Bottom layers look safe." : `Weak bottom layers: ${(r.bottomWhy || []).join("; ")}.`}`;
  };
  const link_ = (where, id) => `${where.proto || "http"}://${where.host}/?request=${id}`;

  const handlers = {
    get_status() {
      const s = model.snapshot(), j = s.job, c = s.connection, lp = s.lastPrint;
      const running = j && ["starting", "printing", "paused"].includes(s.phase);
      const st = {
        demo: !!s.demo, connection: c.state, phase: s.phase, resinF: F(s.temps.resin), light: s.printer.light === 1,
        job: running ? { file: j.file, layer: j.layer, total: j.total, progress: j.progress, minutesLeft: j.remainMin ?? null, peel: j.peel ?? null, problem: j.problem ?? null } : null,
        lastPrint: lp ? { id: lp.id, file: lp.file, ended: lp.how, at: new Date(lp.at).toISOString(), endPhoto: !!lp.photo } : null,
        vatLock: s.vatLock?.on ? s.vatLock.reason : null,
        waitingForOwner: (s.requests || []).map((r) => ({ id: r.id, file: r.file })),
        alerts: (s.alerts || []).slice(0, 3).map((a) => ({ at: new Date(a.at).toISOString(), text: a.text })),
      };
      let t;
      if (c.state !== "online") t = `Holdfast isn't connected to the printer (${c.state}${c.detail ? `: ${c.detail}` : ""}).`;
      else if (running) t = `${s.phase === "paused" ? "Paused" : "Printing"} ${j.file}: layer ${j.layer ?? 0}${j.total ? ` of ${j.total} (${j.progress ?? 0}%)` : ""}${j.remainMin != null ? `, about ${Math.round(j.remainMin)} min left` : ""}.`;
      else if (s.phase === "finished") t = `${lp?.file ?? "The print"} finished. Look at the end photo (get_print_report) and tell the owner what you see on the plate.`;
      else t = `Idle.${lp ? ` Last print: ${lp.file} (${lp.how}).` : ""}`;
      if (st.resinF != null) t += ` Resin ${st.resinF} °F.`;
      if (st.vatLock) t += ` Vat lock on: ${st.vatLock}`;
      if (st.waitingForOwner.length) t += ` Waiting for the owner to approve: ${st.waitingForOwner.map((r) => r.file).join(", ")}.`;
      return text(t, st);
    },
    async get_camera_image({ light = "auto" }) {
      if (!link.online) return refuse("The printer isn't connected, so there's no camera right now.");
      if (!camera.hasFfmpeg) return refuse("The camera needs ffmpeg on the bridge computer.");
      const before = model.s.printer.light === 1;
      const setLight = (on) => link.run((s) => s.control("light", "light", "control", { type: 3, status: on ? 1 : 0 })).catch(() => {});
      const want = light === "on" || (light === "auto" && !before) ? true : light === "off" ? false : before;
      if (want !== before) { await setLight(want); model.s.printer.light = want ? 1 : 0; model.changed(); await sleep(1500); }
      let jpg;
      try { jpg = await camera.still({ fresherThan: 0, timeout: 12000 }); }
      finally { if (light === "auto" && want !== before) { await setLight(before); model.s.printer.light = before ? 1 : 0; model.changed(); } }
      return { content: [{ type: "image", data: jpg.toString("base64"), mimeType: "image/jpeg" }, { type: "text", text: `${demo()}Live photo, ${new Date().toLocaleTimeString()}.` }] };
    },
    async list_files({ where = "library" }) {
      if (where === "library") {
        const files = lib.list().map((f) => ({ name: f.name, sizeMb: +(f.size / 1e6).toFixed(1), onPrinter: f.onPrinter, bottomOk: f.report?.bottomOk ?? null, layers: f.report?.layers ?? null }));
        return text(files.length ? files.map((f) => `${f.name} (${f.sizeMb} MB${f.bottomOk === false ? ", weak bottom" : ""}${f.onPrinter ? ", on the printer" : ""})`).join("; ") : "The library is empty.", { files });
      }
      const out = await link.run((s) => listFiles(s, where === "usb" ? "listUdisk" : "listLocal"));
      return text(`${out.length} file(s) ${where === "usb" ? "on the USB stick" : "on the printer"}.`, { files: out });
    },
    check_file({ path: p }) {
      const r = fileReport(readPp1(p), path.basename(p));
      return text(reportText(r), r);
    },
    add_file({ path: p, name }) {
      const r = lib.add(name || path.basename(p), readPp1(p));
      return text(`Added and checked. ${reportText(r)} It isn't on the printer yet; it is sent when the owner approves a start.`, r);
    },
    list_prints({ limit = 10 }) {
      const prints = store.prints(Math.min(50, limit)).map((p) => ({ id: p.id, file: p.file, started: new Date(p.started_at).toISOString(), ended: p.end_state, layers: p.total_layers }));
      return text(prints.length ? prints.map((p) => `#${p.id} ${p.file}: ${p.ended ?? "running"}`).join("; ") : "No prints yet.", { prints });
    },
    get_print_report({ print_id }) {
      const p = store.print(Number(print_id));
      if (!p) return refuse(`No print #${print_id}.`);
      const ls = store.layers(p.id), normal = ls.slice(10).map((l) => Math.abs(l.peel ?? 0)).filter(Boolean).sort((a, b) => a - b);
      const temps = ls.map((l) => l.resin_c).filter((x) => x != null);
      const st = { id: p.id, file: p.file, ended: p.end_state, layers: `${p.last_layer ?? "?"} of ${p.total_layers ?? "?"}`, settings: JSON.parse(p.settings || "null"),
        peel: normal.length ? { median: normal[normal.length >> 1], max: normal[normal.length - 1] } : null, resinF: temps.length ? { min: F(Math.min(...temps)), max: F(Math.max(...temps)) } : null };
      const content = [{ type: "text", text: `${demo()}#${p.id} ${p.file}: ${p.end_state ?? "running"}, ${st.layers} layers.${st.peel ? ` Peel median ${st.peel.median}, max ${st.peel.max}.` : ""}${st.resinF ? ` Resin ${st.resinF.min}–${st.resinF.max} °F.` : ""}` }];
      const photo = p.photo && path.join(config.dataDir, "photos", path.basename(p.photo));
      if (photo && fs.existsSync(photo)) content.push({ type: "image", data: fs.readFileSync(photo).toString("base64"), mimeType: "image/jpeg" });
      return { content, structuredContent: st };
    },
    async pause_print() {
      const busy = model.s.printer.status && model.s.printer.status !== "free";
      if (!["printing", "starting"].includes(model.s.phase) && !busy) return refuse("Nothing is printing, so there's nothing to pause.");
      const r = await link.run(async (s) => { const taskid = await currentTaskId(s); return s.control("print", "print", "pause", taskid != null ? { taskid } : null); }, { urgent: true });
      store.event("pause", "Paused by an agent");
      return text("Paused. Resuming needs the owner.", { state: r.state ?? null });
    },
    async set_light({ on }) {
      await link.run((s) => s.control("light", "light", "control", { type: 3, status: on ? 1 : 0 }));
      model.s.printer.light = on ? 1 : 0; model.changed();   // the app's Light button follows at once
      return text(`Light ${on ? "on" : "off"}.`);
    },
    request_start({ file, preset = "safe" }, where) {
      const r = requests.create({ file: String(file), preset, by: "agent", agentName: agentLabel(where.agentName) });
      return text(`Asked the owner. Nothing starts until they approve in the Holdfast app: ${link_(where, r.id)}. ${r.detail.warnings.join(" ")} Follow it with get_request.`, { request_id: r.id, status: r.status, approveAt: link_(where, r.id), warnings: r.detail.warnings, checklist: r.detail.checklist });
    },
    async get_request({ request_id, wait_seconds = 0 }) {
      const t0 = Date.now();
      let r = requests.get(String(request_id));
      if (!r) return refuse("No such request.");
      const first = `${r.status}/${r.detail?.step ?? ""}`;
      while (Date.now() - t0 < Math.min(60, wait_seconds) * 1000 && `${r.status}/${r.detail?.step ?? ""}` === first) { await sleep(1000); r = requests.get(String(request_id)); }
      const st = { request_id: r.id, file: r.file, status: r.status, step: r.detail?.step ?? null, error: r.detail?.error ?? null };
      return text(`${r.file}: ${r.status}${st.step ? `, ${st.step}` : ""}${st.error ? ` (${st.error})` : ""}.`, st);
    },
    request_resume(_, where) { model.alert("agent-ask", `${agentLabel(where.agentName)} asks you to resume the paused print. Check the vat and plate, then resume on the printer's screen.`); return text("Asked the owner to resume on the printer's screen."); },
    request_stop(_, where) { model.alert("agent-ask", `${agentLabel(where.agentName)} asks you to stop the print. Stop it on the printer's screen, or press Pause in Holdfast first.`); return text("Asked the owner to stop it on the printer's screen. If it's urgent, pause_print now."); },
  };

  /** Handle one POST /mcp body (already parsed). Returns [status, body|null]. */
  return async function handle(msg, { host, proto, agentName }) {
    const reply = (result) => [200, { jsonrpc: "2.0", id: msg.id, result }];
    const error = (code, message) => [200, { jsonrpc: "2.0", id: msg.id ?? null, error: { code, message } }];
    if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return error(-32600, "Invalid request");
    if (msg.id === undefined) return [202, null];   // notifications (initialized, cancelled) need no answer
    switch (msg.method) {
      case "initialize": {
        const asked = msg.params?.protocolVersion;
        return reply({ protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[1], capabilities: { tools: { listChanged: false }, prompts: { listChanged: false } },
          serverInfo: { name: "holdfast", title: "Holdfast", version: "0.1.0" }, instructions: INSTRUCTIONS });
      }
      case "ping": return reply({});
      case "tools/list": return reply({ tools: TOOLS });
      case "prompts/list": return reply({ prompts: PROMPTS.map(({ text: _, ...p }) => p) });
      case "prompts/get": {
        const p = PROMPTS.find((x) => x.name === msg.params?.name);
        if (!p) return error(-32602, `Unknown prompt: ${msg.params?.name}`);
        return reply({ description: p.description, messages: [{ role: "user", content: { type: "text", text: p.text(msg.params?.arguments || {}) } }] });
      }
      case "tools/call": {
        const name = msg.params?.name, fn = handlers[name];
        if (!fn) return error(-32602, `Unknown tool: ${name}`);
        const args = msg.params?.arguments ?? {};
        const bad = badArgs(TOOLS.find((t) => t.name === name).inputSchema, args);
        if (bad) return reply(refuse(`${name}: ${bad}`));
        try { return reply(await fn(args, { host, proto, agentName })); }
        catch (e) { return reply(refuse(e.message)); }
      }
      default: return error(-32601, `Method not found: ${msg.method}`);
    }
  };
}

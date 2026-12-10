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
- "Finished" from the printer is never success. After a print, look at the end photo (get_print_report or get_camera_image) and tell the owner what you see; only the owner records whether the part held.
- Pausing is always allowed and always safe. Use pause_print the moment something looks wrong.
- You can never start, resume or stop a print yourself. request_start asks the owner, who approves in the Holdfast app after a checklist. Then follow it with get_request.
- Never retry a failed upload or start on your own. Explain what happened and ask the owner.
- Temperatures are in °F. Peel force spikes and resin far below 77 °F are worth mentioning.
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
  tool("list_prints", "Past prints, newest first, with how each ended and the owner's verdict.", { limit: { type: "integer", minimum: 1, maximum: 50, default: 10 } }, [], READ),
  tool("get_print_report", "One print: settings, peel and temperature summary, how it ended, the owner's verdict, and the end photo.", { print_id: { type: "integer" } }, ["print_id"], READ),
  tool("pause_print", "Pause the running print now. Always allowed.", {}, [], { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }),
  tool("set_light", "Switch the printer's white camera light.", { on: { type: "boolean" } }, ["on"], { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }),
  tool("request_start", "Ask the owner to start a library file. Starts nothing: the owner reviews the report, ticks the checklist and holds Start in the Holdfast app. Returns the request id and a link for the owner.", { file: { type: "string" }, preset: { type: "string", enum: ["safe", "smart"], default: "safe" } }, ["file"], { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }),
  tool("get_request", "Follow a start request: pending, approved, denied or expired, then sending and starting. wait_seconds waits for a change (up to 60).", { request_id: { type: "string" }, wait_seconds: { type: "integer", minimum: 0, maximum: 60, default: 0 } }, ["request_id"], READ),
  tool("request_resume", "Ask the owner to resume a paused print. Resuming is done by a person on the printer's screen.", {}, [], { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }),
  tool("request_stop", "Ask the owner to stop the print. Stopping is done by a person on the printer's screen.", {}, [], { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }),
];

// Shortcuts people can run in Claude ("/holdfast:check-print" and so on). Each one is a plain instruction.
export const PROMPTS = [
  { name: "check-print", title: "Check on my print", description: "How the print is going, with a live photo.",
    text: () => "Check on my 3D print with Holdfast. Call get_status, then get_camera_image (light auto). Tell me in two or three plain sentences how it's going: layer, time left, resin temperature in °F. If anything looks wrong (a problem, a peel spike, resin far below 77 °F, nothing on the plate in the photo), say so plainly and offer to pause." },
  { name: "start-print", title: "Start a print", description: "Check a file, ask the owner, follow the start.", arguments: [{ name: "file", description: "A .pp1 path or a file already in Holdfast", required: false }],
    text: ({ file: f }) => { const file = typeof f === "string" ? f.slice(0, 300) : ""; return `I want to start a print${file ? ` of ${file}` : ""}. Using Holdfast: ${file && file.includes("/") ? "add_file that path" : "list_files and find the file (ask me which if it's unclear)"}. Tell me the report in plain words and flag weak bottom layers. If the printer is busy or the vat lock is on, explain what I need to do first. Then request_start and give me the link. Remind me the checklist covers a clean, tight plate, a clean vat with no cured bits, stirred resin past the minimum line, and the lid closed. Then follow it with get_request (wait_seconds 60) and tell me when the first layer is under way.`; } },
  { name: "print-finished", title: "My print finished", description: "Look at the end photo together. Never assumes success.",
    text: () => "My print says it finished. Using Holdfast: get_status, then get_print_report for the last print. Look at the end photo and describe what you see on the plate. Do not call it a success: ask me \"Did it stick?\" and wait for my answer in the Holdfast app. Only after I say it held, walk me through after-print steps one at a time: gloves on, remove the part with the plastic scraper, wash in alcohol, dry, then cure." },
  { name: "print-failed", title: "My print failed", description: "Make it safe, find out why, fix the next one.",
    text: () => "My print failed. Using Holdfast: get_status, get_camera_image (light on) and get_print_report for the last print. Help me one step at a time: make it safe first (pause if it's still running), then check the vat for a cured layer stuck to the film (free it from below with a plastic scraper only, never metal), filter the resin, and explain the likely cause from the bottom layers, the peel forces and the resin temperature. End with what to change before the next print." },
];

/** Pairing: a Claude asks to connect, the owner sees the same code in the app and presses Allow. */
export class Pairings {
  constructor(agents, model) {
    this.agents = agents; this.model = model; this.all = new Map();
    setInterval(() => { if (this.all.size) this.sync(); }, 30000).unref();   // expired prompts leave the app on their own
  }
  sync() { this.prune(); this.model.s.pairing = [...this.all.values()].filter((p) => p.status === "pending").map(({ id, code, label, createdAt }) => ({ id, code, label, createdAt })); this.model.changed(); }
  prune() {
    // A prompt lives 5 minutes; once answered, Claude has 2 more minutes to collect the key.
    for (const [id, p] of this.all) if (Date.now() - (p.decidedAt ?? p.createdAt) > (p.decidedAt ? 2 : 5) * 60000) {
      if (p.status === "allowed" && p.agentId) this.agents.remove(p.agentId);   // allowed but never collected: no orphan key
      this.all.delete(id);
    }
  }
  start(label) {
    this.prune();
    if ([...this.all.values()].filter((p) => p.status === "pending").length >= 3) throw new Error("Too many connection requests waiting. Answer them in Holdfast first.");
    const A = "ACDEFGHJKMNPQRTUVWXY34679", pick = () => Array.from(crypto.randomBytes(3), (b) => A[b % A.length]).join("");
    const poll = crypto.randomBytes(24).toString("base64url");
    const p = { id: crypto.randomUUID(), code: `${pick()}-${pick()}`, label: String(label || "Claude").replace(/[^\w .()'-]/g, "").slice(0, 40) || "Claude",
      createdAt: Date.now(), status: "pending", pollHash: crypto.createHash("sha256").update(poll).digest("hex"), key: null };
    this.all.set(p.id, p);
    this.model.alert("pair", `${p.label} wants to connect to Holdfast. Code ${p.code}.`);
    this.sync();
    return { id: p.id, code: p.code, poll, expiresAt: p.createdAt + 5 * 60000 };
  }
  decide(id, allow) {
    this.prune();
    const p = this.all.get(id);
    if (!p || p.status !== "pending") throw new Error("That request has expired. Ask Claude to connect again.");
    p.status = allow ? "allowed" : "denied"; p.decidedAt = Date.now();
    if (allow) { const made = this.agents.create(p.label); p.key = made.token; p.agentId = made.agent.id; }
    this.sync();
    return { status: p.status, label: p.label };
  }
  /** Claude's side asks how it went. The key is handed over once, only to the poller that started it. */
  poll(id, poll) {
    this.prune();
    const p = this.all.get(id);
    if (!p) return { status: "expired" };
    const h = crypto.createHash("sha256").update(String(poll || "")).digest();
    if (!crypto.timingSafeEqual(h, Buffer.from(p.pollHash, "hex"))) return { status: "expired" };
    if (p.status === "allowed") { this.all.delete(id); this.sync(); return { status: "allowed", key: p.key }; }
    if (p.status === "denied") { this.all.delete(id); this.sync(); }
    return { status: p.status };
  }
}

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

/** Agent tokens: random, shown once, stored as a SHA-256 hash. */
export class Agents {
  constructor(store) { this.store = store; }
  all() { return this.store.get("agents", []); }
  list() { return this.all().map(({ hash, ...a }) => a); }
  create(label) {
    const token = `hf_${crypto.randomBytes(32).toString("base64url")}`;
    const a = { id: crypto.randomUUID(), label: String(label || "Claude").slice(0, 40), createdAt: Date.now(), lastUsed: null, hash: crypto.createHash("sha256").update(token).digest("hex") };
    this.store.set("agents", [...this.all(), a]);
    return { token, agent: (({ hash, ...x }) => x)(a) };
  }
  remove(id) { const all = this.all(); const left = all.filter((a) => a.id !== id); this.store.set("agents", left); return left.length < all.length; }
  /** The agent a bearer header belongs to, or null. Compares hashes in constant time. */
  check(header) {
    const m = /^Bearer\s+(hf_[A-Za-z0-9_-]{20,100})$/.exec(header || "");
    if (!m) return null;
    const h = crypto.createHash("sha256").update(m[1]).digest();
    const all = this.all();
    const a = all.find((x) => crypto.timingSafeEqual(Buffer.from(x.hash, "hex"), h));
    if (a && (!a.lastUsed || Date.now() - a.lastUsed > 60000)) { a.lastUsed = Date.now(); this.store.set("agents", all); }
    return a ?? null;
  }
}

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
  const reportText = (r) => `${r.layers} layers, ${r.heightMm} mm tall, about ${r.estimateMin} min, ${r.resinMl ?? "?"} mL. Bottom: ${r.bottomLayers} × ${r.bottomExposureS} s at ${r.bottomLiftMmS} mm/s. ${r.bottomOk ? "Bottom layers look safe." : `Weak bottom layers: ${r.bottomWhy.join("; ")}.`}`;
  const link_ = (where, id) => `${where.proto || "http"}://${where.host}/?request=${id}`;

  const handlers = {
    get_status() {
      const s = model.snapshot(), j = s.job, c = s.connection, lp = s.lastPrint;
      const running = j && ["starting", "printing", "paused"].includes(s.phase);
      const st = {
        demo: !!s.demo, connection: c.state, phase: s.phase, resinF: F(s.temps.resin), light: s.printer.light === 1,
        job: running ? { file: j.file, layer: j.layer, total: j.total, progress: j.progress, minutesLeft: j.remainMin ?? null, peel: j.peel ?? null, problem: j.problem ?? null } : null,
        lastPrint: lp ? { id: lp.id, file: lp.file, ended: lp.how, at: new Date(lp.at).toISOString(), endPhoto: !!lp.photo, verdict: lp.verdict ?? null } : null,
        vatLock: s.vatLock?.on ? s.vatLock.reason : null,
        waitingForOwner: (s.requests || []).map((r) => ({ id: r.id, file: r.file })),
        alerts: (s.alerts || []).slice(0, 3).map((a) => ({ at: new Date(a.at).toISOString(), text: a.text })),
      };
      let t;
      if (c.state !== "online") t = `Holdfast isn't connected to the printer (${c.state}${c.detail ? `: ${c.detail}` : ""}).`;
      else if (running) t = `${s.phase === "paused" ? "Paused" : "Printing"} ${j.file}: layer ${j.layer ?? 0}${j.total ? ` of ${j.total} (${j.progress ?? 0}%)` : ""}${j.remainMin != null ? `, about ${Math.round(j.remainMin)} min left` : ""}.`;
      else if (s.phase === "unchecked") t = `The printer says ${lp?.file ?? "the print"} finished. That isn't success: the owner hasn't checked the plate yet. Look at the end photo and ask them "Did it stick?".`;
      else t = `Idle.${lp ? ` Last print: ${lp.file} (${lp.verdict ?? lp.how}).` : ""}`;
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
      const prints = store.prints(Math.min(50, limit)).map((p) => ({ id: p.id, file: p.file, started: new Date(p.started_at).toISOString(), ended: p.end_state, verdict: p.verdict, layers: p.total_layers }));
      return text(prints.length ? prints.map((p) => `#${p.id} ${p.file}: ${p.ended ?? "running"}${p.verdict ? `, owner says ${p.verdict}` : ""}`).join("; ") : "No prints yet.", { prints });
    },
    get_print_report({ print_id }) {
      const p = store.print(Number(print_id));
      if (!p) return refuse(`No print #${print_id}.`);
      const ls = store.layers(p.id), normal = ls.slice(10).map((l) => Math.abs(l.peel ?? 0)).filter(Boolean).sort((a, b) => a - b);
      const temps = ls.map((l) => l.resin_c).filter((x) => x != null);
      const st = { id: p.id, file: p.file, ended: p.end_state, verdict: p.verdict, layers: `${p.last_layer ?? "?"} of ${p.total_layers ?? "?"}`, settings: JSON.parse(p.settings || "null"),
        peel: normal.length ? { median: normal[normal.length >> 1], max: normal[normal.length - 1] } : null, resinF: temps.length ? { min: F(Math.min(...temps)), max: F(Math.max(...temps)) } : null };
      const content = [{ type: "text", text: `${demo()}#${p.id} ${p.file}: ${p.end_state ?? "running"}, ${st.layers} layers${p.verdict ? `, owner says ${p.verdict}` : p.end_state === "finished" ? ", not checked by the owner yet" : ""}.${st.peel ? ` Peel median ${st.peel.median}, max ${st.peel.max}.` : ""}${st.resinF ? ` Resin ${st.resinF.min}–${st.resinF.max} °F.` : ""}` }];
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
      const r = requests.create({ file: String(file), preset, by: "agent" });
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
    request_resume() { model.alert("agent-ask", "Claude asks you to resume the paused print. Check the vat and plate, then resume on the printer's screen."); return text("Asked the owner to resume on the printer's screen."); },
    request_stop() { model.alert("agent-ask", "Claude asks you to stop the print. Stop it on the printer's screen, or press Pause in Holdfast first."); return text("Asked the owner to stop it on the printer's screen. If it's urgent, pause_print now."); },
  };

  /** Handle one POST /mcp body (already parsed). Returns [status, body|null]. */
  return async function handle(msg, { host, agent, proto }) {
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
        if (!agent) return reply(refuse("Claude isn't connected to Holdfast yet. With the Holdfast plugin, call connect_holdfast; otherwise make a key in the app (Connect Claude)."));
        const args = msg.params?.arguments ?? {};
        const bad = badArgs(TOOLS.find((t) => t.name === name).inputSchema, args);
        if (bad) return reply(refuse(`${name}: ${bad}`));
        try { return reply(await fn(args, { host, agent, proto })); }
        catch (e) { return reply(refuse(e.message)); }
      }
      default: return error(-32601, `Method not found: ${msg.method}`);
    }
  };
}

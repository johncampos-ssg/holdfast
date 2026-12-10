// Sending prints: a local library of .pp1 files (each with a file report and a 3D model), put on the printer as soon
// as they're added if it's free (never overwrite, never retry), and starts that only a person can approve.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import {
  SAFE_NAME, checkPp1Bytes, bottomCheck, previewPng, buildModel, machineOf, layerSettings, readEntry, uploadFile, startPrint, listFiles,
} from "../../protocol/src/index.mjs";

const REQUEST_TTL = 10 * 60000;

/** What a person needs to know about a file before printing it. */
// Bump when the checks change, so reports saved by an older version are made again (see Library.report).
export const REPORT_VERSION = 2;

export function fileReport(buf, name) {
  const { size, md5 } = checkPp1Bytes(buf);
  const paras = layerSettings(buf) || [];
  let info = null; try { info = JSON.parse(readEntry(buf, "print_info.json")?.toString("utf8") ?? "null"); } catch {}
  // Bottom layers share the first layer's exposure. Slicers often add transition layers that step down to the normal
  // exposure; the normal exposure is the last layer's, never one taken from the middle of that ramp.
  const exp = (x) => Number(x?.exposure_time);
  let bottom = 0; while (bottom < paras.length && Math.abs(exp(paras[bottom]) - exp(paras[0])) < 0.01) bottom++;
  const normal = paras[paras.length - 1] || {};
  let transition = 0; while (bottom + transition < paras.length - 1 && exp(paras[bottom + transition]) > exp(normal) + 0.01) transition++;
  const why = bottomCheck(buf);
  const mach = machineOf(buf);
  const layerMm = Number(paras[1]?.layer_minheight ?? paras[0]?.layer_thickness) || null;
  return {
    v: REPORT_VERSION, name, size, md5,
    layers: paras.length || info?.model_layers_count || null,
    layerMm,
    heightMm: layerMm && paras.length ? +(layerMm * paras.length).toFixed(2) : null,
    bottomLayers: bottom,
    transitionLayers: transition,
    bottomExposureS: paras[0] ? Number(paras[0].exposure_time) : null,
    exposureS: normal.exposure_time != null ? Number(normal.exposure_time) : null,
    bottomLiftMmS: paras[0]?.zup_speed != null ? Number(paras[0].zup_speed) : null,
    liftMmS: normal.zup_speed != null ? Number(normal.zup_speed) : null,
    liftMm: normal.zup_height != null ? Number(normal.zup_height) : null,
    resinMl: info?.volume ?? null,
    estimateMin: info?.print_time ? Math.round(info.print_time / 60) : null,
    machine: mach?.name ?? null,
    bottomOk: why.length === 0,
    bottomWhy: why,
    hasPreview: !!previewPng(buf),
  };
}

/** The 3D model as a small binary: 4-byte header length + JSON header + Uint16 voxel triples. */
export function modelBinary(model) {
  const head = Buffer.from(JSON.stringify({ ...model, voxels: undefined, count: model.voxels.length / 3 }));
  const len = Buffer.alloc(4); len.writeUInt32LE(head.length);
  const pad = Buffer.alloc((4 - ((4 + head.length) % 4)) % 4, 32);   // keep the voxel data 2-byte aligned
  len.writeUInt32LE(head.length + pad.length);
  return zlib.gzipSync(Buffer.concat([len, head, pad, Buffer.from(model.voxels.buffer, model.voxels.byteOffset, model.voxels.byteLength)]));
}

export class Library {
  constructor(dir, store, model) {
    this.dir = dir; this.store = store; this.model = model;
    this.sending = new Set();                       // files going onto the printer right now
    this.failed = store.get("send-failed", {});     // name -> why it didn't reach the printer (never retried)
    fs.mkdirSync(path.join(dir, "files"), { recursive: true });
    fs.mkdirSync(path.join(dir, "models"), { recursive: true });
  }
  /** A library file's path. Only plain names are accepted, so nothing outside the library folder can be reached. */
  filePath(name) { if (!SAFE_NAME.test(String(name))) throw new Error("Not a library file name."); return path.join(this.dir, "files", name); }
  modelPath(md5) { return path.join(this.dir, "models", `${md5}.bin.gz`); }

  /** Save an uploaded file (bytes) under a plain name. Never overwrites an existing file. */
  add(name, buf) {
    if (!SAFE_NAME.test(name)) throw new Error("Use a plain name: letters, digits, - and _, up to 45 characters, ending .pp1.");
    const report = fileReport(buf, name);
    const p = this.filePath(name);
    if (fs.existsSync(p)) {
      const same = crypto.createHash("md5").update(fs.readFileSync(p)).digest("hex") === report.md5;
      if (!same) throw new Error(`A different file called "${name}" is already in the library. Rename yours.`);
    } else fs.writeFileSync(p, buf, { flag: "wx" });
    this.ensureModel(name, buf, report.md5);
    const prev = this.store.upload(name);
    if (!prev) this.store.saveUpload({ name, size: report.size, md5: report.md5, at: Date.now(), good: false, report, localPath: p });
    this.touched();
    return { ...report, onPrinter: !!prev?.good };
  }
  /** Tell the app the file list changed, so an open Files page reloads it. */
  touched() { if (this.model?.s) { this.model.s.filesAt = Date.now(); this.model.changed(); } }
  sendFailed(name, why) { this.failed = { ...this.failed, [name]: why }; this.store.set("send-failed", this.failed); this.touched();
  }
  ensureModel(name, buf, md5) {
    const mp = this.modelPath(md5);
    if (fs.existsSync(mp)) return mp;
    try {
      const m = buildModel(buf ?? fs.readFileSync(this.filePath(name)));
      if (m) fs.writeFileSync(mp, modelBinary(m));
      return m ? mp : null;
    } catch { return null; }
  }
  /** A saved file's report, checked again if it was made by an older version of the checks. */
  report(u) {
    let r = JSON.parse(u.report || "null");
    if (r && r.v !== REPORT_VERSION && u.local_path && fs.existsSync(u.local_path)) {
      try {
        r = fileReport(fs.readFileSync(u.local_path), u.name);
        this.store.saveUpload({ name: u.name, size: u.size, md5: u.md5, at: u.at, good: !!u.good, report: r, localPath: u.local_path });
      } catch {}
    }
    return r;
  }
  list() {
    return this.store.uploads().map((u) => ({ name: u.name, size: u.size, md5: u.md5, at: u.at, onPrinter: !!u.good, sending: this.sending.has(u.name), sendFailed: this.failed[u.name] ?? null, report: this.report(u), local: !!u.local_path && fs.existsSync(u.local_path) }));
  }
  get(name) { const u = this.store.upload(name); return u && { ...u, report: this.report(u) }; }
  preview(name) { try { return this.store.upload(name) ? previewPng(fs.readFileSync(this.filePath(name))) : null; } catch { return null; } }
  /** The 3D model for a file name (library file, or the running job's file if we have it). */
  modelFor(name) {
    if (!SAFE_NAME.test(String(name))) return null;
    const u = this.store.upload(name);
    if (!u) return null;
    const mp = this.ensureModel(name, null, u.md5);
    return mp && fs.existsSync(mp) ? fs.readFileSync(mp) : null;
  }
}

/** Upload one library file to the printer. Saves the receipt whatever happens. */
export async function sendToPrinter(link, store, lib, name, { onProgress } = {}) {
  const u = store.upload(name);
  if (!u?.local_path || !fs.existsSync(u.local_path)) throw new Error(`"${name}" is not in the library.`);
  if (u.good) throw new Error(`"${name}" is already on the printer.`);
  return link.run(async (s) => {
    const rc = await uploadFile(s, { file: u.local_path, name, onProgress });
    store.saveUpload({ name, size: rc.size, md5: rc.md5, at: Date.now(), good: rc.good, report: JSON.parse(u.report || "null"), localPath: u.local_path });
    store.event("upload", `${name}: ${rc.good ? "on the printer" : `NOT confirmed${rc.error ? ` (${rc.error})` : ""}`}`);
    if (!rc.good) throw new Error(rc.error ? `Upload failed: ${rc.error}. Don't print this file. Send it again under a new name.` : "Upload not confirmed. Don't print this file. Send it again under a new name.");
    return rc;
  });
}

/**
 * Put a newly added file on the printer straight away, so it's there ready to print. Only when the printer is free
 * and nothing else is starting; otherwise it waits in Holdfast and goes onto the printer when a person starts it.
 * One try only: an upload that fails is never retried (the file has to be added again under a new name).
 * Returns "sending", "later", "on-printer" or "failed", and a plain note for whoever added it.
 */
export function sendWhenAdded({ link, store, lib, model, requests, log }, name) {
  const u = store.upload(name);
  if (!u) return { sending: "failed", note: "" };
  if (u.good) return { sending: "on-printer", note: "It's already on the printer, ready to print from Holdfast's Files page." };
  if (lib.failed[name]) return { sending: "failed", note: `It didn't reach the printer earlier (${lib.failed[name]}). Add it again under a new name.` };
  const busy = !link.online || requests?.running || ["starting", "printing", "paused"].includes(model.s.phase) || (model.s.printer.status && model.s.printer.status !== "free");
  if (busy) return { sending: "later", note: "The printer is busy, so it waits in Holdfast and goes onto the printer when the owner starts it from the Files page." };
  if (lib.sending.has(name)) return { sending: "sending", note: "It's going onto the printer now." };
  lib.sending.add(name); lib.touched();
  sendToPrinter(link, store, lib, name)
    .catch((e) => { lib.sendFailed(name, e.message); log?.(`${name} didn't reach the printer: ${e.message}`); model.alert("problem", `${name} didn't reach the printer. Add it again under a new name.`); })
    .finally(() => { lib.sending.delete(name); lib.touched(); });
  return { sending: "sending", note: "It's going onto the printer now, ready for the owner to start from Holdfast's Files page." };
}

/** The pre-print checklist a person ticks on the approval screen. The step itself can't be removed. */
export const CHECKLIST = [
  "The build plate is clean and tight",
  "The vat is clean, locked in, and the film has no cured bits",
  "The resin is stirred and filled past the minimum line",
  "The lid is closed",
];

/** Start requests: anyone can ask; only a person approves. */
export class Requests {
  constructor(store, model, link, lib, { log, watchMs } = {}) { this.store = store; this.model = model; this.link = link; this.lib = lib; this.log = log; this.watchMs = watchMs; this.live = new Map(); }

  create({ file, usb = false, preset = "safe", by = "person", agentName = null }) {
    if (!["safe", "smart"].includes(preset)) throw new Error("preset must be safe or smart");
    const u = usb ? null : this.lib.get(file);
    if (!usb && !u) throw new Error(`"${file}" is not in the library.`);
    const report = u?.report ?? null;
    const warnings = [];
    if (usb) warnings.push("A file on the USB stick can't be checked from here. Use only files sliced with a safe profile.");
    if (report && !report.bottomOk) warnings.push(`Weak bottom layers: ${report.bottomWhy.join("; ")}. The part may cure onto the vat film instead of the plate.`);
    if (!usb && !u.good) warnings.push("This file isn't on the printer yet. It will be sent first.");
    if (this.model.s.vatLock?.on) warnings.push(`Vat lock is on: ${this.model.s.vatLock.reason}`);
    // From Anycubic's P1 instructions: the vat holds 1 L (MAX line) and the level is checked only once, before the
    // print; after a long run, resin above 40 °C should cool to room temperature before the next start.
    const ml = Number(report?.resinMl);
    if (ml > 1000) warnings.push(`This print needs about ${Math.round(ml)} mL of resin, more than the vat holds (1 L). Anycubic says to add resin by hand after about 2 to 3 hours of printing.`);
    else if (ml > 400) warnings.push(`This print needs about ${Math.round(ml)} mL of resin. The printer checks the level only once, before it starts, so fill the vat well (it holds 1 L, up to the MAX line).`);
    const tC = this.model.s.temps?.resin;
    if (tC != null && tC > 40) warnings.push(`The resin is ${Math.round((tC * 9) / 5 + 32)} °F. After a long run, Anycubic says to let it cool to room temperature before the next print.`);
    const r = { id: crypto.randomUUID(), kind: "start", file, createdAt: Date.now(), status: "pending",
      detail: { usb, preset, by, agentName, report, warnings, checklist: CHECKLIST, md5: u?.md5 ?? null, needsTypedName: !!(report && !report.bottomOk) } };
    this.store.saveRequest(r);
    this.live.set(r.id, r);
    this.model.alert("request", by === "agent" ? `${agentName || "Your agent"} asks to start ${file}. Review it in Holdfast.` : `Waiting for you: start ${file}?`, { requestId: r.id });
    this.syncPending();
    return r;
  }
  get(id) {
    const r = this.live.get(id) ?? this.store.request(id);
    if (r?.status === "pending" && Date.now() - r.createdAt > REQUEST_TTL) { r.status = "expired"; this.store.saveRequest(r); this.syncPending(); }
    return r;
  }
  /** Requests still waiting for a person, for the app ("Claude asks to start …") and for get_status. */
  syncPending() {
    this.model.s.requests = [...this.live.values()].filter((r) => r.status === "pending" && Date.now() - r.createdAt <= REQUEST_TTL)
      .map((r) => ({ id: r.id, file: r.file, by: r.detail.by, agentName: r.detail.agentName ?? null, createdAt: r.createdAt }));
    this.model.changed();
  }

  /**
   * A person approves. Checks again, right now: not expired, used once, every box ticked, vat lock off, same file,
   * printer free. Then sends the file if needed and starts it, exactly once.
   */
  async approve(id, { ticked = [], typedName = "", preset } = {}) {
    const r = this.get(id);
    if (!r) throw new Error("No such request.");
    // One start at a time: while an approved start is still sending or starting, nothing else may go.
    if (this.running) throw new Error("Another start is still under way. Wait for it to finish.");
    if (r.status !== "pending") throw new Error(`This request is already ${r.status}.`);
    if (Date.now() - r.createdAt > REQUEST_TTL) { r.status = "expired"; this.store.saveRequest(r); throw new Error("This request expired. Ask again."); }
    if (ticked.length !== CHECKLIST.length || !CHECKLIST.every((c, i) => ticked[i] === true)) throw new Error("Tick every line of the checklist first.");
    if (r.detail.needsTypedName && typedName.trim() !== r.file) throw new Error(`This file has weak bottom layers. Type its name (${r.file}) to start it anyway.`);
    if (this.model.s.vatLock.on) throw new Error(`Vat lock: ${this.model.s.vatLock.reason}`);
    if (["starting", "printing", "paused"].includes(this.model.s.phase)) throw new Error("A print is already running.");
    if (!r.detail.usb && this.lib.sending.has(r.file)) throw new Error("This file is still going onto the printer. Try again in a moment.");
    if (!r.detail.usb && this.lib.failed[r.file]) throw new Error("This file didn't reach the printer. Add it again under a new name.");
    const u = r.detail.usb ? null : this.lib.get(r.file);
    if (!r.detail.usb) {
      if (!u?.local_path || !fs.existsSync(u.local_path)) throw new Error("The library copy is gone.");
      const now = crypto.createHash("md5").update(fs.readFileSync(u.local_path)).digest("hex");
      if (now !== r.detail.md5 || u.md5 !== r.detail.md5) throw new Error("The file changed since the request. Ask again.");
    }
    if (preset !== undefined) {   // the person chose the print options on the same request (Claude's stays the same id)
      if (!["safe", "smart"].includes(preset)) throw new Error("preset must be safe or smart");
      r.detail = { ...r.detail, preset };
    }
    r.status = "approved"; r.decidedAt = Date.now(); this.store.saveRequest(r); this.syncPending();
    this.model.alert("approved", `Start approved: ${r.file}`);
    this.running = true;
    this.run(r).catch(() => {}).finally(() => { this.running = false; });
    return r;
  }
  deny(id) {
    const r = this.get(id);
    if (!r || r.status !== "pending") throw new Error("Nothing to deny.");
    r.status = "denied"; r.decidedAt = Date.now(); this.store.saveRequest(r); this.syncPending();
    return r;
  }

  async run(r) {
    const setStep = (step, extra = {}) => { r.detail = { ...r.detail, step, ...extra }; this.store.saveRequest(r); this.model.changed(); };
    try {
      if (!r.detail.usb && !this.lib.get(r.file).good) {
        setStep("sending", { sent: 0 });
        await sendToPrinter(this.link, this.store, this.lib, r.file, { onProgress: (sent, size) => { r.detail.sent = sent; r.detail.size = size; } });
      }
      setStep("starting");
      const receipt = r.detail.usb ? null : { good: true, size: this.lib.get(r.file).size };
      const out = await this.link.run((s) => startPrint(s, { name: r.file, usb: r.detail.usb, smart: r.detail.preset === "smart", receipt, watchMs: this.watchMs, say: (t) => this.log?.(t) }));
      r.status = "started"; setStep("printing", { settingsOff: out.settingsOff });
      if (out.settingsOff.length) this.model.alert("problem", `The printer kept its own setting for: ${out.settingsOff.join(", ")}. Pause if you don't want this print.`);
    } catch (e) {
      r.status = "failed"; setStep("failed", { error: e.message });
      this.model.alert("problem", e.message);
    }
  }
}

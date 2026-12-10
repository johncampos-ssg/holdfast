// The bridge's own view of the printer, built from the printer's reports. When a print ends, the app shows the end
// photo; "finished" means the printer's program ended, so the owner looks at the plate.
import { EventEmitter } from "node:events";
import { codeText, wifiWord } from "../../protocol/src/index.mjs";

// Phases (the app's states):
//   idle | starting | printing | paused | finished | stopped | error
// After a stopped or failed print, the vat lock asks for a vat check before the next start.
const ACTIVE = new Set(["starting", "printing", "paused"]);
const NORMAL_CODES = new Set([0, 200, 401, 501, 502, 601, 607]);

export class Model extends EventEmitter {
  constructor(store) {
    super();
    this.store = store;
    const saved = store.get("model", {});
    this.s = {
      connection: { state: "starting", since: Date.now(), detail: "" },
      printer: { model: "Anycubic Photon P1", status: null, light: null, parts: null, wifi: null, film: null, usage: null, space: null, peripherals: null, firmware: null },
      options: [],
      temps: { resin: null, target: null, at: null },
      job: null,
      // Older versions had "Did it stick?" states; they become plain "finished", and their lock goes.
      phase: ["unchecked", "held", "dropped", "unsure"].includes(saved.phase) ? "finished" : saved.phase ?? "idle",
      vatLock: /Did it stick|Not sure it held|Nothing on the plate/.test(saved.vatLock?.reason || "") ? { on: false, reason: "" } : saved.vatLock ?? { on: false, reason: "" },
      lastPrint: saved.lastPrint ?? null,
      camera: { available: true, live: false, viewers: 0, detail: "" },
      alerts: [],
    };
    this.printId = saved.printId ?? null;
    // Prints saved before Holdfast kept their start time: take it from the print history.
    if (this.s.lastPrint && this.s.lastPrint.startedAt == null && this.s.lastPrint.id) this.s.lastPrint.startedAt = store.print(this.s.lastPrint.id)?.started_at ?? null;
    this.tempHistory = [];   // [[t, c]] last 3 hours
    this.peel = this.printId && !saved.lastPrint?.cleared ? store.layers(this.printId).map((r) => [r.layer, r.peel]) : [];
    this.lastLayer = this.peel.length ? this.peel[this.peel.length - 1][0] : 0;
    this.t = null;
  }
  snapshot() { return { ...this.s, tempHistory: this.tempHistory, peel: this.peel, printId: this.printId }; }
  persist() { this.store.set("model", { phase: this.s.phase, vatLock: this.s.vatLock, printId: this.printId, lastPrint: this.s.lastPrint }); }
  changed() {
    if (this.t) return;
    this.t = setTimeout(() => { this.t = null; this.emit("change", this.snapshot()); }, 150);
  }
  alert(kind, text, extra = {}) {
    const a = { at: Date.now(), kind, text, ...extra };
    this.s.alerts = [a, ...this.s.alerts].slice(0, 20);
    this.store.event(kind, text);
    this.emit("alert", a);
    this.changed();
  }
  setConnection(c) { this.s.connection = c; this.changed(); }
  setCamera(c) { this.s.camera = { ...this.s.camera, ...c }; this.changed(); }
  setPhase(p) {
    if (this.s.phase === p) return;
    this.s.phase = p; this.persist(); this.emit("phase", p); this.changed();
  }

  /** Feed one printer report. */
  onMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    const d = msg.data || {};
    const P = this.s.printer;
    switch (msg.type) {
      case "status": if (msg.state) { P.status = msg.state; if (msg.state === "free") this.onFree(); } break;
      case "lanInfo": if (d.firmware || d.version) P.firmware = d.firmware || d.version; break;
      case "light": if (Array.isArray(d.lights)) P.light = d.lights.some((l) => l.status) ? 1 : 0; break;
      case "peripherie": if (msg.action === "query") P.peripherals = d; break;
      case "releaseFilm": if (d.times != null) P.film = { ...P.film, times: d.times, layers: d.layers }; break;
      case "autoOperation": if (Array.isArray(d.currentStatus)) this.s.options = d.currentStatus.filter((o) => o.support).map((o) => ({ name: o.name, on: !!o.status, editable: !!o.editable })); break;
      case "properties": this.onProps(d); break;
      case "file":
        if (msg.action === "listVideo" && Array.isArray(d.records)) {
          const v = d.records.filter((r) => !r.is_dir);
          P.videos = { count: v.length, bytes: v.reduce((a, r) => a + (Number(r.fileSize ?? r.size) || 0), 0) };
        }
        break;
      case "print": this.onPrint(msg); break;
      case "video":
        if (msg.msg && /push ended/i.test(msg.msg)) this.setCamera({ live: false });
        break;
      default: return;
    }
    this.changed();
  }

  onProps(d) {
    const P = this.s.printer;
    if (d.resin_temp != null) {
      const c = Number(d.resin_temp);
      this.s.temps = { ...this.s.temps, resin: c, at: Date.now() };
      const now = Date.now();
      if (!this.tempHistory.length || now - this.tempHistory[this.tempHistory.length - 1][0] > 20000) this.tempHistory.push([now, +c.toFixed(2)]);
      this.tempHistory = this.tempHistory.filter(([t]) => now - t < 3 * 3600e3);
    }
    if (d.resin_target_temp != null) this.s.temps.target = Number(d.resin_target_temp);
    if (d.connect) P.parts = d.connect;
    if (d.signal_strength != null) P.wifi = { percent: d.signal_strength, word: wifiWord(d.signal_strength) };
    if (d.times != null || d.layers != null) P.film = { ...P.film, ...(d.times != null && { times: d.times }), ...(d.layers != null && { layers: d.layers }) };
    if (d.exposure_usage != null || d.light_usage != null) P.usage = { ...P.usage, ...(d.exposure_usage != null && { screen: d.exposure_usage }), ...(d.light_usage != null && { uv: d.light_usage }) };
    if (d.free_space != null || d.total_space != null) P.space = { ...P.space, ...(d.free_space != null && { free: d.free_space }), ...(d.total_space != null && { total: d.total_space }) };
  }

  onPrint(msg) {
    const d = msg.data || {};
    const st = String(msg.state || "").toLowerCase();
    if (msg.action === "autoOperation" || msg.action === "monitor") {
      if (this.s.job) this.s.job.checks = (d.checkStatus || []).map((c) => ({ name: c.name, status: c.status }));
      if (!ACTIVE.has(this.s.phase)) this.setPhase("starting");
      return;
    }
    if (!d.filename && !this.s.job) {
      // An idle answer to print/query: nothing running.
      return;
    }
    // The printer keeps reporting the last job ("finished", with its file name) until a new one starts. With no job
    // running, that is old news, not a new print that ended. (A print that ended while we were away is caught by onFree.)
    if (!this.s.job && /finish|complete|stop|cancel|fail|error/.test(st)) return;
    const firstSight = !this.s.job || (d.filename && this.s.job.file !== d.filename);
    if (firstSight && d.filename) this.beginJob(d);
    const j = this.s.job;
    Object.assign(j, {
      ...(d.filename && { file: d.filename }),
      ...(d.curr_layer != null && { layer: Number(d.curr_layer) }),
      ...(d.total_layers != null && { total: Number(d.total_layers) }),
      ...(d.progress != null && { progress: Number(d.progress) }),
      ...(d.remain_time != null && { remainMin: Number(d.remain_time) }),
      ...(d.print_time != null && { elapsedMin: Number(d.print_time) }),
      ...(d.supplies_usage != null && { resinMl: Number(d.supplies_usage) }),
      ...(d.model_hight != null && { heightMm: Number(d.model_hight) }),
      ...(d.z_thick != null && { layerMm: Number(d.z_thick) }),
      ...(d.tensile_value != null && { peel: Number(d.tensile_value) }),
      ...(d.settings && { settings: d.settings }),
      ...(d.task_settings && { taskSettings: d.task_settings }),
      ...(d.slicer && { slicer: d.slicer }),
      state: st || j.state,
      updatedAt: Date.now(),
    });
    if (j.total && j.layer != null && d.progress == null) j.progress = Math.floor((j.layer / j.total) * 100);
    if (j.layer > this.lastLayer && this.printId) {
      this.lastLayer = j.layer;
      this.peel.push([j.layer, j.peel ?? null]);
      this.store.addLayer(this.printId, j.layer, j.peel, this.s.temps.resin);
      this.store.updatePrint(this.printId, { last_layer: j.layer, total_layers: j.total ?? null });
      this.emit("layer", { layer: j.layer, peel: j.peel ?? null, resin: this.s.temps.resin, progress: j.progress });
    }
    // Pause (401), resume (501, 502) and stop (601, 607) answers are normal replies, not problems.
    if (msg.code != null && !NORMAL_CODES.has(Number(msg.code))) {
      j.problem = `code ${msg.code} ${codeText(msg.code)}`.trim();
      if (/wait/.test(st)) this.alert("problem", `The printer is waiting: ${j.problem}. Check its screen.`);
    } else if (msg.code != null) j.problem = null;
    // Phase from the printer's word.
    if (/finish|complete/.test(st)) return this.endJob("finished");
    if (/stop|cancel/.test(st)) return this.endJob("stopped");
    if (/fail|error/.test(st)) return this.endJob("error");
    if (/paus/.test(st)) { if (this.s.phase !== "paused") this.alert("paused", "The print is paused."); return this.setPhase("paused"); }
    if (/copy|preheat|heat|monitor|wait|check/.test(st) || (st === "printing" && !j.layer)) return this.setPhase("starting");
    if (/print|resum/.test(st)) return this.setPhase("printing");
  }

  beginJob(d) {
    this.s.job = { file: d.filename, layer: 0, total: null, progress: 0, startedAt: Date.now(), state: "", checks: [] };
    // Same file still running after a bridge restart: re-attach to the saved print instead of making a new one.
    const prev = this.printId ? this.store.print(this.printId) : null;
    if (prev && prev.file === d.filename && !prev.ended_at) { this.s.job.startedAt = prev.started_at; this.store.event("reattach", `Re-attached to ${d.filename}`); return; }
    // A different file now: the earlier one ended without the printer saying how. Close its record.
    if (prev && !prev.ended_at) this.store.updatePrint(prev.id, { ended_at: Date.now(), end_state: "unknown" });
    this.printId = this.store.startPrint({ file: d.filename, startedAt: Date.now(), total: d.total_layers, settings: d.settings, modelKey: d.filename });
    this.peel = []; this.lastLayer = 0;
    this.persist();
    this.store.event("start", `Printing ${d.filename}`);
  }

  onFree() {
    // We believed a print was running (saved before a bridge restart), but the printer is free: it ended while
    // nobody was watching. We can't know how: it shows as finished, with a note to look at the plate.
    if (!this.s.job && ACTIVE.has(this.s.phase)) {
      const pr = this.printId ? this.store.print(this.printId) : null;
      this.s.job = { file: pr?.file ?? "the last print", layer: pr?.last_layer ?? 0, total: pr?.total_layers ?? null };
      this.alert("problem", "The print ended while Holdfast wasn't watching. Look at the plate.");
      return this.endJob("finished");
    }
    // The printer is free while we still think a job runs: it ended without telling us how.
    if (this.s.job && ACTIVE.has(this.s.phase) && this.s.job.layer > 0) this.endJob(this.s.job.total && this.s.job.layer >= this.s.job.total ? "finished" : "stopped");
    else if (this.s.job && ACTIVE.has(this.s.phase)) this.endJob("stopped");
  }

  endJob(how) {
    const j = this.s.job;
    if (!j) return;
    const at = Date.now();
    this.s.lastPrint = { id: this.printId, file: j.file, how, at, layer: j.layer, total: j.total, startedAt: j.startedAt ?? null, elapsedMin: j.elapsedMin ?? null, peel: j.peel ?? null };
    if (this.printId) this.store.updatePrint(this.printId, { ended_at: at, end_state: how, last_layer: j.layer ?? null });
    this.s.job = null;
    if (how === "finished") {
      this.setPhase("finished");
      this.alert("finished", `${j.file} finished. Have a look at the plate.`, { printId: this.printId, needsPhoto: true });
      this.emit("finished", { printId: this.printId, file: j.file });
    } else {
      this.s.vatLock = { on: true, reason: how === "stopped" ? "The print was stopped. Check the vat for cured bits before the next print." : "The print ended with an error. Check the vat before the next print." };
      this.setPhase(how === "stopped" ? "stopped" : "error");
      this.alert(how, how === "stopped" ? `${j.file} was stopped.` : `${j.file} ended with an error.`, { printId: this.printId });
    }
    this.persist();
  }

  /** A person took the part off the plate: the finished print is done with, and Home moves on to what's next.
   *  Its photo, time-lapse and numbers stay in the print history. */
  plateCleared() {
    if (ACTIVE.has(this.s.phase)) throw new Error("A print is running.");
    if (this.s.vatLock.on) throw new Error(`Check the vat first: ${this.s.vatLock.reason}`);
    this.clearLast();
    this.store.event("plate", "Plate cleared by a person");
    this.setPhase("idle"); this.persist(); this.changed();
  }
  clearLast() { if (this.s.lastPrint) this.s.lastPrint = { ...this.s.lastPrint, cleared: true }; this.peel = []; }

  /** A person ticked: vat out, checked for cured bits, resin filtered. */
  vatChecked() {
    if (ACTIVE.has(this.s.phase)) throw new Error("A print is running.");
    this.s.vatLock = { on: false, reason: "" };
    this.clearLast();
    this.store.event("vat", "Vat checked by a person");
    this.setPhase("idle"); this.persist(); this.changed();
  }
  setPhoto(printId, file) {
    if (printId) this.store.updatePrint(printId, { photo: file });
    if (this.s.lastPrint && this.s.lastPrint.id === printId) this.s.lastPrint.photo = file;
    this.persist(); this.changed();
  }
}

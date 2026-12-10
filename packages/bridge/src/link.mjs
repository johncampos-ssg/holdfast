// The one long-lived connection to the printer, with patient reconnect rules and a command queue.
// Only this file opens a printer session. Everything else asks it.
import { EventEmitter } from "node:events";
import { openSession, queryAll, sleep, takeLock, redact, PROVEN } from "../../protocol/src/index.mjs";

const MIN_BACKOFF = 5000, MAX_BACKOFF = 5 * 60000;
const KICK_WAIT = 60000, KICK_LIMIT = 3, KICK_WINDOW = 2 * 60000;
const REFRESH_MS = 30000;   // temperatures and readings the printer doesn't push by itself

export class PrinterLink extends EventEmitter {
  /** opts: { ip, httpPort, lockFile, log, refreshMs, kickWait, minBackoff } */
  constructor(opts) {
    super();
    this.o = { refreshMs: REFRESH_MS, kickWait: KICK_WAIT, minBackoff: MIN_BACKOFF, ...opts };
    this.s = null;
    this.status = { state: "starting", since: Date.now(), detail: "" };
    this.kicks = [];
    this.queue = Promise.resolve();
    this.cameraWanted = false;
    this.stopped = false;
    this.wake = null;       // resolves the current wait early (release ended, person said "try again")
  }
  log(...a) { this.o.log?.(redact(a.join(" "))); }
  setStatus(state, detail = "", extra = {}) {
    this.status = { state, since: Date.now(), detail, ...extra };
    this.emit("status", this.status);
  }
  get online() { return this.status.state === "online" && !!this.s && !this.s.m.err; }

  async start() {
    if (!this.release) this.freeLock = takeLock(this.o.lockFile, "Another Holdfast bridge or command");
    this.loop().catch((e) => this.log("link loop crashed:", e.message));
  }
  async stop() {
    this.stopped = true; this.wake?.();
    try { this.s?.close(); } catch {}
    this.freeLock?.();
  }
  wait(ms) { return new Promise((r) => { const t = setTimeout(r, ms); this.wake = () => { clearTimeout(t); r(); }; }); }

  async loop() {
    let backoff = this.o.minBackoff;
    while (!this.stopped) {
      if (this.release && Date.now() < this.release.until) {
        const timed = Number.isFinite(this.release.until);
        this.setStatus("released", timed ? "Disconnected for a while so another app can use the printer" : "Disconnected so another app can use the printer", { until: timed ? this.release.until : null });
        await this.wait(Math.min(this.release.until - Date.now(), 24 * 3600e3));   // setTimeout can't wait "forever"
        if (this.stopped) break;
        if (this.release && Date.now() < this.release.until) continue;          // still disconnected
        this.release = null;
        try { this.freeLock = takeLock(this.o.lockFile, "Another Holdfast bridge or command"); }
        catch (e) { this.setStatus("offline", e.message); await this.wait(15000); continue; }
      }
      if (this.held) { this.setStatus("held", this.held); await this.wait(24 * 3600e3); continue; }
      if (!this.o.ip) { this.setStatus("setup", "No printer set up yet."); await this.wait(24 * 3600e3); continue; }
      this.setStatus("connecting");
      let openedAt = 0;
      try {
        this.s = await openSession(this.o.ip, { httpPort: this.o.httpPort });
        if (!PROVEN.modelIds.includes(Number(this.s.info.modelId))) {
          // Only the printer Holdfast is made and tested for. Nothing is sent to any other model.
          this.s.close(); this.s = null;
          this.held = "This isn't an Anycubic Photon P1. Holdfast is made and tested for that printer only, so it won't control this one.";
          continue;
        }
        openedAt = Date.now();
        backoff = this.o.minBackoff;
        this.setStatus("online");
        this.s.m.listeners.add((topic, msg) => this.emit("message", msg, topic));
        this.refreshAll();
        if (this.cameraWanted) this.s.send("video", "video", "startCapture");
        // Every 30 s the fast readings; every 4th time also the slow ones (vat film, UV hours, storage, videos), which
        // the printer never pushes by itself.
        let ticks = 0;
        const refresh = setInterval(() => { if (!this.online) return; if (++ticks % 4) this.refresh(); else this.refreshAll(); }, this.o.refreshMs);
        await new Promise((r) => { if (this.s.m.err) return r(); this.s.m.closeListeners.add(r); });
        clearInterval(refresh);
      } catch (e) {
        this.log("printer connection failed:", e.message);
      }
      const err = this.s?.m.err;
      this.s = null;
      if (this.stopped) break;
      if (this.release) continue;
      if (this.retargeted) { this.retargeted = false; continue; }   // we closed it ourselves to switch printers
      // Kicked: we were connected and the printer closed us (another app took the connection). Don't fight.
      if (openedAt && Date.now() - openedAt > 1000) {
        const now = Date.now();
        this.kicks = this.kicks.filter((t) => now - t < KICK_WINDOW).concat(now);
        this.emit("dropped", err?.message ?? "connection closed");
        if (this.kicks.length >= KICK_LIMIT) {
          this.held = "The printer dropped us 3 times in 2 minutes. Another app may be using it. Waiting for you.";
          continue;
        }
        this.setStatus("kicked", "Another app may have the printer. Trying again in a minute.");
        await this.wait(this.o.kickWait);
        continue;
      }
      this.setStatus("offline", "Can't reach the printer", { retryIn: backoff });
      await this.wait(backoff);
      backoff = Math.min(backoff * 2, MAX_BACKOFF);
    }
  }

  /** A person says "try again now" (after held / offline). */
  retryNow() { this.held = null; this.kicks = []; this.wake?.(); }
  /**
   * Let go of the printer so the maker's app can connect. With `minutes`, come back by itself; without, stay
   * disconnected until a person reconnects (coming back on a timer could knock the other app off mid-job).
   */
  releaseFor(minutes) {
    this.release = { until: minutes ? Date.now() + minutes * 60000 : Infinity };
    this.freeLock?.(); this.freeLock = null;
    try { this.s?.close(); } catch {}
    this.wake?.();
  }
  /** Point the link at a (new) printer address. Closes any current session; never counts as being kicked. */
  setTarget(ip) {
    // Coming back from Disconnect: take the lock again first (it throws if the command line holds it), so nothing
    // changes unless we really get the printer.
    if (!this.freeLock) this.freeLock = takeLock(this.o.lockFile, "Another Holdfast bridge or command");
    this.o.ip = ip; this.held = null; this.kicks = []; this.release = null;
    if (this.s) { this.retargeted = true; try { this.s.close(); } catch {} }
    this.wake?.();
  }
  endRelease() { if (this.release) { this.release.until = 0; this.wake?.(); } }

  refresh() {
    try {
      const { send } = this.s;
      send("status", "status", "query"); send("print", "print", "query"); send("light", "light", "query");
      for (const k of ["resin_temp", "resin_target_temp", "signal_strength", "connect"]) send("properties", "properties", "read", [k]);
    } catch {}
  }
  /** Everything, slow facts included. Read-only questions, over the connection Holdfast already holds. */
  refreshAll() {
    if (!this.online || !this.s) return;
    try { queryAll(this.s); this.s.send("file", "file", "listVideo", { path: "/" }); } catch {}   // the printer's own time-lapses (list only)
  }

  /**
   * Run one command against the live session, one at a time. `urgent` (pause) jumps ahead of waiting commands.
   * Throws "printer offline" if there is no session.
   */
  run(fn, { urgent = false } = {}) {
    const exec = async () => { if (!this.online) throw new Error("The printer is offline right now."); return fn(this.s); };
    if (urgent) return exec();
    const p = this.queue.then(exec, exec);
    this.queue = p.catch(() => {});
    return p;
  }

  setCameraWanted(on) {
    this.cameraWanted = on;
    if (!this.online) return Promise.resolve(null);
    if (!on) { try { this.s.send("video", "video", "stopCapture"); } catch {} return Promise.resolve(null); }
    const s = this.s, t0 = s.m.count;
    s.send("video", "video", "startCapture");
    return s.m.waitFor((x) => x.type === "video" && x.action === "startCapture", 6000, t0).catch(() => sleep(500));
  }
}

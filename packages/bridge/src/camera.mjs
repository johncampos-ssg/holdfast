// Camera relay. The bridge itself opens the printer's FLV stream and pipes the bytes into ffmpeg, so the printer
// only ever sees the bridge's socket (closed cleanly by us) and a crashed ffmpeg can't leak a camera slot.
// Browsers get MJPEG (about 6 pictures a second); stills come from the same process.
// The camera runs on demand: it starts when someone watches or a photo is needed and stops 30 s after the last viewer.
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { CAMERA_PORT } from "../../protocol/src/index.mjs";

const BOUNDARY = "holdfastframe";

export class Camera {
  /** opts: { link, model, ip, port, log, idleMs, fps } */
  constructor(opts) {
    this.o = { idleMs: 30000, fps: 6, ...opts, port: opts.port ?? CAMERA_PORT };   // an unset port must not erase the default
    this.viewers = new Set();
    this.holds = 0;
    this.frame = null; this.frameAt = 0;
    this.ff = null; this.up = null; this.idle = null; this.starting = null;
    this.waiters = new Set();
    this.hasFfmpeg = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;
    if (!this.hasFfmpeg) this.o.model.setCamera({ available: false, detail: "The camera needs ffmpeg on the bridge computer." });
  }
  get running() { return !!this.ff; }
  publish() { this.o.model.setCamera({ live: this.running, viewers: this.viewers.size }); }

  async ensure() {
    clearTimeout(this.idle); this.idle = null;
    if (this.ff || !this.hasFfmpeg) return;
    if (this.starting) return this.starting;
    this.starting = (async () => {
      await this.o.link.setCameraWanted(true);
      for (const p of ["live/0", "flv"]) {
        const ok = await this.openUpstream(p);
        if (ok) break;
      }
    })().finally(() => { this.starting = null; this.publish(); });
    return this.starting;
  }

  openUpstream(streamPath) {
    return new Promise((resolve) => {
      const req = http.get({ host: this.o.link.o.ip, port: this.o.port, path: `/${streamPath}`, timeout: 8000 }, (res) => {
        // The real P1 labels its video "text/plain", so trust the bytes, not the label: a stream starts with "FLV".
        // Anything else (a short "ok" while the stream isn't running) means try the other path.
        res.once("data", (first) => {
          if (first.subarray(0, 3).toString("latin1") !== "FLV") { res.resume(); req.destroy(); return resolve(false); }
          start(first);
        });
        res.once("end", () => resolve(false));
        const start = (first) => {
          const ff = spawn("ffmpeg", ["-loglevel", "error", "-fflags", "nobuffer+igndts+discardcorrupt", "-probesize", "65536", "-analyzeduration", "500000", "-f", "flv", "-i", "pipe:0",
            "-vf", `fps=${this.o.fps}`, "-q:v", "5", "-f", "mjpeg", "pipe:1"], { stdio: ["pipe", "pipe", "ignore"] });
          this.ff = ff; this.up = req;
          ff.stdin.on("error", () => {});
          ff.stdin.write(first);
          res.pipe(ff.stdin);
          let buf = Buffer.alloc(0);
          ff.stdout.on("data", (c) => {
            buf = Buffer.concat([buf, c]); if (buf.length > 8e6) buf = Buffer.alloc(0);   // no picture end in 8 MB: corrupt, start over
            for (;;) {
              const s = buf.indexOf(Buffer.from([0xff, 0xd8])); if (s < 0) { buf = Buffer.alloc(0); break; }
              const e = buf.indexOf(Buffer.from([0xff, 0xd9]), s + 2); if (e < 0) { buf = buf.subarray(s); break; }
              this.onFrame(Buffer.from(buf.subarray(s, e + 2))); buf = buf.subarray(e + 2);
            }
          });
          const end = () => { if (this.ff === ff) { this.ff = null; this.up = null; this.publish(); } };
          ff.on("close", end); ff.on("error", end);
          res.on("end", () => { try { ff.stdin.end(); } catch {} });
          resolve(true);
        };
      });
      req.on("timeout", () => req.destroy(new Error("camera timeout")));
      req.on("error", () => resolve(false));
    });
  }

  onFrame(jpg) {
    this.frame = jpg; this.frameAt = Date.now();
    for (const w of this.waiters) w(jpg);
    this.waiters.clear();
    const head = Buffer.from(`--${BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpg.length}\r\n\r\n`);
    // A slow viewer skips frames instead of piling them up in memory.
    for (const v of this.viewers) { if (v.writableNeedDrain) continue; v.write(head); v.write(jpg); v.write("\r\n"); }
  }

  release() {
    if (this.viewers.size || this.holds) return;
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.shutdown(), this.o.idleMs);
  }
  /** Stop the camera when nobody needs it; `force` (the bridge is exiting) stops it regardless and ends the viewers. */
  shutdown({ force = false } = {}) {
    this.idle = null;
    if (!force && (this.viewers.size || this.holds)) return;
    if (force) for (const v of this.viewers) { try { v.end(); } catch {} }
    // SIGTERM only, never SIGKILL. Closing our upstream socket is what frees the printer's stream.
    try { this.up?.destroy(); } catch {}
    try { this.ff?.kill("SIGTERM"); } catch {}
    this.ff = null; this.up = null;
    this.o.link.setCameraWanted(false);
    this.publish();
  }

  /** Attach an HTTP response as a live MJPEG viewer. */
  async view(req, res) {
    if (!this.hasFfmpeg) { res.writeHead(503, { "Content-Type": "text/plain" }); return res.end("The camera needs ffmpeg on the bridge computer."); }
    if (this.viewers.size >= 8) { res.writeHead(503, { "Content-Type": "text/plain" }); return res.end("Too many people are watching the camera right now."); }
    res.writeHead(200, { "Content-Type": `multipart/x-mixed-replace; boundary=${BOUNDARY}`, "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
    this.viewers.add(res); res.on("error", () => this.viewers.delete(res));
    req.on("close", () => { this.viewers.delete(res); this.publish(); this.release(); });
    this.publish();
    await this.ensure().catch(() => {});
    if (this.viewers.has(res) && this.frame && Date.now() - this.frameAt < 5000) this.onFrameTo(res, this.frame);
  }
  onFrameTo(res, jpg) { res.write(`--${BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpg.length}\r\n\r\n`); res.write(jpg); res.write("\r\n"); }

  /** One fresh picture (JPEG), starting the camera briefly if needed. */
  async still({ fresherThan = 2000, timeout = 15000 } = {}) {
    if (!this.hasFfmpeg) throw new Error("The camera needs ffmpeg on the bridge computer.");
    if (this.frame && Date.now() - this.frameAt < fresherThan) return this.frame;
    this.holds++;
    try {
      await this.ensure();
      return await new Promise((res, rej) => {
        const t = setTimeout(() => { this.waiters.delete(done); rej(new Error("The camera sent no picture.")); }, timeout);
        const done = (jpg) => { clearTimeout(t); res(jpg); };
        this.waiters.add(done);
      });
    } finally { this.holds--; this.release(); }
  }
}

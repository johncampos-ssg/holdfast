// Our own time-lapse. The printer keeps its own videos, but over the network they can only be listed and deleted,
// never downloaded. So the bridge saves one camera frame every few layers during a print and builds an MP4 when the
// print ends, closing on the end photo.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

const TARGET_FRAMES = 240;   // about 10 seconds of video at 24 fps, whatever the print's length

export class Timelapse {
  /** A finished print's video is built by the caller after the end photo (main.mjs); stopped or failed prints here. */
  constructor({ dir, camera, model, store, log }) {
    this.dir = path.join(dir, "timelapse"); this.camera = camera; this.model = model; this.store = store; this.log = log;
    fs.mkdirSync(this.dir, { recursive: true });
    this.busy = false; this.count = 0; this.printId = null;
    model.on("layer", (l) => this.onLayer(l).catch(() => {}));
    model.on("phase", (p) => { if (["stopped", "error"].includes(p)) this.build(this.model.s.lastPrint?.id).catch(() => {}); });
  }
  framesDir(id) { return path.join(this.dir, String(id)); }
  file(id) { return path.join(this.dir, `print-${id}.mp4`); }
  has(id) { return fs.existsSync(this.file(id)); }

  async onLayer({ layer }) {
    const j = this.model.s.job, id = this.model.printId;
    if (!j || !id || this.busy || !this.camera.hasFfmpeg) return;
    const every = Math.max(1, Math.floor((j.total || 1000) / TARGET_FRAMES));
    if (layer % every !== 0 && layer !== 1) return;
    if (this.printId !== id) { this.printId = id; this.count = fs.existsSync(this.framesDir(id)) ? fs.readdirSync(this.framesDir(id)).length : 0; }
    this.busy = true;
    try {
      const jpg = await this.camera.still({ fresherThan: 1500, timeout: 8000 });
      fs.mkdirSync(this.framesDir(id), { recursive: true });
      fs.writeFileSync(path.join(this.framesDir(id), `${String(++this.count).padStart(5, "0")}.jpg`), jpg);
      this.model.s.timelapse = { printId: id, frames: this.count }; this.model.changed();
    } finally { this.busy = false; }
  }

  /** Build the MP4 from the saved frames, ending on the end photo held for 2 seconds. */
  async build(id) {
    if (!id || !fs.existsSync(this.framesDir(id))) return null;
    const frames = fs.readdirSync(this.framesDir(id)).filter((f) => f.endsWith(".jpg")).sort();
    if (frames.length < 2) return null;
    const pr = this.store.print(id);
    const photo = pr?.photo && path.join(path.dirname(this.dir), "photos", path.basename(pr.photo));
    const copies = [];
    const out = this.file(id), tmp = `${out}.part.mp4`;
    try {
      if (photo && fs.existsSync(photo)) {
        let n = frames.length;
        for (let i = 0; i < 48; i++) { const f = path.join(this.framesDir(id), `${String(++n).padStart(5, "0")}.jpg`); copies.push(f); fs.copyFileSync(photo, f); }
      }
      await new Promise((res, rej) => {
        const ff = spawn("ffmpeg", ["-y", "-loglevel", "error", "-framerate", "24", "-i", path.join(this.framesDir(id), "%05d.jpg"),
          "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2", "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p", "-movflags", "+faststart", tmp], { stdio: ["ignore", "ignore", "pipe"] });
        let err = ""; ff.stderr.on("data", (d) => { if (err.length < 4000) err += d; });
        ff.on("error", rej); ff.on("close", (c) => (c === 0 ? res() : rej(new Error(err.trim() || `ffmpeg exit ${c}`))));
      });
    } catch (e) {
      // Leave the print's own frames for a later try; take away what this attempt added.
      for (const f of copies) fs.rmSync(f, { force: true });
      fs.rmSync(tmp, { force: true });
      throw e;
    }
    fs.renameSync(tmp, out);
    fs.rmSync(this.framesDir(id), { recursive: true, force: true });   // the video stays; the frames go
    this.store.updatePrint(id, { timelapse: path.basename(out) });
    if (this.model.s.lastPrint?.id === id) { this.model.s.lastPrint.timelapse = path.basename(out); this.model.persist(); }
    if (this.model.s.timelapse?.printId === id) this.model.s.timelapse = null;   // a newer print may already be recording
    this.model.changed();
    this.store.event("timelapse", `Time-lapse ready for print ${id}`);
    return out;
  }
}

/** Serve a file with byte ranges (iPhone Safari needs them to play video). */
export function sendFileWithRanges(req, res, file, type) {
  const size = fs.statSync(file).size;
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
  if (!m) { res.writeHead(200, { "Content-Type": type, "Content-Length": size, "Accept-Ranges": "bytes", "Cache-Control": "public, max-age=86400" }); return fs.createReadStream(file).pipe(res); }
  let start = m[1] === "" ? Math.max(0, size - Number(m[2])) : Number(m[1]);   // suffix ranges larger than the file mean "all of it"
  let end = m[1] !== "" && m[2] !== "" ? Math.min(Number(m[2]), size - 1) : size - 1;
  if (isNaN(start) || start < 0 || start >= size || end >= size || start > end) { res.writeHead(416, { "Content-Range": `bytes */${size}` }); return res.end(); }
  res.writeHead(206, { "Content-Type": type, "Content-Length": end - start + 1, "Content-Range": `bytes ${start}-${end}/${size}`, "Accept-Ranges": "bytes", "Cache-Control": "public, max-age=86400" });
  fs.createReadStream(file, { start, end }).pipe(res);
}

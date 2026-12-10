// The camera relay against the fake printer, whose stream is labelled "text/plain" like the real P1's.
// Needs ffmpeg; skipped where it isn't installed.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startFakePrinter } from "../../fake-printer/src/index.mjs";

const hasFfmpeg = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;
const MAIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/main.mjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });

test("a camera still comes through even when the stream is labelled text/plain", { skip: !hasFfmpeg && "ffmpeg not installed" }, async () => {
  const fake = await startFakePrinter({ camera: true });
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "holdfast-cam-"));
  const bridge = spawn(process.execPath, [MAIN, "--printer", "127.0.0.1", "--port", String(port), "--data", data], {
    env: { ...process.env, HOLDFAST_PRINTER_HTTP_PORT: String(fake.ports.http), HOLDFAST_PRINTER_CAMERA_PORT: String(fake.ports.camera), HOLDFAST_MIN_BACKOFF_MS: "500" } });
  try {
    for (let i = 0; i < 150; i++) { try { if ((await (await fetch(`${base}/api/v1/health`)).json()).connection === "online") break; } catch {} await sleep(100); }
    const r = await fetch(`${base}/api/v1/camera/still.jpg`);
    assert.equal(r.status, 200);
    const jpg = Buffer.from(await r.arrayBuffer());
    assert.equal(jpg[0], 0xff); assert.equal(jpg[1], 0xd8);   // a real JPEG
  } finally {
    bridge.kill("SIGTERM"); await sleep(300); await fake.close(); fs.rmSync(data, { recursive: true, force: true });
  }
});

test("with no port given, the camera uses the printer's own camera port", async () => {
  const { Camera } = await import("../src/camera.mjs");
  const cam = new Camera({ link: {}, model: { setCamera() {} }, port: undefined });
  assert.equal(cam.o.port, 18088);
});

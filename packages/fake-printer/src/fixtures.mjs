// Synthetic .pp1 files for tests and demo mode. Made from scratch: no real sliced file, no maker's file.
import zlib from "node:zlib";
import { makeZip } from "../../protocol/src/zip.mjs";

/** A small valid PNG of one flat colour (w x h). */
export function flatPng(w = 8, h = 6, rgb = [32, 33, 36]) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: w }, () => rgb).flat())]);
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

/** Deterministic filler bytes (stands in for layer images, so the file has a realistic size). */
function filler(n) {
  const b = Buffer.alloc(n); let x = 2463534242;
  for (let i = 0; i < n; i++) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; b[i] = x & 255; }
  return b;
}

/**
 * A file with a safe bottom: 6 x 30 s bottom layers lifting at 0.67 mm/s. About 1 MB.
 * ramp: that many transition layers stepping down from 30 s to the normal exposure, as real slicers write.
 */
export function safePp1({ layers = 120, ramp = 0, normal = 2.5 } = {}) {
  const exp = (i) => (i < 6 ? 30 : i < 6 + ramp ? +(30 - ((30 - normal) * (i - 5)) / (ramp + 1)).toFixed(2) : normal);
  // Like real files, the transition layers lift slowly too (0.7 to 1 mm/s).
  const lift = (i) => (i < 6 ? 0.67 : i < 6 + ramp ? +(0.67 + (0.33 * (i - 5)) / (ramp + 1)).toFixed(2) : 3);
  const paras = Array.from({ length: layers }, (_, i) => ({ layer_index: i, exposure_time: exp(i), zup_height: 6, zup_speed: lift(i) }));
  return makeZip({
    "layers_controller.conf": JSON.stringify({ count: layers, paras }),
    "preview_images/preview_2.png": flatPng(80, 60, [91, 61, 245]),
    "layer_images.bin": filler(1024 * 1024),
  });
}

/** A file like the maker's factory test: ONE 20 s bottom layer, then 1.8 s, every lift at 6 mm/s. */
export function weakPp1({ layers = 40 } = {}) {
  const paras = Array.from({ length: layers }, (_, i) => ({ exposure_time: i === 0 ? 20 : 1.8, layer_index: i, zup_height: 9, zup_speed: 6 }));
  return makeZip({ "layers_controller.conf": JSON.stringify({ count: layers, paras }) });
}

/**
 * A demo print with real layer pictures, so demo mode can show a part growing in 3D: a hollow, twisting,
 * rounded-square tube on a round raft. The machine description uses the P1's published screen facts.
 */
export function demoPp1({ layers = 300, layerMm = 0.05 } = {}) {
  const mach = { res_x: 13312, res_y: 5120, xy_pixel: 16.8, xy_pixel_y: 24.8, print_xsize: 223.64, print_ysize: 125.98, print_zsize: 230 };
  const pxX = mach.xy_pixel / 1000, pxY = mach.xy_pixel_y / 1000, cx = mach.res_x / 2, cy = mach.res_y / 2;
  const h = 13, r = 4, wall = 2.6, raftR = 21, step = 0.15;
  const inside = (u, v, z) => {
    if (z < 6) return u * u + v * v <= raftR * raftR;
    const t = ((z * layerMm) / (layers * layerMm)) * (Math.PI / 2), c = Math.cos(t), s = Math.sin(t);
    const a = Math.abs(u * c + v * s), b = Math.abs(-u * s + v * c);
    const qx = a - h + r, qy = b - h + r;
    const d = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
    return d <= 0 && d > -wall;
  };
  const files = {};
  const paras = [];
  for (let z = 0; z < layers; z++) {
    paras.push({ layer_index: z, layer_minheight: +(z * layerMm).toFixed(3), layer_thickness: layerMm, exposure_time: z < 6 ? 30 : 2.5, zup_height: 6, zup_speed: z < 6 ? 0.67 : 3 });
    const out = [];
    const emit = (lit, n) => { while (n > 0) { const k = Math.min(n, 4095); out.push(((lit ? 0xf : 0) << 4) | (k >> 8), k & 0xff); n -= k; } };
    let pos = 0;   // pixels already encoded
    const rowSpan = Math.ceil((raftR + 1) / pxY);
    for (let row = Math.floor(cy - rowSpan); row <= Math.ceil(cy + rowSpan); row++) {
      const v = (row - cy) * pxY;
      let on = false, start = 0;
      for (let u = -raftR - 1; u <= raftR + 1; u += step) {
        const hit = inside(u, v, z);
        const col = Math.round(cx + u / pxX);
        if (hit && !on) { on = true; start = col; }
        else if (!hit && on) { on = false; const p0 = row * mach.res_x + start; emit(false, p0 - pos); emit(true, col - start); pos = p0 + (col - start); }
      }
    }
    emit(false, mach.res_x * mach.res_y - pos);
    files[`layer_images/layer_${z}.pw0Img`] = Buffer.from(out);
  }
  return makeZip({
    "anycubic_photon_resins.pwsp": JSON.stringify({ version: "3", machine_type: { name: "Anycubic Photon P1", key_suffix: "pp1", key_image_format: "pw0Img", ...mach } }),
    "layers_controller.conf": JSON.stringify({ count: layers, paras }),
    "print_info.json": JSON.stringify({ model_layers_count: layers, print_time: layers * 9, volume: 6.4 }),
    "preview_images/preview_2.png": flatPng(80, 60, [91, 61, 245]),
    ...files,
  });
}

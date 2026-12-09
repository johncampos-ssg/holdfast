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

/** A file with a safe bottom: 6 x 30 s bottom layers lifting at 0.67 mm/s. About 1 MB. */
export function safePp1({ layers = 120 } = {}) {
  const paras = Array.from({ length: layers }, (_, i) => ({ layer_index: i, exposure_time: i < 6 ? 30 : 2.5, zup_height: 6, zup_speed: i < 6 ? 0.67 : 3 }));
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

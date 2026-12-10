// Offline checks on a sliced .pp1 file before it goes anywhere near a printer.
import fs from "node:fs";
import crypto from "node:crypto";
import { findEocd, readEntry } from "./zip.mjs";

/**
 * Is this a whole, undamaged zip? A cut-off file fails here, before any upload.
 * Returns { size, md5 } or throws with a plain reason.
 */
export function checkPp1Bytes(buf) {
  if (buf.length < 30 || buf.readUInt32LE(0) !== 0x04034b50) throw new Error("Not a .pp1 (zip) file: wrong start or too small.");
  const eocd = findEocd(buf);
  if (eocd < 0 || eocd + 22 > buf.length) throw new Error("The .pp1 (zip) has no end record: cut off or damaged.");
  const cdSize = buf.readUInt32LE(eocd + 12), cdOff = buf.readUInt32LE(eocd + 16);
  if (cdOff + cdSize !== eocd || cdOff + 4 > buf.length || buf.readUInt32LE(cdOff) !== 0x02014b50) throw new Error("The .pp1 (zip) index doesn't line up: damaged file.");
  if (eocd + 22 + buf.readUInt16LE(eocd + 20) !== buf.length) throw new Error("The .pp1 (zip) has extra bytes after its end: damaged file.");
  return { size: buf.length, md5: crypto.createHash("md5").update(buf).digest("hex") };
}

export function checkLocalPp1(file) {
  if (!fs.existsSync(file)) throw new Error(`No such file: ${file}`);
  return checkPp1Bytes(fs.readFileSync(file));
}

// The bottom layers glue the part to the plate. With Intelligent Release OFF the printer lifts at the file's own
// speed, so a file made for the maker's resin + smart features (one 20 s bottom layer, then 1.8 s, every lift at
// 6 mm/s) can leave the whole part cured onto the vat film. Safe profile: 6 x 30 s bottom layers, lifts 0.67 mm/s.
export const MIN_BOTTOM = 3, BOTTOM_S = 10, MAX_BOTTOM_LIFT = 1.5;   // layers, seconds, mm/s

/** Read the per-layer settings (layers_controller.conf), or null. */
export function layerSettings(buf) {
  try { const p = JSON.parse(readEntry(buf, "layers_controller.conf")?.toString("utf8") ?? "null")?.paras; return Array.isArray(p) && p.length ? p : null; }
  catch { return null; }
}

/** Reasons the bottom layers are too weak to hold the part; an empty list means OK. */
export function bottomCheck(fileOrBuf) {
  const buf = Buffer.isBuffer(fileOrBuf) ? fileOrBuf : fs.readFileSync(fileOrBuf);
  const paras = layerSettings(buf);
  if (!paras) return ["can't read its layer settings (layers_controller.conf)"];
  let n = 0; while (n < paras.length && Number(paras[n].exposure_time) >= BOTTOM_S) n++;
  const bottom = paras.slice(0, Math.max(n, MIN_BOTTOM));
  const fast = bottom.filter((x) => Number(x.zup_speed) > MAX_BOTTOM_LIFT);
  const why = [];
  // A missing or unreadable lift speed is not "safe": it is unknown.
  if (bottom.some((x) => !(Number(x.zup_speed) > 0))) why.push("can't read the bottom layers' lift speed");
  if (n < MIN_BOTTOM) why.push(`only ${n} bottom layer${n === 1 ? "" : "s"} of ${BOTTOM_S}+ s (need ${MIN_BOTTOM}+; safe files use 6 x 30 s)`);
  if (fast.length) why.push(`bottom layers lift at up to ${Math.max(...fast.map((x) => Number(x.zup_speed)))} mm/s (need ${MAX_BOTTOM_LIFT} or less; safe files 0.67)`);
  return why;
}

/** The file's own preview picture (PNG), largest first, or null. */
export function previewPng(buf) {
  for (const n of ["preview_images/preview_2.png", "preview_images/preview_1.png", "preview_images/preview_0.png"]) {
    try { const b = readEntry(buf, n); if (b && b.length > 8 && b.readUInt32BE(0) === 0x89504e47) return b; } catch {}
  }
  return null;
}

// Read the layer pictures inside a .pp1 and turn them into a small 3D model of the part (voxels), so the app can
// show the real part growing layer by layer. Everything here is offline: it reads a local file only.
//
// Layer pictures are run-length encoded ("pw0Img"). Facts of the format (one byte at a time):
//   high nibble 0x0 -> black run, length = (low nibble << 8) + next byte
//   high nibble 0xF -> white run, length = (low nibble << 8) + next byte
//   any other n     -> grey (n * 17) run of (low nibble) pixels, one byte only
// Pixels run row by row across the full screen (res_x wide).
import { readEntry, listEntries } from "./zip.mjs";

/** The printer description saved inside the file (resolution, pixel size, build volume), or null. */
export function machineOf(buf) {
  try {
    const j = JSON.parse(readEntry(buf, "anycubic_photon_resins.pwsp")?.toString("utf8") ?? "null");
    const m = j?.machine_type; if (!m) return null;
    return { name: m.name, resX: m.res_x, resY: m.res_y, pxX: m.xy_pixel / 1000, pxY: (m.xy_pixel_y || m.xy_pixel) / 1000,
      sizeX: m.print_xsize, sizeY: m.print_ysize, sizeZ: m.print_zsize };
  } catch { return null; }
}

/**
 * Decode one pw0 layer straight into a coarse occupancy grid (no full-size image is ever built).
 * grid: Uint8Array(gw * gh), cell (cx, cy) covers csx x csy pixels. A cell is "on" if any lit pixel falls in it.
 */
export function pw0IntoGrid(rle, resX, resY, csx, csy, gw, grid) {
  const total = resX * resY;
  let pos = 0;
  const mark = (start, len) => {
    let p = start, end = Math.min(start + len, total);
    while (p < end) {
      const row = Math.floor(p / resX), col = p - row * resX;
      const rowEnd = Math.min(end, (row + 1) * resX), colEnd = rowEnd - row * resX - 1;
      const cy = Math.floor(row / csy);
      for (let cx = Math.floor(col / csx), last = Math.floor(colEnd / csx); cx <= last; cx++) grid[cy * gw + cx] = 1;
      p = rowEnd;
    }
  };
  for (let i = 0; i < rle.length && pos < total; i++) {
    const b = rle[i], code = b >> 4;
    let run = b & 0xf, lit;
    if (code === 0x0 || code === 0xf) { i++; run = i < rle.length ? (run << 8) + rle[i] : total - pos; lit = code === 0xf; }
    else lit = code >= 8;   // grey >= 136: counts as lit (anti-aliased edge)
    if (lit && run) mark(pos, run);
    pos += run;
  }
}

/** Encode a 1-bit image (Uint8Array of 0/1, width w) as pw0, for fixtures and tests. */
export function encodePw0(bits) {
  const out = [];
  let i = 0;
  while (i < bits.length) {
    const v = bits[i]; let n = 1;
    while (i + n < bits.length && bits[i + n] === v && n < 4095) n++;
    out.push(((v ? 0xf : 0x0) << 4) | (n >> 8), n & 0xff);
    i += n;
  }
  return Buffer.from(out);
}

/**
 * Build the part's voxel shell from a .pp1.
 * Returns { cell: [mmX, mmY, mmZ], size: [nx, ny, nz], layersPerSlice, totalLayers, layerMm, origin: [mmX, mmY],
 *           voxels: Uint16Array of (x, y, slice) triples, outer surface only, sorted by slice } or null.
 * maxSlices / maxCells bound the size so a phone can draw it.
 */
export function buildModel(buf, { maxSlices = 220, maxCells = 110, cellMm = 0.5 } = {}) {
  const mach = machineOf(buf);
  // Sizes come from inside the file, so they are untrusted: anything outside what a real printer could have is refused.
  const ok = (v, lo, hi) => Number.isFinite(v) && v >= lo && v <= hi;
  if (!mach || !ok(mach.resX, 1, 32768) || !ok(mach.resY, 1, 32768) || !ok(mach.pxX, 0.001, 10) || !ok(mach.pxY, 0.001, 10)) return null;
  let paras = null;
  try { paras = JSON.parse(readEntry(buf, "layers_controller.conf").toString("utf8")).paras; } catch {}
  if (!Array.isArray(paras) || !paras.length || paras.length > 100000) return null;
  const entries = listEntries(buf), names = new Set(entries.map((e) => e.name));
  const total = paras.length;
  const step = Math.max(1, Math.ceil(total / maxSlices));
  const csx = Math.max(1, Math.round(cellMm / mach.pxX)), csy = Math.max(1, Math.round(cellMm / mach.pxY));
  const gw = Math.ceil(mach.resX / csx), gh = Math.ceil(mach.resY / csy);
  // All sampled slices are held at once: cap their total (a real 16K printer at 0.5 mm cells needs about 25 MB).
  if (gw * gh > 4e6 || gw * gh * Math.ceil(total / step) > 64e6) return null;
  let inflated = 0;

  // Pass 1: one coarse grid per sampled layer (OR of the layers it stands for would be costlier; sampling is enough).
  const slices = [];
  for (let L = 0; L < total; L += step) {
    const n = `layer_images/layer_${L}.pw0Img`;
    if (!names.has(n)) { if (names.has(`layer_images/layer_${L}.pwszImg`)) return null; continue; }   // other encodings: not supported yet
    const g = new Uint8Array(gw * gh);
    const img = readEntry(buf, n, { entries, maxBytes: 16 * 1024 * 1024 });
    if ((inflated += img.length) > 256 * 1024 * 1024) return null;   // a real file's sampled layers are far smaller
    pw0IntoGrid(img, mach.resX, mach.resY, csx, csy, gw, g);
    slices.push({ L, g });
  }
  if (!slices.length) return null;

  // Bounding box of the whole part.
  let x0 = gw, y0 = gh, x1 = -1, y1 = -1;
  for (const { g } of slices) for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) if (g[y * gw + x]) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  if (x1 < 0) return null;
  // Merge cells further if the part is large, so the longest side is at most maxCells.
  const f = Math.max(1, Math.ceil(Math.max(x1 - x0 + 1, y1 - y0 + 1) / maxCells));
  const nx = Math.ceil((x1 - x0 + 1) / f), ny = Math.ceil((y1 - y0 + 1) / f), nz = slices.length;
  const vol = new Uint8Array(nx * ny * nz);
  slices.forEach(({ g }, z) => {
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) if (g[y * gw + x]) vol[z * nx * ny + Math.floor((y - y0) / f) * nx + Math.floor((x - x0) / f)] = 1;
  });
  // Keep only the outer surface: a voxel with at least one empty neighbour.
  const at = (x, y, z) => (x < 0 || y < 0 || z < 0 || x >= nx || y >= ny || z >= nz ? 0 : vol[z * nx * ny + y * nx + x]);
  const out = [];
  for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
    if (!at(x, y, z)) continue;
    if (!at(x - 1, y, z) || !at(x + 1, y, z) || !at(x, y - 1, z) || !at(x, y + 1, z) || !at(x, y, z - 1) || !at(x, y, z + 1)) out.push(x, y, z);
  }
  const layerMm = Number(paras[1]?.layer_minheight ?? paras[0]?.layer_thickness ?? 0.05) || Number(paras[0]?.layer_thickness) || 0.05;
  return {
    cell: [csx * mach.pxX * f, csy * mach.pxY * f, layerMm * step], size: [nx, ny, nz], layersPerSlice: step, totalLayers: total, layerMm,
    origin: [x0 * csx * mach.pxX, y0 * csy * mach.pxY], plate: [mach.sizeX, mach.sizeY], voxels: Uint16Array.from(out),
  };
}

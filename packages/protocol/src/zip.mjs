// A tiny zip reader and a store-only zip writer. A .pp1 sliced file is a zip; we only ever need to read one or two
// small entries out of it (layer settings, preview picture), so there is no dependency and no `unzip` program.
import zlib from "node:zlib";

const EOCD = 0x06054b50, CEN = 0x02014b50, LOC = 0x04034b50;

/** Find the end-of-central-directory record, or -1. */
export function findEocd(buf) {
  const from = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= from; i--) if (buf.readUInt32LE(i) === EOCD) return i;
  return -1;
}

/** List entries: [{ name, method, compSize, size, offset }]. Throws on a damaged index. */
export function listEntries(buf) {
  const eocd = findEocd(buf);
  if (eocd < 0 || eocd + 22 > buf.length) throw new Error("not a zip: no end record");
  const count = buf.readUInt16LE(eocd + 10), cdOff = buf.readUInt32LE(eocd + 16);
  if (cdOff > buf.length) throw new Error("zip index damaged");
  const out = [];
  let p = cdOff;
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== CEN) throw new Error("zip index damaged");
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32);
    if (p + 46 + nameLen > buf.length) throw new Error("zip index damaged");
    out.push({
      name: buf.subarray(p + 46, p + 46 + nameLen).toString("utf8"),
      method: buf.readUInt16LE(p + 10), compSize: buf.readUInt32LE(p + 20), size: buf.readUInt32LE(p + 24),
      offset: buf.readUInt32LE(p + 42),
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

/** No single entry we read is ever bigger than this: a crafted file can't inflate into gigabytes. */
export const MAX_ENTRY = 64 * 1024 * 1024;

/**
 * Read one entry's bytes, or null if it isn't there. `entries` (from listEntries) saves re-reading the index when
 * reading many entries. Every offset is checked against the file, and the output is capped at `maxBytes`.
 */
export function readEntry(buf, name, { entries, maxBytes = MAX_ENTRY } = {}) {
  const e = (entries ?? listEntries(buf)).find((x) => x.name === name);
  if (!e) return null;
  if (e.offset + 30 > buf.length || buf.readUInt32LE(e.offset) !== LOC) throw new Error(`zip entry ${name} damaged`);
  const start = e.offset + 30 + buf.readUInt16LE(e.offset + 26) + buf.readUInt16LE(e.offset + 28);
  if (start + e.compSize > buf.length) throw new Error(`zip entry ${name} damaged`);
  if (e.size > maxBytes || (e.method === 0 && e.compSize > maxBytes)) throw new Error(`zip entry ${name} is too large`);
  const raw = buf.subarray(start, start + e.compSize);
  if (e.method === 0) return Buffer.from(raw);
  if (e.method === 8) {
    try { return zlib.inflateRawSync(raw, { maxOutputLength: maxBytes }); }
    catch { throw new Error(`zip entry ${name} is damaged or too large`); }
  }
  throw new Error(`zip entry ${name} uses an unsupported method (${e.method})`);
}

/** Build a store-only zip from { name: Buffer|string }. Used for test fixtures and demo files. */
export function makeZip(files) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const nameBuf = Buffer.from(name), crc = zlib.crc32(data);
    const loc = Buffer.alloc(30);
    loc.writeUInt32LE(LOC, 0); loc.writeUInt16LE(20, 4); loc.writeUInt16LE(0, 6); loc.writeUInt16LE(0, 8);
    loc.writeUInt16LE(0, 10); loc.writeUInt16LE(0x21, 12); loc.writeUInt32LE(crc, 14);
    loc.writeUInt32LE(data.length, 18); loc.writeUInt32LE(data.length, 22); loc.writeUInt16LE(nameBuf.length, 26);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(CEN, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6); cen.writeUInt16LE(0x21, 14);
    cen.writeUInt32LE(crc, 16); cen.writeUInt32LE(data.length, 20); cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28); cen.writeUInt32LE(offset, 42);
    locals.push(loc, nameBuf, data); centrals.push(cen, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals), end = Buffer.alloc(22);
  const count = Object.keys(files).length;
  end.writeUInt32LE(EOCD, 0); end.writeUInt16LE(count, 8); end.writeUInt16LE(count, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

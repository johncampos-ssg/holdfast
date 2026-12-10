// Everything the bridge remembers, in one SQLite file (Node's built-in node:sqlite, no dependency).
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export function openStore(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(dir, "holdfast.db"));
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS prints (
      id INTEGER PRIMARY KEY, file TEXT, started_at INTEGER, ended_at INTEGER, end_state TEXT,
      verdict TEXT, verdict_at INTEGER, total_layers INTEGER, last_layer INTEGER, settings TEXT, photo TEXT, model_key TEXT);
    CREATE TABLE IF NOT EXISTS layers (print_id INTEGER, layer INTEGER, at INTEGER, peel REAL, resin_c REAL, PRIMARY KEY (print_id, layer));
    CREATE TABLE IF NOT EXISTS uploads (name TEXT PRIMARY KEY, size INTEGER, md5 TEXT, at INTEGER, good INTEGER, report TEXT, local_path TEXT);
    CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, sub TEXT, at INTEGER, label TEXT);
    CREATE TABLE IF NOT EXISTS requests (id TEXT PRIMARY KEY, kind TEXT, file TEXT, created_at INTEGER, status TEXT, decided_at INTEGER, detail TEXT);
    CREATE TABLE IF NOT EXISTS events (at INTEGER, kind TEXT, text TEXT);
    CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
  `);
  try { db.exec("ALTER TABLE prints ADD COLUMN timelapse TEXT"); } catch {}   // added after the first version
  const q = (sql) => db.prepare(sql);
  const s = {
    db,
    get: (k, dflt = null) => { const r = q("SELECT v FROM kv WHERE k = ?").get(k); return r ? JSON.parse(r.v) : dflt; },
    set: (k, v) => q("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(k, JSON.stringify(v)),
    event: (kind, text) => q("INSERT INTO events (at, kind, text) VALUES (?, ?, ?)").run(Date.now(), kind, text),
    events: (limit = 50) => q("SELECT at, kind, text FROM events ORDER BY at DESC LIMIT ?").all(limit),

    startPrint: (p) => Number(q("INSERT INTO prints (file, started_at, total_layers, settings, model_key) VALUES (?, ?, ?, ?, ?)").run(p.file, p.startedAt, p.total ?? null, JSON.stringify(p.settings ?? null), p.modelKey ?? null).lastInsertRowid),
    updatePrint: (id, f) => {
      const cols = Object.keys(f); if (!cols.length) return;
      q(`UPDATE prints SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`).run(...cols.map((c) => (typeof f[c] === "object" && f[c] !== null ? JSON.stringify(f[c]) : f[c])), id);
    },
    print: (id) => q("SELECT * FROM prints WHERE id = ?").get(id),
    prints: (limit = 30) => q("SELECT * FROM prints ORDER BY started_at DESC LIMIT ?").all(limit),
    addLayer: (id, layer, peel, resinC) => q("INSERT OR REPLACE INTO layers (print_id, layer, at, peel, resin_c) VALUES (?, ?, ?, ?, ?)").run(id, layer, Date.now(), peel ?? null, resinC ?? null),
    layers: (id) => q("SELECT layer, at, peel, resin_c FROM layers WHERE print_id = ? ORDER BY layer").all(id),

    upload: (name) => q("SELECT * FROM uploads WHERE name = ?").get(name),
    uploads: () => q("SELECT * FROM uploads ORDER BY at DESC").all(),
    saveUpload: (u) => q("INSERT OR REPLACE INTO uploads (name, size, md5, at, good, report, local_path) VALUES (?, ?, ?, ?, ?, ?, ?)").run(u.name, u.size, u.md5, u.at, u.good ? 1 : 0, JSON.stringify(u.report ?? null), u.localPath ?? null),

    pushSubs: () => q("SELECT endpoint, sub, label FROM push_subs").all().map((r) => ({ ...r, sub: JSON.parse(r.sub) })),
    addPushSub: (sub, label) => q("INSERT OR REPLACE INTO push_subs (endpoint, sub, at, label) VALUES (?, ?, ?, ?)").run(sub.endpoint, JSON.stringify(sub), Date.now(), label ?? null),
    dropPushSub: (endpoint) => q("DELETE FROM push_subs WHERE endpoint = ?").run(endpoint),

    saveRequest: (r) => q("INSERT OR REPLACE INTO requests (id, kind, file, created_at, status, decided_at, detail) VALUES (?, ?, ?, ?, ?, ?, ?)").run(r.id, r.kind, r.file ?? null, r.createdAt, r.status, r.decidedAt ?? null, JSON.stringify(r.detail ?? null)),
    request: (id) => { const r = q("SELECT * FROM requests WHERE id = ?").get(id); return r && { id: r.id, kind: r.kind, file: r.file, createdAt: r.created_at, status: r.status, decidedAt: r.decided_at, detail: JSON.parse(r.detail) }; },
    close: () => db.close(),
  };
  return s;
}

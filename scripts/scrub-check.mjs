#!/usr/bin/env node
// Fails if anything private is about to be committed: home-network or Tailscale addresses, MAC addresses,
// private keys, tokens, sliced print files, or any literal from the private denylist.
//
// The denylist (printer serial, names, hostnames...) is NOT in the repo. It comes from, in order:
//   $HOLDFAST_SCRUB_DENYLIST (the text itself, used by CI from a repository secret), or
//   ~/.config/holdfast/scrub-denylist.txt (one literal per line, # for comments).
//
//   node scripts/scrub-check.mjs            checks every tracked + staged file
//   node scripts/scrub-check.mjs --history  also checks every commit message
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);

const denyText = process.env.HOLDFAST_SCRUB_DENYLIST ?? (() => { try { return fs.readFileSync(path.join(os.homedir(), ".config/holdfast/scrub-denylist.txt"), "utf8"); } catch { return ""; } })();
const deny = denyText.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
if (!deny.length) console.warn("scrub-check: no private denylist found (only the generic patterns are checked)");
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const denyRes = deny.map((d) => ({ d, re: new RegExp(/^\w/.test(d) && /\w$/.test(d) ? `(?<![\\w])${esc(d)}(?![\\w])` : esc(d), "i") }));

// Documentation ranges (192.0.2.x, 198.51.100.x, 203.0.113.x) and loopback are fine; real home ranges are not.
const PATTERNS = [
  ["home-network address", /\b(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3}\b/],
  ["Tailscale address", /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/],
  ["tailnet name", /\b[a-z0-9-]+\.ts\.net\b/i],
  ["MAC address", /\b[0-9a-f]{2}(?::[0-9a-f]{2}){5}\b/i],
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["GitHub token", /\bgh[pousr]_[A-Za-z0-9]{30,}\b/],
  ["Linear key", /\blin_api_[A-Za-z0-9]{20,}\b/],
  ["API key", /\bsk-[A-Za-z0-9_-]{20,}\b/],
];
// Made-up example addresses the setup page and its tests need ("like 192.168.1.50"). Exact matches only.
const EXAMPLES = ["192.168.1.50", "192.168.1.5", "192.168.1.2", "192.168.1.256", "192.168.01.5", "10.0.0.7", "10.1.2.3", "172.16.0.1", "172.16.4.2", "172.31.255.1", "100.64.0.1", "10.999.0.1"];
const EXAMPLE_RE = new RegExp(`(?<!\\d|\\d\\.)(?:${EXAMPLES.map((e) => e.replace(/\./g, "\\.")).join("|")})(?!\\d|\\.\\d)`, "g");
// The redaction code and its test must spell out the patterns they hide; they are checked for the denylist only.
const PATTERN_EXEMPT = new Set(["packages/protocol/src/redact.mjs", "packages/protocol/test/redact.test.mjs", "scripts/scrub-check.mjs"]);

const problems = [];
for (const f of files) {
  if (/\.(pp1|pwmx|pwma|ctb|goo|stl|3mf|step)$/i.test(f)) { problems.push(`${f}: print or model file (never commit these)`); continue; }
  const full = path.join(root, f);
  if (!fs.existsSync(full)) continue;
  const buf = fs.readFileSync(full);
  if (buf.includes(0) && !/\.(woff2?|ttf|png|jpg|ico)$/i.test(f)) { problems.push(`${f}: unexpected binary file`); continue; }
  if (/\.(woff2?|ttf|png|jpg|ico)$/i.test(f)) continue;
  const text = buf.toString("utf8");
  text.split("\n").forEach((line, i) => {
    const bare = line.replace(EXAMPLE_RE, "[example]");
    if (!PATTERN_EXEMPT.has(f)) for (const [what, re] of PATTERNS) if (re.test(bare)) problems.push(`${f}:${i + 1}: ${what}`);
    for (const { re } of denyRes) if (re.test(line)) problems.push(`${f}:${i + 1}: private denylist match`);
  });
  for (const { re } of denyRes) if (re.test(f)) problems.push(`${f}: private denylist match in the file name`);
}
// Pictures can carry text (EXIF, PNG text chunks) that no line scan sees. Tracked PNGs may hold image data only.
const PNG_OK = new Set(["IHDR", "PLTE", "IDAT", "IEND", "tRNS", "gAMA", "cHRM", "sRGB", "bKGD", "pHYs"]);
for (const f of files.filter((x) => /\.png$/i.test(x))) {
  const buf = fs.existsSync(path.join(root, f)) ? fs.readFileSync(path.join(root, f)) : null;
  for (let p = 8; buf && p + 8 <= buf.length;) {
    const len = buf.readUInt32BE(p), type = buf.toString("latin1", p + 4, p + 8);
    if (!PNG_OK.has(type)) { problems.push(`${f}: picture carries a ${type} chunk (text or metadata); strip it`); break; }
    p += 12 + len;
  }
}

if (process.argv.includes("--history")) {
  const git = (...args) => { try { return execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 256e6 }); } catch { return ""; } };
  // Every commit on every branch and tag: messages, and the names and emails of authors and committers.
  const log = git("log", "--all", "--format=%an%n%ae%n%cn%n%ce%n%B");
  for (const { re } of denyRes) if (re.test(log)) problems.push("commit history: private denylist match (a message, or an author or committer name/email)");
  for (const [what, re] of PATTERNS) if (re.test(log.replace(EXAMPLE_RE, "[example]"))) problems.push(`commit history: ${what}`);
  // Every version of every file ever committed, not just today's: something removed later is still public history.
  const blobs = new Map();
  for (const line of git("rev-list", "--all", "--objects").split("\n")) { const [sha, ...name] = line.split(" "); if (sha && name.length) blobs.set(sha, name.join(" ")); }
  for (const [sha, name] of blobs) {
    if (git("cat-file", "-t", sha).trim() !== "blob") continue;
    if (/\.(pp1|pwmx|pwma|ctb|goo|stl|3mf|step)$/i.test(name)) { problems.push(`history: ${name}: print or model file`); continue; }
    if (/\.(woff2?|ttf|png|jpg|ico)$/i.test(name) || name.startsWith("packages/web/vendor/")) continue;
    const text = git("cat-file", "-p", sha);
    for (const { re } of denyRes) if (re.test(text)) problems.push(`history: an old version of ${name}: private denylist match`);
    if (!PATTERN_EXEMPT.has(name)) for (const [what, re] of PATTERNS) if (re.test(text.replace(EXAMPLE_RE, "[example]"))) problems.push(`history: an old version of ${name}: ${what}`);
  }
}

if (problems.length) {
  // Never echo the matched text: the report itself must not leak it.
  console.error(`scrub-check FAILED (${problems.length}):\n  ${[...new Set(problems)].join("\n  ")}`);
  process.exit(1);
}
console.log(`scrub-check ok: ${files.length} files${deny.length ? `, ${deny.length} private literals` : ""}`);

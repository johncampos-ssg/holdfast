#!/usr/bin/env node
// holdfast-direct: talk to the printer directly, one short session per command, no bridge.
// This is the proven command-line tool the bridge grew out of. Once the bridge runs, it holds the same lock, so
// this tool refuses rather than kick the bridge off the printer (the printer takes ONE connection at a time).
//
//   find <ip>                    GET /info only, then save the address
//   status                       query everything, print a summary
//   files                        list files on the printer and the USB stick (read only)
//   space                        free / total space on the printer (read only)
//   timelapse                    list the time-lapse videos saved on the printer (read only)
//   preview <file.pp1> [out.png] the file's own preview picture (offline)
//   light on|off                 the white camera light (not UV)
//   snapshot <out.jpg>           camera still (needs ffmpeg)
//   pause                        pause the current print (always allowed: it is the safe direction)
//   resume --confirmed           a person said resume
//   stop --confirmed             a person said stop
//   upload <file.pp1> [--as <name.pp1>]
//                                send a sliced file to the printer's storage. Never overwrites, never retries;
//                                checks the reply and the listed size; keeps a receipt.
//   start <name.pp1> --local|--usb --confirmed [--minimal] [--smart] [--weak-bottom-ok]
//                                start a print, only after a person ticked the pre-print checklist.
//
// Never sent, whatever the arguments: file delete, OTA, axis moves, release-film reset, print ignore, UV tests.
//
// Environment: HOLDFAST_STATE_DIR (where the printer address, receipts and lock live),
// HOLDFAST_PRINTER_HTTP_PORT and HOLDFAST_START_WATCH_MS (for the fake printer in tests only).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  HTTP_PORT as DEFAULT_HTTP_PORT, CAMERA_PORT, SAFE_NAME, wifiWord, cToF, codeText, redact,
  checkLocalPp1, bottomCheck, previewPng, getInfo, openSession, listFiles, currentTaskId, readProps,
  queryAll, takeLock, sleep, uploadFile, startPrint, PROVEN,
} from "../src/index.mjs";

const defaultStateDir = () => process.platform === "darwin"
  ? path.join(os.homedir(), "Library/Application Support/Holdfast")
  : path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local/share"), "holdfast");
const STATE_DIR = process.env.HOLDFAST_STATE_DIR || defaultStateDir();
const PRINTER = path.join(STATE_DIR, "printer.json");
const LOCK = path.join(STATE_DIR, "holdfast.lock");
const RECEIPTS = path.join(STATE_DIR, "uploads.json");
const HTTP_PORT = Number(process.env.HOLDFAST_PRINTER_HTTP_PORT || DEFAULT_HTTP_PORT);
const START_WATCH_MS = Number(process.env.HOLDFAST_START_WATCH_MS || 1200000);   // 20 min: a cold-vat preheat + checks can take 10+ min

const say = (...a) => console.log(redact(a.join(" ")));
const warn = (...a) => console.error(redact(a.join(" ")));
// Throws instead of exiting, so a refusal inside a session still closes MQTT and frees the lock (finally).
const die = (m) => { throw new Error(m); };
const CHILDREN = new Set();    // helper processes (ffmpeg) to stop if we are interrupted
const ABORT_HOOKS = new Set(); // last words to the printer on Ctrl+C (e.g. stop the camera stream)

async function session(fn) {
  if (!fs.existsSync(PRINTER)) die("No printer address yet: run `holdfast-direct find <ip>` first.");
  const { ip } = JSON.parse(fs.readFileSync(PRINTER, "utf8"));
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const freeLock = takeLock(LOCK, "Another holdfast command");
  let s;
  const onSignal = (sig) => {
    for (const c of CHILDREN) { try { c.kill("SIGTERM"); } catch {} }   // SIGTERM only, never SIGKILL
    for (const h of ABORT_HOOKS) { try { h(); } catch {} }
    s?.close(); freeLock(); warn(`stopped by ${sig}`); process.exit(sig === "SIGTERM" ? 143 : 130);
  };
  process.once("SIGINT", onSignal); process.once("SIGTERM", onSignal);
  try {
    s = await openSession(ip, { httpPort: HTTP_PORT });
    return await fn(s);
  } finally {
    s?.close(); freeLock();
    process.off("SIGINT", onSignal); process.off("SIGTERM", onSignal);
  }
}

// A missing receipts file is empty; a damaged one is an error (never silently wiped).
const readReceipts = () => {
  if (!fs.existsSync(RECEIPTS)) return {};
  try { return JSON.parse(fs.readFileSync(RECEIPTS, "utf8")); } catch { die(`${RECEIPTS} is damaged: fix it by hand before uploading or starting.`); }
};

const toF = (c) => `${cToF(c).toFixed(0)} °F`;

function summary(msgs) {
  const by = {}; for (const { msg } of msgs) by[`${msg.type}/${msg.action}`] = msg;
  const st = Object.values(by).find((x) => x.type === "status");
  const pr = msgs.map((x) => x.msg).filter((x) => x.type === "print" && x.data?.filename).pop() || Object.values(by).find((x) => x.type === "print");
  const props = msgs.filter((x) => x.msg.type === "properties").map((x) => x.msg.data || {}).reduce((a, b) => ({ ...a, ...b }), {});
  const temp = props.resin_temp != null ? toF(props.resin_temp) : "?";
  const target = typeof props.resin_target_temp === "number" ? (props.resin_target_temp > 0 ? `  (heater target ${toF(props.resin_target_temp)})` : "  (heater off)") : "";
  const d = pr?.data || {}, set = d.settings || {};
  const lines = [
    `printer: ${st?.state ?? "?"}   print: ${pr?.state ?? "none"}`,
    d.filename ? `job:     ${d.filename}  layer ${d.curr_layer}/${d.total_layers} (${d.progress}%)  ~${d.remain_time} min left, ${d.print_time ?? "?"} min printed` : null,
    d.filename ? `         resin used ${d.supplies_usage != null ? Number(d.supplies_usage).toFixed(1) + " mL" : "?"}, peel force ${d.tensile_value ?? "?"}, exposure ${set.on_time ?? "?"} s (bottom ${set.bottom_time ?? "?"} s x ${set.bottom_layers ?? "?"}), layer ${d.z_thick ?? "?"} mm` : null,
    pr?.code != null && ![0, 200].includes(pr.code) ? `problem: code ${pr.code} ${codeText(pr.code)}` : null,
    `resin:   ${temp}${target}`,
    props.connect ? `parts:   ${Object.entries(props.connect).map(([k, v]) => `${k} ${v ? "ok" : "MISSING"}`).join(", ")}` : null,
    props.signal_strength != null ? `wifi:    ${props.signal_strength}% (${wifiWord(props.signal_strength)})` : null,
    props.times != null || props.layers != null ? `film:    used ${props.times ?? "?"} times, ${props.layers ?? "?"} layers${by["releaseFilm/get"]?.data?.status === 1 ? " (film OK)" : ""}` : null,
    by["light/query"]?.data?.lights ? `light:   white light ${by["light/query"].data.lights.some((l) => l.status) ? "ON" : "off"}` : null,
  ].filter(Boolean);
  const auto = Object.values(by).find((x) => x.type === "autoOperation")?.data?.currentStatus || [];
  const want = { dynamicRelease: 0, offLightCompensation: 0, smartSpeed: 0, failDetection: 1, resinHeat: 1 };
  const flags = auto.filter((a) => a.support && a.name in want)
    .map((a) => `${a.name} ${a.status ? "ON" : "off"}${a.status !== want[a.name] ? " (safe profile: " + (want[a.name] ? "ON" : "off") + ")" : ""}`);
  if (flags.length) lines.push(`smart:   ${flags.join(", ")}`);
  return lines.join("\n");
}

const [cmd, ...args] = process.argv.slice(2);
// Every command's allowed flags: a typo like --minmal or --confimed stops here instead of being ignored.
const FLAGS = { upload: ["--as"], start: ["--local", "--usb", "--confirmed", "--minimal", "--weak-bottom-ok", "--smart"], resume: ["--confirmed"], stop: ["--confirmed"] };
const badFlag = args.find((x) => x.startsWith("--") && !(FLAGS[cmd] || []).includes(x));
if (badFlag) { warn(`unknown option for ${cmd || "(no command)"}: ${badFlag}`); process.exit(2); }
const confirmed = args.includes("--confirmed");
const need = (c) => { if (!confirmed) die(`${c} needs --confirmed (only after a person said yes to it).`); };

try {
  if (cmd === "find") {
    const ip = args[0] || die("usage: find <ip>");
    const info = await getInfo(ip, HTTP_PORT);
    say(`model: ${info.modelName ?? "?"} (id ${info.modelId ?? "?"}), LAN mode: ${info.ctrlType === "lan" ? "on" : info.ctrlType ?? "?"}`);
    if (!PROVEN.modelIds.includes(Number(info.modelId))) die("That isn't an Anycubic Photon P1, the only printer this tool is made and tested for - not saved.");
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(PRINTER, JSON.stringify({ ip, modelId: info.modelId, saved: new Date().toISOString() }, null, 2), { mode: 0o600 });
    say(`saved the printer's address in ${PRINTER}`);
  } else if (cmd === "status") {
    await session(async (s) => {
      queryAll(s); await sleep(2500);
      if (s.m.err) throw s.m.err;
      say(summary(s.m.msgs));
    });
  } else if (cmd === "files") {
    await session(async (s) => {
      // the printer stays silent unless the listing names a folder
      for (const which of ["listLocal", "listUdisk"]) {
        try { const recs = await listFiles(s, which); say(`${which === "listLocal" ? "printer" : "USB stick"}: ${recs.length} entries`); for (const r of recs) say(`  ${r.is_dir ? "[dir] " : ""}${r.filename}  ${r.size ?? ""}`); }
        catch (e) { say(`${which}: ${e.message}`); }
      }
    });
  } else if (cmd === "space") {
    await session(async (s) => { say(JSON.stringify(await readProps(s, ["free_space", "total_space"]))); });
  } else if (cmd === "upload") {
    const file = path.resolve(args[0] && !args[0].startsWith("--") ? args[0] : die("usage: upload <file.pp1> [--as <name.pp1>]"));
    const name = args.includes("--as") ? args[args.indexOf("--as") + 1] : path.basename(file);
    if (!SAFE_NAME.test(name || "")) die(`Printer-side name "${name}" is not plain: use letters, digits, - and _, up to 45 characters, ending .pp1 (pick one with --as).`);
    checkLocalPp1(file);
    readReceipts();                                   // a damaged receipts file stops us before anything is sent
    await session(async (s) => {
      let last = Date.now();
      const rc = await uploadFile(s, { file, name, say, onProgress: (sent, size) => { if (Date.now() - last > 5000) { last = Date.now(); say(`  sent ${(sent / 1e6).toFixed(1)} of ${(size / 1e6).toFixed(1)} MB`); } } });
      const receipts = readReceipts();                 // every attempt gets a receipt, good or not
      receipts[name] = rc;
      fs.writeFileSync(RECEIPTS + ".tmp", JSON.stringify(receipts, null, 2)); fs.renameSync(RECEIPTS + ".tmp", RECEIPTS);   // atomic
      if (rc.error) die(`UPLOAD FAILED: ${rc.error}. Do not print "${name}". Do not resend under the same name.`);
      say(`printer reply: HTTP ${rc.http} ${JSON.stringify(rc.reply)}`);
      say(`listed on printer: ${rc.listedSize != null ? `${rc.listedSize} bytes` : "NOT FOUND"} (expected ${rc.size})`);
      if (!rc.good) die("UPLOAD NOT CONFIRMED. Do not print this file. Do not resend under the same name.");
      say(`upload confirmed. Receipt saved in ${RECEIPTS}.`);
    });
  } else if (cmd === "start") {
    need("start");
    const name = args[0] && !args[0].startsWith("--") ? args[0] : die("usage: start <name.pp1> --local|--usb --confirmed [--minimal] [--weak-bottom-ok] [--smart]");
    const usb = args.includes("--usb"), local = args.includes("--local");
    if (usb === local) die("Say where the file is: --local (sent with `upload`) or --usb (on the stick).");
    if (!/^[^/\\]{1,100}\.pp1$/.test(name)) die(`"${name}" is not a plain .pp1 file name.`);
    const weakOk = args.includes("--weak-bottom-ok"), smart = args.includes("--smart"), minimal = args.includes("--minimal");
    if (smart && minimal) die("--smart and --minimal can't be combined (--minimal sends no smart options).");
    if (local) {
      // Will the bottom layers hold the part on the plate? Checked on our local copy (same md5 as the upload).
      const rc = readReceipts()[name], src = rc?.from;
      let why = [];                                  // no receipt at all: startPrint refuses it
      if (!rc) {}
      else if (!src || !fs.existsSync(src)) why = ["its local copy is gone, so its bottom layers can't be checked"];
      else if (crypto.createHash("md5").update(fs.readFileSync(src)).digest("hex") !== rc.md5) why = ["its local copy changed since the upload, so the check can't vouch for the printer's copy"];
      else why = bottomCheck(src);
      if (why.length && !weakOk) die(`Not starting "${name}": ${why.join("; ")}.\nThe part may cure onto the vat film instead of the plate. Add --weak-bottom-ok only if you mean it.`);
      if (why.length) say(`WARNING (--weak-bottom-ok): ${why.join("; ")}`);
    } else say("note: a USB file's bottom layers can't be checked from here; use only files sliced with a safe profile.");
    await session(async (s) => {
      const r = await startPrint(s, { name, usb, smart, minimal, receipt: local ? readReceipts()[name] : null, watchMs: START_WATCH_MS, say });
      if (r.settingsOff.length) die("The print is running, but some options differ from ours (see WARNING).");
    });
  } else if (cmd === "timelapse") {
    await session(async (s) => {
      const r = await s.ask("file", "file", "listVideo", { path: "/" });
      if ((r.code != null && r.code !== 200) || !Array.isArray(r.data?.records)) die(`time-lapse list failed: code ${r.code ?? "?"} ${codeText(r.code)}`);
      const vids = r.data.records.filter((x) => !x.is_dir);
      const when = (t) => { const n = Number(t); if (!n) return "????-??-?? ??:??"; const d = new Date(n > 1e12 ? n : n * 1000); return isNaN(d) ? "????-??-?? ??:??" : d.toISOString().slice(0, 16).replace("T", " "); };
      const size = (v) => Number(v.fileSize ?? v.size) || 0;
      for (const v of vids) say(`${when(v.createTime ?? v.timestamp)}  ${(size(v) / 1e6).toFixed(1).padStart(7)} MB  ${v.duration != null ? String(v.duration).padStart(5) + " s" : ""}  ${v.filename}`);
      say(`${vids.length} videos, ${(vids.reduce((a, v) => a + size(v), 0) / 1e6).toFixed(0)} MB (delete old ones on the touchscreen; Holdfast never deletes)`);
    });
  } else if (cmd === "preview") {
    const file = path.resolve(args[0] || die("usage: preview <file.pp1> [out.png]"));
    const out = path.resolve(args[1] || file.replace(/\.pp1$/i, "") + "-preview.png");
    const png = previewPng(fs.readFileSync(file)) || die("No preview picture inside that file.");
    fs.writeFileSync(out, png); say(`saved ${out}`);
  } else if (cmd === "light") {
    const on = args[0] === "on" ? 1 : args[0] === "off" ? 0 : die("usage: light on|off   (the white camera light, not UV)");
    await session(async (s) => {
      const r = await s.control("light", "light", "control", { type: 3, status: on });
      say(`white light ${on ? "on" : "off"}: printer answered ${r.state || ""} code ${r.code ?? "?"} ${codeText(r.code)}`);
    });
  } else if (cmd === "snapshot") {
    const out = path.resolve(args[0] || die("usage: snapshot <out.jpg>"));
    const tmp = out.replace(/(\.\w+)?$/, ".part$1");   // ffmpeg writes here; renamed only when it's a real picture
    await session(async (s) => {
      const startCam = async () => {   // ask for the stream and wait for "initSuccess" (6 s at most)
        const t0 = s.m.count; s.send("video", "video", "startCapture");
        try { await s.m.waitFor((x) => x.type === "video" && x.action === "startCapture", 6000, t0); } catch { await sleep(500); }
      };
      const stopCam = () => { try { s.send("video", "video", "stopCapture"); } catch {} };
      ABORT_HOOKS.add(stopCam);
      const grab = (streamPath) => new Promise((res, rej) => {
        try { fs.rmSync(tmp, { force: true }); } catch {}
        const ff = spawn("ffmpeg", ["-y", "-loglevel", "error", "-fflags", "nobuffer+igndts+discardcorrupt", "-probesize", "65536", "-analyzeduration", "500000", "-f", "flv", "-i", `http://${s.ip}:${CAMERA_PORT}/${streamPath}`, "-frames:v", "1", tmp]);
        CHILDREN.add(ff); ff.on("exit", () => CHILDREN.delete(ff));
        let err = "", grace; ff.stderr.on("data", (d) => (err += d));
        ff.on("error", (e) => { const x = new Error(`ffmpeg not runnable: ${e.message}`); x.fatal = true; rej(x); });
        // SIGTERM only, never SIGKILL; if it ignores SIGTERM, give up waiting
        const t = setTimeout(() => { ff.kill("SIGTERM"); grace = setTimeout(() => { const x = new Error("ffmpeg did not stop after SIGTERM"); x.fatal = true; rej(x); }, 10000); }, 20000);
        ff.on("close", (c) => {
          clearTimeout(t); clearTimeout(grace);
          c === 0 && fs.existsSync(tmp) && fs.statSync(tmp).size > 0 ? res() : rej(new Error(`ffmpeg failed: ${err.trim() || `exit ${c}`}`));
        });
      });
      try {
        await startCam();
        try { await grab("live/0"); }
        catch (e) { if (e.fatal) throw e; warn(`/live/0 failed (${e.message.slice(0, 120)}); trying /flv`); await startCam(); await grab("flv"); }
        fs.renameSync(tmp, out);
        say(`saved ${out}`);
      } finally { stopCam(); ABORT_HOOKS.delete(stopCam); await sleep(300); try { fs.rmSync(tmp, { force: true }); } catch {} }
    });
  } else if (cmd === "pause") {
    await session(async (s) => {
      const taskid = await currentTaskId(s);
      const r = await s.control("print", "print", "pause", taskid != null ? { taskid } : null);
      say(`pause: printer answered ${r.state || ""} code ${r.code ?? "?"} ${codeText(r.code)} ${r.msg || ""}`);
    });
  } else if (cmd === "resume" || cmd === "stop") {
    need(cmd);
    await session(async (s) => {
      const taskid = await currentTaskId(s);
      const r = await s.control("print", "print", cmd, taskid != null ? { taskid } : null);
      say(`${cmd}: printer answered ${r.state || ""} code ${r.code ?? "?"} ${codeText(r.code)} ${r.msg || ""}`);
    });
  } else {
    say(fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1).filter((l, i, a) => a.slice(0, i + 1).every((x) => x.startsWith("//"))).map((l) => l.replace(/^\/\/ ?/, "")).join("\n"));
  }
} catch (e) { warn(e.message); process.exitCode = 1; }

// Upload and start: the two actions that put something on the printer. Shared by the bridge and the direct CLI,
// so the same tests prove both. Neither ever retries: a resend could leave a half-written file or a double start.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { HTTP_PORT, SAFE_NAME, SAFE_TASK_SETTINGS } from "./constants.mjs";
import { codeText } from "./codes.mjs";
import { checkLocalPp1 } from "./pp1.mjs";
import { listFiles, readProps, printerState, sleep } from "./client.mjs";

const die = (m) => { throw new Error(m); };

// One raw POST, the way the maker's desktop app uploads. Always to the session's address (only the path comes from
// the printer).
function postFile(ip, httpPort, uploadUrl, file, name, size, md5hex, onProgress) {
  const p = new URL(uploadUrl);
  if (Number(p.port || 80) !== httpPort || !p.pathname.startsWith("/upload")) throw new Error("unexpected upload URL from the printer");
  const urlPath = p.pathname.replace(/\/?$/, "/") + encodeURIComponent(name);
  return new Promise((res, rej) => {
    const req = http.request({ host: ip, port: httpPort, method: "POST", path: urlPath, timeout: 60000,
      headers: { "Content-Type": "application/octet-stream", "Content-Length": size, md5: md5hex } }, (r) => {
      let b = ""; r.on("data", (d) => { if (b.length < 1e6) b += d; });
      r.on("end", () => { let j = null; try { j = JSON.parse(b); } catch {} res({ http: r.statusCode, body: j, raw: b.slice(0, 300) }); });
    });
    req.on("timeout", () => req.destroy(new Error("upload stalled for 60 s")));
    req.on("error", rej);
    let sent = 0;
    const rs = fs.createReadStream(file);
    rs.on("data", (c) => { sent += c.length; onProgress?.(sent, size); });
    rs.on("error", (e) => req.destroy(e));
    rs.pipe(req);
  });
}

/**
 * Send a local .pp1 to the printer's storage under `name`. Refusals (bad name, busy printer, name taken, too many
 * files, no space) throw BEFORE anything is sent. Once sent, returns a receipt whether good or not; the caller
 * saves it and must not print a file whose receipt isn't good.
 */
export async function uploadFile(s, { file, name, say = () => {}, onProgress } = {}) {
  name ??= path.basename(file);
  if (!SAFE_NAME.test(name || "")) die(`Printer-side name "${name}" is not plain: use letters, digits, - and _, up to 45 characters, ending .pp1.`);
  const { size, md5 } = checkLocalPp1(file);
  const state = await printerState(s);
  if (state !== "free") die(`The printer is "${state}", not free: no upload while it is busy.`);
  const records = await listFiles(s, "listLocal");
  if (records.some((r) => r.filename === name)) die(`"${name}" is already on the printer. Holdfast never overwrites or deletes: send it under a new name.`);
  if (records.filter((r) => !r.is_dir).length >= 45) die("45 or more files on the printer already (it refuses past 50): clear some on the touchscreen first.");
  const sp = await readProps(s, ["free_space", "total_space"]);
  if (typeof sp.free_space !== "number") die("The printer didn't report its free space. Not sending.");
  if (sp.free_space < 2 * size + 100e6) die(`Not enough free space on the printer (${(sp.free_space / 1e6).toFixed(0)} MB free).`);
  say(`sending ${path.basename(file)} as ${name}: ${(size / 1e6).toFixed(2)} MB, md5 ${md5}`);
  let r, after, sendErr = null;
  try { r = await postFile(s.ip, s.httpPort ?? HTTP_PORT, s.creds.fileUploadUrl || `http://${s.ip}:${s.httpPort ?? HTTP_PORT}/upload/`, file, name, size, md5, onProgress); }
  catch (e) { sendErr = e.message; r = { http: null, body: null, raw: "" }; }
  const ok = r.http === 200 && r.body?.code === 200 && r.body?.message === "OK";   // the maker's own success test
  try { after = (await listFiles(s, "listLocal")).find((x) => x.filename === name); } catch {}
  return { name, from: file, size, md5, at: new Date().toISOString(), reply: r.body ?? r.raw, http: r.http, error: sendErr, listedSize: after?.size ?? null, good: ok && after?.size === size };
}

/**
 * Start a print and watch the printer's own account up to layer 1. Sent once, never resent.
 * opts: { name, usb, smart, minimal, receipt (required for local files), watchMs, say }
 * Returns { layer, echoed, settingsOff }. Throws on any refusal or problem (with "Nothing is resent").
 */
export async function startPrint(s, { name, usb = false, smart = false, minimal = false, receipt = null, watchMs = 1200000, say = () => {} }) {
  const { send, m } = s;
  if (smart && minimal) die("--smart and --minimal can't be combined (--minimal sends no smart options).");
  if (!/^[^/\\]{1,100}\.pp1$/.test(name || "")) die(`"${name}" is not a plain .pp1 file name.`);
  const OURS = smart ? { ...SAFE_TASK_SETTINGS, dynamicRelease: 1, offLightCompensation: 1 } : SAFE_TASK_SETTINGS;
  const state = await printerState(s);
  if (state !== "free") die(`The printer is "${state}", not free: refusing to start.`);
  const rec = (await listFiles(s, usb ? "listUdisk" : "listLocal")).find((x) => x.filename === name && !x.is_dir);
  if (!rec) die(`"${name}" is not on the ${usb ? "USB stick" : "printer"}.`);
  if (!usb) {
    if (!receipt?.good) die(`"${name}" has no confirmed upload receipt from Holdfast. Send a fresh copy under a new name.`);
    if (receipt.size !== rec.size) die(`"${name}" on the printer is ${rec.size} bytes, but the receipt says ${receipt.size}. Not starting.`);
  }
  // Every part the printer reports (plate, vat, sensors, screen) must be present before UV comes on.
  const parts = (await readProps(s, ["connect"])).connect || {};
  if (!Object.keys(parts).length) die("The printer didn't report its parts (plate, vat, sensors). Not starting.");
  const missing = Object.entries(parts).filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) die(`The printer reports missing parts: ${missing.join(", ")}. Not starting.`);
  const rt = (await readProps(s, ["resin_temp"])).resin_temp;
  say(`parts: all present. resin: ${rt != null ? `${((rt * 9) / 5 + 32).toFixed(0)} °F` : "?"}`);
  // Ask which print options the printer supports, then send EVERY supported + editable one: ours from the profile,
  // the rest as the printer has them, so nothing is left to chance.
  const t1 = m.count; send("status", "autoOperation", "getStatus");
  const ao = await m.waitFor((x) => x.type === "autoOperation" && Array.isArray(x.data?.currentStatus), 8000, t1);
  if (ao.code != null && ![0, 200].includes(ao.code)) die(`The printer's option list came back with code ${ao.code} ${codeText(ao.code)}. Not starting.`);
  const opts = ao.data.currentStatus;
  if (!opts.length) die("The printer sent an empty option list. Not starting.");
  const nowOn = opts.filter((o) => ["dynamicRelease", "offLightCompensation"].includes(o.name) && o.status).map((o) => o.name);
  if (nowOn.length && !smart) say(`note: the printer's own default has ${nowOn.join(" and ")} ON; this start asks for OFF`);
  if (smart) say("smart: this start asks for Intelligent Release and light-off compensation ON");
  const settings = {};
  for (const o of opts) if (o.support && o.editable) settings[o.name] = o.name in OURS ? OURS[o.name] : o.status;
  const unsupported = Object.keys(OURS).filter((k) => !(k in settings));
  if (unsupported.length) say(`note: the printer doesn't offer ${unsupported.join(", ")} as a print option`);
  if (!("dynamicRelease" in settings) || !("offLightCompensation" in settings)) die("The printer didn't list Intelligent Release / light-off compensation as print options, so we can't set them. Not starting.");
  const filetype = usb ? 2 : 1;
  const data = minimal
    ? { taskid: "-1", filetype, file_key: "", file_name: "", filename: name, filepath: "/", task_settings: { ai_detect: 0, camera_timelapse: 1 } }
    : { taskid: "-1", task_mode: 1, filetype, filename: name, filepath: "/", filesize: rec.size, md5: "", project_type: 1, task_settings: settings };
  say(`starting ${name} from ${usb ? "the USB stick" : "printer storage"} (${rec.size} bytes)\nsending: ${JSON.stringify(data)}`);
  const t0 = m.count, began = Date.now();
  send("print", "print", "start", data);
  // Watch: copying -> printing -> pre-print checks -> first layer. Stop at layer 1, any problem, or the watch time.
  const MUST = smart ? { dynamicRelease: 1, offLightCompensation: 1 } : { dynamicRelease: 0, offLightCompensation: 0 };
  let seen = t0, printingAt = 0, layer = 0, echoed = null, problem = null, settingsOff = [];
  let begunAt = 0;   // any start report (copying/printing): after it, status "free" means the job ended
  while (Date.now() - began < watchMs && layer < 1 && !problem) {
    await sleep(500);
    if (m.err) { problem = `connection dropped: ${m.err.message}`; break; }
    for (const { msg } of m.since(seen)) {
      if (msg.type === "status" && begunAt && msg.state === "free") { problem ||= "the printer went back to free (stopped on its screen?)"; continue; }
      if (!["print", "autoOperation", "buried"].includes(msg.type)) continue;
      const d = msg.data || {};
      const extra = (d.progress != null ? ` ${d.progress}%` : "") + (d.curr_layer != null ? ` layer ${d.curr_layer}` : "") + (d.heating_remain_time != null ? ` heating ${d.heating_remain_time} left` : "");
      if (msg.type === "print" && msg.action === "start" && msg.state) begunAt ||= Date.now();
      const checks = (d.checkStatus || d.currentStatus || []).filter((c) => c.status != null).map((c) => `${c.name}:${c.status}`).join(" ");
      say(`  ${msg.type}/${msg.action} ${msg.state || ""}${extra}${msg.code != null ? ` code ${msg.code} ${codeText(msg.code)}` : ""}${msg.msg ? ` "${msg.msg}"` : ""}${checks ? ` [${checks}]` : ""}`);
      if (msg.code != null && ![0, 200].includes(msg.code)) problem ||= `printer answered code ${msg.code} ${codeText(msg.code)} ${msg.msg || ""}`;
      if (msg.type === "buried" && /error|finish/i.test(msg.action || "")) problem ||= `printer logged ${msg.action}${d.error_code != null ? ` code ${d.error_code} ${codeText(d.error_code)}` : ""}${d.finish_type ? ` (${d.finish_type})` : ""}`;
      if (msg.type === "print" && /fail|stop|cancel|finish|pause|waiting/i.test(msg.state || "")) problem ||= `printer says "${msg.state}"`;
      if (msg.state === "printing" && !printingAt) printingAt = Date.now();
      if (Number(d.curr_layer) > layer) layer = Number(d.curr_layer);
      if (d.task_settings && !echoed) {
        echoed = d.task_settings;
        const want = minimal ? MUST : { ...MUST, ...data.task_settings };
        settingsOff = Object.entries(want).filter(([k, v]) => echoed[k] !== v).map(([k, v]) => `${k}=${k in echoed ? echoed[k] : "missing"} (wanted ${v})`);
        const mustOff = Object.keys(MUST).filter((k) => echoed[k] !== MUST[k]);
        say(settingsOff.length ? `  WARNING: the printer kept its own setting for: ${settingsOff.join(", ")}` : "  print options: as we asked");
        if (mustOff.length) problem ||= `the printer didn't take ${mustOff.join(" and ")} as asked (${smart ? "ON" : "OFF"}). Pause now if you don't want this print`;
      }
    }
    seen = m.count;
  }
  if (!echoed) say("print options: the printer didn't echo them; check the screen");
  if (problem) die(`START PROBLEM: ${problem}. Nothing is resent. Check the printer screen.`);
  if (layer < 1) die(printingAt ? "Still in pre-print checks after the watch time. Check the printer screen; nothing is resent." : "No 'printing' report within the watch time. Check the printer screen; nothing is resent.");
  say(`The printer is on layer ${layer}. Watch the first layers.`);
  return { layer, echoed, settingsOff };
}

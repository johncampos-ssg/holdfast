// Holdfast web app. Live state comes from the bridge as Server-Sent Events; every action is one small POST.
import { drawPeel, drawTemp } from "./charts.js";
history.scrollRestoration = "manual";

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const toF = (c) => (c * 9) / 5 + 32;
const fmtF = (c) => (c == null ? "–" : `${Math.round(toF(c))}`);
const fmtMin = (m) => { if (m == null || isNaN(m)) return "–"; m = Math.max(0, Math.round(m)); const h = Math.floor(m / 60); return h ? `${h} h ${m % 60} min` : `${m} min`; };
const clock = (t) => new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const day = (t) => new Date(t).toLocaleDateString([], { month: "short", day: "numeric" });
const mb = (b) => (b == null ? "–" : b > 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${(b / 1e6).toFixed(1)} MB`);
const ml = (v) => `${Number(v) >= 10 ? Math.round(Number(v)) : Number(v).toFixed(1)} mL`;
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

async function api(path, body, { method } = {}) {
  const res = await fetch(`/api/v1${path}`, { method: method || (body !== undefined ? "POST" : "GET"), headers: body !== undefined ? { "Content-Type": "application/json" } : {}, body: body !== undefined ? JSON.stringify(body) : undefined });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.error || `Something went wrong (HTTP ${res.status}).`);
  return j;
}

let S = null;            // latest snapshot
let peel = [], tempHistory = [];
let scene = null, sceneModelFor = null, view = "3d";

// ---------------- routing ----------------
const TABS = { "/": "now", "/send": "send", "/prints": "prints", "/health": "health", "/setup": "setup" };
function show(tab, push = true) {
  if (push) window.scrollTo(0, 0);   // a new page starts at its top
  for (const v of ["now", "send", "prints", "health", "setup"]) $(`#view-${v}`).hidden = v !== tab;
  for (const a of $$("#menu a")) { if (a.dataset.tab === tab && !a.dataset.scroll) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current"); }
  if (push) history.pushState(null, "", Object.keys(TABS).find((k) => TABS[k] === tab));
  if (tab === "send") loadLibrary();
  if (tab === "prints") loadHistory();
  if (tab === "setup") openSetup();
  if (tab === "now") { requestAnimationFrame(() => { scene?.resize(); drawCharts(); }); setCamera(view === "cam"); } else setCamera(false);
}
for (const a of $$("#menu a, [data-tab-link]")) a.addEventListener("click", (e) => {
  e.preventDefault(); setMenu(false);
  show(a.dataset.tab || a.dataset.tabLink);
  if (a.dataset.scroll) requestAnimationFrame(() => $(`#${a.dataset.scroll}`).scrollIntoView({ block: "start" }));
});
// The menu: one button top right opens the sections; Escape, a tap outside or a choice closes it.
function setMenu(open) {
  $("#menu").hidden = !open; $("#menu-btn").setAttribute("aria-expanded", String(open));
  if (open) ($("#menu a[aria-current]") || $("#menu a")).focus();
}
$("#menu-btn").addEventListener("click", () => setMenu($("#menu").hidden));
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("#menu").hidden) { setMenu(false); $("#menu-btn").focus(); } });
document.addEventListener("pointerdown", (e) => { if (!$("#menu").hidden && !e.target.closest("#menu, #menu-btn")) setMenu(false); });
addEventListener("popstate", () => show(TABS[location.pathname] || "now", false));

// ---------------- live connection ----------------
// The live connection is watched: the bridge sends a ping every 20 s, so if nothing arrives for 50 s (a phone that
// slept, a stalled network), drop it and connect again instead of showing old numbers.
let es = null, lastEvent = Date.now();
setInterval(() => { if (Date.now() - lastEvent > 50000) connect(); }, 10000);
document.addEventListener("visibilitychange", () => { if (!document.hidden && Date.now() - lastEvent > 25000) connect(); });
function connect() {
  try { es?.close(); } catch {}
  lastEvent = Date.now();
  es = new EventSource("/api/v1/events");
  es.addEventListener("ping", () => { lastEvent = Date.now(); });
  es.addEventListener("state", (e) => { lastEvent = Date.now(); const s = JSON.parse(e.data); if (s.peel) peel = s.peel; if (s.tempHistory) tempHistory = s.tempHistory; S = s; render(); });
  es.addEventListener("layer", (e) => {
    lastEvent = Date.now();
    const l = JSON.parse(e.data);
    if (l.peel != null && (!peel.length || peel[peel.length - 1][0] < l.layer)) peel.push([l.layer, l.peel]);
    if (l.resin != null) { const now = Date.now(); if (!tempHistory.length || now - tempHistory[tempHistory.length - 1][0] > 20000) tempHistory.push([now, l.resin]); }
    if (!$("#view-now").hidden) drawCharts();
  });
  // Lost contact with the bridge itself: say so, and don't leave buttons that can't work.
  es.onerror = () => {
    document.body.dataset.conn = "offline"; $("#conn-text").textContent = "Holdfast unreachable";
    $("#headline").textContent = "Can't reach Holdfast"; $("#pause").disabled = true; $("#light").disabled = true;
  };
}

// ---------------- rendering ----------------
const HEAD = {
  idle: "Ready", starting: "Warming up", printing: "Printing", paused: "Paused", finished: "Finished",
  stopped: "Stopped", error: "Ended with an error",
};
const CONN = { setup: "Not set up", starting: "Starting", connecting: "Connecting", online: "Connected", offline: "Offline", kicked: "In use elsewhere", held: "Waiting for you", released: "Disconnected" };

function render() {
  if (!S) return;
  const b = document.body, c = S.connection, j = S.job, phase = S.phase;
  b.dataset.phase = phase; b.dataset.conn = c.state;
  $("#conn-text").textContent = CONN[c.state] || c.state;
  $(".machine-name").textContent = S.demo ? "Demo printer (pretend, not your P1)" : S.setup && !S.setup.configured ? "No printer yet" : S.setup?.model || "Anycubic Photon P1";
  // First run: no printer yet, so the app opens on its setup page (once; the person can still look around).
  if (S.setup && !S.setup.configured && !sentToSetup) { sentToSetup = true; if ($("#view-setup").hidden) show("setup"); }
  b.dataset.demo = S.demo ? "1" : "";

  let head = HEAD[phase] || phase;
  if (c.state === "setup") head = "No printer yet";
  else if (c.state === "offline") head = "Can't reach the printer";
  else if (c.state === "kicked") head = "The printer is in use elsewhere";
  else if (c.state === "held") head = "Waiting for you";
  else if (c.state === "released") head = c.until ? `Disconnected until ${clock(c.until)}` : "Disconnected";
  else if (c.state === "connecting" || c.state === "starting") head = "Connecting to the printer";
  $("#headline").textContent = head;

  const running = j && ["starting", "printing", "paused"].includes(phase);
  // Once a person says the plate is clear, the last print is done with: Home is ready for the next (it stays in Prints).
  const last = !running && S.lastPrint?.cleared ? null : S.lastPrint;
  $("#file").textContent = running ? j.file : last?.file ? `Last print: ${last.file}` : "Nothing printing";
  const pct = running ? (j.progress ?? 0) : ["finished", "stopped", "error"].includes(phase) && last?.total ? Math.round((100 * (last.layer || 0)) / last.total) : null;
  $("#pct").textContent = pct == null ? "0" : String(pct);
  $("#big").style.opacity = pct == null ? 0.18 : "";
  $("#layerline").textContent = running && j.total ? `Layer ${j.layer ?? 0} of ${j.total}` : last?.total ? `${last.layer ?? 0} of ${last.total} layers` : " ";
  $("#eta").textContent = running && j.remainMin != null ? `${fmtMin(j.remainMin)} left, done about ${clock(Date.now() + j.remainMin * 60000)}` : running ? "Working out the time left" : last?.at ? `Ended ${day(last.at)} at ${clock(last.at)}` : " ";

  // the four bars
  const bar = (k, frac, text) => { $(`#g-${k}`).textContent = text; $(`.gauge[data-g="${k}"] i`).style.width = `${Math.max(0, Math.min(1, frac || 0)) * 100}%`; };
  // Between prints, the gauges keep the last print's numbers instead of going blank.
  const lp = !running ? last : null;
  const lpMin = lp ? lp.elapsedMin ?? (lp.startedAt && lp.at ? (lp.at - lp.startedAt) / 60000 : null) : null;
  if (running) bar("layers", j.total ? j.layer / j.total : 0, j.total ? `${j.layer ?? 0} / ${j.total}` : "–");
  else bar("layers", lp?.total ? (lp.layer ?? 0) / lp.total : 0, lp?.total ? `${lp.layer ?? 0} / ${lp.total}` : "–");
  if (running) bar("time", j.elapsedMin != null && j.remainMin != null ? j.elapsedMin / Math.max(1, j.elapsedMin + j.remainMin) : 0, `${fmtMin(j.elapsedMin)} in`);
  else bar("time", lpMin != null ? 1 : 0, lpMin != null ? `${fmtMin(lpMin)} total` : "–");
  const tC = S.temps.resin;
  bar("resin", tC == null ? 0 : (toF(tC) - 59) / (95 - 59), tC == null ? "–" : `${fmtF(tC)} °F`);
  const normal = peel.slice(10).map(([, v]) => Math.abs(v ?? 0));
  const peak = normal.length ? Math.max(...normal) : 0;
  const peelNow = running ? j.peel : !last ? null : lp?.peel ?? peel[peel.length - 1]?.[1] ?? null;   // between prints: the last layer's reading
  bar("peel", peelNow != null && peak ? Math.abs(peelNow) / peak : 0, peelNow != null ? String(peelNow) : "–");

  // notices: problems, alerts, requests in progress
  const n = $("#notice");
  const alert = S.alerts?.[0];
  if (!["online", "released", "setup"].includes(c.state) && c.detail) { n.hidden = false; n.textContent = c.detail; }
  else if (j?.problem) { n.hidden = false; n.innerHTML = `<b>The printer reports a problem:</b> ${esc(j.problem)}. Check its screen.`; }
  else if (S.requests?.find((r) => r.by === "agent")) { const r = S.requests.find((x) => x.by === "agent"); n.hidden = false; n.innerHTML = `<b>${esc(r.agentName || "Your agent")} asks to start ${esc(r.file)}.</b> Nothing starts until you approve. <button class="link-btn" type="button" data-review="${esc(r.id)}">Review</button>`; }
  else if (alert && Date.now() - alert.at < 10 * 60000 && ["problem", "approved", "agent-ask"].includes(alert.kind)) { n.hidden = false; n.textContent = alert.text; }
  else n.hidden = true;

  // pause: always available while something runs
  const pause = $("#pause");
  const busy = S.printer.status && S.printer.status !== "free";   // the printer may be busy before we know the file
  pause.disabled = !(c.state === "online" && phase !== "paused" && (["printing", "starting"].includes(phase) || busy));
  // The Files page's buttons follow the printer: "Printer busy" while a print runs, "Print" after.
  for (const b of $$("[data-print]")) { const off = b.dataset.off === "1"; b.disabled = !!running || off; b.textContent = running ? "Printer busy" : "Print"; }
  // The Files page reloads when files change (an agent sent one, one finished going onto the printer).
  if (S.filesAt !== filesSeen && !$("#view-send").hidden) loadLibrary();
  pause.textContent = phase === "paused" ? "Paused" : "Pause";
  $("#light").disabled = c.state !== "online";
  if (lightWant && (Date.now() > lightWant.until || (S.printer.light === 1) === lightWant.on)) lightWant = null;
  $("#light").setAttribute("aria-pressed", String(lightWant ? lightWant.on : S.printer.light === 1));
  renderConns(running);

  // vat check after a stopped or failed print
  const lock = S.vatLock?.on;
  $("#vatlock").hidden = !lock;
  $("#afterprint").hidden = !(phase === "finished" && !lock);
  if (lock) $("#vat-reason").textContent = S.vatLock.reason;

  if (!$("#view-setup").hidden) renderSetupIntro();
  renderAgents();
  renderSlab(running, pct);
  renderFacts();
  if (!$("#view-now").hidden) drawCharts();
}

function renderSlab(running, pct) {
  const j = S.job, phase = S.phase, last = !running && S.lastPrint?.cleared ? null : S.lastPrint;
  const photo = last?.photo && last?.id && !running;
  const replay = last?.timelapse && last?.id && !running;
  $('.seg [data-view="replay"]').hidden = !replay;
  if (!replay && view === "replay") setView("3d");
  const rv = $("#replay");
  if (replay && view === "replay") { rv.hidden = false; const want = `/api/v1/prints/${last.id}/timelapse.mp4?f=${encodeURIComponent(last.timelapse)}`; if (!rv.src.endsWith(want)) { rv.src = want; rv.poster = last.photo ? `/api/v1/prints/${last.id}/photo.jpg` : ""; rv.play().catch(() => {}); } }
  else if (!rv.hidden) { rv.pause(); rv.hidden = true; }
  $('.seg [data-view="photo"]').hidden = !photo;
  // When a print ends, open on the end photo once: it shows how the plate came out.
  if (photo && phase === "finished" && shownPhotoFor !== last.photo) { shownPhotoFor = last.photo; setView("photo"); }
  if (!photo && view === "photo") setView("3d");
  const ep = $("#endphoto");
  if (photo && view === "photo") { ep.hidden = false; const want = `/api/v1/prints/${last.id}/photo.jpg?f=${encodeURIComponent(last.photo)}`; if (!ep.src.endsWith(want)) ep.src = want; }
  else ep.hidden = true;
  const file = running ? j.file : last?.file;
  const cap = $("#slab-caption");
  if (view === "cam") cap.innerHTML = S.camera.available ? (S.camera.live ? `<span class="live-dot" aria-hidden="true"></span><b>Live</b> from the printer's camera` : "<b>Camera</b> starting") : esc(S.camera.detail);
  else if (view === "replay") cap.innerHTML = `<b>Time-lapse</b> of ${esc(last?.file ?? "the last print")}`;
  else if (!ep.hidden) cap.innerHTML = `<b>End photo</b> taken with the light on, plate raised`;
  else cap.innerHTML = file ? `<b>${esc(file)}</b> ${running ? `layer ${j.layer ?? 0}${j.total ? ` of ${j.total}` : ""}` : ""}${sceneModelFor === file ? "" : sceneModelFor === `none:${file}` ? " <span>(no 3D model for this file)</span>" : ""}` : "The build plate, parked";
  if (!scene) return;
  if (!file && sceneModelFor) { sceneModelFor = null; scene.setModel(null); }   // the plate was cleared
  // Ask for a file's 3D model once. A print started on the touchscreen or another app has none: remember that,
  // instead of asking again on every update.
  if (file && ![file, `loading:${file}`, `none:${file}`].includes(sceneModelFor)) {
    sceneModelFor = `loading:${file}`;
    import("./scene.js").then(({ loadModel }) => loadModel(`/api/v1/files/${encodeURIComponent(file)}/model.bin`))
      .then((m) => { scene.setModel(m); sceneModelFor = m ? file : `none:${file}`; render(); })
      .catch(() => { scene.setModel(null); sceneModelFor = `none:${file}`; });
  }
  const mode = running ? (phase === "paused" ? "paused" : "printing") : phase === "finished" ? "finished" : "idle";
  scene.update({ mode, layer: running ? j.layer : mode === "finished" ? last?.layer ?? last?.total : 0, total: running ? j.total : last?.total, layerMm: j?.layerMm });
}

function renderFacts() {
  const j = S.job, st = j?.settings || {}, P = S.printer;
  const row = (k, v) => (v == null || v === false || v === "" ? "" : `<dt>${esc(k)}</dt><dd>${v}</dd>`);
  // The recipe: bottom layers against normal layers, side by side, then the rest.
  const s = (x, u) => (x == null ? "–" : `${x}<small> ${u}</small>`);
  const bottomN = Number(st.bottom_layers ?? NaN);
  $("#recipe").innerHTML = j ? `
    <thead><tr><th scope="col"><span class="sr">Setting</span></th><th scope="col">Bottom</th><th scope="col">Normal</th></tr></thead>
    <tbody>
      <tr><th scope="row">Layers</th><td>${isNaN(bottomN) ? "–" : bottomN}</td><td>${j.total && !isNaN(bottomN) ? j.total - bottomN : "–"}</td></tr>
      <tr><th scope="row">Exposure</th><td>${s(st.bottom_time, "s")}</td><td>${s(st.on_time, "s")}</td></tr>
      <tr><th scope="row">Light-off wait</th><td colspan="2">${s(st.off_time, "s")}</td></tr>
      <tr><th scope="row">Lift</th><td colspan="2">${st.z_up_height != null ? `${st.z_up_height}<small> mm at </small>${st.z_up_speed}<small> mm/s</small>` : "–"}</td></tr>
      <tr><th scope="row">Retract</th><td colspan="2">${s(st.z_down_speed, "mm/s")}</td></tr>
    </tbody>` : "";
  $("#recipe").hidden = !j;
  $("#settings").innerHTML = j ? [
    row("Layer height", j.layerMm != null ? `${j.layerMm} mm` : null),
    row("Part height", j.heightMm != null ? `${j.heightMm} mm` : null),
    row("Resin used", j.resinMl != null ? `${j.resinMl.toFixed(1)} mL` : null),
    row("Sliced with", j.slicer ? esc(j.slicer) : null),
  ].join("") : `<dt>Now</dt><dd>Nothing printing. The recipe of the running print shows here.</dd>`;

  // Printer options: what each one does, whether it is on, and whether it matches the safe profile.
  const OPT = {
    dynamicRelease: ["Intelligent Release", "The printer picks its own lift speeds instead of the file's slow ones.", 0, "smart"],
    offLightCompensation: ["Light-off compensation", "The printer changes the wait between layers by itself. Anycubic says it can add 20 to 50% to a solid print.", 0, "smart"],
    platformOffsetComp: ["Z bottom compensation", "Shifts the first layers, which weakens the layers that hold the part.", 0, "smart"],
    autoTop: ["Raise plate at the end", "Lifts the plate to the top when the print ends.", null, "smart"],
    failDetection: ["Failure detection", "Watches the peel sensor for a part that came off.", 1, "help"],
    resinHeat: ["Resin heater", "Keeps the resin warm so it cures evenly.", 1, "help"],
    camera_timelapse: ["Time-lapse", "Saves a video on the printer. It fills the printer's storage.", null, "help"],
    FileVerification: ["File check", "Checks the file before printing.", null, "help"],
  };
  const ts = j?.taskSettings;
  const order = Object.keys(OPT);
  const opts = (S.options || []).filter((o) => o.name in OPT).sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name));
  const item = (o) => {
    const [name, what, safe] = OPT[o.name];
    const on = ts && o.name in ts ? !!ts[o.name] : o.on;
    const differs = safe != null && Number(on) !== safe;
    return `<li class="${on ? "on" : "off"}${differs ? " differs" : ""}">
      <span class="sw" aria-hidden="true"></span>
      <span class="sw-name">${esc(name)}</span>
      <span class="sw-state">${on ? "On" : "Off"}</span>
      <span class="sw-what">${esc(what)}${differs ? ` <b>The safe profile has it ${safe ? "on" : "off"}.</b>` : ""}</span>
    </li>`;
  };
  const group = (key, title) => { const g = opts.filter((o) => OPT[o.name][3] === key); return g.length ? `<li class="sw-group">${title}</li>${g.map(item).join("")}` : ""; };
  $("#options").innerHTML = opts.length ? group("smart", "Smart features") + group("help", "Checks and helpers") : `<li class="sw-wait">Shown once the printer reports them.</li>`;
  const nDiff = opts.filter((o) => { const safe = OPT[o.name][2]; const on = ts && o.name in ts ? !!ts[o.name] : o.on; return safe != null && Number(on) !== safe; }).length;
  $("#options-sum").textContent = !opts.length ? "" : nDiff ? `${nDiff} differ${nDiff === 1 ? "s" : ""} from the safe profile` : "All match the safe profile";
  $("#options-sum").className = `opts-sum${nDiff ? " warn" : ""}`;

  const t = S.temps;
  $("#temp-now").textContent = fmtF(t.resin);
  // Anycubic: the preheat target applies only before printing; while printing the heater keeps 20-30 °C (68-86 °F).
  // After a long run, resin above 40 °C (104 °F) should cool before the next start.
  const tn = $("#temp-note"), phase = S.phase, printingNow = ["printing", "paused"].includes(phase);
  let note = " ", warn = false;
  if (t.resin == null) note = " ";
  else if (phase === "starting" && t.target) note = `Preheating to ${fmtF(t.target)} °F before the first layer`;
  else if (printingNow && t.resin < 20) { note = "Below 68 °F. Cold resin flows back slowly; the heater should be switching on."; warn = true; }
  else if (printingNow && t.resin > 30) note = "Above 86 °F after a warm preheat. It drifts down while printing; that's normal.";
  else if (printingNow) note = "Normal. While printing, the heater keeps it between 68 and 86 °F.";
  else if (t.resin > 40) { note = "Above 104 °F. Let it cool to room temperature before the next print."; warn = true; }
  else note = t.target ? `Heater warming to ${fmtF(t.target)} °F` : "Heater idle";
  tn.textContent = note; tn.classList.toggle("warn", warn);

  // Health: what the printer says about itself, as a ledger like the options. Holdfast asks again every 2 minutes.
  const parts = P.parts ? Object.entries(P.parts) : [];
  const PART = { tension_sensor: "peel sensor", screen: "screen", print_platform: "build plate", resin_tank: "vat" };
  const missing = parts.filter(([, v]) => !v).map(([k]) => PART[k] || k);
  const line = (name, value, what, { cls = "", meter = null } = {}) => value == null ? "" : `<li class="${cls}">
      <span class="sw-name">${name}</span><span class="sw-state">${value}</span>
      ${meter != null ? `<span class="meter" aria-hidden="true"><i data-w="${Math.max(0, Math.min(1, meter))}"></i></span>` : ""}
      ${what ? `<span class="sw-what">${what}</span>` : ""}</li>`;
  // Three ledgers side by side; a group with nothing to show yet says so instead of vanishing.
  const col = (title, rows) => `<div class="band-col"><h3>${title}</h3><ul class="switches ledger">${rows.join("") || `<li class="sw-wait">Shown once the printer reports it.</li>`}</ul></div>`;
  const sp = P.space, tl = S.timelapse, cam = S.camera, fw = P.firmware, tested = S.proven?.firmware || [];
  const oldFw = fw && tested.length && !tested.includes(fw);
  const html = [
    col("Parts and wear", [
      line("Parts", !parts.length ? null : missing.length ? `Missing: ${esc(missing.join(", "))}` : "All present",
        missing.length ? "Not detected. Check it is seated properly." : "Plate, vat, screen and peel sensor.", { cls: missing.length ? "bad" : "" }),
      line("Vat film", P.film?.layers != null ? `${P.film.layers.toLocaleString()} layers` : null,
        P.film?.times != null ? `${P.film.times} print${P.film.times === 1 ? "" : "s"} since the printer's film counter was reset.` : ""),
      line("UV light", P.usage?.uv != null ? `${Number(P.usage.uv).toFixed(1)} hours` : null, "Total time the UV light has been on."),
      line("Screen", P.usage?.screen != null ? `${P.usage.screen}` : null, "The printer's own counter. Anycubic doesn't say its unit."),
    ]),
    col("Storage and software", [
      line("Storage", sp?.free != null ? `${mb(sp.free)} free <small>of ${mb(sp.total)}</small>` : null, "", { meter: sp?.total ? 1 - sp.free / sp.total : null }),
      line("Printer's videos", P.videos ? `${P.videos.count} <small>${mb(P.videos.bytes)}</small>` : null, "From its own Time-lapse option. Delete old ones on its screen."),
      line("Firmware", fw ? esc(fw) : null, oldFw ? `Holdfast was tested on ${esc(tested.join(", "))} only.` : "The version Holdfast is tested on.", { cls: oldFw ? "differs" : "" }),
    ]),
    col("Camera and network", [
      line("Camera", cam.available ? (cam.live ? (cam.viewers ? `Live <small>${cam.viewers} watching</small>` : "On <small>nobody watching</small>") : "Ready") : "Off", cam.available ? "" : esc(cam.detail)),
      line("Holdfast time-lapse", tl?.frames ? `Recording <small>${tl.frames} pictures</small>` : S.lastPrint?.timelapse ? "Ready" : "Next print",
        tl?.frames ? "From the camera. Watch it under Replay after the print." : S.lastPrint?.timelapse ? "The last print's is under Replay." : "Made from the camera during every print."),
      line("Wi-Fi", P.wifi ? `${P.wifi.word} <small>${P.wifi.percent}%</small>` : null, "", { meter: P.wifi ? P.wifi.percent / 100 : null }),
    ]),
  ].join("");
  const sum = `${missing.length ? `<span class="bad">Missing: ${esc(missing.join(", "))}</span>. ` : ""}What the printer reports about itself, asked again every 2 minutes.`;
  if ($("#health-sum").innerHTML !== sum) $("#health-sum").innerHTML = sum;
  // At a glance on Now: the four that change or need a person.
  const cell = (k, v, cls = "") => (v == null ? "" : `<div class="${cls}"><dt>${k}</dt><dd>${v}</dd></div>`);
  const glance = [
    cell("Parts", !parts.length ? null : missing.length ? `Missing: ${esc(missing.join(", "))}` : "All present", missing.length ? "bad" : ""),
    cell("Vat film", P.film?.layers != null ? `${P.film.layers.toLocaleString()} <small>layers</small>` : null),
    cell("Storage", sp?.free != null ? `${mb(sp.free)} <small>free</small>` : null),
    cell("Wi-Fi", P.wifi ? `${P.wifi.word} <small>${P.wifi.percent}%</small>` : null),
  ].join("") || `<div><dt>Printer</dt><dd><small>Shown once the printer reports it.</small></dd></div>`;
  if ($("#health-glance").innerHTML !== glance) $("#health-glance").innerHTML = glance;
  // Maintenance, from Anycubic's P1 schedule: a countdown per job (big thin number, a bar of the interval used up),
  // amber once it's due. Done dates are kept by the bridge; the film follows the printer's own count.
  const M = S.maintenance || {}, DAY = 864e5;
  const job = (key, when, name, what, days) => {
    const at = M[key], left = at ? Math.ceil((at + days * DAY - Date.now()) / DAY) : null;
    const state = at == null ? "unset" : left <= 0 ? "due" : "ok";
    const used = at == null ? 0 : Math.min(1, (Date.now() - at) / (days * DAY));
    const count = at == null
      ? `<p class="mjob-count mjob-unset">Not tracked yet</p>`
      : `<p class="mjob-count"><span class="mjob-num">${Math.abs(left)}</span><span class="mjob-unit">${left > 0 ? `day${left === 1 ? "" : "s"} left` : left === 0 ? "due today" : `day${left === -1 ? "" : "s"} overdue`}</span></p>`;
    return `<article class="mjob ${state}">
      <p class="mjob-when">${when}</p><h3 class="mjob-name">${name}</h3>
      ${count}
      <span class="mjob-bar" aria-hidden="true"><i data-w="${used}"></i></span>
      <p class="mjob-what">${what}</p>
      <div class="mjob-foot"><span class="mjob-last">${at ? `Last done ${day(at)}` : "Done it recently? Mark it to start the clock."}</span>
        <button class="btn btn-quiet mjob-done" type="button" data-maint="${key}">Mark done today</button></div>
    </article>`;
  };
  const maint = [
    job("rails", "Every month", "Rails and vents", "Oil the linear guide rails. Brush the dust off the air vents.", 30),
    job("screw", "Every 3 months", "Z-axis screw", "Clean the ball screw, then grease it. Grease, never oil: oil runs down into the motor.", 91),
    `<article class="mjob film">
      <p class="mjob-when">When the printer asks</p><h3 class="mjob-name">Release film</h3>
      ${P.film?.layers != null ? `<p class="mjob-count"><span class="mjob-num">${P.film.layers}</span><span class="mjob-unit">layers on this film</span></p>` : `<p class="mjob-count mjob-unset">Shown once the printer reports it</p>`}
      <span class="mjob-bar mjob-bar-none" aria-hidden="true"></span>
      <p class="mjob-what">The printer counts prints and layers itself, and asks before a print when it's time to replace the film.</p>
      <div class="mjob-foot"><span class="mjob-last">${P.film?.times != null ? `${P.film.times} print${P.film.times === 1 ? "" : "s"} so far` : ""}</span></div>
    </article>`,
  ].join("");
  if ($("#maint").innerHTML !== maint) { $("#maint").innerHTML = maint; for (const b of $$(".mjob-bar i")) b.style.width = `${Number(b.dataset.w) * 100}%`; }
  const stats = $("#stats");
  if (stats.dataset.html !== html) {
    stats.dataset.html = html;
    stats.innerHTML = html;
    for (const i of $$(".meter i", stats)) i.style.width = `${Number(i.dataset.w) * 100}%`;   // set here: the page allows no inline styles
  }
}

function drawCharts() { drawPeel($("#chart-peel"), peel); drawTemp($("#chart-temp"), tempHistory, toF); }
// Charts redraw when their box changes size: the window, or the peel chart growing to fill its column.
let rz; const redraw = () => { clearTimeout(rz); rz = setTimeout(drawCharts, 120); };
addEventListener("resize", redraw);
if ("ResizeObserver" in window) new ResizeObserver(redraw).observe($("#chart-peel"));

// ---------------- the slab: 3D / camera ----------------
// A blank picture: pointing the <img> at it really ends the camera stream (just removing src leaves some browsers,
// Safari included, holding the connection open, and a few of those block the live updates).
const BLANK = "data:image/gif;base64,R0lGODlhAQABAAAAACw=";
function setCamera(on) {
  const cam = $("#cam"), streaming = (cam.getAttribute("src") || "").startsWith("/api/");
  if (on && !document.hidden) { if (!streaming) cam.src = `/api/v1/camera/live.mjpeg?t=${Date.now()}`; cam.hidden = false; }
  else { if (streaming) cam.src = BLANK; cam.hidden = true; }   // dropping the stream lets the bridge stop the camera
}
let shownPhotoFor = null;
function setView(v) {
  view = v;
  for (const b of $$(".seg button")) b.setAttribute("aria-pressed", String(b.dataset.view === v));
  if (!scene) $("#cam-empty").hidden = v !== "3d";   // the "no WebGL" note belongs to the 3D view only
  $("#view3d").hidden = v !== "3d";
  setCamera(v === "cam");
}
for (const btn of $$(".seg button")) btn.addEventListener("click", () => { setView(btn.dataset.view); render(); });
document.addEventListener("visibilitychange", () => setCamera(view === "cam" && !$("#view-now").hidden));
// The light answers on tap; the printer's confirmation can take a moment, so updates arriving meanwhile don't
// flip the button back.
let lightWant = null;
$("#light").addEventListener("click", async (e) => {
  const on = e.currentTarget.getAttribute("aria-pressed") !== "true";
  lightWant = { on, until: Date.now() + 8000 };
  e.currentTarget.setAttribute("aria-pressed", String(on));
  try { await api("/light", { on }); } catch (err) { lightWant = null; e.currentTarget.setAttribute("aria-pressed", String(!on)); flash(err.message); }
});

// ---------------- actions ----------------
function flash(text) { const n = $("#notice"); n.hidden = false; n.textContent = text; }
$("#pause").addEventListener("pointerdown", async (e) => {   // answers on press-down
  const btn = e.currentTarget; if (btn.disabled) return;
  btn.disabled = true; btn.textContent = "Pausing";
  try { await api("/print/pause", {}); } catch (err) { flash(err.message); btn.disabled = false; btn.textContent = "Pause"; }
});
$("#pause").addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.currentTarget.dispatchEvent(new PointerEvent("pointerdown")); } });
$("#maint").addEventListener("click", async (e) => {
  const b = e.target.closest("[data-maint]"); if (!b || b.disabled) return;
  b.disabled = true; b.textContent = "Saving";
  try { await api("/maintenance", { task: b.dataset.maint }); } catch (err) { flash(err.message); b.disabled = false; b.textContent = "Mark done today"; }
});
$("#vat-ok").addEventListener("change", (e) => ($("#vat-done").disabled = !e.currentTarget.checked));
$("#vat-done").addEventListener("click", async () => { try { await api("/vat/checked", {}); $("#vat-ok").checked = false; } catch (err) { flash(err.message); } });
// Connections, at the bottom of Now: the printer Holdfast holds, and the agents that talk to Holdfast.
// Disconnecting during a print asks once more, because Holdfast then can't watch or pause it.
let confirmDisconnect = false;
function renderConns(running) {
  const c = S.connection, st = S.setup || {};
  if (c.state !== "online") confirmDisconnect = false;
  const btn = (act, label, cls = "") => `<button class="link-btn ${cls}" type="button" data-conn-act="${act}">${label}</button>`;
  const name = S.demo ? "Demo printer" : st.configured ? st.model || "Anycubic Photon P1" : "No printer yet";
  const where = S.demo ? "pretend, not your P1" : st.address || "";
  const dot = c.state === "online" ? "live" : ["offline", "kicked"].includes(c.state) ? "bad" : "";
  const row = `<span class="agent-dot ${dot}" aria-hidden="true"></span><b>${esc(name)}</b> <small>${esc([where, CONN[c.state] || c.state].filter(Boolean).join(" · "))}</small>`;
  const change = running || S.demo ? "" : btn("setup", st.configured ? "Change printer" : "Set up your printer");
  let what, acts;
  if (c.state === "setup") { what = "Enter your printer's IP address to start."; acts = change; }
  else if (c.state === "released") { what = "Holdfast let go of the printer, so the Anycubic app can use it. Holdfast and your agents can't watch it until you reconnect."; acts = `${btn("return", "Reconnect")} ${change}`; }
  else if (c.state === "offline") { what = "Holdfast can't reach the printer. Is it on and on Wi-Fi? The printer can get a new address after a restart; check its screen, change it here, and reserve that address in your router so it stays put."; acts = `${btn("retry", "Try again now")} ${change}`; }
  else if (["held", "kicked"].includes(c.state)) { what = c.detail || "Another app has the printer right now."; acts = `${btn("retry", "Try again now")} ${change}`; }
  else if (confirmDisconnect && running) { what = "<b>Holdfast will stop watching this print and can't pause it.</b>"; acts = `${btn("release", "Disconnect anyway", "warn")} ${btn("cancel", "Cancel")}`; }
  else {
    what = "The printer takes one connection. Holdfast holds it, watches every print, and shares it with all your agents. Disconnect only to use the Anycubic app instead.";
    acts = `${change} ${btn(running ? "ask" : "release", "Disconnect")}`;
  }
  const set = (id, html) => { if ($(id).innerHTML !== html) $(id).innerHTML = html; };
  set("#conn-printer", row); set("#conn-what", what); set("#conn-actions", acts.trim());
}
$("#conns").addEventListener("click", async (e) => {
  const act = e.target.closest("[data-conn-act]")?.dataset.connAct; if (!act) return;
  if (act === "setup") return show("setup");
  if (act === "ask" || act === "cancel") { confirmDisconnect = act === "ask"; return render(); }
  confirmDisconnect = false;
  try { await api({ release: "/connection/release", return: "/connection/return", retry: "/connection/retry" }[act], {}); } catch (err) { flash(err.message); }
});

// ---------------- setup ----------------
let sentToSetup = false;
// Setup is two steps: the printer's IP address, then a prompt to give to your agent.
function renderSetupIntro() {
  const cur = $("#setup-current"), st = S?.setup, online = S?.connection.state === "online";
  if (S?.demo) cur.innerHTML = "<b>This is the demo.</b> It's connected to a pretend printer; Connect here only checks the pretend one and saves nothing.";
  else if (st?.configured) cur.innerHTML = `${online ? "Connected to" : "Set up for"} <b>${esc(st.model || "Anycubic Photon P1")}</b> at <b>${esc(st.address)}</b>.`;
  else { cur.hidden = true; return; }
  cur.hidden = false;
}
function openSetup() {
  renderSetupIntro();
  const ip = $("#setup-ip");
  if (!ip.value && S?.setup?.address) ip.value = S.setup.address;
  $("#setup-found").hidden = true; $("#setup-error").hidden = true; $("#agent-joined").hidden = true;
  for (const w of $$(".agent-waiting")) w.hidden = true;
  watchForAgents();
}
// Remember each agent's last connection now, so one that connects while a prompt is on screen stands out.
let joinBaseline = null, leaving = null;
function watchForAgents() { joinBaseline = S ? baselineOf(S.agents) : "pending"; loadAgents(); }   // before the first state: take it then
const baselineOf = (agents) => Object.fromEntries((agents || []).map((a) => [a.name, a.connectedAt || 0]));
function setupError(text) { const e = $("#setup-error"); e.textContent = text; e.hidden = !text; }
$("#setup-ip").addEventListener("input", () => { $("#setup-found").hidden = true; setupError(""); });
// One button: check the printer, then use it.
$("#setup-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = $("#setup-check"), address = $("#setup-ip").value.trim(), found = $("#setup-found");
  found.hidden = true; setupError("");
  if (!address) return setupError("Type the printer's IP address first.");
  btn.disabled = true; btn.textContent = "Connecting";
  try {
    const r = await api("/setup/check", { address });
    if (!r.ok) setupError(r.text);
    else if (r.demo) { found.textContent = r.text; found.hidden = false; }
    else {
      await api("/setup/printer", { address });
      // Changing printers, with agents already connected: nothing more to set up, so back to the printer.
      const done = S?.agents?.length > 0;
      found.textContent = `Connected to ${r.model}.${done ? " Taking you to your printer…" : ""}`; found.hidden = false;
      if (done) setTimeout(() => { if (!$("#view-setup").hidden) show("now"); }, 1600);
    }
  } catch (err) { setupError(err.message); }
  btn.disabled = false; btn.textContent = "Connect";
});

// ---------------- send ----------------
// Files: everything ready to print. Holdfast's own (checked, put on the printer when it's free), then the USB stick,
// then files other apps put on the printer (shown, never started from here: Holdfast can't check them).
let filesSeen = null;
async function loadLibrary() {
  filesSeen = S?.filesAt ?? null;
  let files = [], onPrinter = null, usb = [];
  try { files = await api("/files"); } catch (e) { $("#send-error").hidden = false; $("#send-error").textContent = e.message; }
  try {
    const r = await api("/files/printer");
    if (Array.isArray(r.printer)) onPrinter = r.printer.filter((f) => !f.is_dir && /\.pp1$/i.test(f.filename || ""));
    if (Array.isArray(r.usb)) usb = r.usb.filter((f) => !f.is_dir && /\.pp1$/i.test(f.filename || ""));
  } catch {}
  const names = new Set(onPrinter?.map((f) => f.filename) ?? []);
  $("#library-empty").hidden = files.length > 0;
  const busy = ["starting", "printing", "paused"].includes(S?.phase);
  const printBtn = (name, { usb: u = false, off = false } = {}) => `<button class="btn" data-print="${esc(name)}"${u ? ' data-usb="1"' : ""}${off ? ' data-off="1"' : ""} type="button" ${busy || off ? "disabled" : ""}>${busy ? "Printer busy" : "Print"}</button>`;
  $("#library").innerHTML = files.map((f) => {
    const r = f.report || {};
    const facts = [r.layers && `${r.layers} layers`, r.heightMm && `${r.heightMm} mm tall`, r.resinMl && `${ml(r.resinMl)} resin`, r.estimateMin && `about ${fmtMin(r.estimateMin)}`].filter(Boolean).join(", ");
    const gone = f.onPrinter && onPrinter && !names.has(f.name);   // deleted on the printer's screen since
    const where = f.sending ? ["sending", "Going onto the printer…"] : f.sendFailed ? ["bad", "Didn't reach the printer. Add it again under a new name."] : gone ? ["bad", "No longer on the printer. Add it again under a new name."]
      : f.onPrinter ? ["ok", "On the printer"] : ["wait", "In Holdfast. Goes onto the printer when you print it."];
    return `<li class="lib-item">
      ${r.hasPreview === false ? `<div class="lib-thumb" aria-hidden="true"></div>` : `<img class="lib-thumb" src="/api/v1/files/${encodeURIComponent(f.name)}/preview.png" alt="" loading="lazy">`}
      <div><p class="lib-name">${esc(f.name)}</p><p class="lib-meta">${esc(facts || mb(f.size))}</p>
        <p class="lib-where ${where[0]}">${esc(where[1])}</p>
        <p class="lib-check ${r.bottomOk ? "ok" : "bad"}">${r.bottomOk ? `Bottom layers hold: ${r.bottomLayers} × ${r.bottomExposureS} s, lifting at ${r.bottomLiftMmS} mm/s` : esc((r.bottomWhy || ["can't check the bottom layers"]).join("; "))}</p></div>
      <div class="lib-actions">${printBtn(f.name, { off: f.sending || !!f.sendFailed || gone })}</div>
    </li>`;
  }).join("");
  const plain = (f, action) => `<li class="lib-item"><div class="lib-thumb" aria-hidden="true"></div>
    <div><p class="lib-name">${esc(f.filename)}</p><p class="lib-meta">${esc(mb(f.size))}</p></div><div class="lib-actions">${action}</div></li>`;
  $("#usb-wrap").hidden = !usb.length;
  $("#usb-list").innerHTML = usb.map((f) => plain(f, printBtn(f.filename, { usb: true }))).join("");
  const mine = new Set(files.map((f) => f.name)), foreign = (onPrinter || []).filter((f) => !mine.has(f.filename));
  $("#foreign-wrap").hidden = !foreign.length;
  $("#foreign-list").innerHTML = foreign.map((f) => plain(f, "")).join("");
  for (const b of $$("#view-send [data-print]")) b.addEventListener("click", () => requestStart(b.dataset.print, b.dataset.usb === "1"));
}
const drop = $("#drop"), input = $("#file-input");
input.addEventListener("change", () => input.files[0] && addFile(input.files[0]));
drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
drop.addEventListener("dragleave", () => drop.classList.remove("over"));
drop.addEventListener("drop", (e) => { e.preventDefault(); drop.classList.remove("over"); const f = e.dataTransfer.files[0]; if (f) addFile(f); });
function addFile(file) {
  const err = $("#send-error"); err.hidden = true;
  if (!/\.pp1$/i.test(file.name)) { err.hidden = false; err.textContent = "That isn't a .pp1 file. Slice it for this printer first."; return; }
  const name = file.name.replace(/[^A-Za-z0-9_-]+(?=.*\.pp1$)/gi, "-").replace(/^-+/, "").slice(-49);
  const prog = $("#drop-progress"); prog.hidden = false;
  const xhr = new XMLHttpRequest();
  xhr.open("POST", `/api/v1/files?name=${encodeURIComponent(name)}`);
  xhr.upload.onprogress = (e) => { if (e.lengthComputable) prog.firstElementChild.style.width = `${(100 * e.loaded) / e.total}%`; };
  xhr.onload = () => {
    prog.hidden = true; prog.firstElementChild.style.width = "0";
    if (xhr.status >= 300) { err.hidden = false; err.textContent = (JSON.parse(xhr.responseText || "{}").error) || "Couldn't add that file."; }
    input.value = ""; loadLibrary();
  };
  xhr.onerror = () => { prog.hidden = true; err.hidden = false; err.textContent = "The upload stopped. Check the connection and try again."; };
  xhr.send(file);
}

// ---------------- approval (person only) ----------------
let req = null;
async function requestStart(file, usb = false) {
  try { req = await api("/requests", { file, usb }); } catch (e) { $("#send-error").hidden = false; $("#send-error").textContent = e.message; return; }
  openApproval(req);
}
/** Review a request someone else made (Claude), from the notice or from the link Claude gave. */
async function reviewRequest(id) {
  try { const r = await api(`/requests/${encodeURIComponent(id)}`); if (r.status !== "pending") return flash(`That request is ${r.status}.`); req = r; openApproval(r); } catch (e) { flash(e.message); }
}
function openApproval(req) {
  const file = req.file, d = req.detail, r = d.report || {};
  $("#ap-by").hidden = d.by !== "agent";
  $("#ap-by").textContent = `${d.agentName || "Your agent"} asked for this start. You decide.`;
  $("#ap-file").textContent = file;
  $("#ap-preview").hidden = r.hasPreview === false;
  if (r.hasPreview !== false) $("#ap-preview").src = `/api/v1/files/${encodeURIComponent(file)}/preview.png`;
  const row = (k, v) => (v == null || v === false || v === "" ? "" : `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`);
  $("#ap-report").innerHTML = [row("Layers", r.layers), row("Height", r.heightMm && `${r.heightMm} mm`), row("Bottom", r.bottomLayers != null && `${r.bottomLayers} × ${r.bottomExposureS} s at ${r.bottomLiftMmS} mm/s${r.transitionLayers ? `, then ${r.transitionLayers} stepping down` : ""}`),
    row("Exposure", r.exposureS != null && `${r.exposureS} s`), row("Resin", r.resinMl && ml(r.resinMl)), row("Time", r.estimateMin && `about ${fmtMin(r.estimateMin)}`)].join("");
  $("#ap-warnings").innerHTML = d.warnings.map((w) => `<li class="${/Weak/.test(w) ? "bad" : ""}">${esc(w)}</li>`).join("");
  const cl = $("#ap-checklist"); cl.innerHTML = "<legend>Before you start</legend>" + d.checklist.map((c, i) => `<label><input type="checkbox" data-i="${i}"> ${esc(c)}</label>`).join("");
  $("#ap-typed-wrap").hidden = !d.needsTypedName; $("#ap-typed").value = "";
  $("#ap-error").hidden = true;
  if (S?.vatLock?.on) { $("#ap-error").hidden = false; $("#ap-error").textContent = `Vat lock: ${S.vatLock.reason}`; }
  // Every approval opens on the request's own options (safe unless asked otherwise), never on last time's choice.
  $("#approve-form").preset.value = d.preset || "safe";
  syncHold();
  $("#approve").returnValue = "";   // so Escape isn't mistaken for last time's answer
  $("#approve").showModal();
}
function ready() { const boxes = $$("#ap-checklist input"); return boxes.length && boxes.every((b) => b.checked) && ($("#ap-typed-wrap").hidden || $("#ap-typed").value.trim() === $("#ap-file").textContent); }
function syncHold() { $("#ap-start").disabled = !ready(); }
$("#approve-form").addEventListener("input", syncHold);
$("#plate-clear").addEventListener("click", async (e) => {
  const b = e.currentTarget; b.disabled = true;
  try { await api("/plate/cleared", {}); } catch (err) { flash(err.message); }
  b.disabled = false;
});
$("#approve").addEventListener("close", () => { if (req && $("#approve").returnValue === "cancel") api(`/requests/${req.id}/deny`, {}).catch(() => {}); });
// Hold to start: fills for about a second, then sends. Letting go early cancels.
const hold = $("#ap-start");
let holdT = 0;
const holdStart = (e) => {
  if (hold.disabled) return; e.preventDefault();
  hold.classList.add("holding"); hold.querySelector(".hold-label").textContent = "Keep holding";
  holdT = setTimeout(async () => {
    hold.classList.remove("holding"); hold.disabled = true; hold.querySelector(".hold-label").textContent = "Starting";
    const preset = $("#approve-form").preset.value;
    try {
      // The chosen options go with the approval of this same request (Claude's request keeps its id).
      await api(`/requests/${req.id}/approve`, { ticked: $$("#ap-checklist input").map((b) => b.checked), typedName: $("#ap-typed").value, preset });
      $("#approve").close("ok"); show("now");
    } catch (err) { $("#ap-error").hidden = false; $("#ap-error").textContent = err.message; hold.querySelector(".hold-label").textContent = "Hold to start"; syncHold(); }
  }, 1100);
};
const holdEnd = () => { if (hold.classList.contains("holding")) { clearTimeout(holdT); hold.classList.remove("holding"); hold.querySelector(".hold-label").textContent = "Hold to start"; } };
hold.addEventListener("pointerdown", holdStart);
for (const ev of ["pointerup", "pointerleave", "pointercancel"]) hold.addEventListener(ev, holdEnd);
hold.addEventListener("keydown", (e) => { if ((e.key === " " || e.key === "Enter") && !e.repeat) holdStart(e); });
hold.addEventListener("keyup", (e) => { if (e.key === " " || e.key === "Enter") holdEnd(); });
hold.addEventListener("contextmenu", (e) => e.preventDefault());

// ---------------- prints ----------------
async function loadHistory() {
  let list = [];
  try { list = await api("/prints"); } catch {}
  $("#history-empty").hidden = list.length > 0;
  $("#history").innerHTML = list.map((p) => {
    const st = p.end_state || "printing";
    const label = (p.end_state === "finished" ? "Finished" : p.end_state === "stopped" ? "Stopped" : p.end_state === "error" ? "Error" : "Printing");
    return `<li class="hist-item">
      ${p.photo ? `<img class="hist-thumb" src="/api/v1/prints/${p.id}/photo.jpg" alt="End photo of ${esc(p.file)}" loading="lazy">` : `<div class="hist-thumb" aria-hidden="true"></div>`}
      <div><p class="hist-name">${esc(p.file)}</p><p class="hist-meta">${day(p.started_at)}, ${clock(p.started_at)}${p.ended_at ? ` to ${clock(p.ended_at)}` : ""}. ${p.last_layer ?? 0}${p.total_layers ? ` of ${p.total_layers}` : ""} layers.</p>
        ${p.timelapse ? `<video class="hist-video" src="/api/v1/prints/${p.id}/timelapse.mp4" ${p.photo ? `poster="/api/v1/prints/${p.id}/photo.jpg"` : ""} playsinline controls preload="none"></video>` : ""}</div>
      <span class="badge ${esc(st)}">${esc(label)}</span>
    </li>`;
  }).join("");
}

// ---------------- alerts on this device (needs https) ----------------
async function setupPush() {
  if (!("serviceWorker" in navigator) || !isSecureContext) return;
  const reg = await navigator.serviceWorker.register("/sw.js").catch(() => null);
  if (!reg || !("PushManager" in window)) return;
  const row = $(".foot p");
  const btn = document.createElement("button"); btn.className = "link-btn"; btn.type = "button";
  const existing = await reg.pushManager.getSubscription();
  btn.textContent = existing ? "Send a test alert" : "Turn on alerts on this device";
  btn.addEventListener("click", async () => {
    try {
      let sub = await reg.pushManager.getSubscription();
      if (!sub) {
        if ((await Notification.requestPermission()) !== "granted") throw new Error("Alerts are blocked for this site in the device settings.");
        const { publicKey } = await api("/push/key");
        const key = Uint8Array.from(atob(publicKey.replace(/-/g, "+").replace(/_/g, "/")), (ch) => ch.charCodeAt(0));
        sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
        await api("/push/subscribe", { subscription: sub.toJSON(), label: navigator.platform });
        btn.textContent = "Send a test alert";
      }
      await api("/push/test", {});
    } catch (err) { flash(err.message); }
  });
  row.append(" ", btn);
}

// ---------------- start ----------------
(async () => {
  try { const s = await api("/state"); peel = s.peel || []; tempHistory = s.tempHistory || []; S = s; } catch {}
  try { const { createScene } = await import("./scene.js"); scene = createScene($("#scene")); } catch (e) { $("#view3d").hidden = true; $("#cam-empty").hidden = false; $("#cam-empty").textContent = "3D needs WebGL, which this browser doesn't offer."; }
  render();
  connect();
  show(TABS[location.pathname] || "now", false);
  setupPush();
  // A link Claude gave ("approve here") opens that request's review straight away.
  const asked = new URLSearchParams(location.search).get("request");
  if (asked) { history.replaceState(null, "", location.pathname); reviewRequest(asked); }
})();

$("#notice").addEventListener("click", (e) => { const id = e.target.closest("[data-review]")?.dataset.review; if (id) reviewRequest(id); });

// ---------------- step 2: the prompt for your agent ----------------
// One prompt for any assistant that can use MCP tools (Claude, ChatGPT, Gemini...). Nothing secret in it: just the
// address. Agents say their own name when they connect, which is how the list below knows them.
// Generic on purpose: any agent app can follow it. It covers the failure paths too (can't reach it, needs a restart,
// runs in the cloud), so an agent stops and says so instead of hunting for another way to the printer.
const agentPrompt = (url) => `Connect to my 3D printer through Holdfast.

Holdfast is already running on my home network. It's an MCP server (Streamable HTTP, no sign-in) at:
  ${url}/mcp

1. First check you can reach it: open ${url}/api/v1/health. You should get "ok": true back. If you can't reach it, stop and tell me what you tried. Don't look for another way in. (If you run in the cloud rather than on a computer in my house, you probably can't reach it, so just tell me.)
2. Add it to your MCP servers as "holdfast", however your app does that. If your app needs a restart or a new chat to see it, tell me.
3. Call get_status and tell me what my printer is doing.

Holdfast is the only way to the printer. Don't connect to the printer directly or install anything else. The printer allows only one connection, and Holdfast holds it.

Once you're connected, you can check the printer, take camera photos, pause when I ask, switch the light and ask to start a print. I approve every start in the Holdfast app.`;
// Friendlier names for the apps people use most; anything else shows the name its app gave.
const AGENT_NAMES = { "claude-code": "Claude Code", "claude-ai": "Claude", chatgpt: "ChatGPT", "openai-mcp": "ChatGPT", codex: "Codex", "codex-mcp-client": "Codex", "gemini-cli-mcp-client": "Gemini CLI", "gemini-cli": "Gemini CLI", cursor: "Cursor", "cursor-vscode": "Cursor" };
const ago = (t) => { const m = Math.round((Date.now() - t) / 60000); return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : day(t); };
function renderAgents() {
  const list = S?.agents || [];
  const html = list.map((a) => {
    const live = Date.now() - a.lastSeen < 10 * 60000;
    const many = a.sessions > 1 ? `, ${a.sessions} connections` : "";
    return `<li><span><span class="agent-dot${live ? " live" : ""}" aria-hidden="true"></span><b>${esc(AGENT_NAMES[a.name] || a.name)}</b> <small>${live ? `active now${many}` : `last seen ${ago(a.lastSeen)}`}</small></span>
      <button class="link-btn" type="button" data-forget-agent="${esc(a.name)}">Forget</button></li>`;
  }).join("");
  if ($("#agents-setup").innerHTML !== html) $("#agents-setup").innerHTML = html;
  const now = html || `<li class="agents-none">None yet.</li>`;
  if ($("#agents-now").innerHTML !== now) $("#agents-now").innerHTML = now;
  $("#agents-wrap").hidden = !list.length;
  $("#add-agent").textContent = !$("#add-agent-box").hidden ? "Close" : list.length ? "Connect another agent" : "Connect an agent";
  // An agent connected while its prompt is on screen: say so. From Setup, that finishes setup: go to the printer.
  if (joinBaseline === "pending") { joinBaseline = baselineOf(list); return; }
  const onSetup = !$("#view-setup").hidden, onNow = !$("#view-now").hidden && !$("#add-agent-box").hidden;
  const joined = joinBaseline && S?.setup?.configured && list.find((a) => (a.connectedAt || 0) > (joinBaseline[a.name] ?? 0));
  if (joined && !leaving && (onSetup || onNow)) {
    $("#agent-joined-name").textContent = `${AGENT_NAMES[joined.name] || joined.name} is connected`;
    $("#agent-joined-sub").textContent = onSetup ? "You're all set. Taking you to your printer…" : "It can use your printer now, alongside any others.";
    $("#agent-joined").hidden = false;
    for (const w of $$(".agent-waiting")) w.hidden = true;
    leaving = setTimeout(() => {
      leaving = null; joinBaseline = null; $("#agent-joined").hidden = true;
      if (onSetup && !$("#view-setup").hidden) show("now");
      else toggleAddAgent(false);
    }, 2800);
  }
}
function loadAgents() { for (const c of $$(".agent-cmd")) c.textContent = agentPrompt(location.origin); renderAgents(); }
function toggleAddAgent(open) {
  $("#add-agent-box").hidden = !open; $("#add-agent").setAttribute("aria-expanded", String(open));
  for (const w of $$(".agent-waiting")) w.hidden = true;
  if (open) watchForAgents(); else { joinBaseline = null; renderAgents(); }
}
$("#add-agent").addEventListener("click", () => toggleAddAgent($("#add-agent-box").hidden));
// Browsers only allow the modern clipboard on https pages; on a home network's plain http the older copy command
// still works (phones included), so one tap always copies.
function copyText(text) {
  const t = document.createElement("textarea");
  t.value = text; t.setAttribute("readonly", ""); t.style.cssText = "position:fixed;top:0;left:0;opacity:0;font-size:16px";
  document.body.append(t); t.focus(); t.select(); t.setSelectionRange(0, text.length);
  let ok = false; try { ok = document.execCommand("copy"); } catch {}
  t.remove();
  return ok;
}
document.addEventListener("click", async (e) => {
  const btn = e.target.closest(".agent-copy"); if (!btn) return;
  const box = btn.closest(".agent-key"), text = $(".agent-cmd", box).textContent;
  let ok = false;
  if (navigator.clipboard && isSecureContext) { try { await navigator.clipboard.writeText(text); ok = true; } catch {} }
  if (!ok) ok = copyText(text);
  btn.textContent = ok ? "Copied" : "Couldn't copy: press and hold the text";
  $(".agent-waiting", box).hidden = false;   // this page is listening for the agent now
  if (ok) setTimeout(() => (btn.textContent = "Copy"), 2500);
});
for (const ul of $$(".agents")) ul.addEventListener("click", async (e) => {
  const name = e.target.closest("[data-forget-agent]")?.dataset.forgetAgent; if (!name) return;
  try { await api("/agents/forget", { name }); } catch (err) { flash(err.message); }
});

// A file without a preview picture: hide the empty frame (the CSP allows no inline handlers).
$("#library").addEventListener("error", (e) => { if (e.target.matches?.(".lib-thumb")) e.target.style.visibility = "hidden"; }, true);

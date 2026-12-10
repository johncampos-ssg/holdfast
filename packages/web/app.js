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
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

async function api(path, body, { method, retried } = {}) {
  const res = await fetch(`/api/v1${path}`, { method: method || (body !== undefined ? "POST" : "GET"), headers: body !== undefined ? { "Content-Type": "application/json" } : {}, body: body !== undefined ? JSON.stringify(body) : undefined });
  const j = await res.json().catch(() => ({}));
  // Person-only actions need the owner PIN once on this device: ask for it, then do what was asked.
  if (res.status === 401 && j.code === "owner" && !retried) { await askPin(j.pinSet); return api(path, body, { method, retried: true }); }
  if (!res.ok) throw new Error(j.error || `Something went wrong (HTTP ${res.status}).`);
  return j;
}

// ---------------- the owner PIN ----------------
let pinAsk = null;   // one PIN prompt at a time; a second action waits for the same one
function askPin(pinSet) {
  if (pinAsk) return pinAsk;
  const dlg = $("#pin-dlg"), err = $("#pin-error"), form = $("#pin-form"), ok = $("#pin-ok");
  $("#pin-h").textContent = pinSet ? "Enter your owner PIN" : "Choose an owner PIN";
  $("#pin-why").textContent = pinSet
    ? "Starting prints, answering \"Did it stick?\" and changing settings need the owner's PIN, once on each device. Claude never gets it."
    : "Pick 4 to 8 digits. You'll type it once on each phone or computer you use. It keeps other programs on your network, Claude included, from starting prints. Pause never needs it.";
  $("#pin-2-wrap").hidden = pinSet; for (const id of ["#pin-1", "#pin-2", "#pin-code"]) $(id).value = "";
  err.hidden = true; ok.disabled = false;
  dlg.returnValue = "";   // showModal() keeps the last close value; Escape must count as cancel
  dlg.showModal(); $("#pin-1").focus();
  pinAsk = new Promise((resolve, reject) => {
    const say = (t) => { err.hidden = false; err.textContent = t; };
    const onSubmit = async (e) => {
      if (e.submitter?.value === "cancel") return;   // the dialog closes; onClose rejects
      e.preventDefault();
      const pin = $("#pin-1").value.trim(), code = $("#pin-code").value.trim().toUpperCase();
      if (!/^\d{4,8}$/.test(pin)) return say("Use 4 to 8 digits.");
      if (!pinSet && pin !== $("#pin-2").value.trim()) return say("The two PINs don't match.");
      if (!pinSet && !code) return say("Type the setup code shown where Holdfast was started.");
      ok.disabled = true;
      try {
        const r = await fetch(`/api/v1/owner/${pinSet ? "unlock" : "pin"}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pin, code }) });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) { ok.disabled = false; return say(j.error || "That didn't work."); }
        done(); dlg.close("ok"); resolve();
      } catch { ok.disabled = false; say("Can't reach Holdfast."); }
    };
    const onClose = () => { if (dlg.returnValue !== "ok") { done(); reject(new Error("Cancelled: that needs the owner PIN.")); } };
    const done = () => { form.onsubmit = null; dlg.onclose = null; pinAsk = null; };
    form.onsubmit = onSubmit; dlg.onclose = onClose;
  });
  return pinAsk;
}

let S = null;            // latest snapshot
let peel = [], tempHistory = [];
let scene = null, sceneModelFor = null, view = "3d";

// ---------------- routing ----------------
const TABS = { "/": "now", "/send": "send", "/prints": "prints", "/setup": "setup", "/claude": "claude" };
function show(tab, push = true) {
  for (const v of ["now", "send", "prints", "setup", "claude"]) $(`#view-${v}`).hidden = v !== tab;
  for (const a of $$(".tabs a")) a.toggleAttribute("aria-current", a.dataset.tab === tab), a.dataset.tab === tab ? a.setAttribute("aria-current", "page") : 0;
  if (push) history.pushState(null, "", Object.keys(TABS).find((k) => TABS[k] === tab));
  if (tab === "send") loadLibrary();
  if (tab === "prints") loadHistory();
  if (tab === "setup") openSetup();
  if (tab === "claude") {
    $("#agent-key").hidden = true; loadAgents();
    $("#plugin-cmd").textContent = `/plugin marketplace add ${S?.pluginSource || "<where you got Holdfast>"}\n/plugin install holdfast@holdfast`;
    $("#say-connect").textContent = `“Connect to Holdfast at ${location.host}”`;
  }
  if (tab === "now") { requestAnimationFrame(() => { scene?.resize(); drawCharts(); }); setCamera(view === "cam"); } else setCamera(false);
}
for (const a of $$(".tabs a")) a.addEventListener("click", (e) => { e.preventDefault(); show(a.dataset.tab); });
addEventListener("popstate", () => show(TABS[location.pathname] || "now", false));

// ---------------- live connection ----------------
function connect() {
  const es = new EventSource("/api/v1/events");
  es.addEventListener("state", (e) => { const s = JSON.parse(e.data); if (s.peel) peel = s.peel; if (s.tempHistory) tempHistory = s.tempHistory; S = s; render(); });
  es.addEventListener("layer", (e) => {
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
  idle: "Ready", starting: "Warming up", printing: "Printing", paused: "Paused", unchecked: "Did it stick?", held: "Held",
  dropped: "Nothing on the plate", unsure: "Not sure it held", stopped: "Stopped", error: "Ended with an error",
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

  const last = S.lastPrint;
  const running = j && ["starting", "printing", "paused"].includes(phase);
  $("#file").textContent = running ? j.file : last?.file ? `Last print: ${last.file}` : "Nothing printing";
  const pct = running ? (j.progress ?? 0) : ["unchecked", "held", "dropped", "unsure", "stopped", "error"].includes(phase) && last?.total ? Math.round((100 * (last.layer || 0)) / last.total) : null;
  $("#pct").textContent = pct == null ? "0" : String(pct);
  $("#big").style.opacity = pct == null ? 0.18 : "";
  $("#layerline").textContent = running && j.total ? `Layer ${j.layer ?? 0} of ${j.total}` : last?.total ? `${last.layer ?? 0} of ${last.total} layers` : " ";
  $("#eta").textContent = running && j.remainMin != null ? `${fmtMin(j.remainMin)} left, done about ${clock(Date.now() + j.remainMin * 60000)}` : running ? "Working out the time left" : last?.at ? `Ended ${day(last.at)} at ${clock(last.at)}` : " ";

  // the four bars
  const bar = (k, frac, text) => { $(`#g-${k}`).textContent = text; $(`.gauge[data-g="${k}"] i`).style.width = `${Math.max(0, Math.min(1, frac || 0)) * 100}%`; };
  bar("layers", running && j.total ? j.layer / j.total : 0, running && j.total ? `${j.layer ?? 0} / ${j.total}` : "–");
  bar("time", running && j.elapsedMin != null && j.remainMin != null ? j.elapsedMin / Math.max(1, j.elapsedMin + j.remainMin) : 0, running ? `${fmtMin(j.elapsedMin)} in` : "–");
  const tC = S.temps.resin;
  bar("resin", tC == null ? 0 : (toF(tC) - 59) / (95 - 59), tC == null ? "–" : `${fmtF(tC)} °F`);
  const normal = peel.slice(10).map(([, v]) => Math.abs(v ?? 0));
  const peak = normal.length ? Math.max(...normal) : 0;
  bar("peel", running && j.peel != null && peak ? Math.abs(j.peel) / peak : 0, running && j.peel != null ? String(j.peel) : "–");

  // notices: problems, alerts, requests in progress
  const n = $("#notice");
  const alert = S.alerts?.[0];
  if (!["online", "released", "setup"].includes(c.state) && c.detail) { n.hidden = false; n.textContent = c.detail; }
  else if (j?.problem) { n.hidden = false; n.innerHTML = `<b>The printer reports a problem:</b> ${esc(j.problem)}. Check its screen.`; }
  else if (S.requests?.find((r) => r.by === "agent")) { const r = S.requests.find((x) => x.by === "agent"); n.hidden = false; n.innerHTML = `<b>Claude asks to start ${esc(r.file)}.</b> Nothing starts until you approve. <button class="link-btn" type="button" data-review="${esc(r.id)}">Review</button>`; }
  else if (alert && Date.now() - alert.at < 10 * 60000 && ["bottom-done", "problem", "approved", "agent-ask"].includes(alert.kind)) { n.hidden = false; n.textContent = alert.text; }
  else n.hidden = true;

  // pause: always available while something runs
  const pause = $("#pause");
  const busy = S.printer.status && S.printer.status !== "free";   // the printer may be busy before we know the file
  pause.disabled = !(c.state === "online" && (["printing", "starting"].includes(phase) || busy));
  pause.textContent = phase === "paused" ? "Paused" : "Pause";
  $("#light").disabled = c.state !== "online";
  $("#light").setAttribute("aria-pressed", String(S.printer.light === 1));
  $("#change-printer").textContent = S.setup?.configured ? "Change printer" : "Set up your printer";
  renderConnNote(running);
  // Claude asking to connect: shown on every page, because the person is usually looking at Claude, not at Now.
  const pb = $("#pairbar"), pr = S.pairing?.[0];
  const pbHtml = pr ? `<b>${esc(pr.label)}</b> wants to connect to Holdfast. Code <span class="pair-code">${esc(pr.code)}</span>. Allow it only if Claude shows the same code.
    <span class="row-actions"><button class="btn" type="button" data-pair="${esc(pr.id)}" data-allow="1">Allow</button><button class="btn btn-quiet" type="button" data-pair="${esc(pr.id)}">Deny</button></span>` : "";
  if (pb.innerHTML !== pbHtml) pb.innerHTML = pbHtml;
  pb.hidden = !pr;

  // did it stick / vat lock
  $("#verdict").hidden = phase !== "unchecked";
  const lock = S.vatLock?.on && phase !== "unchecked";
  $("#vatlock").hidden = !lock;
  if (lock) $("#vat-reason").textContent = S.vatLock.reason;

  if (!$("#view-setup").hidden) renderSetupIntro();
  renderSlab(running, pct);
  renderFacts();
  if (!$("#view-now").hidden) drawCharts();
}

function renderSlab(running, pct) {
  const j = S.job, last = S.lastPrint, phase = S.phase;
  const photo = last?.photo && last?.id && !running;
  const replay = last?.timelapse && last?.id && !running;
  $('.seg [data-view="replay"]').hidden = !replay;
  if (!replay && view === "replay") setView("3d");
  const rv = $("#replay");
  if (replay && view === "replay") { rv.hidden = false; const want = `/api/v1/prints/${last.id}/timelapse.mp4?f=${encodeURIComponent(last.timelapse)}`; if (!rv.src.endsWith(want)) { rv.src = want; rv.poster = last.photo ? `/api/v1/prints/${last.id}/photo.jpg` : ""; rv.play().catch(() => {}); } }
  else if (!rv.hidden) { rv.pause(); rv.hidden = true; }
  $('.seg [data-view="photo"]').hidden = !photo;
  // When a print ends, open on the end photo once: it is what answers "Did it stick?".
  if (photo && phase === "unchecked" && shownPhotoFor !== last.photo) { shownPhotoFor = last.photo; setView("photo"); }
  if (!photo && view === "photo") setView("3d");
  const ep = $("#endphoto");
  if (photo && view === "photo") { ep.hidden = false; const want = `/api/v1/prints/${last.id}/photo.jpg?f=${encodeURIComponent(last.photo)}`; if (!ep.src.endsWith(want)) ep.src = want; }
  else ep.hidden = true;
  const file = running ? j.file : last?.file;
  const cap = $("#slab-caption");
  if (view === "cam") cap.innerHTML = S.camera.available ? (S.camera.live ? `<span class="live-dot" aria-hidden="true"></span><b>Live</b> from the printer's camera` : "<b>Camera</b> starting") : esc(S.camera.detail);
  else if (view === "replay") cap.innerHTML = `<b>Time-lapse</b> of ${esc(last?.file ?? "the last print")}`;
  else if (!ep.hidden) cap.innerHTML = `<b>End photo</b> taken with the light on, plate raised`;
  else cap.innerHTML = file ? `<b>${esc(file)}</b> ${running ? `layer ${j.layer ?? 0}${j.total ? ` of ${j.total}` : ""}` : ""}${sceneModelFor === file ? "" : sceneModelFor === false ? " (no 3D model for this file)" : ""}` : "The build plate, parked";
  if (!scene) return;
  if (file && sceneModelFor !== file && sceneModelFor !== `loading:${file}`) {
    sceneModelFor = `loading:${file}`;
    import("./scene.js").then(({ loadModel }) => loadModel(`/api/v1/files/${encodeURIComponent(file)}/model.bin`))
      .then((m) => { scene.setModel(m); sceneModelFor = m ? file : false; render(); })
      .catch(() => { scene.setModel(null); sceneModelFor = false; });
  }
  const mode = running ? (phase === "paused" ? "paused" : "printing") : ["unchecked", "held", "unsure"].includes(phase) ? "finished" : "idle";
  scene.update({ mode, layer: running ? j.layer : mode === "finished" ? last?.layer ?? last?.total : 0, total: running ? j.total : last?.total, layerMm: j?.layerMm });
}

function renderFacts() {
  const j = S.job, st = j?.settings || {}, P = S.printer;
  const row = (k, v) => (v == null || v === "" ? "" : `<dt>${esc(k)}</dt><dd>${v}</dd>`);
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
    offLightCompensation: ["Light-off compensation", "The printer changes the wait between layers by itself.", 0, "smart"],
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
  $("#temp-note").textContent = t.target ? `Heater warming to ${fmtF(t.target)} °F` : t.resin != null ? "Heater idle" : " ";

  const parts = P.parts ? Object.entries(P.parts) : [];
  const PART = { tension_sensor: "peel sensor", screen: "screen", print_platform: "build plate", resin_tank: "vat" };
  const missing = parts.filter(([, v]) => !v).map(([k]) => PART[k] || k);
  $("#stats").innerHTML = [
    row("Status", P.status ? esc(P.status === "free" ? "Free" : P.status === "busy" ? "Busy" : P.status) : null),
    row("Parts", parts.length ? (missing.length ? `<span class="bad">Missing: ${esc(missing.join(", "))}</span>` : "All present") : null),
    row("Wi-Fi", P.wifi ? `${P.wifi.word} <small>${P.wifi.percent}%</small>` : null),
    row("Storage", P.space?.free != null ? `${mb(P.space.free)} free <small>of ${mb(P.space.total)}</small>` : null),
    row("Vat film", P.film?.times != null ? `Used ${P.film.times} times <small>${P.film.layers?.toLocaleString() ?? "?"} layers</small>` : null),
    row("Screen use", P.usage?.screen != null ? `${P.usage.screen} <small>(unit unknown)</small>` : null),
    row("UV light use", P.usage?.uv != null ? `${P.usage.uv} <small>(unit unknown)</small>` : null),
    row("Time-lapse", S.timelapse?.frames ? `Recording <small>${S.timelapse.frames} frames so far</small>` : S.lastPrint?.timelapse ? "Ready for the last print <small>(Replay)</small>" : "Starts with the next print"),
    row("Printer's videos", P.videos ? `${P.videos.count} on the printer <small>${mb(P.videos.bytes)}. Delete old ones on its screen</small>` : null),
    row("Firmware", P.firmware ? `${esc(P.firmware)}${S.proven && !S.proven.firmware.includes(P.firmware) ? `<small> Holdfast was tested on ${esc(S.proven.firmware.join(", "))} only</small>` : ""}` : null),
    row("Camera", S.camera.available ? (S.camera.live ? `Live <small>${S.camera.viewers} watching</small>` : "Ready") : esc(S.camera.detail)),
  ].join("");
}

function drawCharts() { drawPeel($("#chart-peel"), peel); drawTemp($("#chart-temp"), tempHistory, toF); }
let rz; addEventListener("resize", () => { clearTimeout(rz); rz = setTimeout(drawCharts, 120); });

// ---------------- the slab: 3D / camera ----------------
function setCamera(on) {
  const cam = $("#cam");
  if (on && !document.hidden) { if (!cam.getAttribute("src")) cam.src = `/api/v1/camera/live.mjpeg?t=${Date.now()}`; cam.hidden = false; }
  else { cam.removeAttribute("src"); cam.hidden = true; }   // dropping the stream lets the bridge stop the camera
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
$("#light").addEventListener("click", async (e) => {
  const on = e.currentTarget.getAttribute("aria-pressed") !== "true";
  e.currentTarget.setAttribute("aria-pressed", String(on));
  try { await api("/light", { on }); } catch (err) { e.currentTarget.setAttribute("aria-pressed", String(!on)); flash(err.message); }
});

// ---------------- actions ----------------
function flash(text) { const n = $("#notice"); n.hidden = false; n.textContent = text; }
$("#pause").addEventListener("pointerdown", async (e) => {   // answers on press-down
  const btn = e.currentTarget; if (btn.disabled) return;
  btn.disabled = true; btn.textContent = "Pausing";
  try { await api("/print/pause", {}); } catch (err) { flash(err.message); btn.disabled = false; btn.textContent = "Pause"; }
});
$("#pause").addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.currentTarget.dispatchEvent(new PointerEvent("pointerdown")); } });
for (const b of $$("[data-verdict]")) b.addEventListener("click", async () => { try { await api("/verdict", { verdict: b.dataset.verdict }); } catch (err) { flash(err.message); } });
$("#retake").addEventListener("click", async (e) => { e.currentTarget.disabled = true; try { await api("/end-photo", {}); $("#endphoto").src = `${$("#endphoto").src.split("?")[0]}?t=${Date.now()}`; } catch (err) { flash(err.message); } e.currentTarget.disabled = false; });
$("#vat-ok").addEventListener("change", (e) => ($("#vat-done").disabled = !e.currentTarget.checked));
$("#vat-done").addEventListener("click", async () => { try { await api("/vat/checked", {}); $("#vat-ok").checked = false; } catch (err) { flash(err.message); } });
// The connection is one quiet line at the bottom. Disconnecting during a print asks once more, because
// Holdfast then can't watch or pause it.
let confirmDisconnect = false;
function renderConnNote(running) {
  const c = S.connection, note = $("#conn-note");
  const btn = (act, label, cls = "") => `<button class="link-btn ${cls}" type="button" data-conn-act="${act}">${label}</button>`;
  if (c.state !== "online") confirmDisconnect = false;
  let html;
  if (c.state === "setup") html = `No printer set up yet. ${btn("setup", "Set up your printer")}`;
  else if (c.state === "released") html = `Disconnected${c.until ? ` until ${clock(c.until)}` : ""}. Holdfast isn't watching the printer, so the Anycubic app or slicer can use it. ${btn("return", "Reconnect")}`;
  else if (["held", "offline", "kicked"].includes(c.state)) html = `Holdfast isn't connected right now. ${btn("retry", "Try again now")}`;
  else if (confirmDisconnect && running) html = `<b>Holdfast will stop watching this print and can't pause it.</b> ${btn("release", "Disconnect anyway", "warn")} ${btn("cancel", "Cancel")}`;
  else html = `While Holdfast is connected, the Anycubic app and slicer can't reach the printer over LAN. ${btn(running ? "ask" : "release", "Disconnect")}`;
  if (note.innerHTML !== html) note.innerHTML = html;
}
$("#conn-note").addEventListener("click", async (e) => {
  const act = e.target.closest("[data-conn-act]")?.dataset.connAct; if (!act) return;
  if (act === "setup") return show("setup");
  if (act === "ask" || act === "cancel") { confirmDisconnect = act === "ask"; return render(); }
  confirmDisconnect = false;
  try { await api({ release: "/connection/release", return: "/connection/return", retry: "/connection/retry" }[act], {}); } catch (err) { flash(err.message); }
});

$("#change-printer").addEventListener("click", (e) => { e.preventDefault(); show("setup"); });

// ---------------- setup ----------------
let sentToSetup = false;
// What the page says above the steps depends on what Holdfast is connected to right now.
function renderSetupIntro() {
  const cur = $("#setup-current"), st = S?.setup, online = S?.connection.state === "online";
  if (!st) { cur.hidden = true; return; }
  if (S.demo) {
    $("#setup-h").textContent = "Connect your printer";
    cur.innerHTML = "<b>This is a preview of setup.</b> The demo is already connected to its pretend printer, which is why the top of the page says Connected. Checking here asks the pretend printer, never the address you type, and nothing is saved.";
  } else if (st.configured) {
    $("#setup-h").textContent = "Change printer";
    cur.innerHTML = `${online ? "Connected now to" : "Set up now:"} <b>${esc(st.model || "your printer")}</b> at <b>${esc(st.address)}</b>. Checking another address leaves this connection alone; only <b>Use this printer</b> switches.`;
  } else { $("#setup-h").textContent = "Connect your printer"; cur.hidden = true; return; }
  cur.hidden = false;
}
function openSetup() {
  renderSetupIntro();
  const ip = $("#setup-ip");
  if (!ip.value && S?.setup?.address) ip.value = S.setup.address;
  $("#setup-found").hidden = true; $("#setup-error").hidden = true;
}
function setupError(text) { const e = $("#setup-error"); e.textContent = text; e.hidden = !text; }
$("#setup-ip").addEventListener("input", () => { $("#setup-found").hidden = true; setupError(""); });
$("#setup-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = $("#setup-check"), address = $("#setup-ip").value.trim();
  $("#setup-found").hidden = true; setupError("");
  if (!address) return setupError("Type the printer's address first.");
  btn.disabled = true; btn.textContent = "Checking";
  try {
    const r = await api("/setup/check", { address });
    if (!r.ok) setupError(r.text);
    else { $("#setup-found-text").textContent = r.text; $("#setup-use").hidden = !!r.demo; $("#setup-found").hidden = false; }
  } catch (err) { setupError(err.message); }
  btn.disabled = false; btn.textContent = "Check";
});
$("#setup-use").addEventListener("click", async (e) => {
  const btn = e.currentTarget; btn.disabled = true;
  try { await api("/setup/printer", { address: $("#setup-ip").value.trim() }); show("now"); }
  catch (err) { setupError(err.message); }
  btn.disabled = false;
});

// ---------------- send ----------------
async function loadLibrary() {
  let files = [];
  try { files = await api("/files"); } catch (e) { $("#send-error").hidden = false; $("#send-error").textContent = e.message; }
  $("#library-empty").hidden = files.length > 0;
  const busy = ["starting", "printing", "paused"].includes(S?.phase);
  $("#library").innerHTML = files.map((f) => {
    const r = f.report || {};
    const facts = [r.layers && `${r.layers} layers`, r.heightMm && `${r.heightMm} mm tall`, r.resinMl && `${r.resinMl} mL resin`, r.estimateMin && `about ${fmtMin(r.estimateMin)}`].filter(Boolean).join(", ");
    return `<li class="lib-item">
      <img class="lib-thumb" src="/api/v1/files/${encodeURIComponent(f.name)}/preview.png" alt="" loading="lazy">
      <div><p class="lib-name">${esc(f.name)}</p><p class="lib-meta">${esc(facts || mb(f.size))}${f.onPrinter ? ". On the printer." : ""}</p>
        <p class="lib-check ${r.bottomOk ? "ok" : "bad"}">${r.bottomOk ? `Bottom layers hold: ${r.bottomLayers} × ${r.bottomExposureS} s, lifting at ${r.bottomLiftMmS} mm/s` : esc((r.bottomWhy || ["can't check the bottom layers"]).join("; "))}</p></div>
      <div class="lib-actions"><button class="btn" data-print="${esc(f.name)}" type="button" ${busy ? "disabled" : ""}>${busy ? "Printer busy" : "Print this"}</button></div>
    </li>`;
  }).join("");
  for (const b of $$("[data-print]")) b.addEventListener("click", () => requestStart(b.dataset.print));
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
async function requestStart(file) {
  try { req = await api("/requests", { file }); } catch (e) { $("#send-error").hidden = false; $("#send-error").textContent = e.message; return; }
  openApproval(req);
}
/** Review a request someone else made (Claude), from the notice or from the link Claude gave. */
async function reviewRequest(id) {
  try { const r = await api(`/requests/${encodeURIComponent(id)}`); if (r.status !== "pending") return flash(`That request is ${r.status}.`); req = r; openApproval(r); } catch (e) { flash(e.message); }
}
function openApproval(req) {
  const file = req.file, d = req.detail, r = d.report || {};
  $("#ap-by").hidden = d.by !== "agent";
  $("#ap-file").textContent = file;
  $("#ap-preview").src = `/api/v1/files/${encodeURIComponent(file)}/preview.png`;
  const row = (k, v) => (v == null ? "" : `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`);
  $("#ap-report").innerHTML = [row("Layers", r.layers), row("Height", r.heightMm && `${r.heightMm} mm`), row("Bottom", r.bottomLayers != null && `${r.bottomLayers} × ${r.bottomExposureS} s at ${r.bottomLiftMmS} mm/s`),
    row("Exposure", r.exposureS != null && `${r.exposureS} s`), row("Resin", r.resinMl && `${r.resinMl} mL`), row("Time", r.estimateMin && `about ${fmtMin(r.estimateMin)}`)].join("");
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
  const word = { held: "Held", dropped: "Nothing on the plate", unsure: "Not sure" };
  $("#history").innerHTML = list.map((p) => {
    const st = p.verdict || (p.end_state === "finished" ? "unchecked" : p.end_state || "printing");
    const label = word[p.verdict] || (p.end_state === "finished" ? "Not checked" : p.end_state === "stopped" ? "Stopped" : p.end_state === "error" ? "Error" : "Printing");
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
  row.append(btn);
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

// ---------------- connect Claude ----------------
$("#connect-claude").addEventListener("click", (e) => { e.preventDefault(); show("claude"); });
async function loadAgents() {
  let list = [];
  try { list = await api("/agents"); } catch {}
  $("#agents").innerHTML = list.map((a) => `<li><span><b>${esc(a.label)}</b> <small>made ${day(a.createdAt)}${a.lastUsed ? `, last used ${day(a.lastUsed)} ${clock(a.lastUsed)}` : ", not used yet"}</small></span>
    <button class="link-btn" type="button" data-remove-agent="${esc(a.id)}">Remove</button></li>`).join("");
  $("#agents-wrap").hidden = !list.length;
}
$("#agent-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    const { token, agent } = await api("/agents", { label: $("#agent-label").value.trim() || "Claude" });
    $("#agent-cmd").textContent = `claude mcp add --transport http holdfast ${location.origin}/mcp --header "Authorization: Bearer ${token}"`;
    $("#agent-key").hidden = false; $("#agent-made").textContent = `Key made for ${agent.label}.`;
    loadAgents();
  } catch (err) { flash(err.message); }
});
$("#agent-copy").addEventListener("click", async () => {
  const cmd = $("#agent-cmd").textContent;
  try { await navigator.clipboard.writeText(cmd); $("#agent-copy").textContent = "Copied"; }
  catch { getSelection().selectAllChildren($("#agent-cmd")); $("#agent-copy").textContent = "Selected: copy it"; }
});
$("#agents").addEventListener("click", async (e) => {
  const id = e.target.closest("[data-remove-agent]")?.dataset.removeAgent; if (!id) return;
  try { await api(`/agents/${id}/remove`, {}); loadAgents(); } catch (err) { flash(err.message); }
});
$("#pairbar").addEventListener("click", async (e) => {
  const b = e.target.closest("[data-pair]"); if (!b) return;
  try { await api(`/pair/${b.dataset.pair}/${b.dataset.allow ? "allow" : "deny"}`, {}); if (!$("#view-claude").hidden) loadAgents(); } catch (err) { flash(err.message); }
});

// A file without a preview picture: hide the empty frame (the CSP allows no inline handlers).
$("#library").addEventListener("error", (e) => { if (e.target.matches?.(".lib-thumb")) e.target.style.visibility = "hidden"; }, true);

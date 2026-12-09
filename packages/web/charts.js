// Two small hand-drawn charts, one series each, in ink. No library.
//   peel: one faint dot per layer + a 9-layer median line (one reading is noisy; the median shows the trend)
//   temp: resin temperature over the last hours, in °F
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

function setup(el) {
  const canvas = el.querySelector("canvas"), tip = el.querySelector(".tip");
  const ctx = canvas.getContext("2d");
  const size = () => {
    const r = canvas.getBoundingClientRect(), dpr = Math.min(devicePixelRatio || 1, 2);
    canvas.width = Math.round(r.width * dpr); canvas.height = Math.round(r.height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return r;
  };
  return { canvas, tip, ctx, size };
}

const median = (a) => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const niceTicks = (lo, hi, n = 3) => {
  const span = hi - lo || 1, step0 = span / n, mag = 10 ** Math.floor(Math.log10(step0));
  const step = [1, 2, 2.5, 5, 10].map((k) => k * mag).find((s) => s >= step0) || step0;
  const out = []; for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(+v.toFixed(6));
  return out;
};

function frame(ctx, w, h, pad, yTicks, yOf, fmt) {
  ctx.font = "11px Inter, system-ui, sans-serif"; ctx.textBaseline = "middle"; ctx.textAlign = "right";
  for (const t of yTicks) {
    const y = yOf(t);
    ctx.strokeStyle = css("--line"); ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(pad.l, Math.round(y) + 0.5); ctx.lineTo(w - pad.r, Math.round(y) + 0.5); ctx.stroke();
    ctx.fillStyle = css("--muted"); ctx.fillText(fmt(t), pad.l - 8, y);
  }
}

function hover(el, chart, points, label) {
  const { canvas, tip } = chart;
  const move = (e) => {
    if (!points.length) return;
    const r = canvas.getBoundingClientRect(), x = e.clientX - r.left;
    let best = points[0]; for (const p of points) if (Math.abs(p.x - x) < Math.abs(best.x - x)) best = p;
    tip.hidden = false; tip.textContent = label(best); tip.style.left = `${Math.min(Math.max(best.x, 50), r.width - 50)}px`;
  };
  canvas.onpointermove = move; canvas.onpointerdown = move;
  canvas.onpointerleave = () => (tip.hidden = true);
}

export function drawPeel(el, peel) {
  const c = setup(el), { ctx } = c, r = c.size(), w = r.width, h = r.height;
  ctx.clearRect(0, 0, w, h);
  const pts = peel.filter(([, v]) => v != null);
  const pad = { l: 44, r: 8, t: 10, b: 22 };
  if (pts.length < 2) {
    ctx.fillStyle = css("--muted"); ctx.font = "13px Inter, system-ui, sans-serif"; ctx.fillText("Readings appear here, one per layer.", 0, h / 2);
    hover(el, c, [], () => ""); return;
  }
  // Scale to the normal layers: the bottom layers read in the thousands and would flatten everything else.
  const vals = pts.map(([, v]) => v);
  const body = vals.length > 12 ? vals.slice(Math.min(10, vals.length - 2)) : vals;
  const sorted = [...body].sort((a, b) => a - b);
  let lo = sorted[Math.floor(sorted.length * 0.02)], hi = sorted[Math.ceil(sorted.length * 0.98) - 1];
  const m = (hi - lo) * 0.15 || 10; lo -= m; hi += m;
  const L0 = pts[0][0], L1 = pts[pts.length - 1][0];
  const xOf = (L) => pad.l + ((L - L0) / Math.max(1, L1 - L0)) * (w - pad.l - pad.r);
  const yOf = (v) => pad.t + (1 - (Math.min(Math.max(v, lo), hi) - lo) / (hi - lo)) * (h - pad.t - pad.b);
  frame(ctx, w, h, pad, niceTicks(lo, hi, 3), yOf, (t) => Math.round(t));
  ctx.fillStyle = css("--muted"); ctx.textAlign = "left"; ctx.textBaseline = "alphabetic";
  ctx.fillText(`layer ${L0}`, pad.l, h - 4); ctx.textAlign = "right"; ctx.fillText(`${L1}`, w - pad.r, h - 4);
  // dots
  ctx.fillStyle = css("--muted"); ctx.globalAlpha = 0.45;
  for (const [L, v] of pts) { ctx.beginPath(); ctx.arc(xOf(L), yOf(v), 1.6, 0, Math.PI * 2); ctx.fill(); }
  ctx.globalAlpha = 1;
  // median line
  const med = pts.map(([L], i) => [L, median(vals.slice(Math.max(0, i - 4), i + 5))]);
  ctx.strokeStyle = css("--ink"); ctx.lineWidth = 2; ctx.lineJoin = "round"; ctx.beginPath();
  med.forEach(([L, v], i) => (i ? ctx.lineTo(xOf(L), yOf(v)) : ctx.moveTo(xOf(L), yOf(v)))); ctx.stroke();
  hover(el, c, med.map(([L, v], i) => ({ x: xOf(L), L, v, raw: pts[i][1] })), (p) => `Layer ${p.L}: ${p.raw} (median ${Math.round(p.v)})`);
}

export function drawTemp(el, hist, toF) {
  const c = setup(el), { ctx } = c, r = c.size(), w = r.width, h = r.height;
  ctx.clearRect(0, 0, w, h);
  const pad = { l: 44, r: 8, t: 10, b: 22 };
  if (hist.length < 2) { ctx.fillStyle = css("--muted"); ctx.font = "13px Inter, system-ui, sans-serif"; ctx.fillText("The line builds up while Holdfast is connected.", 0, h / 2); hover(el, c, [], () => ""); return; }
  const pts = hist.map(([t, cdeg]) => [t, toF(cdeg)]);
  let lo = Math.min(...pts.map((p) => p[1])), hi = Math.max(...pts.map((p) => p[1]));
  if (hi - lo < 4) { const mid = (hi + lo) / 2; lo = mid - 2; hi = mid + 2; }
  lo = Math.floor(lo / 2) * 2; hi = Math.ceil(hi / 2) * 2;   // the domain ends on gridlines
  const T0 = pts[0][0], T1 = pts[pts.length - 1][0];
  const xOf = (t) => pad.l + ((t - T0) / Math.max(1, T1 - T0)) * (w - pad.l - pad.r);
  const yOf = (v) => pad.t + (1 - (v - lo) / (hi - lo)) * (h - pad.t - pad.b);
  frame(ctx, w, h, pad, niceTicks(lo, hi, 3), yOf, (t) => `${Math.round(t)}°`);
  const clock = (t) => new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  ctx.fillStyle = css("--muted"); ctx.textAlign = "left"; ctx.textBaseline = "alphabetic"; ctx.fillText(clock(T0), pad.l, h - 4);
  ctx.textAlign = "right"; ctx.fillText(clock(T1), w - pad.r, h - 4);
  ctx.strokeStyle = css("--ink"); ctx.lineWidth = 2; ctx.lineJoin = "round"; ctx.beginPath();
  pts.forEach(([t, v], i) => (i ? ctx.lineTo(xOf(t), yOf(v)) : ctx.moveTo(xOf(t), yOf(v)))); ctx.stroke();
  const last = pts[pts.length - 1];
  ctx.fillStyle = css("--ink"); ctx.beginPath(); ctx.arc(xOf(last[0]), yOf(last[1]), 4, 0, Math.PI * 2); ctx.fill();
  hover(el, c, pts.map(([t, v]) => ({ x: xOf(t), t, v })), (p) => `${clock(p.t)}: ${p.v.toFixed(1)} °F`);
}

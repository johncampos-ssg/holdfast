// First-run setup: the person turns on LAN mode on the printer, types its address, and Holdfast checks it.
// A check only asks GET /info ("who are you?"). It needs no login and doesn't take the printer's one connection,
// so it can't knock another app off.
import { getInfo, HTTP_PORT, PROVEN } from "../../protocol/src/index.mjs";

// Holdfast is built for one printer: the Anycubic Photon P1. Other models, including other Anycubic printers, are
// refused: their commands and reports differ, and nobody has tested them.
const MODELS = { 131: "Anycubic Photon P1", 132: "Anycubic Photon P1 Max" };

/** Why this address can't be a printer on a home network, or null if it can. Hostnames are refused on purpose. */
export function addressProblem(address, { allowLoopback = false } = {}) {
  // No leading zeros: "010.0.0.1" would be read as octal by URL parsers and point somewhere else entirely.
  const m = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/.exec(String(address ?? "").trim());
  const shape = "Type the address as four numbers with dots, like 192.168.1.50.";
  if (!m) return shape;
  const [a, b, c, d] = m.slice(1).map(Number);
  if ([a, b, c, d].some((n) => n > 255)) return shape;
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return null;
  if (a === 127 && allowLoopback) return null;
  return "That isn't a home-network address. A printer's address usually starts with 192.168, 10, or 172.";
}

/** Ask the printer who it is. Never throws: returns { ok, reason, text, model, modelId, firmware }. */
export async function checkPrinter(ip, { httpPort = HTTP_PORT } = {}) {
  let info;
  try { info = await getInfo(ip, httpPort); }
  catch (e) {
    return /HTTP|JSON/.test(e.message)
      ? { ok: false, reason: "not-printer", text: "Something answered at that address, but it isn't an Anycubic printer. Check the number on the printer's screen." }
      : { ok: false, reason: "unreachable", text: "Nothing answered at that address. Check the number on the printer's screen, and that the printer is switched on and on the same network as this computer." };
  }
  if (!info || typeof info !== "object" || (info.modelId == null && !info.token)) {
    return { ok: false, reason: "not-printer", text: "Something answered at that address, but it isn't an Anycubic printer." };
  }
  const modelId = Number(info.modelId);
  const model = MODELS[modelId] || info.modelName || info.deviceName || "An Anycubic printer";
  const found = { model, modelId, firmware: info.firmware || info.version || null, resin: info.deviceType ? info.deviceType === "lcd" : null };
  if (info.ctrlType !== "lan") {
    return { ok: false, reason: "lan-off", ...found, text: `Found ${model}, but LAN mode is off. Turn it on on the printer's screen, then check again.` };
  }
  if (!PROVEN.modelIds.includes(modelId)) return { ok: false, reason: "other-model", ...found, text: `Found ${model}. Holdfast is made and tested for the Anycubic Photon P1 only, so it won't connect to this printer.` };
  return { ok: true, ...found, text: `Found ${model} with LAN mode on.` };
}

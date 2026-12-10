// One redaction function for every log line and every "copy debug info" bundle.
// Hidden: values registered at runtime (printer serial, device id, tokens, MQTT password), home-network and
// Tailscale addresses, and MAC addresses. Loopback stays visible (it says nothing about anyone's network).
const secrets = new Set();

/** Register a value that must never appear in a log (ignored if too short to be meaningful). */
export function addSecret(v) {
  if (v == null) return;
  const s = String(v);
  if (s.length < 4) return;
  if (secrets.size > 500) secrets.delete(secrets.values().next().value);   // tokens change every connect: keep it bounded
  secrets.add(s);
}

const PRIVATE_V4 = /\b(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\.\d{1,3}\.\d{1,3}\b/g;
const MAC = /\b[0-9a-f]{2}(?::[0-9a-f]{2}){5}\b/gi;
const PRIVATE_V6 = /\b(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):[0-9a-f:]+/gi;
const TAILNET = /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.ts\.net\b/gi;
const HOLDFAST_KEY = /\bhf_[A-Za-z0-9_-]{20,}/g;

export function redact(text) {
  let s = typeof text === "string" ? text : (() => { try { return JSON.stringify(text); } catch { return String(text); } })();
  for (const v of secrets) s = s.split(v).join("[hidden]");
  return s.replace(HOLDFAST_KEY, "[key]").replace(PRIVATE_V4, "[address]").replace(MAC, "[mac]").replace(PRIVATE_V6, "[address]").replace(TAILNET, "[address]");
}

/** For tests. */
export function clearSecrets() { secrets.clear(); }

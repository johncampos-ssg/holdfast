// Web Push to the home-screen web app (iOS 16.4+, desktop browsers), with no third-party service in between
// other than the browser maker's own push service. RFC 8291 (aes128gcm message encryption) + RFC 8292 (VAPID).
import crypto from "node:crypto";
import https from "node:https";

const b64u = (b) => Buffer.from(b).toString("base64url");
const hmac = (key, data) => crypto.createHmac("sha256", key).update(data).digest();

/** Load or create the bridge's VAPID key pair (kept in the store, never logged). */
export function vapidKeys(store) {
  let k = store.get("vapid");
  if (!k) {
    const ecdh = crypto.createECDH("prime256v1"); ecdh.generateKeys();
    k = { publicKey: b64u(ecdh.getPublicKey()), privateKey: b64u(ecdh.getPrivateKey()) };
    store.set("vapid", k);
  }
  return k;
}

function vapidHeader(endpoint, keys, subject) {
  const aud = new URL(endpoint).origin;
  const head = b64u(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const body = b64u(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject }));
  const pub = Buffer.from(keys.publicKey, "base64url");
  const key = crypto.createPrivateKey({ key: { kty: "EC", crv: "P-256", d: keys.privateKey, x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) }, format: "jwk" });
  const sig = crypto.sign("sha256", Buffer.from(`${head}.${body}`), { key, dsaEncoding: "ieee-p1363" });
  return `vapid t=${head}.${body}.${b64u(sig)}, k=${keys.publicKey}`;
}

/** Encrypt a payload for one subscription (RFC 8291). */
export function encrypt(sub, payload) {
  const uaPublic = Buffer.from(sub.keys.p256dh, "base64url"), authSecret = Buffer.from(sub.keys.auth, "base64url");
  const ecdh = crypto.createECDH("prime256v1"); ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey(), shared = ecdh.computeSecret(uaPublic);
  const prkKey = hmac(authSecret, shared);
  const ikm = hmac(prkKey, Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic, Buffer.from([1])]));
  const salt = crypto.randomBytes(16);
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from("Content-Encoding: aes128gcm\0\x01")).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from("Content-Encoding: nonce\0\x01")).subarray(0, 12);
  const c = crypto.createCipheriv("aes-128-gcm", cek, nonce);
  const ct = Buffer.concat([c.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, ct]);
}

/** Browsers' own push services. A subscription pointing anywhere else is refused, so nobody can aim the bridge at a
 * machine of their choosing. */
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /(^|\.)push\.apple\.com$/, /^web\.push\.apple\.com$/, /\.notify\.windows\.com$/];
export function pushEndpointOk(endpoint) {
  try { const u = new URL(endpoint); return u.protocol === "https:" && !u.port && PUSH_HOSTS.some((re) => re.test(u.hostname)); } catch { return false; }
}

/**
 * Send one notification to every saved subscription. Gone subscriptions (404/410) are removed.
 * payload: { title, body, tag, url }
 */
export async function pushAll(store, payload, { subject, log } = {}) {
  const keys = vapidKeys(store);
  const body = JSON.stringify(payload);
  const results = await Promise.all(store.pushSubs().map(({ endpoint, sub }) => new Promise((resolve) => {
    let enc; try { enc = encrypt(sub, body); } catch (e) { return resolve({ endpoint, error: e.message }); }
    if (!pushEndpointOk(endpoint)) return resolve({ endpoint: "(refused)", error: "not a browser push service" });
    const u = new URL(endpoint);
    const req = https.request(u, { method: "POST", timeout: 15000, headers: {
      "Content-Type": "application/octet-stream", "Content-Encoding": "aes128gcm", "Content-Length": enc.length,
      TTL: "86400", Urgency: payload.urgent ? "high" : "normal", ...(payload.tag && { Topic: String(payload.tag).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) }),
      Authorization: vapidHeader(endpoint, keys, subject || "mailto:holdfast@localhost"),
    } }, (res) => {
      res.resume();
      if (res.statusCode === 404 || res.statusCode === 410) store.dropPushSub(endpoint);
      resolve({ endpoint: u.origin, status: res.statusCode });
    });
    req.on("timeout", () => req.destroy(new Error("push timeout")));
    req.on("error", (e) => resolve({ endpoint: u.origin, error: e.message }));
    req.end(enc);
  })));
  for (const r of results) if (r.error || r.status >= 300) log?.(`push to ${r.endpoint}: ${r.error ?? `HTTP ${r.status}`}`);
  return results;
}

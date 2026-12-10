// The owner's PIN: what tells a person apart from a program on the same network.
// A browser's Origin header stops other websites, but any program can send any header. So the actions only a person
// may take (approve a start, answer "Did it stick?", setup, connection, keys, pairing, resume, stop) need an owner
// session: a random cookie (HttpOnly, SameSite=Strict) given once per device after the PIN is typed.
// Agents never see the PIN or the cookie. Pausing never needs it.
import crypto from "node:crypto";

const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
export const COOKIE = "hf_owner";

export class Owner {
  /** demo: the pretend printer needs no PIN. */
  constructor(store, { demo = false } = {}) {
    this.store = store; this.demo = demo; this.fails = 0; this.lockedUntil = 0;
    // Until a PIN exists, choosing one needs a setup code shown only where the bridge was started (its terminal or
    // its service log), so another program on the network can't choose the PIN first.
    this.setupCode = null;
    if (!demo && !this.pinSet) {
      const A = "ACDEFGHJKMNPQRTUVWXY34679", pick = () => Array.from(crypto.randomBytes(3), (b) => A[b % A.length]).join("");
      this.setupCode = `${pick()}-${pick()}`;
    }
  }
  get data() { return this.store.get("owner", { pin: null, sessions: [] }); }
  get pinSet() { return !!this.data.pin; }
  static valid(pin) { return /^\d{4,8}$/.test(String(pin ?? "")); }

  hash(pin, salt = crypto.randomBytes(16).toString("hex")) { return `${salt}:${crypto.scryptSync(String(pin), salt, 32).toString("hex")}`; }
  matches(pin) {
    const [salt, h] = this.data.pin.split(":");
    return crypto.timingSafeEqual(crypto.scryptSync(String(pin), salt, 32), Buffer.from(h, "hex"));
  }
  newSession() {
    const token = crypto.randomBytes(32).toString("base64url"), d = this.data;
    d.sessions = [...(d.sessions || []).slice(-19), { hash: sha(token), at: Date.now() }];
    this.store.set("owner", d);
    return token;
  }

  /** First time only: choose the PIN. Returns a session token for this device. */
  setPin(pin, code) {
    if (this.pinSet) throw new Error("An owner PIN is already set.");
    const want = this.setupCode ?? "", got = String(code ?? "").trim().toUpperCase();
    if (!want || got.length !== want.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want))) {
      this.fails++;
      if (this.fails >= 5) this.lockedUntil = Date.now() + Math.min(3600e3, 30000 * 2 ** (this.fails - 5));
      throw new Error("That setup code isn't right. It's shown where Holdfast was started.");
    }
    if (!Owner.valid(pin)) throw new Error("Use 4 to 8 digits.");
    this.store.set("owner", { pin: this.hash(pin), sessions: [] });
    this.setupCode = null; this.fails = 0;
    return this.newSession();
  }
  /** Type the PIN on a new device. Wrong guesses slow down: after 5, a wait that doubles each time (up to an hour). */
  unlock(pin) {
    if (!this.pinSet) throw new Error("Choose an owner PIN first.");
    const wait = this.lockedUntil - Date.now();
    if (wait > 0) throw new Error(`Too many wrong tries. Wait ${Math.ceil(wait / 1000)} seconds.`);
    if (!Owner.valid(pin) || !this.matches(pin)) {
      this.fails++;
      if (this.fails >= 5) this.lockedUntil = Date.now() + Math.min(3600e3, 30000 * 2 ** (this.fails - 5));
      throw new Error("That isn't the owner PIN.");
    }
    this.fails = 0; this.lockedUntil = 0;
    return this.newSession();
  }
  /** Is this request from a device where the owner typed the PIN? */
  isOwner(cookieHeader) {
    if (this.demo) return true;
    const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([A-Za-z0-9_-]{20,100})`).exec(cookieHeader || "");
    if (!m) return false;
    const h = Buffer.from(sha(m[1]), "hex");
    return (this.data.sessions || []).some((s) => crypto.timingSafeEqual(Buffer.from(s.hash, "hex"), h));
  }
  cookie(token, { secure = false } = {}) { return `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000${secure ? "; Secure" : ""}`; }
}

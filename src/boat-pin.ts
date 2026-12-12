// boat-pin.ts - the boat's PIN layer, shared by signalk-mareas-ihm and
// signalk-pypilot-newui (Carlos 2026-11-30: "un solo PIN, el mismo sistema en
// los dos plugins, pero independientes").
//
// THIS FILE IS IDENTICAL IN BOTH REPOSITORIES. Change it in one, copy it to
// the other. Each plugin works alone: nothing here needs the other plugin.
//
// Model (mareas-ihm Rev586/596, accepted by Carlos):
//   - MASTER PIN: the first one created. Switches the layer on/off, adds and
//     removes other PINs, and is also a normal PIN for daily use.
//   - GUEST PINs: added by the master. Unlock daily use only; they cannot
//     touch the layer or manage PINs. Optional expiry, notes, permissions.
//
// One PIN list for the whole boat: a JSON file next to the plugins' data
// folders (<signalk>/plugin-config-data/boat-pins.json), read by both plugins.
// What stays per plugin: whether the layer is on (each app decides if it asks
// for the PIN), the unlocked sessions (each app has its own cookie) and the
// wrong-PIN lockout.
//
// Fixes over the mareas-ihm original (Carlos 2026-11-30, "arreglar en los dos"):
//   1. 5 wrong PINs in a row block unlocking for 5 minutes (a 4-digit PIN fell
//      to 10 000 tries).
//   2. The cookie lives as long as the session (it was always 30 min, so the
//      master's one-year session died in the browser after half an hour).
//   3. Every route that changes something checks Signal K write access when
//      Signal K security is on (only pin-set and the layer switch did).
//   4. A session is valid only while its PIN still exists unchanged in the
//      shared list, so deleting or changing a PIN in one app also closes it
//      in the other.
import crypto from "crypto";
import fs from "fs";
import path from "path";

export const PIN_RE = /^\d{4,8}$/;
const PIN_SALT = "ihm-mareas-2026-local";   // kept: existing mareas hashes stay valid
export const PIN_SESSION_MASTER_TTL_MS = 365 * 24 * 60 * 60 * 1000;
export const PIN_MAX_FAILS = 5;
export const PIN_LOCKOUT_MS = 5 * 60 * 1000;

export function hashPin(pin: string): string {
  return crypto.createHash("sha256").update(String(pin) + PIN_SALT).digest("hex");
}

export interface SecurityPin {
  alias: string;
  hash: string;
  /** Kept in clear on purpose (mareas Rev603/622): the master sees the PINs
   *  of the boat in their cards. Never sent to a guest. */
  pin?: string;
  createdMs: number;
  isMaster: boolean;
  /** Rev838: "full" = steer only; "admin" = steer + Technical (not the users). */
  level: "master" | "full" | "admin";
  notes: string;
  expiresMs: number | null;
  lastAccessMs?: number | null;
  /** Per-plugin extra rights for guests (mareas: editAnchorages). */
  permissions?: Record<string, boolean>;
}

export interface PinSession {
  alias: string;
  isMaster: boolean;
  level: SecurityPin["level"];
  createdMs: number;
  expiresMs: number;
  ip: string;
  device: string;
  /** Hash of the PIN when the session opened: a changed PIN ends it. */
  hash?: string;
  /** pypilot-newui Rev857: the plugin's own id of the device (its device
   *  cookie), when the plugin gives one (BoatPinOptions.deviceIdOf). */
  deviceId?: string;
}

export interface SessionCheck { valid: boolean; alias?: string; isMaster?: boolean; level?: SecurityPin["level"] }

export interface BoatPinOptions {
  /** The shared PIN list. Use boatPinsFile(dataDir). */
  pinsFile: string;
  /** Cookie for this plugin's sessions, e.g. "ihm_pin_session". */
  cookieName: string;
  /** Cookie path: where this plugin's API lives, e.g. "/signalk-mareas-ihm". */
  cookiePath: string;
  /** Per-plugin persistence of the sessions and of the layer switch. */
  loadSessions: () => Promise<Record<string, PinSession> | null> | Record<string, PinSession> | null;
  saveSessions: (dump: Record<string, PinSession>) => Promise<void> | void;
  loadLayer: () => Promise<boolean | null> | boolean | null;
  saveLayer: (on: boolean) => Promise<void> | void;
  /** Signal K write access for this request (true when SK security is off). */
  skWriteAllowed: (req: any) => boolean;
  /** Guest permission names this plugin knows (e.g. ["editAnchorages"]). */
  permissionKeys?: string[];
  /** Optional: a PIN the plugin accepted before this layer existed. Called
   *  only when the shared list is empty; true = make it the master. */
  legacyPinMatches?: (pin: string) => boolean;
  /** Optional (pypilot-newui Rev857): the device behind a request, kept in
   *  each session so the plugin can tell the person and the device apart. */
  deviceIdOf?: (req: any) => string | null;
  log?: (msg: string) => void;
}

/** <signalk>/plugin-config-data/boat-pins.json, from a plugin's data dir. */
export function boatPinsFile(pluginDataDir: string): string {
  return path.join(path.dirname(path.resolve(pluginDataDir)), "boat-pins.json");
}

export function shortDevice(ua: string): string {
  const s = String(ua || "").slice(0, 400);
  if (!s) return "?";
  // Most specific first (Opera Mobile also says Linux, Android and Chrome).
  let os = "?";
  if      (/iPhone/i.test(s))    os = "iPhone";
  else if (/iPad/i.test(s))      os = "iPad";
  else if (/Android/i.test(s))   os = "Android";
  else if (/Windows/i.test(s))   os = "Windows";
  else if (/Macintosh|Mac OS X/i.test(s)) os = "Mac";
  else if (/CrOS/i.test(s))      os = "ChromeOS";
  else if (/Linux/i.test(s))     os = "Linux";
  let br = "?";
  if      (/OPR\/|Opera/i.test(s))     br = "Opera";
  else if (/EdgA?\/|Edge/i.test(s))    br = "Edge";
  else if (/Firefox|FxiOS/i.test(s))   br = "Firefox";
  else if (/SamsungBrowser/i.test(s))  br = "Samsung";
  else if (/CriOS|Chrome/i.test(s))    br = "Chrome";
  else if (/Safari/i.test(s))          br = "Safari";
  return `${os} · ${br}`;
}

export function clientIp(req: any): string {
  const xf = req?.headers?.["x-forwarded-for"];
  if (typeof xf === "string" && xf.length > 0) return xf.split(",")[0].trim();
  return String(req?.socket?.remoteAddress || req?.ip || "?").replace(/^::ffff:/, "");
}

type Handler = (req: any, res: any) => unknown;
/** Anything with express-style get/post. */
export interface RouteHost { get: (p: string, h: Handler) => unknown; post: (p: string, h: Handler) => unknown }

export class BoatPin {
  private sessions = new Map<string, PinSession>();
  private layer = false;
  private fails = 0;
  private lockedUntil = 0;
  private cache: { ino: number; mtimeMs: number; size: number; pins: SecurityPin[] } | null = null;

  constructor(private o: BoatPinOptions) {}

  /** Loads this plugin's layer switch and sessions. Call once at start. */
  async init(now = Date.now()): Promise<void> {
    try { this.layer = !!(await this.o.loadLayer()); } catch { this.layer = false; }
    try {
      const dump = await this.o.loadSessions();
      if (dump && typeof dump === "object") {
        for (const [tok, s] of Object.entries(dump)) {
          if (s && typeof s === "object" && typeof s.expiresMs === "number" && s.expiresMs > now) this.sessions.set(tok, s);
        }
      }
    } catch { /* no sessions */ }
  }

  /** The layer is in force only while the boat has PINs: a list emptied by
   *  the recovery box (or by hand) must never lock everybody out. */
  layerEnabled(): boolean { return this.layer && this.loadPins().length > 0; }

  // ---------------------------------------------------------------- PIN list
  /** The shared list. Normalised the mareas way: exactly one master, first. */
  loadPins(): SecurityPin[] {
    let raw: any = null;
    try {
      const st = fs.statSync(this.o.pinsFile);
      // Rev898: the inode too. Every save writes a new file and renames it
      // over the list, so a change made by the other plugin within the same
      // clock tick, at the same size (a changed PIN), still reads anew.
      if (this.cache && this.cache.ino === st.ino && this.cache.mtimeMs === st.mtimeMs && this.cache.size === st.size) {
        return this.cache.pins.map((p) => ({ ...p, permissions: p.permissions ? { ...p.permissions } : undefined }));
      }
      raw = JSON.parse(fs.readFileSync(this.o.pinsFile, "utf8"));
      const pins = this.normalise(Array.isArray(raw?.pins) ? raw.pins : []);
      this.cache = { ino: st.ino, mtimeMs: st.mtimeMs, size: st.size, pins };
      return pins.map((p) => ({ ...p, permissions: p.permissions ? { ...p.permissions } : undefined }));
    } catch {
      return [];
    }
  }

  private normalise(arr: any[]): SecurityPin[] {
    const out: SecurityPin[] = arr.filter((p) => p && typeof p.hash === "string").map((p) => ({
      alias: String(p.alias || "PIN"),
      hash: String(p.hash),
      pin: typeof p.pin === "string" ? p.pin : undefined,
      createdMs: Number(p.createdMs) || Date.now(),
      isMaster: false,
      level: (p.level === "admin" ? "admin" : "full") as SecurityPin["level"],
      notes: typeof p.notes === "string" ? p.notes : "",
      expiresMs: typeof p.expiresMs === "number" ? p.expiresMs : null,
      lastAccessMs: typeof p.lastAccessMs === "number" ? p.lastAccessMs : null,
      permissions: p.permissions && typeof p.permissions === "object" ? { ...p.permissions } : undefined,
    }));
    out.forEach((p, i) => { p.isMaster = i === 0; if (i === 0) p.level = "master"; });
    return out;
  }

  savePins(pins: SecurityPin[]): void {
    const file = this.o.pinsFile;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    // The master's PIN is never kept in plain text (Carlos 2026-11-30: "si lo
    // lee alguien ya está perdido"); only guests' PINs are, so the master can
    // tell them again.
    const clean = pins.map((p) => (p.isMaster && p.pin !== undefined ? { ...p, pin: undefined } : p));
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, pins: clean }, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, file);
    this.cache = null;
  }

  /** Recovery (Signal K admin box): the shared list is moved aside to
   *  boat-pins.json.bak and every session of this plugin closes. */
  forgetAll(): void {
    try { fs.renameSync(this.o.pinsFile, `${this.o.pinsFile}.bak`); } catch { /* no list */ }
    this.cache = null;
    this.sessions.clear();
    this.persist();
    this.fails = 0;
    this.lockedUntil = 0;
  }

  /** Migration helper: writes `pins` only if the shared list is empty.
   *  Returns true when it wrote them. */
  importIfEmpty(pins: SecurityPin[]): boolean {
    if (this.loadPins().length > 0 || !Array.isArray(pins) || pins.length === 0) return false;
    this.savePins(this.normalise(pins));
    return true;
  }

  // ---------------------------------------------------------------- sessions
  private persist(): void {
    const dump: Record<string, PinSession> = {};
    for (const [tok, s] of this.sessions.entries()) dump[tok] = s;
    try { void Promise.resolve(this.o.saveSessions(dump)).catch(() => { /* non-fatal */ }); } catch { /* non-fatal */ }
  }

  tokenFromReq(req: any): string | null {
    const re = new RegExp(`(?:^|; )${this.o.cookieName}=([a-f0-9]+)`);
    const m = re.exec(String(req?.headers?.cookie || ""));
    return m ? m[1] : null;
  }

  private cookie(tok: string, maxAgeSec: number): string {
    return `${this.o.cookieName}=${tok}; Path=${this.o.cookiePath}; HttpOnly; Max-Age=${Math.max(0, Math.floor(maxAgeSec))}; SameSite=Lax`;
  }

  private newSession(pin: SecurityPin, req: any, now = Date.now()): { tok: string; ttlMs: number } {
    const tok = crypto.randomBytes(24).toString("hex");
    // Master and guests without expiry: one year. A guest with expiry: until it.
    const ttlMs = pin.isMaster || pin.expiresMs == null ? PIN_SESSION_MASTER_TTL_MS : Math.max(0, pin.expiresMs - now);
    this.sessions.set(tok, {
      alias: pin.alias, isMaster: pin.isMaster, level: pin.level,
      createdMs: now, expiresMs: now + ttlMs,
      ip: req ? clientIp(req) : "?",
      device: req ? shortDevice(String(req.headers?.["user-agent"] || "")) : "?",
      hash: pin.hash,
    });
    const devId = req && this.o.deviceIdOf ? this.o.deviceIdOf(req) : null;
    if (devId) this.sessions.get(tok)!.deviceId = devId;
    this.persist();
    return { tok, ttlMs };
  }

  /** The request's session, checked against the shared list. */
  session(req: any, now = Date.now()): SessionCheck {
    const tok = this.tokenFromReq(req);
    if (!tok) return { valid: false };
    const s = this.sessions.get(tok);
    if (!s) return { valid: false };
    const pin = this.loadPins().find((p) => p.alias === s.alias);
    const gone = !pin || (s.hash != null && pin.hash !== s.hash)
      || (typeof pin.expiresMs === "number" && pin.expiresMs < now);
    if (s.expiresMs < now || gone) { this.sessions.delete(tok); this.persist(); return { valid: false }; }
    return { valid: true, alias: s.alias, isMaster: pin!.isMaster, level: pin!.level };
  }

  private dropSessionsOf(alias: string, keepTok: string | null): number {
    let n = 0;
    for (const tok of Array.from(this.sessions.keys())) {
      if (tok !== keepTok && this.sessions.get(tok)?.alias === alias) { this.sessions.delete(tok); n++; }
    }
    if (n > 0) this.persist();
    return n;
  }

  lockedUntilMs(now = Date.now()): number { return this.lockedUntil > now ? this.lockedUntil : 0; }
  private noteFail(now: number): void {
    this.fails++;
    if (this.fails >= PIN_MAX_FAILS) { this.lockedUntil = now + PIN_LOCKOUT_MS; this.fails = 0; }
  }

  /** Checks a typed PIN with the same rules as unlocking: lockout after
   *  PIN_MAX_FAILS wrong ones, expiry, and the legacy PIN when the list is
   *  empty. Updates "last used" on success. (pypilot-newui Rev817: also used
   *  to approve a new device in Signal K.) */
  checkPin(pin: string, now = Date.now()): { ok: true; pin: SecurityPin } | { ok: false; error: string; lockedUntil?: number } {
    const blocked = this.lockedUntilMs(now);
    if (blocked) return { ok: false, error: "PIN_LOCKED", lockedUntil: blocked };
    let pins = this.loadPins();
    if (pins.length === 0) {
      if (this.o.legacyPinMatches && PIN_RE.test(pin) && this.o.legacyPinMatches(pin)) {
        this.savePins([{ alias: "Master", hash: hashPin(pin), pin, createdMs: now, isMaster: true, level: "master", notes: "", expiresMs: null, lastAccessMs: now }]);
        this.o.log?.("[boat-pin] legacy PIN moved to the shared list as the master");
        pins = this.loadPins();
      } else {
        return { ok: false, error: "NO_PIN_SET" };
      }
    }
    const match = pins.find((p) => p.hash === hashPin(pin));
    if (!match) {
      this.noteFail(now);
      const until = this.lockedUntilMs(now);
      return until ? { ok: false, error: "PIN_LOCKED", lockedUntil: until } : { ok: false, error: "PIN_MISMATCH" };
    }
    if (typeof match.expiresMs === "number" && match.expiresMs < now) return { ok: false, error: "PIN_EXPIRED" };
    this.fails = 0;
    match.lastAccessMs = now;
    try { this.savePins(pins); } catch { /* last access only */ }
    return { ok: true, pin: match };
  }

  /** Opens this plugin's session for a checked PIN (one per alias + device)
   *  and returns the Set-Cookie value. */
  openSessionCookie(pin: SecurityPin, req: any, now = Date.now()): { cookie: string; ttlMs: number } {
    const ip = clientIp(req);
    const dev = shortDevice(String(req?.headers?.["user-agent"] || ""));
    // pypilot-newui Rev841 (Carlos): one user per screen. A PIN typed on a
    // screen that already holds a session (any user) replaces it: the
    // browser keeps only the new cookie, so the old one would stay listed.
    const current = this.tokenFromReq(req);
    if (current) this.sessions.delete(current);
    for (const [tok, s] of Array.from(this.sessions.entries())) {
      if (s.alias === pin.alias && s.ip === ip && s.device === dev) this.sessions.delete(tok);
    }
    const { tok, ttlMs } = this.newSession(pin, req, now);
    return { cookie: this.cookie(tok, ttlMs / 1000), ttlMs };
  }

  // ------------------------------------------------------------ access rules
  /** Daily use: layer off, or any valid PIN session. (Signal K write access
   *  is the plugin's own check.) */
  allowsUse(req: any): boolean { return !this.layerEnabled() || this.session(req).valid; }
  /** Master-only actions: layer off, or the master's session. */
  allowsMaster(req: any): boolean {
    if (!this.layerEnabled()) return true;
    const s = this.session(req);
    return !!(s.valid && s.isMaster);
  }
  /** Rev838: technical actions - layer off, the master, or an admin PIN. */
  allowsAdmin(req: any): boolean {
    if (!this.layerEnabled()) return true;
    const s = this.session(req);
    return !!(s.valid && (s.isMaster || s.level === "admin"));
  }

  private guestPermissions(p: SecurityPin): Record<string, boolean> {
    const out: Record<string, boolean> = {};
    for (const k of this.o.permissionKeys || []) out[k] = p.isMaster ? true : !!(p.permissions && p.permissions[k]);
    return out;
  }

  // ------------------------------------------------------------------ routes
  /** Registers the same API the mareas visor uses, under `base`
   *  (mareas: "/signalk-mareas-ihm/api/access"; pypilot router: "/access"). */
  registerRoutes(host: RouteHost, base: string): void {
    const noStore = (res: any) => { try { res.set("Cache-Control", "no-store"); } catch { /* not express */ } };
    const skWrite = (req: any, res: any): boolean => {
      if (this.o.skWriteAllowed(req)) return true;
      res.status(403).json({ ok: false, error: "SK_LOGIN_REQUIRED" });
      return false;
    };
    const masterOnly = (req: any, res: any): SessionCheck | null => {
      const s = this.session(req);
      if (!s.valid || !s.isMaster) { res.status(403).json({ ok: false, error: "MASTER_REQUIRED" }); return null; }
      return s;
    };

    host.get(base, (req, res) => {
      noStore(res);
      const s = this.session(req);
      const pins = this.loadPins();
      const me = s.valid ? pins.find((p) => p.alias === s.alias) : undefined;
      const tok = this.tokenFromReq(req);
      res.json({
        securityEnabled: this.layerEnabled(),
        unlocked: !!s.valid,
        isMaster: !!s.isMaster,
        alias: s.alias || null,
        level: s.level || null,
        hasPins: pins.length > 0,
        expiresMs: me ? me.expiresMs : null,
        notes: me ? me.notes || "" : "",
        sessionExpiresMs: s.valid && tok ? this.sessions.get(tok)?.expiresMs ?? null : null,
        lockedUntil: this.lockedUntilMs() || null,
      });
    });

    host.get(`${base}/security-layer`, (_req, res) => {
      noStore(res);
      res.json({ enabled: this.layerEnabled(), skSecurity: !this.o.skWriteAllowed({}) });
    });

    // On the first time with no master: 409 NO_MASTER. Otherwise master only.
    // Off when already off: public no-op.
    host.post(`${base}/security-layer`, async (req, res) => {
      if (!skWrite(req, res)) return;
      const desired = req.body?.enabled === true || req.body?.enabled === "true";
      if (desired === this.layer) { res.json({ ok: true, enabled: this.layer }); return; }
      const pins = this.loadPins();
      if (desired && pins.length === 0) { res.status(409).json({ ok: false, error: "NO_MASTER", enabled: this.layer }); return; }
      if (pins.length > 0 && !masterOnly(req, res)) return;
      this.layer = desired;
      try { await this.o.saveLayer(desired); } catch { /* kept in memory */ }
      res.json({ ok: true, enabled: this.layer });
    });

    host.get(`${base}/pin-status`, (_req, res) => {
      noStore(res);
      const pins = this.loadPins();
      res.json({ hasPin: pins.length > 0, count: pins.length, hasMaster: pins.some((p) => p.isMaster) });
    });

    host.get(`${base}/pins`, (req, res) => {
      noStore(res);
      const s = this.session(req);
      const master = !!(s.valid && s.isMaster);
      const now = Date.now();
      res.json(this.loadPins().map((p) => {
        const out: any = {
          alias: p.alias, createdMs: p.createdMs, isMaster: p.isMaster, level: p.level,
          notes: p.notes, expiresMs: p.expiresMs,
          expired: typeof p.expiresMs === "number" && p.expiresMs < now,
          lastAccessMs: p.lastAccessMs ?? null,
          permissions: this.guestPermissions(p),
        };
        if (master && !p.isMaster && typeof p.pin === "string") out.pin = p.pin;   // only the master sees guests' PINs; never the master's
        return out;
      }));
    });

    // First PIN = master (no session needed, auto-unlock). Later ones: master only.
    host.post(`${base}/pin-set`, (req, res) => {
      noStore(res);
      if (!skWrite(req, res)) return;
      const b = req.body || {};
      const pin = String(b.pin || "");
      const alias = String(b.alias || "").trim().slice(0, 40) || "PIN";
      const notes = String(b.notes || "").slice(0, 500);
      const expiresMs = typeof b.expiresMs === "number" && b.expiresMs > 0 ? b.expiresMs : null;
      if (!PIN_RE.test(pin)) { res.status(400).json({ ok: false, error: "PIN_INVALID" }); return; }
      try {
        const pins = this.loadPins();
        const now = Date.now();
        if (pins.length === 0) {
          const created: SecurityPin = { alias, hash: hashPin(pin), pin, createdMs: now, isMaster: true, level: "master", notes: "", expiresMs: null, lastAccessMs: now };
          this.savePins([created]);
          const { tok, ttlMs } = this.newSession(created, req, now);
          res.setHeader("Set-Cookie", this.cookie(tok, ttlMs / 1000));
          res.json({ ok: true, alias, isMaster: true, level: "master", autoUnlock: true });
          return;
        }
        if (!masterOnly(req, res)) return;
        if (pins.some((p) => p.alias === alias)) { res.status(409).json({ ok: false, error: "ALIAS_DUPLICATE" }); return; }
        const h = hashPin(pin);
        if (pins.some((p) => p.hash === h)) { res.status(409).json({ ok: false, error: "PIN_DUPLICATE" }); return; }
        const level: SecurityPin["level"] = b.level === "admin" ? "admin" : "full";
        pins.push({ alias, hash: h, pin, createdMs: now, isMaster: false, level, notes, expiresMs });
        this.savePins(pins);
        res.json({ ok: true, alias, isMaster: false, level });
      } catch (e: any) {
        res.status(500).json({ ok: false, error: "PIN_SET_ERROR", message: e?.message ?? "unknown" });
      }
    });

    // Master only. Notes, guest expiry, guest permissions.
    host.post(`${base}/pin-update`, (req, res) => {
      noStore(res);
      if (!skWrite(req, res)) return;
      if (!masterOnly(req, res)) return;
      const b = req.body || {};
      try {
        const pins = this.loadPins();
        const target = pins.find((p) => p.alias === String(b.alias || "").trim());
        if (!target) { res.status(404).json({ ok: false, error: "ALIAS_NOT_FOUND" }); return; }
        if (typeof b.notes === "string") target.notes = b.notes.slice(0, 500);
        // Rev838: steer only <-> admin. Live sessions follow (checked per request).
        if (!target.isMaster && (b.level === "admin" || b.level === "full")) target.level = b.level;
        if (!target.isMaster && b.permissions && typeof b.permissions === "object") {
          target.permissions = target.permissions || {};
          for (const k of this.o.permissionKeys || []) {
            if (typeof b.permissions[k] === "boolean") target.permissions[k] = b.permissions[k];
          }
        }
        if (!target.isMaster && Object.prototype.hasOwnProperty.call(b, "expiresMs")) {
          const newExp = typeof b.expiresMs === "number" && b.expiresMs > 0 ? b.expiresMs : null;
          if (newExp !== target.expiresMs) {
            target.expiresMs = newExp;
            // Live sessions of that guest follow the new expiry.
            const now = Date.now();
            const until = newExp == null ? now + PIN_SESSION_MASTER_TTL_MS : Math.max(now, newExp);
            for (const s of this.sessions.values()) if (s.alias === target.alias && !s.isMaster) s.expiresMs = until;
            this.persist();
          }
        }
        this.savePins(pins);
        res.json({ ok: true, alias: target.alias, level: target.level, notes: target.notes,
          expiresMs: target.isMaster ? null : target.expiresMs, permissions: this.guestPermissions(target) });
      } catch (e: any) {
        res.status(500).json({ ok: false, error: "PIN_UPDATE_ERROR", message: e?.message ?? "unknown" });
      }
    });

    // Master only. The master's own PIN also needs the current one.
    host.post(`${base}/pin-change-pwd`, (req, res) => {
      noStore(res);
      if (!skWrite(req, res)) return;
      const b = req.body || {};
      const newPin = String(b.newPin || "");
      if (!PIN_RE.test(newPin)) { res.status(400).json({ ok: false, error: "PIN_INVALID" }); return; }
      if (!masterOnly(req, res)) return;
      try {
        const pins = this.loadPins();
        const alias = String(b.alias || "").trim();
        const target = pins.find((p) => p.alias === alias);
        if (!target) { res.status(404).json({ ok: false, error: "ALIAS_NOT_FOUND" }); return; }
        const now = Date.now();
        if (target.isMaster) {
          if (this.lockedUntilMs(now)) { res.status(429).json({ ok: false, error: "PIN_LOCKED", lockedUntil: this.lockedUntilMs(now) }); return; }
          if (hashPin(String(b.currentPin || "")) !== target.hash) {
            this.noteFail(now);
            res.status(403).json({ ok: false, error: "CURRENT_PIN_MISMATCH" });
            return;
          }
        }
        const newHash = hashPin(newPin);
        if (pins.some((p) => p.alias !== alias && p.hash === newHash)) { res.status(409).json({ ok: false, error: "PIN_DUPLICATE" }); return; }
        target.hash = newHash;
        target.pin = newPin;
        this.savePins(pins);
        const myTok = this.tokenFromReq(req);
        this.dropSessionsOf(target.alias, myTok);
        // The master changing their own PIN stays in.
        if (myTok && this.sessions.get(myTok)?.alias === target.alias) {
          this.sessions.get(myTok)!.hash = newHash;
          this.persist();
        }
        res.json({ ok: true, alias: target.alias });
      } catch (e: any) {
        res.status(500).json({ ok: false, error: "PIN_CHANGE_PWD_ERROR", message: e?.message ?? "unknown" });
      }
    });

    // Any PIN. Cookie HttpOnly for as long as the session lives.
    host.post(`${base}/pin-unlock`, (req, res) => {
      noStore(res);
      if (!skWrite(req, res)) return;
      try {
        const r = this.checkPin(String(req.body?.pin || ""));
        if (!r.ok) {
          if (r.error === "NO_PIN_SET") { res.json({ ok: false, error: "NO_PIN_SET" }); return; }
          res.status(r.error === "PIN_LOCKED" ? 429 : 403).json({ ok: false, error: r.error, ...(r.lockedUntil ? { lockedUntil: r.lockedUntil } : {}) });
          return;
        }
        const { cookie, ttlMs } = this.openSessionCookie(r.pin, req);
        res.setHeader("Set-Cookie", cookie);
        res.json({ ok: true, alias: r.pin.alias, isMaster: r.pin.isMaster, level: r.pin.level, ttlMs });
      } catch (e: any) {
        res.status(500).json({ ok: false, error: "PIN_UNLOCK_ERROR", message: e?.message ?? "unknown" });
      }
    });

    host.get(`${base}/sessions`, (req, res) => {
      noStore(res);
      if (!masterOnly(req, res)) return;
      const now = Date.now();
      const myTok = this.tokenFromReq(req);
      const out: any[] = [];
      for (const [tok, s] of this.sessions.entries()) {
        if (s.expiresMs < now) continue;
        out.push({ tokenShort: tok.slice(0, 8), alias: s.alias, isMaster: s.isMaster, level: s.level,
          ip: s.ip, device: s.device, createdMs: s.createdMs, expiresMs: s.expiresMs, isMe: myTok === tok,
          deviceId: s.deviceId ?? null });
      }
      out.sort((a, b) => b.createdMs - a.createdMs);
      res.json(out);
    });

    // Master only. Master sessions cannot be revoked (that would be oneself).
    host.post(`${base}/sessions/revoke`, (req, res) => {
      noStore(res);
      if (!skWrite(req, res)) return;
      if (!masterOnly(req, res)) return;
      const short = String(req.body?.tokenShort || "");
      if (!/^[a-f0-9]{8}$/.test(short)) { res.status(400).json({ ok: false, error: "BAD_TOKEN" }); return; }
      let removed = 0;
      for (const tok of Array.from(this.sessions.keys())) {
        const s = this.sessions.get(tok);
        if (tok.startsWith(short) && s && !s.isMaster) { this.sessions.delete(tok); removed++; }
      }
      if (removed > 0) this.persist();
      res.json({ ok: true, removed });
    });

    // Closes this device's session. Always allowed.
    host.post(`${base}/pin-lock`, (req, res) => {
      noStore(res);
      const tok = this.tokenFromReq(req);
      if (tok && this.sessions.delete(tok)) this.persist();
      res.setHeader("Set-Cookie", this.cookie("", 0));
      res.json({ ok: true });
    });

    // Master only. The master cannot be deleted.
    host.post(`${base}/pin-delete`, (req, res) => {
      noStore(res);
      if (!skWrite(req, res)) return;
      if (!masterOnly(req, res)) return;
      try {
        const alias = String(req.body?.alias || "").trim();
        const pins = this.loadPins();
        const target = pins.find((p) => p.alias === alias);
        if (!target) { res.status(404).json({ ok: false, error: "ALIAS_NOT_FOUND" }); return; }
        if (target.isMaster) { res.status(400).json({ ok: false, error: "CANNOT_DELETE_MASTER" }); return; }
        const rest = pins.filter((p) => p.alias !== alias);
        this.savePins(rest);
        this.dropSessionsOf(alias, null);
        res.json({ ok: true, remaining: rest.length });
      } catch (e: any) {
        res.status(500).json({ ok: false, error: "PIN_DELETE_ERROR", message: e?.message ?? "unknown" });
      }
    });
  }
}

/**
 * Rev949: request budget for the online AIS services, kept on disk.
 *
 * Why (2026-12-24): AIS Friends answered 429 sixteen times in a week and
 * aisstream ten. The clients asked again 6 s after every Signal K restart
 * (about 50 in that week, deploys plus the nightly cron), and the 5-30 min
 * pause after a 429 lived only in memory, so a restart wiped it.
 *
 * One budget per service: a minimum interval between requests, a cap per
 * hour and a cap per day, plus a "blocked until" time set when the server
 * says to wait (429 / Retry-After / "Too frequent requests!"). The request
 * times and the block are written to a small JSON file, so they survive a
 * restart. All limits are explicit; no hidden factors.
 */

import * as fs from "fs";
import * as path from "path";

export interface BudgetLimits {
  /** Minimum time between two requests (ms). */
  minIntervalMs: number;
  /** Most requests in any 60 min window. */
  maxPerHour: number;
  /** Most requests in any 24 h window. */
  maxPerDay: number;
}

export interface BudgetSnapshot {
  limits: BudgetLimits;
  usedLastHour: number;
  usedLastDay: number;
  blockedUntilMs: number;
  /** 0 = a request may go now. */
  nextAllowedInMs: number;
  /** What holds the next request back. */
  reason: "none" | "interval" | "hour" | "day" | "blocked";
}

interface ServiceState { stamps: number[]; blockedUntilMs: number }

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

/** One JSON file holds the state of every service. */
export class BudgetStore {
  private data: Record<string, ServiceState> = {};
  private writeTimer: any = null;

  constructor(private readonly file: string | null) {
    if (!file) return;
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      if (raw && typeof raw === "object") {
        for (const [k, v] of Object.entries<any>(raw)) {
          const stamps = Array.isArray(v?.stamps) ? v.stamps.filter((n: any) => typeof n === "number" && isFinite(n)) : [];
          const blockedUntilMs = typeof v?.blockedUntilMs === "number" && isFinite(v.blockedUntilMs) ? v.blockedUntilMs : 0;
          this.data[k] = { stamps, blockedUntilMs };
        }
      }
    } catch { /* no file yet, or unreadable: start empty */ }
  }

  get(name: string): ServiceState {
    if (!this.data[name]) this.data[name] = { stamps: [], blockedUntilMs: 0 };
    return this.data[name];
  }

  /** Written at most once a second, off the hot path. */
  save(): void {
    if (!this.file || this.writeTimer) return;
    this.writeTimer = setTimeout(() => {
      this.writeTimer = null;
      this.flush();
    }, 1_000);
  }

  flush(): void {
    if (!this.file) return;
    if (this.writeTimer) { clearTimeout(this.writeTimer); this.writeTimer = null; }
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = this.file + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(this.data));
      fs.renameSync(tmp, this.file);
    } catch { /* best effort: a lost write only means a more cautious restart */ }
  }
}

export class RequestBudget {
  private limits: BudgetLimits;

  constructor(
    private readonly name: string,
    limits: BudgetLimits,
    private readonly store: BudgetStore,
  ) {
    this.limits = RequestBudget.clean(limits);
  }

  static clean(l: BudgetLimits): BudgetLimits {
    const int = (v: number, min: number) => Math.max(min, Math.round(Number.isFinite(v) ? v : min));
    return {
      minIntervalMs: int(l.minIntervalMs, 1_000),
      maxPerHour: int(l.maxPerHour, 1),
      maxPerDay: int(l.maxPerDay, 1),
    };
  }

  setLimits(l: BudgetLimits): void { this.limits = RequestBudget.clean(l); }
  getLimits(): BudgetLimits { return { ...this.limits }; }

  private state(now: number): ServiceState {
    const s = this.store.get(this.name);
    // Keep a day of stamps; drop clock jumps into the future too.
    s.stamps = s.stamps.filter((t) => t > now - DAY && t <= now + 60_000);
    // Rev960: no block lasts more than a day. One further ahead was set while
    // the clock was wrong (the Pi has jumped to 2080 before) and would
    // otherwise silence the source for decades, even across restarts.
    if (s.blockedUntilMs > now + DAY) { s.blockedUntilMs = 0; this.store.save(); }
    return s;
  }

  /**
   * How long to wait before the next request.
   * @param ignoreInterval true for the follow-up pages of one listing,
   *   which only the hour / day caps and a block hold back.
   */
  waitMs(now: number = Date.now(), ignoreInterval = false): number {
    return this.snapshot(now, ignoreInterval).nextAllowedInMs;
  }

  snapshot(now: number = Date.now(), ignoreInterval = false): BudgetSnapshot {
    const s = this.state(now);
    const L = this.limits;
    const inHour = s.stamps.filter((t) => t > now - HOUR);
    let at = now;
    let reason: BudgetSnapshot["reason"] = "none";
    const later = (t: number, r: BudgetSnapshot["reason"]) => { if (t > at) { at = t; reason = r; } };
    const last = s.stamps.length ? s.stamps[s.stamps.length - 1] : 0;
    if (!ignoreInterval && last) later(last + L.minIntervalMs, "interval");
    // The oldest request that has to age out before one more fits.
    if (inHour.length >= L.maxPerHour) later(inHour[inHour.length - L.maxPerHour] + HOUR, "hour");
    if (s.stamps.length >= L.maxPerDay) later(s.stamps[s.stamps.length - L.maxPerDay] + DAY, "day");
    later(s.blockedUntilMs, "blocked");
    return {
      limits: { ...L },
      usedLastHour: inHour.length,
      usedLastDay: s.stamps.length,
      blockedUntilMs: s.blockedUntilMs > now ? s.blockedUntilMs : 0,
      nextAllowedInMs: Math.max(0, at - now),
      reason: at > now ? reason : "none",
    };
  }

  /** Call right before a request goes out. */
  record(now: number = Date.now()): void {
    const s = this.state(now);
    s.stamps.push(now);
    this.store.save();
  }

  /** The server asked us to wait: no request before `untilMs`, even after a restart. */
  block(untilMs: number, now: number = Date.now()): void {
    const s = this.store.get(this.name);
    untilMs = Math.min(untilMs, now + DAY); // a server asking for more than a day gets a day
    if (untilMs > s.blockedUntilMs) {
      s.blockedUntilMs = untilMs;
      this.store.save();
    }
  }

  /** A request went through: an older block is over. */
  clearBlock(): void {
    const s = this.store.get(this.name);
    if (s.blockedUntilMs) { s.blockedUntilMs = 0; this.store.save(); }
  }
}

/** Retry-After in seconds or as an HTTP date; null when absent or unreadable. */
export function retryAfterMs(header: string | null | undefined, now: number = Date.now()): number | null {
  if (!header) return null;
  const s = String(header).trim();
  if (/^\d+$/.test(s)) return Number(s) * 1000;
  const t = Date.parse(s);
  return Number.isFinite(t) ? Math.max(0, t - now) : null;
}

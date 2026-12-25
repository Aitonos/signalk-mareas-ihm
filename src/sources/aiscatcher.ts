/**
 * Rev949 (Carlos, 2026-12-24: "prepara el motor de aiscatcher.org"):
 * client for the AIS-catcher community API.
 *
 * Docs: https://aiscatcher.org/community-api (read 2026-12-24)
 * Base: https://api.aiscatcher.org/v1, auth `Authorization: Bearer <key>`.
 * One key per station that feeds the community map (two weeks of feeding,
 * then "Request key" on aiscatcher.org/editstation; reviewed weekly).
 *
 * Terms and limits from that page:
 *  - 30 requests an hour per key; every 100 rows of a page count as one
 *    call, so pages are asked with limit=100 (one call each).
 *  - Box at most 4 degrees a side; `bbox=west,south,east,north`.
 *  - 429 with Retry-After when the hour is used up.
 *  - "Use meta.poll for updates rather than repeated full queries."
 *  - Positions "are not suitable for navigation"; attribute the data to
 *    the "AIS-catcher community" wherever it is shown.
 *
 * Flow: one full listing (following meta.next page by page), then
 * meta.poll every interval for the changes only. A new box (the boat
 * moved) starts a new listing.
 */

import { BackoffScheduler } from "../util/backoffScheduler.js";
import { retryAfterMs, type RequestBudget, type BudgetSnapshot } from "../util/requestBudget.js";

export interface AiscatcherTargetUpdate {
  mmsi: string;
  lat?: number | null;
  lng?: number | null;
  cog?: number | null;         // rad
  sog?: number | null;         // m/s
  heading?: number | null;     // rad
  name?: string | null;
  shipType?: number | null;
  callsign?: string | null;
  imo?: string | null;
  length?: number | null;      // m
  beam?: number | null;        // m
  tsMs: number;
}

export interface AiscatcherOptions {
  apiKey: string;
  onUpdate: (u: AiscatcherTargetUpdate) => void;
  onDebug?: (msg: string) => void;
  onError?: (msg: string) => void;
  /** [[latMin,lngMin],[latMax,lngMax]], refreshable. */
  boundingBox: [[number, number], [number, number]];
  /** Time between update rounds. Default 5 min, never under 2 min. */
  pollIntervalMs?: number;
  budget?: RequestBudget;
  /** For tests. */
  fetchImpl?: typeof fetch;
}

export interface AiscatcherHandle {
  updateBoundingBox: (bb: [[number, number], [number, number]]) => void;
  close: () => void;
  getStats: () => {
    received: number;
    accepted: number;
    lastMsgMs: number;
    lastPollMs: number;
    lastPollDurationMs: number;
    pollCount: number;
    connected: boolean;
    boundingBox: [[number, number], [number, number]];
    lastError: string | null;
    lastErrorMs: number;
    intervalMs: number;
    lastHttpStatus: number | null;
    rateLimitBackoffActive: boolean;
    nextPollInMs: number;
    /** X-RateLimit-Remaining of the last answer, when sent. */
    remainingThisHour: number | null;
    budget: BudgetSnapshot | null;
  };
}

export const AISCATCHER_BASE = "https://api.aiscatcher.org/v1";
/** Not ships: left out of the vessels tree. */
const SKIP_CLASSES = new Set(["base_station", "aton", "plane", "helicopter"]);
const MAX_SIDE_DEG = 4;

/** bbox=west,south,east,north, each side clipped to 4 degrees around its centre. */
export function aiscatcherBbox(bb: [[number, number], [number, number]]): string {
  let [[s, w], [n, e]] = bb;
  const clip = (lo: number, hi: number): [number, number] => {
    if (hi - lo <= MAX_SIDE_DEG) return [lo, hi];
    const c = (lo + hi) / 2;
    return [c - MAX_SIDE_DEG / 2, c + MAX_SIDE_DEG / 2];
  };
  [s, n] = clip(s, n);
  [w, e] = clip(w, e);
  const f = (v: number) => (Math.round(v * 1e4) / 1e4).toString();
  return [f(w), f(s), f(e), f(n)].join(",");
}

/** One API row → the update the plugin merges; null for rows that are not ships. */
export function aiscatcherRowToUpdate(v: any, now: number = Date.now()): AiscatcherTargetUpdate | null {
  const mmsi = String(v?.mmsi ?? "").trim();
  if (!mmsi || mmsi === "0") return null;
  if (v?.class && SKIP_CLASSES.has(String(v.class))) return null;
  const seen = typeof v?.last_seen === "string" ? Date.parse(v.last_seen) : NaN;
  const tsMs = Number.isFinite(seen) ? seen
    : (typeof v?.age_s === "number" ? now - v.age_s * 1000 : now);
  const u: AiscatcherTargetUpdate = { mmsi, tsMs };
  if (typeof v.lat === "number" && typeof v.lon === "number"
      && Math.abs(v.lat) <= 90 && Math.abs(v.lon) <= 180) { u.lat = v.lat; u.lng = v.lon; }
  if (typeof v.speed_kn === "number" && v.speed_kn >= 0 && v.speed_kn < 102.3) u.sog = v.speed_kn * 0.514444;
  if (typeof v.course_deg === "number" && v.course_deg >= 0 && v.course_deg < 360) u.cog = v.course_deg * Math.PI / 180;
  if (typeof v.heading_deg === "number" && v.heading_deg >= 0 && v.heading_deg < 360) u.heading = v.heading_deg * Math.PI / 180;
  if (v.name) u.name = String(v.name).trim();
  if (v.callsign) u.callsign = String(v.callsign).trim();
  if (v.imo && Number(v.imo) > 0) u.imo = String(v.imo);
  if (typeof v.ship_type === "number" && v.ship_type > 0 && v.ship_type < 100) u.shipType = v.ship_type;
  if (typeof v.length_m === "number" && v.length_m > 0) u.length = v.length_m;
  if (typeof v.beam_m === "number" && v.beam_m > 0) u.beam = v.beam_m;
  return u;
}

export function startAiscatcher(opts: AiscatcherOptions): AiscatcherHandle {
  const debug = opts.onDebug ?? ((m) => console.log("[aiscatcher] " + m));
  const error = opts.onError ?? ((m) => console.error("[aiscatcher] " + m));
  const doFetch = opts.fetchImpl ?? fetch;
  let closed = false;
  let currentBB = opts.boundingBox;
  const intervalMs = Math.max(120_000, opts.pollIntervalMs ?? 300_000);
  const backoff = new BackoffScheduler({
    normalMinMs: intervalMs,
    normalMaxMs: intervalMs * 4,
    rateLimitMinMs: 15 * 60_000,
    rateLimitMaxMs: 60 * 60_000,
    minDelayMs: 60_000,
  });
  let pollTimer: any = null;
  let nextPollAtMs = 0;
  /** Pending page of the current listing. */
  let nextUrl: string | null = null;
  /** Changes since the last listing (meta.poll). */
  let pollUrl: string | null = null;
  let pollBbox = "";
  let msgReceived = 0, msgAccepted = 0, lastMsgMs = 0, lastPollMs = 0, lastPollDurationMs = 0, pollCount = 0;
  let lastError: string | null = null, lastErrorMs = 0, lastHttpStatus: number | null = null;
  let remaining: number | null = null;
  let connected = false;
  let inFlight = false;

  function listingUrl(): string {
    return `${AISCATCHER_BASE}/vessels?bbox=${aiscatcherBbox(currentBB)}&limit=100`;
  }

  function fail(msg: string): void {
    lastError = msg; lastErrorMs = Date.now(); connected = false;
    error(msg);
  }

  async function pollOnce(): Promise<void> {
    if (closed || inFlight) return;
    const box = aiscatcherBbox(currentBB);
    if (pollBbox && box !== pollBbox) { nextUrl = null; pollUrl = null; } // the boat moved
    const isPage = nextUrl != null;
    const holdMs = opts.budget ? opts.budget.waitMs(Date.now(), isPage) : 0;
    if (holdMs > 0) { _scheduleAt(holdMs); return; }
    const url = nextUrl ?? pollUrl ?? listingUrl();
    if (!nextUrl && !pollUrl) pollBbox = box;
    inFlight = true;
    const t0 = Date.now();
    lastPollMs = t0;
    pollCount++;
    opts.budget?.record(t0);
    let followPage = false;
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 20_000);
      const res = await doFetch(url, {
        method: "GET",
        headers: {
          "Authorization": `Bearer ${opts.apiKey}`,
          "Accept": "application/json",
          "User-Agent": "signalk-mareas-ihm/aiscatcher",
        },
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      lastHttpStatus = res.status;
      lastPollDurationMs = Date.now() - t0;
      const rem = Number(res.headers.get("x-ratelimit-remaining"));
      remaining = res.headers.get("x-ratelimit-remaining") != null && Number.isFinite(rem) ? rem : remaining;
      if (!res.ok) {
        let detail = "";
        try { detail = String(((await res.json()) as any)?.detail ?? ""); } catch { /* no body */ }
        let hint = "";
        if (res.status === 401) hint = " (key missing, wrong or not approved yet: aiscatcher.org/editstation → API)";
        else if (res.status === 429) hint = " (hourly quota used)";
        fail(`HTTP ${res.status}${hint}${detail ? ": " + detail : ""}`);
        if (res.status === 429 || res.status === 401 || res.status === 403 || res.status >= 500) {
          backoff.onRateLimit();
          const ra = retryAfterMs(res.headers.get("retry-after"));
          if (ra != null && opts.budget) opts.budget.block(Date.now() + ra);
        } else {
          // 400 / 404 / 410: most likely a cursor that expired. Start over.
          nextUrl = null; pollUrl = null; pollBbox = "";
          backoff.onTransientError();
        }
        return;
      }
      let body: any;
      try { body = await res.json(); }
      catch (e: any) { fail(`JSON parse failed: ${e?.message ?? e}`); backoff.onTransientError(); return; }
      const rows: any[] = Array.isArray(body?.data) ? body.data : [];
      const meta = body?.meta ?? {};
      connected = true; lastError = null; lastMsgMs = Date.now();
      const wasInRl = backoff.getSnapshot(Date.now()).rateLimitBackoffActive;
      backoff.onSuccess();
      opts.budget?.clearBlock();
      if (wasInRl) debug(`rate-limit backoff released after successful poll`);
      const now = Date.now();
      for (const v of rows) {
        msgReceived++;
        const u = aiscatcherRowToUpdate(v, now);
        if (!u) continue;
        try { opts.onUpdate(u); msgAccepted++; }
        catch (e: any) { error(`merge failed: ${e?.message ?? e}`); }
      }
      if (typeof meta.poll === "string" && meta.poll.startsWith(AISCATCHER_BASE)) pollUrl = meta.poll;
      if (typeof meta.next === "string" && meta.next.startsWith(AISCATCHER_BASE)) {
        nextUrl = meta.next; followPage = true;
      } else {
        nextUrl = null;
      }
      if (pollCount === 1) debug(`first poll OK — ${rows.length} rows${meta.more ? `, ${meta.more} more` : ""}`);
      if (pollCount % 10 === 0) debug(`stats: poll #${pollCount} ${rows.length} rows in ${lastPollDurationMs} ms (${msgAccepted} accepted total, ${remaining ?? "?"} calls left this hour)`);
    } catch (e: any) {
      fail(`poll exception: ${e?.message ?? e}`);
      backoff.onTransientError();
    } finally {
      inFlight = false;
      if (followPage) _scheduleAt(Math.max(3_000, opts.budget ? opts.budget.waitMs(Date.now(), true) : 0));
      else _scheduleNext();
    }
  }

  function _scheduleNext(): void {
    if (closed) return;
    const now = Date.now();
    let waitMs = backoff.nextDelay(now);
    if (opts.budget) {
      if (backoff.getSnapshot(now).rateLimitBackoffActive) opts.budget.block(now + waitMs);
      waitMs = Math.max(waitMs, opts.budget.waitMs(now));
    }
    _scheduleAt(waitMs);
  }

  function _scheduleAt(waitMs: number): void {
    if (closed) return;
    if (pollTimer) clearTimeout(pollTimer);
    nextPollAtMs = Date.now() + waitMs;
    pollTimer = setTimeout(() => { if (!closed) void pollOnce(); }, waitMs);
  }

  const first = Math.max(8_000, opts.budget ? opts.budget.waitMs(Date.now()) : 0);
  _scheduleAt(first);
  debug(`aiscatcher client started (updates every ${intervalMs} ms nominal, bbox=${aiscatcherBbox(currentBB)})`);

  return {
    updateBoundingBox(bb) { currentBB = bb; },
    close() {
      closed = true;
      if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
    },
    getStats() {
      const snap = backoff.getSnapshot(Date.now());
      return {
        received: msgReceived,
        accepted: msgAccepted,
        lastMsgMs, lastPollMs, lastPollDurationMs, pollCount, connected,
        boundingBox: currentBB,
        lastError, lastErrorMs, intervalMs, lastHttpStatus,
        rateLimitBackoffActive: snap.rateLimitBackoffActive,
        nextPollInMs: Math.max(0, nextPollAtMs - Date.now()),
        remainingThisHour: remaining,
        budget: opts.budget ? opts.budget.snapshot(Date.now()) : null,
      };
    },
  };
}

/**
 * Rev754 (feedback Carlos "AISHub — cada usuario con su API tras
 * contribuir su feed"): cliente HTTP polling a data.aishub.net que
 * consume el pool AIS crowd-sourced global.
 *
 * Docs: https://www.aishub.net/api
 * Endpoint: https://data.aishub.net/ws.php
 *
 * IMPORTANTE — Modelo AISHub:
 * Para tener API key el usuario tiene que compartir SU propio feed AIS
 * con la red AISHub. La key global del desarrollador (Aitonos) NUNCA
 * se distribuye — cada usuario obtiene la suya en aishub.net → JOIN US.
 * El plugin NO envía tráfico saliente (no somos AIS Dispatcher todavía);
 * solo consume.
 *
 * Rate limit ESTRICTO: 1 request / minuto (documentado). Superarlo
 * devuelve payload vacío. Polling cada 65 s para asegurar margen.
 *
 * Dedupe: el caller (index.ts, _aishubMergeUpdate) descarta MMSIs
 * frescos por VHF (60 s) o por aisstream (120 s) — aishub es el más
 * lento, por debajo en prioridad.
 */

import { BackoffScheduler } from "../util/backoffScheduler.js";
import type { RequestBudget } from "../util/requestBudget.js";

export interface AishubTargetUpdate {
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

export interface AishubOptions {
  apiKey: string;
  onUpdate: (u: AishubTargetUpdate) => void;
  onDebug?: (msg: string) => void;
  onError?: (msg: string) => void;
  /** BBox [[latMin,lngMin],[latMax,lngMax]] refrescable. */
  boundingBox: [[number, number], [number, number]];
  /** Ms entre polls. Default 65000 (respeta límite 1/min con margen). */
  pollIntervalMs?: number;
  /** Rev949: request budget kept on disk (interval, hour and day caps, server block). */
  budget?: RequestBudget;
}

interface AishubHandle {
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
    /* Rev865 (issue #40): visibilidad del rate-limit backoff. */
    rateLimitBackoffActive: boolean;
    nextPollInMs: number;
    /** Rev949: request budget (null when none is set). */
    budget: import("../util/requestBudget.js").BudgetSnapshot | null;
  };
}

const ENDPOINT = "https://data.aishub.net/ws.php";
/* AISHub responde array de 2 elementos:
   [0] = header: { ERROR, ERROR_MESSAGE?, USERNAME, FORMAT, LATMIN, LATMAX, LONMIN, LONMAX, RECORDS }
   [1] = array de vessels: [{ MMSI, TIME, LONGITUDE, LATITUDE, COG, SOG, HEADING, IMO, NAME, CALLSIGN, TYPE, A, B, C, D, ... }]
   Si ERROR:true → error en la request (rate-limit, key inválida, etc.). */

export function startAishub(opts: AishubOptions): AishubHandle {
  const debug = opts.onDebug ?? ((m) => console.log("[aishub] " + m));
  const error = opts.onError ?? ((m) => console.error("[aishub] " + m));
  let closed = false;
  let currentBB = opts.boundingBox;
  const intervalMs = Math.max(60_000, opts.pollIntervalMs ?? 65_000);
  /* Rev865 (issue #40) + Rev875 (refactor): backoff con dos regímenes
     via BackoffScheduler compartido. Sin backoff, seguíamos polleando
     cada 65 s contra un endpoint que devolvía 429/error persistente,
     manteniendo la ventana rate-limit deslizante activa y
     auto-perpetuándose. Normal regime = intervalMs poll. Rate-limit
     regime = 5 min → 30 min cap. Tests: tests/backoffScheduler.test.js. */
  const backoff = new BackoffScheduler({
    normalMinMs: intervalMs,
    normalMaxMs: intervalMs, // aishub siempre poll cada 65 s en éxito
    rateLimitMinMs: 5 * 60_000,
    rateLimitMaxMs: 30 * 60_000,
    /* Rev945 (sail of 2026-12-07: 79 "Too frequent requests!" in a
       day): the +-20 % jitter took the wait down to 52 s, under the
       server's one request a minute. Never below 61 s. */
    minDelayMs: 61_000,
  });
  let pollTimer: any = null;
  let nextPollAtMs = 0; // ms epoch cuándo dispara el próximo poll
  let msgReceived = 0;
  let msgAccepted = 0;
  let lastMsgMs = 0;
  let lastPollMs = 0;
  let lastPollDurationMs = 0;
  let pollCount = 0;
  let lastError: string | null = null;
  let lastErrorMs = 0;
  let connected = false;
  let inFlight = false;

  function bboxUrl(): string {
    const [[latMin, lngMin], [latMax, lngMax]] = currentBB;
    const p = new URLSearchParams({
      username: opts.apiKey,
      format: "1",         // human-readable numeric
      output: "json",
      compress: "0",
      latmin: String(latMin),
      latmax: String(latMax),
      lonmin: String(lngMin),
      lonmax: String(lngMax),
    });
    return `${ENDPOINT}?${p.toString()}`;
  }

  async function pollOnce() {
    if (closed || inFlight) return;
    /* Rev949: the budget (kept across restarts) decides whether a request may go now. */
    const holdMs = opts.budget ? opts.budget.waitMs(Date.now()) : 0;
    if (holdMs > 0) { _scheduleAt(holdMs); return; }
    inFlight = true;
    const t0 = Date.now();
    lastPollMs = t0;
    pollCount++;
    opts.budget?.record(t0);
    try {
      const url = bboxUrl();
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 20_000);
      const res = await fetch(url, {
        method: "GET",
        headers: { "Accept": "application/json", "User-Agent": "signalk-mareas-ihm/aishub" },
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (!res.ok) {
        lastError = `HTTP ${res.status}`;
        lastErrorMs = Date.now();
        connected = false;
        error(`poll failed: ${lastError}`);
        /* Rev875: entrar en rate-limit backoff para 429 y también para
           5xx sostenidos. 4xx que no sea 429 son bugs de config
           (401/403 = credenciales inválidas) — mismo tratamiento
           conservador para no martillar el server. */
        if (res.status === 429 || res.status === 403 || res.status >= 500) {
          backoff.onRateLimit();
          debug(`entering rate-limit backoff (HTTP ${res.status})`);
        } else {
          backoff.onTransientError();
        }
        return;
      }
      const raw = await res.text();
      lastPollDurationMs = Date.now() - t0;
      if (!raw || raw.trim().length === 0) {
        /* Rate-limit hit → aishub devuelve vacío. Log una vez cada 5 polls. */
        lastError = "empty response (rate-limit or no records)";
        lastErrorMs = Date.now();
        connected = false;
        if (pollCount % 5 === 1) debug(`empty response (rate-limit or no data in bbox)`);
        return;
      }
      let parsed: any;
      try { parsed = JSON.parse(raw); }
      catch (e: any) {
        lastError = `JSON parse failed: ${e?.message ?? e}`;
        lastErrorMs = Date.now();
        connected = false;
        error(lastError);
        return;
      }
      if (!Array.isArray(parsed) || parsed.length < 1) {
        lastError = "unexpected payload shape";
        lastErrorMs = Date.now();
        connected = false;
        error(`${lastError}: ${raw.slice(0, 120)}`);
        return;
      }
      const header = parsed[0] ?? {};
      if (header.ERROR === true || header.ERROR === "true") {
        lastError = `server error: ${header.ERROR_MESSAGE || "unknown"}`;
        lastErrorMs = Date.now();
        connected = false;
        error(lastError);
        /* Rev949: "Too frequent requests!", "Blocked account!" and
           "Expired account!" come in a normal 200 answer. Before, the
           client asked again a minute later; now it backs off like a 429. */
        if (/too frequent|blocked|expired|invalid username/i.test(String(header.ERROR_MESSAGE || ""))) {
          backoff.onRateLimit();
          debug(`entering rate-limit backoff (${header.ERROR_MESSAGE})`);
        } else {
          backoff.onTransientError();
        }
        return;
      }
      const vessels: any[] = Array.isArray(parsed[1]) ? parsed[1] : [];
      connected = true;
      lastError = null;
      lastMsgMs = Date.now();
      /* Rev875: poll exitoso → reset backoff a regime normal. */
      const wasInRl = backoff.getSnapshot(Date.now()).rateLimitBackoffActive;
      backoff.onSuccess();
      opts.budget?.clearBlock();
      if (wasInRl) debug(`rate-limit backoff released after successful poll`);
      if (pollCount === 1) debug(`first poll OK — ${vessels.length} targets (RECORDS=${header.RECORDS})`);
      if (pollCount % 10 === 0) debug(`stats: poll #${pollCount} ${vessels.length} targets in ${lastPollDurationMs} ms (${msgAccepted} accepted total)`);
      for (const v of vessels) {
        try {
          const mmsi = String(v?.MMSI ?? "").trim();
          if (!mmsi) continue;
          msgReceived++;
          const upd: AishubTargetUpdate = { mmsi, tsMs: Date.now() };
          const lat = typeof v.LATITUDE === "number" ? v.LATITUDE : null;
          const lng = typeof v.LONGITUDE === "number" ? v.LONGITUDE : null;
          if (lat != null && lng != null) { upd.lat = lat; upd.lng = lng; }
          if (typeof v.COG === "number" && v.COG >= 0 && v.COG < 360) upd.cog = v.COG * Math.PI / 180;
          if (typeof v.SOG === "number" && v.SOG >= 0) upd.sog = v.SOG * 0.514444; // knots → m/s
          if (typeof v.HEADING === "number" && v.HEADING >= 0 && v.HEADING < 360) upd.heading = v.HEADING * Math.PI / 180;
          if (v.NAME) upd.name = String(v.NAME).trim();
          if (v.CALLSIGN) upd.callsign = String(v.CALLSIGN).trim();
          if (v.IMO && String(v.IMO) !== "0") upd.imo = String(v.IMO);
          if (typeof v.TYPE === "number") upd.shipType = v.TYPE;
          const toBow = Number(v.A) || 0;
          const toStern = Number(v.B) || 0;
          const toPort = Number(v.C) || 0;
          const toStbd = Number(v.D) || 0;
          const len = toBow + toStern;
          const beam = toPort + toStbd;
          if (len > 0) upd.length = len;
          if (beam > 0) upd.beam = beam;
          opts.onUpdate(upd);
          msgAccepted++;
        } catch (e: any) {
          error(`parse vessel failed: ${e?.message ?? e}`);
        }
      }
    } catch (e: any) {
      lastError = String(e?.message ?? e);
      lastErrorMs = Date.now();
      connected = false;
      error(`poll exception: ${lastError}`);
      backoff.onTransientError();
    } finally {
      inFlight = false;
      /* Rev875: re-armar próximo poll usando BackoffScheduler. */
      _scheduleNext();
    }
  }

  /* Rev875: scheduler adaptativo delegado a BackoffScheduler. */
  function _scheduleNext(): void {
    if (closed) return;
    if (pollTimer) clearTimeout(pollTimer);
    const now = Date.now();
    let waitMs = backoff.nextDelay(now);
    if (opts.budget) {
      /* Rev949: a server-imposed pause is written down, so a restart keeps it. */
      if (backoff.getSnapshot(now).rateLimitBackoffActive) opts.budget.block(now + waitMs);
      waitMs = Math.max(waitMs, opts.budget.waitMs(now));
    }
    _scheduleAt(waitMs);
  }

  function _scheduleAt(waitMs: number): void {
    if (closed) return;
    if (pollTimer) clearTimeout(pollTimer);
    nextPollAtMs = Date.now() + waitMs;
    pollTimer = setTimeout(() => { if (!closed) pollOnce(); }, waitMs);
  }

  function start() {
    if (pollTimer) return;
    /* Primer poll con 5 s de retraso para no chocar con arranque de SK.
       Rev949: and never before the budget allows (last request, caps,
       server block), so a Signal K restart does not ask again at once. */
    const first = Math.max(5_000, opts.budget ? opts.budget.waitMs(Date.now()) : 0);
    pollTimer = setTimeout(() => { if (!closed) pollOnce(); }, first);
    nextPollAtMs = Date.now() + first;
    debug(`aishub client started (poll every ${intervalMs} ms nominal, bbox=${JSON.stringify(currentBB)})`);
  }

  start();

  return {
    updateBoundingBox(bb) {
      currentBB = bb;
      /* Rev754: al cambiar bbox no forzamos poll inmediato (respetamos
         el 1/min). El próximo tick usa el bbox nuevo. */
    },
    close() {
      closed = true;
      if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
    },
    getStats() {
      const snap = backoff.getSnapshot(Date.now());
      return {
        received: msgReceived,
        accepted: msgAccepted,
        lastMsgMs,
        lastPollMs,
        lastPollDurationMs,
        pollCount,
        connected,
        boundingBox: currentBB,
        lastError,
        lastErrorMs,
        intervalMs,
        rateLimitBackoffActive: snap.rateLimitBackoffActive,
        nextPollInMs: Math.max(0, nextPollAtMs - Date.now()),
        budget: opts.budget ? opts.budget.snapshot(Date.now()) : null,
      };
    },
  };
}

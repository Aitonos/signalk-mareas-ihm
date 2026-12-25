/**
 * Rev949: request budget of the online AIS services, and the aiscatcher.org client.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BudgetStore, RequestBudget, retryAfterMs } from '../dist/util/requestBudget.js';
import { aiscatcherBbox, aiscatcherRowToUpdate, startAiscatcher } from '../dist/sources/aiscatcher.js';

const MIN = 60_000, HOUR = 60 * MIN;
const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'aisbudget-')), 'b.json');

test('interval: the next request waits for the minimum interval', () => {
  const b = new RequestBudget('x', { minIntervalMs: 2 * MIN, maxPerHour: 60, maxPerDay: 600 }, new BudgetStore(null));
  const t = 1_000_000_000_000;
  assert.equal(b.waitMs(t), 0);
  b.record(t);
  assert.equal(b.waitMs(t + MIN), MIN);
  assert.equal(b.snapshot(t + MIN).reason, 'interval');
  assert.equal(b.waitMs(t + 2 * MIN), 0);
});

test('hourly cap: the oldest request in the hour has to age out', () => {
  const b = new RequestBudget('x', { minIntervalMs: 1_000, maxPerHour: 3, maxPerDay: 600 }, new BudgetStore(null));
  const t = 1_000_000_000_000;
  b.record(t); b.record(t + 10 * MIN); b.record(t + 20 * MIN);
  assert.equal(b.waitMs(t + 30 * MIN), 30 * MIN);
  assert.equal(b.snapshot(t + 30 * MIN).reason, 'hour');
  assert.equal(b.waitMs(t + HOUR), 0);
});

test('daily cap', () => {
  const b = new RequestBudget('x', { minIntervalMs: 1_000, maxPerHour: 100, maxPerDay: 2 }, new BudgetStore(null));
  const t = 1_000_000_000_000;
  b.record(t); b.record(t + HOUR);
  assert.equal(b.snapshot(t + 2 * HOUR).reason, 'day');
  assert.equal(b.waitMs(t + 2 * HOUR), 22 * HOUR);
});

test('follow-up pages skip the interval but not the caps', () => {
  const b = new RequestBudget('x', { minIntervalMs: 5 * MIN, maxPerHour: 2, maxPerDay: 600 }, new BudgetStore(null));
  const t = 1_000_000_000_000;
  b.record(t);
  assert.equal(b.waitMs(t + 3_000, true), 0);
  b.record(t + 3_000);
  assert.ok(b.waitMs(t + 6_000, true) > 0);
});

test('a restart keeps the last request and a server block', () => {
  const file = tmpFile();
  const s1 = new BudgetStore(file);
  const b1 = new RequestBudget('aisfriends', { minIntervalMs: 2 * MIN, maxPerHour: 30, maxPerDay: 600 }, s1);
  const t = Date.now();
  b1.record(t);
  b1.block(t + 20 * MIN);
  s1.flush();
  // "Signal K restarts": a new store reads the same file.
  const b2 = new RequestBudget('aisfriends', { minIntervalMs: 2 * MIN, maxPerHour: 30, maxPerDay: 600 }, new BudgetStore(file));
  const snap = b2.snapshot(t + 10_000);
  assert.equal(snap.reason, 'blocked');
  assert.equal(snap.usedLastHour, 1);
  assert.ok(snap.nextAllowedInMs > 19 * MIN);
  b2.clearBlock();
  assert.equal(b2.snapshot(t + 10_000).reason, 'interval');
});

test('a block never lasts more than a day, and one set with a wrong clock is dropped', () => {
  const file = tmpFile();
  const t = 1_000_000_000_000;
  const b = new RequestBudget('x', { minIntervalMs: 1_000, maxPerHour: 60, maxPerDay: 600 }, new BudgetStore(file));
  b.block(t + 365 * 24 * HOUR, t);
  assert.equal(b.waitMs(t), 24 * HOUR);
  // Written while the clock said 2080: after a restart with the right time it is ignored.
  const s = new BudgetStore(file);
  s.get('y').blockedUntilMs = Date.UTC(2080, 0, 1);
  s.flush();
  const again = new RequestBudget('y', { minIntervalMs: 1_000, maxPerHour: 60, maxPerDay: 600 }, new BudgetStore(file));
  assert.equal(again.waitMs(t), 0);
  assert.equal(again.snapshot(t).blockedUntilMs, 0);
});

test('limits are cleaned: never under one second, one per hour, one per day', () => {
  const l = RequestBudget.clean({ minIntervalMs: -5, maxPerHour: 0, maxPerDay: NaN });
  assert.deepEqual(l, { minIntervalMs: 1_000, maxPerHour: 1, maxPerDay: 1 });
});

test('Retry-After in seconds and as a date', () => {
  assert.equal(retryAfterMs('120'), 120_000);
  const now = Date.parse('2026-12-24T18:00:00Z');
  assert.equal(retryAfterMs('Thu, 24 Dec 2026 18:05:00 GMT', now), 5 * MIN);
  assert.equal(retryAfterMs(null), null);
});

test('aiscatcher bbox: west,south,east,north, clipped to 4 degrees a side', () => {
  assert.equal(aiscatcherBbox([[41.276, -9.7347], [43.276, -7.7347]]), '-9.7347,41.276,-7.7347,43.276');
  assert.equal(aiscatcherBbox([[40, -12], [46, -4]]), '-10,41,-6,45');
});

test('aiscatcher row → update: units, timestamps, non-ships left out', () => {
  const u = aiscatcherRowToUpdate({ mmsi: 224123456, name: 'GANDUL', class: 'class_b', lat: 42.29, lon: -8.71,
    speed_kn: 10, course_deg: 90, heading_deg: 180, ship_type: 37, length_m: 12, beam_m: 4,
    last_seen: '2026-12-24T18:00:00Z', age_s: 3 });
  assert.equal(u.mmsi, '224123456');
  assert.equal(u.tsMs, Date.parse('2026-12-24T18:00:00Z'));
  assert.ok(Math.abs(u.sog - 5.14444) < 1e-6);
  assert.ok(Math.abs(u.cog - Math.PI / 2) < 1e-9);
  assert.ok(Math.abs(u.heading - Math.PI) < 1e-9);
  assert.equal(u.lng, -8.71);
  assert.equal(u.shipType, 37);
  assert.equal(aiscatcherRowToUpdate({ mmsi: 2241234, class: 'base_station', lat: 42, lon: -8 }), null);
  assert.equal(aiscatcherRowToUpdate({ mmsi: 992241234, class: 'aton', lat: 42, lon: -8 }), null);
});

/** Fake server: a 2-page listing, then poll answers; one 429. */
function fakeServer(script) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, auth: init.headers.Authorization });
    const step = script[Math.min(calls.length - 1, script.length - 1)];
    const headers = new Map(Object.entries(step.headers || {}));
    return {
      ok: step.status === 200, status: step.status,
      headers: { get: (k) => headers.get(k.toLowerCase()) ?? null },
      json: async () => step.body,
    };
  };
  return { calls, fetchImpl };
}

const BASE = 'https://api.aiscatcher.org/v1';
const row = (mmsi) => ({ mmsi, class: 'cargo', lat: 42, lon: -8.5, last_seen: '2026-12-24T18:00:00Z', age_s: 5 });

test('aiscatcher client: follows the pages, then asks only for changes; a 429 is kept as a block', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-24T18:00:00Z') });
  const { calls, fetchImpl } = fakeServer([
    { status: 200, headers: { 'x-ratelimit-remaining': '29' }, body: { data: [row(1), row(2)], meta: { next: `${BASE}/vessels?cursor=a&limit=100`, poll: `${BASE}/vessels?cursor=p1&limit=100` } } },
    { status: 200, body: { data: [row(3), { mmsi: 4, class: 'aton', lat: 42, lon: -8 }], meta: { next: null, poll: `${BASE}/vessels?cursor=p1&limit=100` } } },
    { status: 200, body: { data: [row(1)], meta: { next: null, poll: `${BASE}/vessels?cursor=p2&limit=100`, full: false } } },
    { status: 429, headers: { 'retry-after': '1800' }, body: { detail: 'hourly quota used' } },
  ]);
  const store = new BudgetStore(null);
  const budget = new RequestBudget('aiscatcher', { minIntervalMs: 5 * MIN, maxPerHour: 25, maxPerDay: 250 }, store);
  const got = [];
  const h = startAiscatcher({ apiKey: 'KEY', boundingBox: [[41, -9.7], [43, -7.7]], pollIntervalMs: 5 * MIN, budget,
    fetchImpl, onUpdate: (u) => got.push(u.mmsi), onDebug: () => {}, onError: () => {} });
  const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
  t.mock.timers.tick(8_000); await flush();                 // first page
  assert.match(calls[0].url, /\/vessels\?bbox=-9\.7,41,-7\.7,43&limit=100$/);
  assert.equal(calls[0].auth, 'Bearer KEY');
  t.mock.timers.tick(3_000); await flush();                 // second page, interval not needed
  assert.equal(calls[1].url, `${BASE}/vessels?cursor=a&limit=100`);
  assert.deepEqual(got, ['1', '2', '3']);                   // the AtoN is left out
  t.mock.timers.tick(4 * MIN); await flush();
  assert.equal(calls.length, 2);                            // the interval holds
  t.mock.timers.tick(2 * MIN); await flush();
  assert.equal(calls[2].url, `${BASE}/vessels?cursor=p1&limit=100`);   // changes only
  t.mock.timers.tick(6 * MIN); await flush();
  assert.equal(calls[3].url, `${BASE}/vessels?cursor=p2&limit=100`);
  const st = h.getStats();
  assert.equal(st.lastHttpStatus, 429);
  assert.equal(st.budget.reason, 'blocked');
  assert.ok(st.budget.nextAllowedInMs >= 29 * MIN);
  assert.equal(st.remainingThisHour, 29);
  h.close();
});

import { startAishub } from '../dist/sources/aishub.js';
import { startAisfriends } from '../dist/sources/aisfriends.js';

test('aisfriends after a restart: no request until the interval since the last one is over', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-24T18:00:00Z') });
  const store = new BudgetStore(null);
  const mk = () => new RequestBudget('aisfriends', { minIntervalMs: 2 * MIN, maxPerHour: 30, maxPerDay: 600 }, store);
  mk().record(Date.now() - 30_000);                       // the previous run asked 30 s ago
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => { calls.push(url); return { ok: true, status: 200, text: async () => '[]', headers: { get: () => null } }; };
  try {
    const h = startAisfriends({ token: 'T', boundingBox: [[41, -9], [43, -7]], pollIntervalMs: 2 * MIN, budget: mk(),
      onUpdate: () => {}, onDebug: () => {}, onError: () => {} });
    t.mock.timers.tick(6_000); await Promise.resolve();
    assert.equal(calls.length, 0);                        // before Rev949 it asked here
    t.mock.timers.tick(90_000); for (let i = 0; i < 5; i++) await Promise.resolve();
    assert.equal(calls.length, 1);
    h.close();
  } finally { globalThis.fetch = realFetch; }
});

test('aishub "Too frequent requests!" backs off and the block is written down', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-24T18:00:00Z') });
  const store = new BudgetStore(null);
  const budget = new RequestBudget('aishub', { minIntervalMs: 2 * MIN, maxPerHour: 30, maxPerDay: 600 }, store);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, headers: { get: () => null },
    text: async () => JSON.stringify([{ ERROR: true, FORMAT: 'HUMAN', ERROR_MESSAGE: 'Too frequent requests!' }]) });
  try {
    const h = startAishub({ apiKey: 'K', boundingBox: [[41, -9], [43, -7]], pollIntervalMs: 2 * MIN, budget,
      onUpdate: () => {}, onDebug: () => {}, onError: () => {} });
    t.mock.timers.tick(5_000); for (let i = 0; i < 8; i++) await Promise.resolve();
    const st = h.getStats();
    assert.equal(st.rateLimitBackoffActive, true);
    assert.equal(st.budget.reason, 'blocked');
    assert.ok(st.budget.nextAllowedInMs >= 4 * MIN);      // 5 min ±20 %
    h.close();
  } finally { globalThis.fetch = realFetch; }
});

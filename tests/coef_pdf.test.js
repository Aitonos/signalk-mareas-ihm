// Rev968: the IHM coefficient table is placed by position on the page, and
// refused unless every day of the year is there and plausible.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve, dirname } from 'node:path';
import { readFileSync } from 'node:fs';
import { pathToFileURL, fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { coefDaysFromItems } = await import(pathToFileURL(resolve(root, 'dist/coef-pdf.js')).href);
const table = (y) => JSON.parse(readFileSync(resolve(root, `dist/data/coefficients_${y}.json`), 'utf8')).days;

// The page as the IHM lays it out, its text stored month by month.
function page(days) {
  const items = [];
  const yOf = (month, day) => (month > 6 ? 400 : 800) - day * 12;
  for (const half of [1, 7]) for (let d = 1; d <= 31; d++) items.push({ text: String(d), x: 100, y: yOf(half, d) });
  for (const key of Object.keys(days).sort()) {
    const [, m, d] = key.split('-').map(Number);
    const x = 150 + ((m - 1) % 6) * 120;
    items.push({ text: days[key].c0.toFixed(2), x, y: yOf(m, d) + 0.5 });
    items.push({ text: days[key].c12.toFixed(2), x: x + 60, y: yOf(m, d) + 0.5 });
  }
  return items;
}

test('the tables shipped with the plugin survive a round trip through the page layout', () => {
  for (const y of [2026, 2027]) assert.deepEqual(coefDaysFromItems(page(table(y)), y), table(y));
});

test('2027 matches the official PDF where checked by eye', () => {
  const t = table(2027);
  assert.equal(Object.keys(t).length, 365);
  assert.deepEqual(t['2027-01-02'], { c0: 0.46, c12: 0.48 });
  assert.deepEqual(t['2027-02-28'], { c0: 0.29, c12: 0.27 });
  assert.deepEqual(t['2027-09-01'], { c0: 1.12, c12: 1.1 });
  assert.deepEqual(t['2027-12-31'], { c0: 0.68, c12: 0.66 });
});

test('a missing number, a misplaced one or a leap year without its 29th is refused', () => {
  const items = page(table(2027));
  assert.equal(coefDaysFromItems(items.slice(0, -1), 2027), null);
  const moved = items.map((i) => ({ ...i }));
  const values = moved.filter((i) => i.x >= 150);
  [values[0].text, values[40].text] = [values[40].text, values[0].text];
  assert.equal(coefDaysFromItems(moved, 2027), null);
  assert.equal(coefDaysFromItems(items, 2028), null);
  assert.equal(coefDaysFromItems([], 2027), null);
});

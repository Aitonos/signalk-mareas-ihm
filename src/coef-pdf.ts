// The IHM's yearly tide coefficient table, read from its PDF.
//
// One page, two tables (January-June, July-December): a row per day, two
// columns per month (0 h and 12 h UTC). The text inside the PDF is stored
// month by month and not in reading order, so each number is placed by its
// position on the page: the day by its row, the month and hour by its column.

import { createRequire } from "module";

const esmRequire = createRequire(import.meta.url);

export type CoefDays = Record<string, { c0: number; c12: number }>;

/** A piece of text and where it is on the page (y grows upwards). */
export interface PdfItem { text: string; x: number; y: number }

const ROW_TOLERANCE = 2;      // points: numbers of one row share their height
const COLUMN_GAP = 15;        // points: columns are further apart than this
const MAX_STEP = 0.2;         // the coefficient never moves more in 12 hours

/** The table, or null unless every day of the year is there and plausible. */
export function coefDaysFromItems(items: PdfItem[], year: number): CoefDays | null {
  const values = items
    .filter((i) => /^[01]\.\d\d$/.test(i.text.trim()))
    .map((i) => ({ v: Number(i.text), x: i.x, y: i.y }));
  if (!values.length) return null;

  const columns: number[] = [];
  for (const x of values.map((v) => v.x).sort((a, b) => a - b)) {
    if (!columns.length || x - columns[columns.length - 1] > COLUMN_GAP) columns.push(x);
  }
  if (columns.length !== 12) return null;

  // The day numbers, left of every value: 1-31 of the upper table, then the lower.
  const days = items
    .filter((i) => /^\d{1,2}$/.test(i.text.trim()) && i.x < columns[0] - COLUMN_GAP)
    .map((i) => ({ day: Number(i.text), y: i.y }))
    .sort((a, b) => b.y - a.y);
  if (days.length !== 62 || days.some((d, i) => d.day !== (i % 31) + 1)) return null;

  const out: CoefDays = {};
  for (const { v, x, y } of values) {
    const row = days.findIndex((d) => Math.abs(d.y - y) <= ROW_TOLERANCE);
    let col = 0;
    while (col < 11 && x >= columns[col + 1] - 1) col++;
    if (row < 0) return null;
    const month = (row >= 31 ? 6 : 0) + (col >> 1) + 1;
    const key = `${year}-${String(month).padStart(2, "0")}-${String(days[row].day).padStart(2, "0")}`;
    const entry = (out[key] ??= { c0: NaN, c12: NaN });
    entry[col % 2 ? "c12" : "c0"] = v;
  }

  // Every day of this year, no other, and no jump that a misplaced number would make.
  let previous: number | null = null;
  let count = 0;
  for (let t = Date.UTC(year, 0, 1); new Date(t).getUTCFullYear() === year; t += 86_400_000) {
    const entry = out[new Date(t).toISOString().slice(0, 10)];
    if (!entry) return null;
    for (const v of [entry.c0, entry.c12]) {
      if (!(v >= 0.15 && v <= 1.25)) return null;
      if (previous !== null && Math.abs(v - previous) > MAX_STEP) return null;
      previous = v;
    }
    count++;
  }
  return Object.keys(out).length === count ? out : null;
}

export async function coefDaysFromPdf(pdf: Buffer, year: number): Promise<CoefDays | null> {
  // The package's index.js runs a self-test when it thinks it's the main module.
  const pdfParse = esmRequire("pdf-parse/lib/pdf-parse.js");
  const items: PdfItem[] = [];
  let all = "";
  await pdfParse(pdf, {
    pagerender: async (page: any) => {
      const content = await page.getTextContent();
      for (const i of content.items) {
        items.push({ text: i.str, x: i.transform[4], y: i.transform[5] });
        all += `${i.str} `;
      }
      return "";
    },
  });
  // The title names the year: a wrong file must not pass for this one.
  if (!all.replace(/\s+/g, "").includes(String(year))) return null;
  return coefDaysFromItems(items, year);
}

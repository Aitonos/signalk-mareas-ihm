// Rev966 (#50, #51): MBTiles files are found in sub-folders too, get IDs that
// do not clash, and open with node:sqlite when better-sqlite3 has no binary.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve, dirname, join } from 'node:path';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const mbtilesJs = resolve(__dirname, '..', 'dist/mbtiles.js');
const require = createRequire(import.meta.url);

async function load() {
  assert.ok(existsSync(mbtilesJs), 'dist/mbtiles.js missing — run `npm run build` first');
  return import(pathToFileURL(mbtilesJs).href);
}

let nodeSqlite = null;
try { nodeSqlite = require('node:sqlite'); } catch { /* Node < 22.13 */ }

// A minimal MBTiles file with one tile.
function makeMBTiles(file, tile = Buffer.from([1, 2, 3, 4])) {
  const db = new nodeSqlite.DatabaseSync(file);
  db.exec('CREATE TABLE metadata (name TEXT, value TEXT)');
  db.exec('CREATE TABLE tiles (zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER, tile_data BLOB)');
  db.prepare('INSERT INTO metadata VALUES (?, ?)').run('name', 'Test');
  db.prepare('INSERT INTO tiles VALUES (?, ?, ?, ?)').run(3, 1, 2, tile);
  db.close();
}

function tree() {
  const dir = mkdtempSync(join(tmpdir(), 'mbtiles-test-'));
  mkdirSync(join(dir, 'Atlantic', 'North'), { recursive: true });
  mkdirSync(join(dir, 'Pacific'));
  for (const f of ['root.mbtiles', 'UPPER.MBTILES', 'notes.txt', 'Atlantic/North/chart.mbtiles', 'Pacific/chart.mbtiles']) {
    writeFileSync(join(dir, f), '');
  }
  return dir;
}

test('findMBTiles: top-level files first, then each sub-folder, any case of the extension', async () => {
  const { findMBTiles } = await load();
  const dir = tree();
  try {
    const found = findMBTiles(dir).map((f) => f.relPath);
    assert.deepEqual(found, [
      'UPPER.MBTILES',
      'root.mbtiles',
      'Atlantic/North/chart.mbtiles',
      'Pacific/chart.mbtiles',
    ]);
    assert.equal(findMBTiles(dir)[2].fullPath, join(dir, 'Atlantic', 'North', 'chart.mbtiles'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('findMBTiles: a linked folder is not followed, and a missing folder gives nothing', async () => {
  const { findMBTiles } = await load();
  const dir = tree();
  try {
    try { symlinkSync(dir, join(dir, 'Pacific', 'loop'), 'dir'); } catch { return; } // Windows without rights
    assert.equal(findMBTiles(dir).length, 4);
    const logs = [];
    assert.deepEqual(findMBTiles(join(dir, 'missing'), (m) => logs.push(m)), []);
    assert.equal(logs.length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('findMBTiles: hidden folders, node_modules and very deep folders are left out', async () => {
  const { findMBTiles } = await load();
  const dir = mkdtempSync(join(tmpdir(), 'mbtiles-test-'));
  try {
    const level = (n) => Array.from({ length: n }, (_, i) => `d${i + 1}`).join('/');
    for (const d of ['.cache', 'node_modules/x', level(9)]) mkdirSync(join(dir, d), { recursive: true });
    for (const f of ['.cache/a.mbtiles', 'node_modules/x/b.mbtiles', `${level(8)}/ok.mbtiles`, `${level(9)}/deep.mbtiles`]) {
      writeFileSync(join(dir, f), '');
    }
    assert.deepEqual(findMBTiles(dir).map((f) => f.relPath), [`${level(8)}/ok.mbtiles`]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('tilesetId: a top-level file keeps its old ID; same names in sub-folders do not clash', async () => {
  const { tilesetId } = await load();
  const taken = new Set();
  assert.equal(tilesetId('Ría de Vigo.mbtiles', taken), 'R_a_de_Vigo');
  assert.equal(tilesetId('Atlantic_North_chart.mbtiles', taken), 'Atlantic_North_chart');
  assert.equal(tilesetId('Atlantic/North/chart.mbtiles', taken), 'Atlantic_North_chart-2');
  assert.equal(tilesetId('Pacific/chart.mbtiles', taken), 'Pacific_chart');
});

test('openReadonly with node:sqlite reads metadata and gives the tile as a Buffer', { skip: !nodeSqlite }, async () => {
  const { openReadonly, asBuffer, __resetEngine } = await load();
  const dir = mkdtempSync(join(tmpdir(), 'mbtiles-test-'));
  try {
    const file = join(dir, 'a.mbtiles');
    makeMBTiles(file);
    __resetEngine(true);
    const db = openReadonly(file);
    assert.equal(db.prepare('SELECT value FROM metadata WHERE name=?').get('name').value, 'Test');
    const row = db.prepare('SELECT tile_data FROM tiles WHERE zoom_level=? AND tile_column=? AND tile_row=?').get(3, 1, 2);
    const buf = asBuffer(row.tile_data);
    assert.ok(Buffer.isBuffer(buf));
    assert.deepEqual([...buf], [1, 2, 3, 4]);
    db.close();
    assert.throws(() => openReadonly(join(dir, 'missing.mbtiles')));
    assert.equal(existsSync(join(dir, 'missing.mbtiles')), false, 'opening must not create the file');
  } finally {
    __resetEngine();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('openReadonly with better-sqlite3 reads the same file', { skip: !nodeSqlite }, async () => {
  const { openReadonly, sqliteEngine, asBuffer, __resetEngine } = await load();
  __resetEngine();
  if (sqliteEngine() !== 'better-sqlite3') return; // no native binary here: node:sqlite covers it
  const dir = mkdtempSync(join(tmpdir(), 'mbtiles-test-'));
  try {
    const file = join(dir, 'a.mbtiles');
    makeMBTiles(file);
    const db = openReadonly(file);
    const row = db.prepare('SELECT tile_data FROM tiles').get();
    assert.deepEqual([...asBuffer(row.tile_data)], [1, 2, 3, 4]);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

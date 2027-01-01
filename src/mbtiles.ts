// MBTiles files: finding them under the chart folder and opening them read-only.
//
// #51: the chart folder may hold sub-folders (a library sorted by region), so
// the search goes down into them. Symlinked folders are not followed, so a
// link back up the tree cannot loop.
//
// #50: better-sqlite3 is a native module. When npm finds no prebuilt binary
// for the running Node and cannot build one, `require` still works but every
// open fails ("Could not locate the bindings file"). The node:sqlite module
// built into Node 22.13+ reads the same files, so it takes over then.

import fs from "fs";
import path from "path";
import { createRequire } from "module";

const esmRequire = createRequire(import.meta.url);

export interface MBTilesFile {
  /** Absolute path of the file. */
  fullPath: string;
  /** Path under the chart folder, with "/" separators, e.g. "Atlantic/North/a.mbtiles". */
  relPath: string;
}

export interface ReadonlyStatement {
  all(...params: unknown[]): any[];
  get(...params: unknown[]): any;
}

export interface ReadonlyDb {
  prepare(sql: string): ReadonlyStatement;
  close(): void;
}

export type SqliteEngine = "better-sqlite3" | "node:sqlite";

type Log = (msg: string) => void;

const MBTILES_EXT = /\.mbtiles$/i;

// The search blocks the server while it runs. A chart folder set too wide
// (a home folder) took 4 s on a Pi, nearly all in hidden folders and
// node_modules, which also hold other programs' tile caches.
const MAX_DEPTH = 8;
const skippedDir = (name: string): boolean => name.startsWith(".") || name === "node_modules";

/** Every .mbtiles file under `dir`, those at the top first, each level sorted by name. */
export function findMBTiles(dir: string, log: Log = () => undefined): MBTilesFile[] {
  const found: MBTilesFile[] = [];
  const walk = (abs: string, rel: string, depth: number): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch (e: any) {
      log(`[IHM] MBTiles: cannot read ${abs}: ${e?.message}`);
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const subdirs: fs.Dirent[] = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        // A linked file is fine; a linked folder is not followed.
        if (!MBTILES_EXT.test(entry.name)) continue;
        try {
          if (!fs.statSync(path.join(abs, entry.name)).isFile()) continue;
        } catch {
          continue;
        }
      } else if (entry.isDirectory()) {
        if (depth < MAX_DEPTH && !skippedDir(entry.name)) subdirs.push(entry);
        continue;
      } else if (!entry.isFile() || !MBTILES_EXT.test(entry.name)) {
        continue;
      }
      found.push({
        fullPath: path.join(abs, entry.name),
        relPath: rel ? `${rel}/${entry.name}` : entry.name,
      });
    }
    for (const sub of subdirs) {
      walk(path.join(abs, sub.name), rel ? `${rel}/${sub.name}` : sub.name, depth + 1);
    }
  };
  walk(dir, "", 0);
  return found;
}

/**
 * The tileset ID for a file. A file at the top keeps the ID it always had
 * (its name without the extension), so saved chart choices still match.
 * A file in a sub-folder gets its path, and a clash gets "-2", "-3"...
 */
export function tilesetId(relPath: string, taken: Set<string>): string {
  const base = relPath.replace(MBTILES_EXT, "").replace(/[^a-zA-Z0-9_-]/g, "_");
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  taken.add(id);
  return id;
}

type Engine = { name: SqliteEngine; open: (file: string) => ReadonlyDb };
let engine: Engine | null | undefined;

function nodeSqliteEngine(): Engine {
  const { DatabaseSync } = esmRequire("node:sqlite");
  return {
    name: "node:sqlite",
    open: (file) => {
      // It would create a missing file; better-sqlite3 refuses one (fileMustExist).
      if (!fs.existsSync(file)) throw new Error(`no such file: ${file}`);
      return new DatabaseSync(file, { readOnly: true });
    },
  };
}

function loadEngine(log: Log): Engine | null {
  try {
    const BetterSqlite3 = esmRequire("better-sqlite3");
    // Opening is what fails without the native binding, not the require.
    new BetterSqlite3(":memory:").close();
    return {
      name: "better-sqlite3",
      open: (file) => new BetterSqlite3(file, { readonly: true, fileMustExist: true }),
    };
  } catch (e: any) {
    log(`[IHM] better-sqlite3 unavailable (${e?.message}), trying node:sqlite`);
  }
  try {
    return nodeSqliteEngine();
  } catch (e: any) {
    log(`[IHM] node:sqlite unavailable (${e?.message}): MBTiles disabled`);
    return null;
  }
}

/** The SQLite module in use, or null when neither works (MBTiles off). */
export function sqliteEngine(log: Log = () => undefined): SqliteEngine | null {
  if (engine === undefined) engine = loadEngine(log);
  return engine?.name ?? null;
}

/** Opens an MBTiles file read-only; throws when it cannot. */
export function openReadonly(file: string, log: Log = () => undefined): ReadonlyDb {
  if (engine === undefined) engine = loadEngine(log);
  if (!engine) throw new Error("no SQLite module available");
  return engine.open(file);
}

/** node:sqlite gives blobs as Uint8Array; Express only sends a Buffer as bytes. */
export function asBuffer(blob: unknown): Buffer | null {
  if (Buffer.isBuffer(blob)) return blob;
  if (blob instanceof Uint8Array) return Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength);
  return null;
}

/** Test hook: pick the engine again, or force node:sqlite. */
export function __resetEngine(forceNodeSqlite = false): void {
  engine = forceNodeSqlite ? nodeSqliteEngine() : undefined;
}

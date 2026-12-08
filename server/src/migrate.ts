// migrate.ts: the database upgrade runner (the list of upgrades itself is in migrations.ts). Called once at startup
// by db.ts. Tested in migrate.test.ts.
// Debugging a failed upgrade: the server refuses to start and prints "Database migration N (name) failed and was
// undone". The database stays at the previous version, and db.ts saved a copy (classroom.db.before-vN-<time>.bak)
// before the first change. Check the version with `sqlite3 classroom.db "PRAGMA user_version"`.

import type { DatabaseSync } from "node:sqlite";

/**
 * A single, numbered change to the database structure. Versions start at 1 and must be consecutive.
 * NEVER edit a migration that has shipped: add a new one instead, so every install ends up identical.
 */
export interface Migration {
  version: number;
  name: string;
  up: (db: DatabaseSync) => void;
}

/** Called once, before any change is made, when there is something to apply to a database that already has tables. */
export type BeforeApply = (from: number, to: number) => void;

/**
 * Brings the database up to the newest version. The current version is stored inside the database file itself
 * (SQLite's `user_version`), so it travels with backups. Each migration runs in its own transaction: if it fails,
 * that migration is rolled back completely and the program refuses to start rather than run on a half-changed database.
 *
 * Returns the version the database is at afterwards.
 */
export function migrate(db: DatabaseSync, migrations: Migration[], beforeApply?: BeforeApply): number {
  const sorted = [...migrations].sort((a, b) => a.version - b.version);
  sorted.forEach((m, i) => {
    if (m.version !== i + 1) throw new Error(`migrations must be numbered 1, 2, 3...; found ${m.version} at position ${i + 1}`);
  });
  const latest = sorted.length;

  const current = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  if (current > latest) {
    // A newer program has already upgraded this file. Running older code on it could corrupt data.
    throw new Error(`The database is at version ${current} but this program only knows up to ${latest}. Update the program.`);
  }
  if (current === latest) return current;

  const hasTables = (db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'").get() as { n: number }).n > 0;
  if (hasTables) beforeApply?.(current, latest);

  for (const m of sorted) {
    if (m.version <= current) continue;
    db.exec("BEGIN");
    try {
      m.up(db);
      db.exec(`PRAGMA user_version = ${m.version}`);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw new Error(`Database migration ${m.version} (${m.name}) failed and was undone: ${(err as Error).message}`);
    }
  }
  return latest;
}

// Tests for backup.ts (node:test, run through tsx). Run all: cd server && npm test.
// Run just this file: npx tsx --test src/backup.test.ts   (uses a fresh in-memory database, never classroom.db)
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

process.env.DB_PATH = ":memory:";
delete process.env.DATA_DIR;
delete process.env.BACKUP_DIR;
const backup = await import("./backup.js");
const paths = await import("./paths.js");

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "cm-backup-test-"));

function sourceDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE users (email TEXT PRIMARY KEY);
           CREATE TABLE sessions (token TEXT PRIMARY KEY, email TEXT, expires_at INTEGER);
           INSERT INTO users VALUES ('a@school.test');
           INSERT INTO sessions VALUES ('secret-token', 'a@school.test', 9999999999999);`);
  return db;
}

test("a backup is a checked copy without login sessions", () => {
  const dir = tmpDir();
  const b = backup.runBackup(dir, sourceDb());
  assert.match(b.name, /^classroom-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}\.db$/);
  const copy = new DatabaseSync(path.join(dir, b.name), { readOnly: true });
  assert.equal((copy.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n, 1);
  assert.equal((copy.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }).n, 0);
  copy.close();
  assert.deepEqual(fs.readdirSync(dir), [b.name]); // no leftover .partial file
  assert.equal(backup.listBackups(dir)[0].name, b.name);
});

test("old backups are pruned, but the newest is always kept", () => {
  const dir = tmpDir();
  const day = 24 * 3600_000;
  const now = Date.now();
  const mk = (name: string, ageDays: number) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, "x");
    const t = new Date(now - ageDays * day);
    fs.utimesSync(p, t, t);
  };
  mk("classroom-2026-01-01-00-00-00.db", 30);
  mk("classroom-2026-01-20-00-00-00.db", 20);
  mk("classroom-2026-02-08-00-00-00.db", 1);
  mk("notes.txt", 40); // not ours: never touched
  assert.deepEqual(backup.pruneBackups(14, dir, now).sort(), ["classroom-2026-01-01-00-00-00.db", "classroom-2026-01-20-00-00-00.db"]);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["classroom-2026-02-08-00-00-00.db", "notes.txt"]);

  // Even if every backup is old (the server was off for a month), the newest one stays.
  assert.deepEqual(backup.pruneBackups(1, dir, now + 60 * day), []);
});

test("backup names can't be used to reach other files", () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, "classroom-2026-01-01-00-00-00.db"), "x");
  assert.ok(backup.backupPath("classroom-2026-01-01-00-00-00.db", dir));
  for (const bad of ["../classroom.db", "classroom.db", "..%2fclassroom.db", "classroom-2026-01-01-00-00-00.db/../x", ""])
    assert.equal(backup.backupPath(bad, dir), null, bad);
});

test("everything lives in the data folder unless told otherwise", () => {
  const saved = { ...process.env };
  try {
    delete process.env.DB_PATH;
    process.env.DATA_DIR = path.join(os.tmpdir(), "cm-data");
    assert.equal(paths.dbFile(), path.join(os.tmpdir(), "cm-data", "classroom.db"));
    assert.equal(paths.backupDir(), path.join(os.tmpdir(), "cm-data", "backups"));
    assert.equal(paths.defaultGoogleKeyFile(), path.join(os.tmpdir(), "cm-data", "google-service-account.json"));
    process.env.DB_PATH = "/somewhere/else.db";
    assert.equal(paths.dbFile(), "/somewhere/else.db"); // older installs keep their DB_PATH
  } finally {
    process.env = saved;
  }
});

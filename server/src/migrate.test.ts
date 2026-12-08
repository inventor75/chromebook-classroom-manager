// Tests for migrate.ts (node:test, run through tsx). Run all: cd server && npm test.
// Run just this file: npx tsx --test src/migrate.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { migrate, type Migration } from "./migrate.js";
import { migrations } from "./migrations.js";

const version = (db: DatabaseSync) => (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
const tables = (db: DatabaseSync) =>
  (db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[]).map((r) => r.name);

test("a fresh database gets every table and the latest version", () => {
  const db = new DatabaseSync(":memory:");
  assert.equal(migrate(db, migrations), migrations.length);
  assert.equal(version(db), migrations.length);
  for (const t of ["users", "sessions", "classes", "class_students", "settings", "directory_students"]) {
    assert.ok(tables(db).includes(t), `missing table ${t}`);
  }
});

test("running twice changes nothing", () => {
  const db = new DatabaseSync(":memory:");
  migrate(db, migrations);
  db.prepare("INSERT INTO settings (key, value) VALUES ('k', 'v')").run();
  migrate(db, migrations);
  assert.equal((db.prepare("SELECT value FROM settings WHERE key='k'").get() as { value: string }).value, "v");
});

test("an install from before migrations existed keeps its data and is backed up first", () => {
  const db = new DatabaseSync(":memory:");
  // Simulate the Alpha 1 database: tables exist, user_version is still 0.
  migrations[0].up(db);
  db.prepare("INSERT INTO users (email, role, created_at) VALUES ('a@x.test', 'admin', 1)").run();
  assert.equal(version(db), 0);
  const calls: [number, number][] = [];
  migrate(db, migrations, (from, to) => calls.push([from, to]));
  assert.equal(version(db), migrations.length);
  assert.deepEqual(calls, [[0, migrations.length]]);
  assert.equal((db.prepare("SELECT count(*) AS n FROM users").get() as { n: number }).n, 1);
});

test("a brand-new empty database does not trigger the backup callback", () => {
  let called = false;
  migrate(new DatabaseSync(":memory:"), migrations, () => (called = true));
  assert.equal(called, false);
});

test("a failing migration is undone completely and stops startup", () => {
  const db = new DatabaseSync(":memory:");
  const bad: Migration[] = [
    ...migrations,
    {
      version: migrations.length + 1,
      name: "broken",
      up: (d) => {
        d.exec("CREATE TABLE half_done (x)");
        d.exec("THIS IS NOT SQL");
      },
    },
  ];
  assert.throws(() => migrate(db, bad), /broken.*failed and was undone/);
  assert.equal(version(db), migrations.length, "version must stay at the last good migration");
  assert.ok(!tables(db).includes("half_done"), "partial changes must be rolled back");
});

test("refuses to run on a database made by a newer program", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`PRAGMA user_version = ${migrations.length + 5}`);
  assert.throws(() => migrate(db, migrations), /Update the program/);
});

test("rejects migration lists with gaps or duplicates", () => {
  const noop = () => {};
  assert.throws(() => migrate(new DatabaseSync(":memory:"), [{ version: 2, name: "x", up: noop }]), /numbered 1, 2, 3/);
  assert.throws(
    () => migrate(new DatabaseSync(":memory:"), [{ version: 1, name: "a", up: noop }, { version: 1, name: "b", up: noop }]),
    /numbered 1, 2, 3/,
  );
});

// Tests for extversions.ts (node:test, run through tsx). Run all: cd server && npm test.
// Run just this file: npx tsx --test src/extversions.test.ts   (in-memory database)
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.DB_PATH = ":memory:";
await import("./db.js");
const { compareVersions, latestOf, listExtVersions, recordExtVersion } = await import("./extversions.js");

test("versions compare part by part, unknown is oldest", () => {
  assert.equal(compareVersions("0.17.1", "0.17.0"), 1);
  assert.equal(compareVersions("0.9.0", "0.17.0"), -1);
  assert.equal(compareVersions("1.0", "1.0.0"), 0);
  assert.equal(compareVersions("unknown", "0.1.0"), -1);
  assert.equal(latestOf(["0.16.3", "unknown", "0.17.1", "0.9.0"]), "0.17.1");
  assert.equal(latestOf(["unknown"]), null);
});

test("keeps one row per student, updated on each report", () => {
  assert.equal(recordExtVersion({ email: "not an email", version: "0.1.0" }), false);
  recordExtVersion({ email: "A@School.test", version: "0.16.3", deviceId: "d1", hw: "h1" }, 1000);
  recordExtVersion({ email: "b@school.test", version: "0.17.1", deviceId: "d2" }, 2000);
  recordExtVersion({ email: "a@school.test", version: "0.17.0", deviceId: "d1" }, 3000);
  const { latest, rows } = listExtVersions();
  assert.equal(latest, "0.17.1");
  const a = rows.find((r) => r.email === "a@school.test")!;
  assert.deepEqual([a.version, a.firstSeen, a.lastSeen, a.behind], ["0.17.0", 1000, 3000, true]);
  assert.equal(rows.find((r) => r.email === "b@school.test")!.behind, false);
  assert.equal(rows.length, 2);
});

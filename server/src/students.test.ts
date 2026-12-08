// Tests for students.ts (node:test, run through tsx). Run all: cd server && npm test.
// Run just this file: npx tsx --test src/students.test.ts   (uses a fresh in-memory database, never classroom.db)
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.DB_PATH = ":memory:";
const { db } = await import("./db.js");
const s = await import("./students.js");

beforeEach(() => db.exec("DELETE FROM seen_students; DELETE FROM directory_students"));

const dir = (email: string, name: string, ou: string) =>
  db.prepare("INSERT INTO directory_students (email, name, ou_path, active, synced_at) VALUES (?, ?, ?, 1, 1)").run(email, name, ou);

test("a connecting student is remembered; first_seen stays, last_seen and group update", () => {
  assert.ok(s.recordSeenStudent("Kid@School.test", "Grade 7", 100));
  assert.ok(s.recordSeenStudent("kid@school.test", "Grade 8", 200));
  const r = db.prepare("SELECT * FROM seen_students").all() as any[];
  assert.equal(r.length, 1);
  assert.equal(r[0].first_seen, 100);
  assert.equal(r[0].last_seen, 200);
  assert.equal(r[0].grp, "Grade 8");
});

test("things that are not email addresses are not stored", () => {
  for (const bad of ["", undefined, "nope", "a b@c.d", "x".repeat(250) + "@a.test"]) assert.equal(s.recordSeenStudent(bad, ""), false);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM seen_students").get() as any).n, 0);
});

test("group labels are cleaned and limited", () => {
  assert.equal(s.cleanGroup("  Grade   7\n "), "Grade 7");
  assert.equal(s.cleanGroup("x".repeat(500)).length, 100);
  assert.equal(s.cleanGroup(undefined), "");
});

test("search by text and by group across seen students", () => {
  s.recordSeenStudent("amy@s.test", "Grade 7");
  s.recordSeenStudent("bob@s.test", "Grade 8");
  s.recordSeenStudent("cat@s.test", "");
  assert.deepEqual(s.searchStudents({}).map((r) => r.email), ["amy@s.test", "bob@s.test", "cat@s.test"]);
  assert.deepEqual(s.searchStudents({ group: "Grade 7" }).map((r) => r.email), ["amy@s.test"]);
  assert.deepEqual(s.searchStudents({ q: "BO" }).map((r) => r.email), ["bob@s.test"]);
});

test("search treats % and _ literally", () => {
  s.recordSeenStudent("a_b@s.test", "");
  s.recordSeenStudent("axb@s.test", "");
  assert.deepEqual(s.searchStudents({ q: "a_b" }).map((r) => r.email), ["a_b@s.test"]);
  assert.deepEqual(s.searchStudents({ q: "%" }), []);
});

test("directory and seen students are merged into one row per person", () => {
  dir("amy@s.test", "Amy Adams", "/Students/Grade 7");
  s.recordSeenStudent("amy@s.test", "Seven");
  dir("dan@s.test", "Dan Doe", "/Students/Grade 7");
  const all = s.searchStudents({});
  assert.equal(all.length, 2);
  const amy = all.find((r) => r.email === "amy@s.test")!;
  assert.equal(amy.name, "Amy Adams");
  assert.deepEqual(amy.groups.sort(), ["/Students/Grade 7", "Seven"]);
  assert.ok(amy.lastSeen);
  assert.equal(all.find((r) => r.email === "dan@s.test")!.lastSeen, null);
  // filtering by either kind of group finds her, and still shows both groups
  assert.deepEqual(s.searchStudents({ group: "Seven" }).map((r) => r.email), ["amy@s.test"]);
  assert.deepEqual(s.searchStudents({ group: "Seven" })[0].groups.sort(), ["/Students/Grade 7", "Seven"]);
  assert.deepEqual(s.searchStudents({ group: "/Students/Grade 7" }).map((r) => r.email).sort(), ["amy@s.test", "dan@s.test"]);
});

test("inactive directory students are hidden", () => {
  dir("gone@s.test", "Gone", "/x");
  db.prepare("UPDATE directory_students SET active = 0").run();
  assert.deepEqual(s.searchStudents({}), []);
});

test("listGroups counts labels and OUs separately", () => {
  s.recordSeenStudent("a@s.test", "Grade 7");
  s.recordSeenStudent("b@s.test", "Grade 7");
  s.recordSeenStudent("c@s.test", "");
  dir("d@s.test", "D", "/Students/G9");
  assert.deepEqual(s.listGroups(), [
    { group: "Grade 7", count: 2, kind: "label" },
    { group: "/Students/G9", count: 1, kind: "ou" },
  ]);
});

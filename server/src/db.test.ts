// Tests for db.ts (node:test, run through tsx). Run all: cd server && npm test.
// Run just this file: npx tsx --test src/db.test.ts   (uses a fresh in-memory database, never classroom.db)
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.DB_PATH = ":memory:";
const d = await import("./db.js");

test("normEmail trims and lower-cases", () => {
  assert.equal(d.normEmail("  Student@School.ORG "), "student@school.org");
});

test("parseEmails splits on spaces, commas, semicolons and newlines, drops junk and duplicates", () => {
  const out = d.parseEmails("A@x.test, b@x.test;\nnot-an-email  a@X.test\t c@x.test");
  assert.deepEqual(out.sort(), ["a@x.test", "b@x.test", "c@x.test"]);
});

test("parseEmails accepts arrays and ignores empty input", () => {
  assert.deepEqual(d.parseEmails(["A@x.test", "bad"]), ["a@x.test"]);
  assert.deepEqual(d.parseEmails(undefined), []);
});

function seed() {
  const now = Date.now();
  d.db.exec("DELETE FROM class_students; DELETE FROM classes; DELETE FROM users");
  const u = d.db.prepare("INSERT INTO users (email, role, created_at) VALUES (?, ?, ?)");
  u.run("t1@x.test", "teacher", now);
  u.run("t2@x.test", "teacher", now);
  u.run("boss@x.test", "admin", now);
  const c = d.db.prepare("INSERT INTO classes (name, owner_email, created_at) VALUES (?, ?, ?)");
  const a = Number(c.run("Algebra", "t1@x.test", now).lastInsertRowid);
  const b = Number(c.run("Biology", "t2@x.test", now).lastInsertRowid);
  d.setClassStudents(a, ["s1@x.test", "s2@x.test"]);
  d.setClassStudents(b, ["s2@x.test", "s3@x.test"]);
  return { a, b };
}

test("setClassStudents replaces the roster", () => {
  const { a } = seed();
  d.setClassStudents(a, ["s9@x.test"]);
  assert.deepEqual(d.watchableStudents({ email: "t1@x.test", name: null, role: "teacher" }, a), ["s9@x.test"]);
});

test("a teacher can only watch their own classes; an admin can watch any", () => {
  const { a, b } = seed();
  const t1 = { email: "t1@x.test", name: null, role: "teacher" as const };
  const boss = { email: "boss@x.test", name: null, role: "admin" as const };
  assert.ok(d.watchableStudents(t1, a));
  assert.equal(d.watchableStudents(t1, b), null);
  assert.ok(d.watchableStudents(boss, b));
  assert.equal(d.watchableStudents(boss, 99999), null);
});

test("a teacher sees only students in their own classes; an admin sees all", () => {
  seed();
  const seen = d.visibleStudentEmails({ email: "t1@x.test", name: null, role: "teacher" });
  assert.deepEqual([...(seen as Set<string>)].sort(), ["s1@x.test", "s2@x.test"]);
  assert.equal(d.visibleStudentEmails({ email: "boss@x.test", name: null, role: "admin" }), "all");
});

test("classIdsForStudent lists every class a student is in", () => {
  const { a, b } = seed();
  assert.deepEqual(d.classIdsForStudent("s2@x.test").sort(), [a, b].sort());
  assert.deepEqual(d.classIdsForStudent("nobody@x.test"), []);
});

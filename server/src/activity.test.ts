// Tests for activity.ts (node:test, run through tsx). Run all: cd server && npm test.
// Run just this file: npx tsx --test src/activity.test.ts   (uses a fresh in-memory database, never classroom.db)
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.DB_PATH = ":memory:";
delete process.env.ACTIVITY_KEEP_DAYS;
const { db } = await import("./db.js");
const { logActivity, listActivity, pruneActivity, describeStudents } = await import("./activity.js");

const now = Date.now();
db.prepare("INSERT INTO users (email, role, created_at) VALUES ('boss', 'admin', ?), ('t1', 'teacher', ?), ('t2', 'teacher', ?)").run(now, now, now);
const mk = (name: string, owner: string) =>
  Number(db.prepare("INSERT INTO classes (name, owner_email, created_at) VALUES (?, ?, ?)").run(name, owner, now).lastInsertRowid);
const c1 = mk("Algebra", "t1");
const c2 = mk("Biology", "t2");
const admin = { email: "boss", name: null, role: "admin" as const };
const t1 = { email: "t1", name: null, role: "teacher" as const };

test("entries keep the class name, newest first, and admins see everything", () => {
  logActivity({ actor: "t1", action: "lock", classId: c1, target: "whole class", detail: "Eyes up" });
  logActivity({ actor: "t2", action: "open-url", classId: c2, detail: "https://example.org/" });
  logActivity({ actor: "kid@school.test", action: "blocked-site", classId: c1, target: "games.example" });
  logActivity({ actor: "boss", action: "user-create", target: "t3" });
  const all = listActivity(admin);
  assert.equal(all.length, 4);
  assert.equal(all[0].action, "user-create");
  assert.equal(all[3].className, "Algebra");
});

test("a teacher sees their own actions and anything about their own classes, nothing else", () => {
  const mine = listActivity(t1).map((e) => e.action).sort();
  assert.deepEqual(mine, ["blocked-site", "lock"]);
});

test("filters: one class, several action kinds, and paging backwards", () => {
  assert.deepEqual(listActivity(admin, { classId: c1, action: "blocked-site" }).map((e) => e.target), ["games.example"]);
  assert.equal(listActivity(admin, { action: "lock,open-url" }).length, 2);
  const page1 = listActivity(admin, { limit: 2 });
  const page2 = listActivity(admin, { limit: 2, before: page1[1].id });
  assert.equal(page2.length, 2);
  assert.ok(page2[0].id < page1[1].id);
});

test("the log reads well after its class is deleted", () => {
  db.prepare("DELETE FROM classes WHERE id = ?").run(c2);
  const e = listActivity(admin, { action: "open-url" })[0];
  assert.equal(e.className, "Biology");
});

test("old entries are pruned after the keep period", () => {
  db.prepare("UPDATE activity_log SET at = ? WHERE action = 'user-create'").run(now - 200 * 86_400_000);
  assert.equal(pruneActivity(now), 1);
  assert.equal(listActivity(admin, { action: "user-create" }).length, 0);
});

test("long lists of students are summarised", () => {
  assert.equal(describeStudents(null), "whole class");
  assert.equal(describeStudents(["a", "b"]), "a, b");
  assert.equal(describeStudents(["a", "b", "c", "d"]), "4 students");
});

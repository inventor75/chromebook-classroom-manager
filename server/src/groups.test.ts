// Tests for groups.ts (node:test, run through tsx). Run just this file: npx tsx --test src/groups.test.ts
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.DB_PATH = ":memory:";
const { db } = await import("./db.js");
const g = await import("./groups.js");

db.prepare("INSERT INTO users (email, role, created_at) VALUES ('t@school.test', 'teacher', 1)").run();
let classId = 0;
beforeEach(() => {
  db.exec("DELETE FROM class_groups; DELETE FROM classes");
  classId = Number(db.prepare("INSERT INTO classes (name, owner_email, created_at) VALUES ('Science', 't@school.test', 1)").run().lastInsertRowid);
});

test("groups are saved in order and read back", () => {
  const r = g.cleanGroups([{ name: "Table 1", color: "#2f6fdf", students: ["A@x.test", "b@x.test"] }, { name: "", students: ["c@x.test"] }]);
  assert.ok("groups" in r);
  g.setClassGroups(classId, r.groups);
  const out = g.classGroups(classId);
  assert.deepEqual(out.map((x) => [x.name, x.color, x.students]), [
    ["Table 1", "#2f6fdf", ["a@x.test", "b@x.test"]],
    ["Group 2", g.COLORS[1], ["c@x.test"]],
  ]);
});

test("a student is in at most one group, junk emails and unknown colors are dropped", () => {
  const r = g.cleanGroups([{ name: "A", color: "red", students: ["a@x.test", "nope"] }, { name: "B", students: ["a@x.test", "b@x.test"] }]);
  assert.ok("groups" in r);
  assert.deepEqual(r.groups[0].students, ["a@x.test"]);
  assert.equal(r.groups[0].color, g.COLORS[0]);
  assert.deepEqual(r.groups[1].students, ["b@x.test"]);
});

test("too many groups or a non-list is refused", () => {
  assert.ok("error" in g.cleanGroups("x"));
  assert.ok("error" in g.cleanGroups(Array.from({ length: g.MAX_GROUPS + 1 }, () => ({}))));
});

test("saving replaces the old list, and deleting the class deletes its groups", () => {
  g.setClassGroups(classId, [{ name: "A", color: g.COLORS[0], students: [] }, { name: "B", color: g.COLORS[1], students: [] }]);
  g.setClassGroups(classId, [{ name: "C", color: g.COLORS[2], students: [] }]);
  assert.deepEqual(g.classGroups(classId).map((x) => x.name), ["C"]);
  db.prepare("DELETE FROM classes WHERE id = ?").run(classId);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM class_groups").get() as any).n, 0);
});

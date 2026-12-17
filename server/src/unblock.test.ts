// Tests for unblock.ts (node:test, run through tsx). Run all: cd server && npm test.
// Run just this file: npx tsx --test src/unblock.test.ts   (uses a fresh in-memory database, never classroom.db)
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.DB_PATH = ":memory:";
const { db } = await import("./db.js");
const f = await import("./filtering.js");
const u = await import("./unblock.js");

const A = "admin@test";
const KID = "kid@s.test";
const base = { email: KID, url: "https://www.games.test/play", host: "games.test", reason: "for a project", className: "Health", blockedBy: "filter" as const };

beforeEach(() => {
  db.exec("DELETE FROM unblock_requests; DELETE FROM filter_students; DELETE FROM filter_policies WHERE scope != 'default';");
  f.savePolicy("default", "", { mode: "block", allow: [], block: ["games.test"], categories: [] }, A);
  f.saveAlwaysBlocked({ sites: ["proxy.test"], categories: [] }, A);
  f.setFilteringEnabled(true, A);
});

test("a request names the site, and Always blocked sites can't be requested", () => {
  assert.deepEqual(u.requestHost("https://www.Games.test/play#x"), { url: "https://www.games.test/play", host: "games.test" });
  assert.equal(u.requestHost("data:text/html,hi"), null);
  assert.deepEqual(u.requestable(KID, "https://games.test/"), { ok: true, filterBlocks: true });
  assert.deepEqual(u.requestable(KID, "https://proxy.test/"), { ok: false, filterBlocks: true });
  assert.deepEqual(u.requestable(KID, "https://fine.test/"), { ok: true, filterBlocks: false });
  f.setFilteringEnabled(false, A);
  assert.deepEqual(u.requestable(KID, "https://games.test/"), { ok: true, filterBlocks: false });
});

test("in class: the teacher answers, can pass a yes on to the admins, who allow it for the whole school", () => {
  const r = u.createRequest({ ...base, classId: 7 });
  assert.equal(r.status, "teacher");
  assert.equal(u.openRequestFor(KID, "games.test")?.id, r.id);
  assert.deepEqual(u.teacherQueue([7]).map((x) => x.id), [r.id]);
  assert.deepEqual(u.teacherQueue([8]), []);
  const a = u.teacherAnswer(r.id, "Ms T", "student", "");
  assert.equal(a.status, "approved");
  assert.throws(() => u.teacherAnswer(r.id, "Ms T", "no", ""), /already answered/);
  const fw = u.forwardToAdmins(r.id, "Ms T", "whole grade needs it");
  assert.equal(fw.status, "admin");
  assert.deepEqual(u.adminList("open").map((x) => x.id), [r.id]);
  const out = u.adminDecide(r.id, A, "school", "", "ok for school");
  assert.equal(out.request.status, "approved");
  assert.equal(out.stillBlocked, null);
  assert.equal(f.testSite(KID, "https://games.test/").allowed, true);
  assert.deepEqual(u.untold(KID).map((x) => x.id), [r.id]);
  u.markTold(r.id);
  assert.deepEqual(u.untold(KID), []);
});

test("a teacher can send a waiting request to the admins without answering it", () => {
  const r = u.createRequest({ ...base, host: "send.test", url: "https://send.test/", classId: 7 });
  const fw = u.forwardToAdmins(r.id, "Ms T", "");
  assert.equal(fw.status, "admin");
  assert.equal(fw.forwarded, true);
  assert.equal(fw.teacher, "Ms T");
  assert.equal(fw.teacherAnswer, null);
  assert.deepEqual(u.teacherQueue([7]).filter((x) => x.id === r.id), []);
  assert.ok(u.adminList("open").some((x) => x.id === r.id));
  assert.throws(() => u.forwardToAdmins(r.id, "Ms T", ""), /can't be passed on/);
  u.adminDecide(r.id, A, "denied", "", "");
});

test("a teacher's no can't be passed on; an unanswered request moves to the admins when class ends", () => {
  const r = u.createRequest({ ...base, classId: 7 });
  u.teacherAnswer(r.id, "Ms T", "no", "not today");
  assert.throws(() => u.forwardToAdmins(r.id, "Ms T", ""), /can't be passed on/);
  const r2 = u.createRequest({ ...base, host: "other.test", url: "https://other.test/", classId: 7 });
  const r3 = u.createRequest({ ...base, host: "mode.test", url: "https://mode.test/", classId: 7, blockedBy: "class" });
  assert.equal(u.expireTeacherRequests(() => true).length, 0);
  const moved = u.expireTeacherRequests(() => false);
  assert.deepEqual(moved.map((x) => [x.id, x.status]), [[r2.id, "admin"], [r3.id, "expired"]]);
});

test("out of class it goes straight to the admins; allowing for one student lasts an hour, not in their exception", () => {
  const r = u.createRequest({ ...base, classId: null, className: "" });
  assert.equal(r.status, "admin");
  const now = Date.now();
  const out = u.adminDecide(r.id, A, "student", "games.test", "", now);
  assert.equal(out.stillBlocked, null);
  assert.equal(out.request.expiresAt, now + 3600_000);
  assert.equal(f.listExceptions().find((e) => e.email === KID), undefined); // nothing lasting
  assert.equal(f.testSite(KID, "https://games.test/").allowed, true);
  assert.equal(f.testSite("other@s.test", "https://games.test/").allowed, false);
  // an hour later it is blocked again
  assert.equal(f.compileFor(KID, now + 3600_000 + 1)!.allow.includes("games.test"), false);
  assert.equal(f.compileFor(KID, now + 3599_000)!.allow.includes("games.test"), true);
  // a stricter exception can't open sites: the admin is told to change it instead
  f.saveException("bad@s.test", { kind: "stricter", reason: "misuse", settings: {} }, A);
  const r2 = u.createRequest({ ...base, email: "bad@s.test", classId: null, className: "" });
  assert.throws(() => u.adminDecide(r2.id, A, "student", "", ""), /stricter exception/);
  // and an approval that a stricter rule still overrides says so
  const r3 = u.createRequest({ ...base, email: "bad@s.test", host: "x.test", url: "https://x.test/", classId: null, className: "" });
  f.saveException("bad@s.test", { kind: "stricter", reason: "misuse", settings: { block: ["x.test"] } }, A);
  const out3 = u.adminDecide(r3.id, A, "school", "", "");
  assert.ok(out3.stillBlocked);
});

test("a denial is recorded and the student is told", () => {
  const r = u.createRequest({ ...base, classId: null, className: "" });
  const out = u.adminDecide(r.id, A, "denied", "", "use the library site");
  assert.equal(out.request.status, "denied");
  assert.equal(out.request.note, "use the library site");
  assert.equal(f.testSite(KID, "https://games.test/").allowed, false);
  assert.deepEqual(u.adminList("done").map((x) => x.id), [r.id]);
  assert.equal(u.untold(KID).length, 1);
});

test("allowing for one student whose old stricter exception has ended works", () => {
  f.saveException(KID, { kind: "stricter", reason: "old", settings: { block: ["x.test"] } }, A);
  db.prepare("UPDATE filter_students SET expires_at = ? WHERE email = ?").run(Date.now() - 1000, KID); // it has ended
  const r = u.createRequest({ ...base, classId: null, className: "" });
  const out = u.adminDecide(r.id, A, "student", "", "");
  assert.equal(out.stillBlocked, null);
});

test("the admin picks how long; an odd value means 1 hour; End now closes it", () => {
  f.savePolicy("default", "", { mode: "block", allow: [], block: ["games.test", "two.test"], categories: [] }, A);
  const now = Date.now();
  const r = u.createRequest({ ...base, classId: null, className: "" });
  assert.equal(u.adminDecide(r.id, A, "student", "", "", now, 1440).request.expiresAt, now + 86400_000);
  const r2 = u.createRequest({ ...base, host: "two.test", url: "https://two.test/", classId: null, className: "" });
  assert.equal(u.adminDecide(r2.id, A, "student", "", "", now, 99999).request.expiresAt, now + 3600_000);
  // a looser exception the student already has is left as it was
  f.saveException(KID, { kind: "looser", reason: "reading", settings: { allow: ["books.test"] } }, A);
  assert.equal(f.testSite(KID, "https://two.test/").allowed, true);
  u.endTempUnblock(r2.id, A);
  assert.equal(f.testSite(KID, "https://two.test/").allowed, false);
  assert.equal(f.testSite(KID, "https://games.test/").allowed, true);
  assert.deepEqual(f.listExceptions().find((e) => e.email === KID)!.settings.allow, ["books.test"]);
  assert.throws(() => u.endTempUnblock(r2.id, A), /isn't open/);
  // the school-wide choice has no end time
  const r3 = u.createRequest({ ...base, host: "all.test", url: "https://all.test/", classId: null, className: "" });
  assert.equal(u.adminDecide(r3.id, A, "school", "", "", now).request.expiresAt, null);
});

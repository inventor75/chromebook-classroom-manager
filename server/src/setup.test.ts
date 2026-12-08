// Tests for setup.ts (node:test, run through tsx). Run all: cd server && npm test.
// Run just this file: npx tsx --test src/setup.test.ts   (uses a fresh in-memory database, never classroom.db)
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.DB_PATH = ":memory:";
for (const k of ["STUDENT_KEY", "PUBLIC_URL", "SCHOOL_NAME"]) delete process.env[k];
const { db } = await import("./db.js");
const setup = await import("./setup.js");
const secrets = await import("./secrets.js");
const cfg = await import("./config.js");
const { AccountError } = await import("./accounts.js");

beforeEach(() => db.exec("DELETE FROM sessions; DELETE FROM classes; DELETE FROM users; DELETE FROM settings"));

const admin = { username: "boss@school.test", name: "Boss", password: "boss-password-1" };
const teacher = (n: number) => ({ username: `t${n}@school.test`, name: `Teacher ${n}`, password: "teacher-pass-1", mustChange: true });
const fails = (p: Promise<unknown>, status: number, msg?: RegExp) =>
  assert.rejects(p, (e: any) => e instanceof AccountError && e.status === status && (!msg || msg.test(e.message)));
const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n;

test("a fresh server needs setup, and the code looks like XXXX-XXXX", () => {
  assert.equal(setup.needsSetup(), true);
  assert.match(setup.setupCode(), /^[0-9A-F]{4}-[0-9A-F]{4}$/);
  assert.equal(setup.setupCode(), setup.setupCode(), "the code stays the same until setup finishes");
});

test("a server that already has an admin does not need setup", () => {
  db.prepare("INSERT INTO users (email, role, created_at) VALUES ('a@x.test', 'admin', 1)").run();
  assert.equal(setup.needsSetup(), false);
});

test("public address rules", () => {
  assert.equal(setup.cleanPublicUrl(""), "");
  assert.equal(setup.cleanPublicUrl(" https://Classroom.School.org/ "), "https://classroom.school.org");
  assert.equal(setup.cleanPublicUrl("http://localhost:3000"), "http://localhost:3000");
  assert.throws(() => setup.cleanPublicUrl("http://classroom.school.org"), /https/);
  assert.throws(() => setup.cleanPublicUrl("classroom.school.org"), /look like/);
  assert.throws(() => setup.cleanPublicUrl("https://x.org/some/path"), /no path/);
});

test("the wrong code is refused and nothing is created", async () => {
  await fails(setup.completeSetup({ code: "0000-0000", admin }), 403, /setup code/);
  assert.equal(count("SELECT COUNT(*) AS n FROM users"), 0);
});

test("a problem in any row (here the 2nd teacher) creates nothing at all", async () => {
  const bad = { ...teacher(2), password: "short" };
  await fails(setup.completeSetup({ code: setup.setupCode(), admin, teachers: [teacher(1), bad] }), 400, /Teacher 2/);
  assert.equal(count("SELECT COUNT(*) AS n FROM users"), 0);
  await fails(setup.completeSetup({ code: setup.setupCode(), admin, teachers: [teacher(1), teacher(1)] }), 400, /listed twice/);
  assert.equal(count("SELECT COUNT(*) AS n FROM users"), 0);
  await fails(setup.completeSetup({ code: setup.setupCode(), admin: { ...admin, name: "" } }), 400, /Admin/);
});

test("setup creates the admin, the teachers (with their force-change choice) and the settings, then locks itself", async () => {
  const t2 = { ...teacher(2), mustChange: false };
  const id = await setup.completeSetup({
    code: setup.setupCode().toLowerCase(), // case-insensitive
    admin,
    publicUrl: "https://classroom.school.org/",
    schoolName: " Example High ",
    teachers: [teacher(1), t2],
  });
  assert.equal(id, "boss@school.test");
  const rows = db.prepare("SELECT email, role, must_change_password AS mc FROM users ORDER BY email").all() as any[];
  assert.deepEqual(rows.map((r) => [r.email, r.role, r.mc]), [
    ["boss@school.test", "admin", 0],
    ["t1@school.test", "teacher", 1],
    ["t2@school.test", "teacher", 0],
  ]);
  assert.equal(cfg.getConfig("PUBLIC_URL"), "https://classroom.school.org");
  assert.equal(cfg.getConfig("SCHOOL_NAME"), "Example High");
  assert.equal(setup.needsSetup(), false);
  await fails(setup.completeSetup({ code: setup.setupCode(), admin: { ...admin, username: "other@school.test" } }), 409, /already/);
});

test("student key: created once, never replaced by ensure, rotation gives a new one", () => {
  assert.equal(secrets.studentKey(), "");
  assert.equal(secrets.ensureStudentKey(), true);
  const k1 = secrets.studentKey();
  assert.match(k1, /^[0-9a-f]{48}$/);
  assert.equal(secrets.ensureStudentKey(), false);
  assert.equal(secrets.studentKey(), k1);
  const k2 = secrets.rotateStudentKey();
  assert.notEqual(k2, k1);
  assert.equal(secrets.studentKey(), k2);
});

test("an environment-set student key wins and can't be rotated", () => {
  process.env.STUDENT_KEY = "from-env-key";
  assert.equal(secrets.studentKey(), "from-env-key");
  assert.equal(secrets.studentKeyLockedByEnvironment(), true);
  assert.throws(() => secrets.rotateStudentKey(), /environment/);
  delete process.env.STUDENT_KEY;
});

// Keep this last: it uses up the allowed wrong guesses for the rest of this process.
test("too many wrong codes lock setup until the server restarts, even for the right code", async () => {
  for (let i = 0; i < 10; i++) await assert.rejects(setup.completeSetup({ code: "WRONG", admin }));
  await fails(setup.completeSetup({ code: setup.setupCode(), admin }), 429, /Restart/);
});

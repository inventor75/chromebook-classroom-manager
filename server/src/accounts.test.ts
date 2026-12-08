// Tests for accounts.ts (node:test, run through tsx). Run all: cd server && npm test.
// Run just this file: npx tsx --test src/accounts.test.ts   (uses a fresh in-memory database, never classroom.db)
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.DB_PATH = ":memory:";
const { db } = await import("./db.js");
const a = await import("./accounts.js");
const auth = await import("./auth.js");

const reset = () => db.exec("DELETE FROM sessions; DELETE FROM classes; DELETE FROM users");
beforeEach(reset);

const rejects = (p: Promise<unknown>, status: number, msg?: RegExp) =>
  assert.rejects(p, (e: any) => e instanceof a.AccountError && e.status === status && (!msg || msg.test(e.message)));

test("create a local teacher and sign in", async () => {
  await a.createLocalAccount({ name: "Test User", username: "JSmith@School.test", password: "pass-word-1" });
  assert.equal(await a.attemptLocalLogin("jsmith@school.test", "pass-word-1"), "jsmith@school.test");
  assert.equal(await a.attemptLocalLogin("  JSMITH@SCHOOL.TEST ", "pass-word-1"), "jsmith@school.test"); // case/space-insensitive username
});

test("wrong password and unknown user give the same message", async () => {
  await a.createLocalAccount({ name: "Test User", username: "jsmith@school.test", password: "pass-word-1" });
  await rejects(a.attemptLocalLogin("jsmith@school.test", "nope-nope-1"), 401, /Wrong email or password/);
  await rejects(a.attemptLocalLogin("nobody", "nope-nope-1"), 401, /Wrong email or password/);
});

test("duplicate usernames and bad input are refused", async () => {
  await a.createLocalAccount({ name: "Test User", username: "jsmith@school.test", password: "pass-word-1" });
  await rejects(a.createLocalAccount({ name: "Test User", username: "JSMITH@school.TEST", password: "pass-word-2" }), 409, /already an account/);
  await rejects(a.createLocalAccount({ name: "Test User", username: "not-an-email", password: "pass-word-2" }), 400, /valid email/);
  await rejects(a.createLocalAccount({ username: "noname@x.test", name: "  ", password: "pass-word-2" }), 400, /name/);
  await rejects(a.createLocalAccount({ name: "Test User", username: "okname@x.test", password: "short" }), 400);
  await rejects(a.createLocalAccount({ name: "Test User", username: "okname@x.test", password: "pass-word-1", googleEmail: "not-an-email" }), 400);
});

test("5 wrong passwords lock the account, even for the right password, until the lock expires", async () => {
  await a.createLocalAccount({ name: "Test User", username: "jsmith@school.test", password: "pass-word-1" });
  const t0 = 1_000_000;
  for (let i = 0; i < a.MAX_FAILED_LOGINS; i++) await rejects(a.attemptLocalLogin("jsmith@school.test", "wrong-wrong", t0), 401);
  await rejects(a.attemptLocalLogin("jsmith@school.test", "pass-word-1", t0 + 1000), 429, /Try again in/);
  assert.equal(await a.attemptLocalLogin("jsmith@school.test", "pass-word-1", t0 + a.LOCK_MS + 1), "jsmith@school.test");
});

test("a correct password resets the failed-attempt count", async () => {
  await a.createLocalAccount({ name: "Test User", username: "jsmith@school.test", password: "pass-word-1" });
  for (let i = 0; i < a.MAX_FAILED_LOGINS - 1; i++) await rejects(a.attemptLocalLogin("jsmith@school.test", "wrong-wrong"), 401);
  await a.attemptLocalLogin("jsmith@school.test", "pass-word-1");
  for (let i = 0; i < a.MAX_FAILED_LOGINS - 1; i++) await rejects(a.attemptLocalLogin("jsmith@school.test", "wrong-wrong"), 401);
  assert.equal(await a.attemptLocalLogin("jsmith@school.test", "pass-word-1"), "jsmith@school.test"); // still not locked
});

test("force-change flag: set at creation, shown on the session user, cleared when they change it", async () => {
  await a.createLocalAccount({ name: "Test User", username: "jsmith@school.test", password: "temp-pass-1", mustChange: true });
  const token = auth.createSession("jsmith@school.test");
  assert.equal(auth.userFromToken(token)?.mustChange, true);
  await rejects(a.changeOwnPassword("jsmith@school.test", "wrong-current", "brand-new-pw-1", token), 403);
  await a.changeOwnPassword("jsmith@school.test", "temp-pass-1", "brand-new-pw-1", token);
  assert.equal(auth.userFromToken(token)?.mustChange, false);
  assert.equal(await a.attemptLocalLogin("jsmith@school.test", "brand-new-pw-1"), "jsmith@school.test");
  await rejects(a.attemptLocalLogin("jsmith@school.test", "temp-pass-1"), 401);
});

test("changing your own password keeps this session but ends your others", async () => {
  await a.createLocalAccount({ name: "Test User", username: "jsmith@school.test", password: "pass-word-1" });
  const mine = auth.createSession("jsmith@school.test");
  const other = auth.createSession("jsmith@school.test");
  await a.changeOwnPassword("jsmith@school.test", "pass-word-1", "pass-word-2", mine);
  assert.ok(auth.userFromToken(mine));
  assert.equal(auth.userFromToken(other), null);
});

test("new password must differ from the current one", async () => {
  await a.createLocalAccount({ name: "Test User", username: "jsmith@school.test", password: "pass-word-1" });
  await rejects(a.changeOwnPassword("jsmith@school.test", "pass-word-1", "pass-word-1", undefined), 400, /different/);
});

test("admin reset: checkbox off keeps the typed password as-is; on forces a change; both sign them out and unlock", async () => {
  await a.createLocalAccount({ name: "Test User", username: "jsmith@school.test", password: "pass-word-1" });
  const old = auth.createSession("jsmith@school.test");
  for (let i = 0; i < a.MAX_FAILED_LOGINS; i++) await rejects(a.attemptLocalLogin("jsmith@school.test", "wrong-wrong"), 401);

  await a.adminSetPassword("jsmith@school.test", "typed-by-admin", false);
  assert.equal(auth.userFromToken(old), null, "old sessions must end");
  assert.equal(await a.attemptLocalLogin("jsmith@school.test", "typed-by-admin"), "jsmith@school.test", "lock must be cleared");
  assert.equal(auth.userFromToken(auth.createSession("jsmith@school.test"))?.mustChange, false);

  await a.adminSetPassword("jsmith@school.test", "typed-by-admin-2", true);
  assert.equal(auth.userFromToken(auth.createSession("jsmith@school.test"))?.mustChange, true);
});

test("a Google-only account can be given a password; its email is the login name", async () => {
  db.prepare("INSERT INTO users (email, google_email, role, created_at) VALUES ('t@x.test','t@x.test','teacher',1)").run();
  await a.adminSetPassword("t@x.test", "pass-word-1", false); // its email becomes the login name
  assert.equal(await a.attemptLocalLogin("t@x.test", "pass-word-1"), "t@x.test");
});

test("Google sign-in finds the account by linked address or by legacy id", async () => {
  await a.createLocalAccount({ name: "Test User", username: "jsmith@school.test", password: "pass-word-1", googleEmail: "J.Smith@School.test" });
  assert.equal(auth.accountForGoogleEmail("j.smith@school.test"), "jsmith@school.test");
  db.prepare("INSERT INTO users (email, role, created_at) VALUES ('old@x.test','teacher',1)").run(); // pre-migration style row
  assert.equal(auth.accountForGoogleEmail("old@x.test"), "old@x.test");
  assert.equal(auth.accountForGoogleEmail("stranger@x.test"), undefined);
});

test("the same Google address can't be linked to two accounts", async () => {
  await a.createLocalAccount({ name: "Test User", username: "one@x.test", password: "pass-word-1", googleEmail: "g@x.test" });
  await rejects(a.createLocalAccount({ name: "Test User", username: "two@x.test", password: "pass-word-1", googleEmail: "g@x.test" }), 409);
});

test("ADMIN_USERNAME/ADMIN_PASSWORD creates the first admin once and never overwrites", async () => {
  process.env.ADMIN_USERNAME = "boss@school.test";
  process.env.ADMIN_PASSWORD = "first-admin-pw";
  await a.bootstrapLocalAdmin();
  assert.equal(await a.attemptLocalLogin("boss@school.test", "first-admin-pw"), "boss@school.test");
  assert.equal(a.adminCount(), 1);
  process.env.ADMIN_PASSWORD = "different-pw-now";
  await a.bootstrapLocalAdmin();
  assert.equal(await a.attemptLocalLogin("boss@school.test", "first-admin-pw"), "boss@school.test", "existing account must not change");
  delete process.env.ADMIN_USERNAME;
  delete process.env.ADMIN_PASSWORD;
});

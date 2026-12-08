// Tests for password.ts (node:test, run through tsx). Run all: cd server && npm test.
// Run just this file: npx tsx --test src/password.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkPassword, checkUsername, hashPassword, normUsername, verifyPassword } from "./password.js";

test("a password verifies against its own hash and not against another", async () => {
  const h = await hashPassword("correct horse battery");
  assert.ok(await verifyPassword("correct horse battery", h));
  assert.ok(!(await verifyPassword("correct horse batterY", h)));
  assert.ok(!(await verifyPassword("", h)));
});

test("the same password hashes differently each time (random salt) but both verify", async () => {
  const a = await hashPassword("same-password-1");
  const b = await hashPassword("same-password-1");
  assert.notEqual(a, b);
  assert.ok(await verifyPassword("same-password-1", a));
  assert.ok(await verifyPassword("same-password-1", b));
});

test("the hash never contains the password", async () => {
  assert.ok(!(await hashPassword("hunter2hunter2")).includes("hunter2"));
});

test("malformed stored hashes are rejected without throwing", async () => {
  for (const bad of ["", "plain", "scrypt$1$2", "bcrypt$16384$8$1$AAAA$BBBB", "scrypt$x$8$1$AAAA$BBBB"]) {
    assert.equal(await verifyPassword("anything", bad), false);
  }
});

test("password rules", () => {
  assert.ok(checkPassword("short"));
  assert.ok(checkPassword(undefined));
  assert.ok(checkPassword("x".repeat(201)));
  assert.equal(checkPassword("long enough pw"), null);
});

test("login names are email addresses, normalised to lower case", () => {
  assert.equal(normUsername("  JSmith@School.ORG "), "jsmith@school.org");
  assert.equal(checkUsername("jsmith@school.org"), null);
  assert.ok(checkUsername("jsmith"));
  assert.ok(checkUsername("has space@x.org"));
  assert.ok(checkUsername("a@b"));
});

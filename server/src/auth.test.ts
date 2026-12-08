// Tests for auth.ts (node:test, run through tsx). Run all: cd server && npm test.
// Run just this file: npx tsx --test src/auth.test.ts   (uses a fresh in-memory database, never classroom.db)
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";

process.env.DB_PATH = ":memory:";
delete process.env.COOKIE_SECURE;
const { cookieShouldBeSecure } = await import("./auth.js");
const { setConfig } = await import("./config.js");

const req = (headers: Record<string, string> = {}, protocol = "http") => ({ headers, protocol }) as any;

afterEach(() => {
  delete process.env.COOKIE_SECURE;
  setConfig("COOKIE_SECURE", "");
});

test("the login cookie is https-only when the visit came over https", () => {
  assert.equal(cookieShouldBeSecure(req()), false); // e.g. http://192.168.1.10:3000 during setup
  assert.equal(cookieShouldBeSecure(req({}, "https")), true);
  assert.equal(cookieShouldBeSecure(req({ "x-forwarded-proto": "https" })), true); // Cloudflare Tunnel / Caddy
  assert.equal(cookieShouldBeSecure(req({ "x-forwarded-proto": "https,http" })), true);
  assert.equal(cookieShouldBeSecure(req({ "x-forwarded-proto": "http" })), false);
});

test("COOKIE_SECURE forces it either way", () => {
  process.env.COOKIE_SECURE = "true";
  assert.equal(cookieShouldBeSecure(req()), true);
  process.env.COOKIE_SECURE = "false";
  assert.equal(cookieShouldBeSecure(req({ "x-forwarded-proto": "https" })), false);
});

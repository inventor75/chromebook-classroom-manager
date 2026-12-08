// Tests for security.ts (node:test, run through tsx). Run all: cd server && npm test.
// Run just this file: npx tsx --test src/security.test.ts   (uses a fresh in-memory database, never classroom.db)
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.DB_PATH = ":memory:";
process.env.ALLOWED_DOMAIN = "school.org";
await import("./db.js");
const sec = await import("./security.js");
const con = await import("./concerning.js");
const hist = await import("./history.js");

const CLIENT = "123-abc.apps.googleusercontent.com";
const fakeGoogle = (info: any, ok = true): typeof fetch => (async () => ({ ok, json: async () => info })) as any;

test("verification is off until configured, and refuses a bad client id", () => {
  assert.equal(sec.verifyMode(), "off");
  assert.match(String(sec.saveSecuritySettings({ verifyMode: "warn" })), /client ID/);
  assert.match(String(sec.saveSecuritySettings({ verifyMode: "warn", verifyClientId: "nope" })), /doesn't look/);
  assert.equal(sec.saveSecuritySettings({ verifyMode: "warn", verifyClientId: CLIENT }), null);
  assert.equal(sec.verifyMode(), "warn");
});

test("a good Google token for the claimed student passes; wrong app, wrong person, wrong domain fail", async () => {
  const good = { aud: CLIENT, azp: CLIENT, email: "kid@school.org", email_verified: "true" };
  assert.deepEqual(await sec.verifyGoogleToken("t1", "Kid@School.org", fakeGoogle(good)), { ok: true, email: "kid@school.org" });
  assert.equal((await sec.verifyGoogleToken("t2", "kid@school.org", fakeGoogle({ ...good, aud: "x", azp: "x" }))).ok, false);
  assert.equal((await sec.verifyGoogleToken("t3", "other@school.org", fakeGoogle(good))).ok, false);
  assert.equal((await sec.verifyGoogleToken("t4", "kid@gmail.com", fakeGoogle({ ...good, email: "kid@gmail.com" }))).ok, false);
  assert.equal((await sec.verifyGoogleToken("t5", "kid@school.org", fakeGoogle({ ...good, email_verified: "false" }))).ok, false);
  assert.equal((await sec.verifyGoogleToken("t6", "kid@school.org", fakeGoogle({}, false))).ok, false);
  assert.equal((await sec.verifyGoogleToken("", "kid@school.org", fakeGoogle(good))).ok, false);
});

test("device keys: register, use, revoke, forget", () => {
  const key = sec.enrollDevice("dev-1", "hw-1", "Kid@School.org");
  assert.ok(sec.looksLikeDeviceKey(key));
  assert.equal(sec.checkDeviceKey(key, "dev-1").ok, true);
  assert.deepEqual(sec.checkDeviceKey(key, "other-device"), { ok: false, code: 4412 }); // not that Chromebook's key
  assert.deepEqual(sec.checkDeviceKey("dk_nothingtoseehere12345", "dev-1"), { ok: false, code: 4412 });
  const row = sec.listDeviceKeys()[0];
  assert.equal(row.email, "kid@school.org");
  assert.ok(sec.revokeDeviceKey(row.id));
  assert.deepEqual(sec.checkDeviceKey(key, "dev-1"), { ok: false, code: 4411 });
  assert.ok(sec.forgetDeviceKey(row.id));
  assert.deepEqual(sec.checkDeviceKey(key, "dev-1"), { ok: false, code: 4412 });
});

test("registering the same Chromebook again replaces its old key", () => {
  const a = sec.enrollDevice("dev-2", "", "a@school.org");
  const b = sec.enrollDevice("dev-2", "", "a@school.org");
  assert.equal(sec.checkDeviceKey(a, "dev-2").ok, false);
  assert.equal(sec.checkDeviceKey(b, "dev-2").ok, true);
});

test("concerning words: cleaned, off by default, logged, listed, pruned", () => {
  assert.equal(con.concerningSettings().enabled, false);
  assert.deepEqual(con.rulesForExtension().lists, []);
  con.saveConcerningSettings({ enabled: true, terms: { "Test list": "Bad Word\n  \nx\nbad word" } });
  const s = con.concerningSettings();
  assert.deepEqual(s.terms, { "Test list": ["bad word"] });
  assert.equal(con.rulesForExtension().lists.length, 1);
  con.logConcerning({ email: "kid@school.org", classId: null, category: "Test list", term: "bad word", source: "search", url: "https://x.test/?q=bad+word", title: "t" }, 1000);
  assert.equal(con.listConcerning().length, 1);
  assert.equal(con.pruneConcerning(Date.now()), 1);
  assert.equal(con.listConcerning().length, 0);
});

test("class history lives only while the class is in session", () => {
  assert.equal(hist.touchSession(7, 1000), true);
  assert.equal(hist.touchSession(7, 2000), false);
  hist.recordNav([7, 8], "kid@school.org", "https://a.test/page#frag", "Page A", 3000); // class 8 isn't in session
  hist.recordNav([7], "kid@school.org", "https://a.test/page", "Page A, titled", 3500);
  hist.recordNav([7], "kid@school.org", "javascript:alert(1)", "x", 4000); // not a web page: ignored
  hist.recordNav([7], "kid@school.org", "https://b.test/", "B", 5000);
  const h = hist.readHistory(7)!;
  assert.deepEqual(h.students["kid@school.org"].map((e) => [e.url, e.title]), [["https://b.test/", "B"], ["https://a.test/page", "Page A, titled"]]);
  assert.equal(hist.readHistory(8), null);
  assert.deepEqual(hist.pruneSessions([], 2000 + hist.IDLE_LIMIT_MS + 1), [7]);
  assert.equal(hist.readHistory(7), null); // gone
  hist.touchSession(9, 0);
  assert.ok(hist.endSession(9));
  assert.equal(hist.readHistory(9), null);
});

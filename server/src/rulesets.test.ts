// Tests for rulesets.ts (node:test, run through tsx). Run all: cd server && npm test.
// Run just this file: npx tsx --test src/rulesets.test.ts   (uses a fresh in-memory database, never classroom.db)
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.DB_PATH = ":memory:";
const { db } = await import("./db.js");
const r = await import("./rulesets.js");

db.prepare("INSERT INTO users (email, role, created_at) VALUES ('t1', 'teacher', 1), ('t2', 'teacher', 1), ('boss', 'admin', 1)").run();

test("starter sets exist and a Testing set keeps one-tab and mute on", () => {
  const sets = r.listRuleSets("t1");
  const testing = sets.find((s) => s.name.startsWith("Testing"));
  assert.ok(testing && testing.shared && testing.mode === "allow");
  assert.deepEqual(testing.options, { oneTab: true, mute: true, noCopyPaste: false });
  assert.ok(sets.some((s) => s.name.startsWith("Essay")));
});

test("a teacher's set holds its mode, sites and options, and others don't see it", () => {
  const id = r.saveRuleSet(null, "t1", "Quiz 3", "allow", ["forms.google.com"], { oneTab: true, mute: false, noCopyPaste: false });
  const mine = r.getRuleSet(id)!;
  assert.equal(mine.mode, "allow");
  assert.deepEqual(mine.options, { oneTab: true, mute: false, noCopyPaste: false });
  assert.ok(r.listRuleSets("t1").some((s) => s.id === id));
  assert.ok(!r.listRuleSets("t2").some((s) => s.id === id));
  assert.ok(r.canChangeRuleSet(mine, { email: "t1", role: "teacher" }));
  assert.ok(!r.canChangeRuleSet(mine, { email: "t2", role: "teacher" }));
  assert.ok(r.canChangeRuleSet(mine, { email: "boss", role: "admin" }));
});

test("an options-only set (no site limits) can be saved", () => {
  const id = r.saveRuleSet(null, "t1", "Silent reading", "open", [], r.cleanOptions({ mute: true, junk: 1 }));
  assert.deepEqual(r.getRuleSet(id)!.options, { oneTab: false, mute: true, noCopyPaste: false });
});

test("an Essay mode can block copy and paste", () => {
  const id = r.saveRuleSet(null, "t1", "Essay", "open", [], r.cleanOptions({ noCopyPaste: true }));
  assert.deepEqual(r.getRuleSet(id)!.options, { oneTab: false, mute: false, noCopyPaste: true });
  assert.equal(r.cleanOptions({ noCopyPaste: "yes" }).noCopyPaste, false); // only true turns it on
});

test("sites are tidied", () => {
  assert.deepEqual(r.normSites("https://www.YouTube.com/, khanacademy.org nonsense"), ["youtube.com", "khanacademy.org"]);
});

test("a page inside a site can be listed on its own", () => {
  assert.deepEqual(r.normSites("https://www.Docs.Google.com/forms/*?x=1#top\nkhanacademy.org/math/"), ["docs.google.com/forms", "khanacademy.org/math"]);
});

test("an admin can unshare and reshare a mode", async () => {
  const { saveRuleSet, getRuleSet } = await import("./rulesets.js");
  const id = saveRuleSet(null, null, "Shared one", "block", ["youtube.com"], { oneTab: false, mute: false, noCopyPaste: false });
  assert.equal(getRuleSet(id)!.shared, true);
  saveRuleSet(id, "admin@school.test", "Shared one", "block", ["youtube.com"], { oneTab: false, mute: false, noCopyPaste: false });
  assert.equal(getRuleSet(id)!.shared, false);
  assert.equal(getRuleSet(id)!.owner, "admin@school.test");
  saveRuleSet(id, null, "Shared one", "block", ["youtube.com"], { oneTab: false, mute: false, noCopyPaste: false });
  assert.equal(getRuleSet(id)!.shared, true);
});

test("a teacher can send a copy of a mode to another teacher by email, and the copy is theirs", () => {
  db.prepare("UPDATE users SET google_email = 't2@school.test', name = 'Two' WHERE email = 't2'").run();
  const id = r.saveRuleSet(null, "t1", "Math test", "allow", ["desmos.com"], { oneTab: true, mute: true, noCopyPaste: false });
  const to = r.findModeRecipient("  T2@School.test ")!;
  assert.equal(to.email, "t2");
  const copy = r.copyRuleSetTo(r.getRuleSet(id)!, to.email);
  assert.notEqual(copy.id, id);
  assert.equal(copy.owner, "t2");
  assert.equal(copy.name, "Math test");
  assert.deepEqual(copy.sites, ["desmos.com"]);
  assert.deepEqual(copy.options, { oneTab: true, mute: true, noCopyPaste: false });
  assert.ok(r.canChangeRuleSet(copy, { email: "t2", role: "teacher" }));
  // Sending it again doesn't overwrite the first copy; the second gets a new name.
  assert.equal(r.copyRuleSetTo(r.getRuleSet(id)!, "t2").name, "Math test (2)");
  // Editing the original later leaves the copies alone.
  r.saveRuleSet(id, "t1", "Math test", "block", ["youtube.com"], { oneTab: false, mute: false, noCopyPaste: false });
  assert.equal(r.getRuleSet(copy.id)!.mode, "allow");
  assert.equal(r.findModeRecipient("nobody@school.test"), null);
  assert.ok(!r.modeRecipients("t1").some((x) => x.email === "t1"));
  assert.ok(r.modeRecipients("t1").some((x) => x.email === "t2@school.test"));
});

test("a mode link works only with its own signature and stops when the mode is deleted", () => {
  const id = r.saveRuleSet(null, "t1", "Lab day", "block", ["games.example"], { oneTab: false, mute: false, noCopyPaste: false });
  const token = r.modeLinkToken(id);
  assert.equal(r.ruleSetFromLinkToken(token)!.id, id);
  const other = r.saveRuleSet(null, "t1", "Other", "block", ["x.example"], { oneTab: false, mute: false, noCopyPaste: false });
  assert.equal(r.ruleSetFromLinkToken(`${other}-${token.split("-").slice(1).join("-")}`), null); // id swapped
  assert.equal(r.ruleSetFromLinkToken("junk"), null);
  r.deleteRuleSet(id);
  assert.equal(r.ruleSetFromLinkToken(token), null);
});

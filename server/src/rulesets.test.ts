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
  assert.deepEqual(testing.options, { oneTab: true, mute: true });
  assert.ok(sets.some((s) => s.name.startsWith("Essay")));
});

test("a teacher's set holds its mode, sites and options, and others don't see it", () => {
  const id = r.saveRuleSet(null, "t1", "Quiz 3", "allow", ["forms.google.com"], { oneTab: true, mute: false });
  const mine = r.getRuleSet(id)!;
  assert.equal(mine.mode, "allow");
  assert.deepEqual(mine.options, { oneTab: true, mute: false });
  assert.ok(r.listRuleSets("t1").some((s) => s.id === id));
  assert.ok(!r.listRuleSets("t2").some((s) => s.id === id));
  assert.ok(r.canChangeRuleSet(mine, { email: "t1", role: "teacher" }));
  assert.ok(!r.canChangeRuleSet(mine, { email: "t2", role: "teacher" }));
  assert.ok(r.canChangeRuleSet(mine, { email: "boss", role: "admin" }));
});

test("an options-only set (no site limits) can be saved", () => {
  const id = r.saveRuleSet(null, "t1", "Silent reading", "open", [], r.cleanOptions({ mute: true, junk: 1 }));
  assert.deepEqual(r.getRuleSet(id)!.options, { oneTab: false, mute: true });
});

test("sites are tidied", () => {
  assert.deepEqual(r.normSites("https://www.YouTube.com/, khanacademy.org nonsense"), ["youtube.com", "khanacademy.org"]);
});

test("a page inside a site can be listed on its own", () => {
  assert.deepEqual(r.normSites("https://www.Docs.Google.com/forms/*?x=1#top\nkhanacademy.org/math/"), ["docs.google.com/forms", "khanacademy.org/math"]);
});

test("an admin can unshare and reshare a mode", async () => {
  const { saveRuleSet, getRuleSet } = await import("./rulesets.js");
  const id = saveRuleSet(null, null, "Shared one", "block", ["youtube.com"], { oneTab: false, mute: false });
  assert.equal(getRuleSet(id)!.shared, true);
  saveRuleSet(id, "admin@school.test", "Shared one", "block", ["youtube.com"], { oneTab: false, mute: false });
  assert.equal(getRuleSet(id)!.shared, false);
  assert.equal(getRuleSet(id)!.owner, "admin@school.test");
  saveRuleSet(id, null, "Shared one", "block", ["youtube.com"], { oneTab: false, mute: false });
  assert.equal(getRuleSet(id)!.shared, true);
});

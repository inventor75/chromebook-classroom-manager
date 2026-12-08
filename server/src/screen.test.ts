// Tests for screen.ts (node:test, run through tsx). Run all: cd server && npm test.
// Run just this file: npx tsx --test src/screen.test.ts   (uses a fresh in-memory database, never classroom.db)
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.DB_PATH = ":memory:";
await import("./db.js");
const s = await import("./screen.js");

test("a new server starts on the balanced preset", () => {
  assert.deepEqual(s.screenSettings(), s.SCREEN_PRESETS.balanced);
});

test("saved values are kept, and every value is held inside its limits", () => {
  const out = s.saveScreenSettings({ thumbMs: 5, thumbWidth: 99999, thumbQuality: "abc", fullMs: 2500, fullWidth: 100, fullQuality: 200 });
  assert.equal(out.thumbMs, 500); // Chrome can't capture faster than about every 500 ms
  assert.equal(out.thumbWidth, 640);
  assert.equal(out.thumbQuality, s.SCREEN_PRESETS.balanced.thumbQuality); // not a number: unchanged
  assert.equal(out.fullMs, 2500);
  assert.equal(out.fullWidth, 640);
  assert.equal(out.fullQuality, 90);
  assert.deepEqual(s.screenSettings(), out);
});

test("saving only some values leaves the others alone", () => {
  const before = s.screenSettings();
  const out = s.saveScreenSettings({ fullMs: 800 });
  assert.equal(out.fullMs, 800);
  assert.equal(out.thumbMs, before.thumbMs);
});

test("every preset is itself valid", () => {
  for (const p of Object.values(s.SCREEN_PRESETS)) assert.deepEqual(s.cleanScreen(p), p);
});

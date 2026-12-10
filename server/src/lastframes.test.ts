// Tests for lastframes.ts (node:test, run through tsx). Run just this file: npx tsx --test src/lastframes.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_AGE_MS, MAX_IMAGE_CHARS, forgetFrames, frameCount, lastFramesFor, pruneFrames, rememberFrame } from "./lastframes.js";

const pic = (n: number) => "data:image/jpeg;base64," + "A".repeat(n);

test("keeps only the newest picture per student, and only for the students asked about", () => {
  rememberFrame({ email: "a@s.test", image: pic(10), url: "u1", title: "t1", ts: 1000 });
  rememberFrame({ email: "a@s.test", image: pic(11), url: "u2", title: "t2", ts: 2000 });
  rememberFrame({ email: "b@s.test", image: pic(12), url: "u3", title: "t3", ts: 3000 });
  const got = lastFramesFor(["a@s.test", "c@s.test"], 4000);
  assert.equal(got.length, 1);
  assert.deepEqual([got[0].url, got[0].ts], ["u2", 2000]);
  forgetFrames(["a@s.test", "b@s.test"]);
  assert.equal(frameCount(), 0);
});

test("skips missing or oversized pictures", () => {
  rememberFrame({ email: "a@s.test", image: "", url: "", title: "", ts: 1 });
  rememberFrame({ email: "a@s.test", image: pic(MAX_IMAGE_CHARS), url: "", title: "", ts: 1 });
  assert.equal(frameCount(), 0);
});

test("old pictures expire", () => {
  rememberFrame({ email: "old@s.test", image: pic(5), url: "", title: "", ts: 0 });
  rememberFrame({ email: "new@s.test", image: pic(5), url: "", title: "", ts: MAX_AGE_MS });
  assert.equal(lastFramesFor(["old@s.test"], MAX_AGE_MS + 1).length, 0);
  rememberFrame({ email: "old@s.test", image: pic(5), url: "", title: "", ts: 0 });
  pruneFrames(MAX_AGE_MS + 1);
  assert.equal(frameCount(), 1);
  forgetFrames(["new@s.test"]);
});

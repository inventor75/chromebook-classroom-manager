// Tests for screenshots.ts (node:test, run through tsx). Run all: cd server && npm test.
// Run just this file: npx tsx --test src/screenshots.test.ts   (in-memory database, pictures in a temp folder)
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DB_PATH = ":memory:";
process.env.SCREENSHOT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "shots-"));
await import("./db.js");
const { deleteScreenshot, getScreenshot, listScreenshots, pruneScreenshots, saveScreenshot, saveScreenshotDays, screenshotDays, screenshotFile, setScreenshotNote } =
  await import("./screenshots.js");

const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 0xff, 0xd9]);
const dataUrl = "data:image/jpeg;base64," + jpeg.toString("base64");
const base = { dataUrl, teacher: "t@x", student: "s@x", classId: null, className: "Art", url: "https://example.com/", title: "Ex" };

test("saving writes the file and a record with its fingerprint", () => {
  const r = saveScreenshot({ ...base, now: Date.UTC(2026, 11, 9, 14, 5) });
  assert.equal(r.teacher, "t@x");
  assert.equal(r.student, "s@x");
  assert.equal(r.className, "Art");
  assert.equal(r.bytes, jpeg.length);
  assert.equal(r.sha256, crypto.createHash("sha256").update(jpeg).digest("hex"));
  const file = screenshotFile(r.id)!;
  assert.ok(file.includes(`${path.sep}2026-12${path.sep}`));
  assert.deepEqual(fs.readFileSync(file), jpeg);
});

test("anything that isn't a JPEG is refused", () => {
  assert.throws(() => saveScreenshot({ ...base, dataUrl: "data:image/png;base64,AAAA" }));
  assert.throws(() => saveScreenshot({ ...base, dataUrl: "data:image/jpeg;base64," + Buffer.from("<svg>").toString("base64") }));
});

test("only the teacher who took it, or an admin, can write the note", () => {
  const r = saveScreenshot(base);
  assert.equal(setScreenshotNote(r.id, { email: "other@x", admin: false }, "nope"), false);
  assert.equal(setScreenshotNote(r.id, { email: "t@x", admin: false }, "  trying a proxy site  "), true);
  assert.equal(getScreenshot(r.id)!.note, "trying a proxy site");
  assert.equal(setScreenshotNote(r.id, { email: "admin@x", admin: true }, "followed up"), true);
  assert.equal(getScreenshot(r.id)!.noteBy, "admin@x");
});

test("listing filters by student and teacher, newest first", () => {
  saveScreenshot({ ...base, student: "zed@x", teacher: "q@x" });
  assert.deepEqual(listScreenshots({ student: "zed" }).map((s) => s.student), ["zed@x"]);
  assert.ok(listScreenshots({ teacher: "q@" }).every((s) => s.teacher === "q@x"));
  const all = listScreenshots();
  assert.ok(all[0].id > all[all.length - 1].id);
});

test("delete removes the record and the file; prune follows the retention setting", () => {
  const r = saveScreenshot(base);
  const file = screenshotFile(r.id)!;
  assert.ok(deleteScreenshot(r.id));
  assert.equal(getScreenshot(r.id), null);
  assert.equal(fs.existsSync(file), false);

  saveScreenshotDays(5); // below the minimum, so 30
  assert.equal(screenshotDays(), 30);
  const old = saveScreenshot({ ...base, now: Date.now() - 31 * 86_400_000 });
  const fresh = saveScreenshot(base);
  assert.ok(pruneScreenshots() >= 1);
  assert.equal(getScreenshot(old.id), null);
  assert.ok(getScreenshot(fresh.id));
});

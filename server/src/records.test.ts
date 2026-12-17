// Tests for records.ts (the kept search and AI chatbot history: search, CSV export) and keep.ts. Run just this file:
// npx tsx --test src/records.test.ts   (a fresh in-memory database)
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { text } from "node:stream/consumers";

process.env.DB_PATH = ":memory:";
const { db } = await import("./db.js");
const rc = await import("./records.js");
const { saveAiSettings } = await import("./ai-check.js");
const { saveReportSettings, recordSearch, pruneFilterEvents, reportSettings } = await import("./filtering.js");

const DAY = 86_400_000;
const csv = async (kind: "prompts" | "searches", shape: "rows" | "summary", o: any = {}) =>
  (await text(rc.exportCsv(kind, shape, o).stream)).replace(/^\uFEFF/, "").trim().split("\r\n");
const addPrompt = (email: string, site: string, t: string, at: number, flagged = 0) =>
  db.prepare("INSERT INTO ai_prompts (at, email, class_id, site, text, flagged) VALUES (?, ?, NULL, ?, ?, ?)").run(at, email, site, t, flagged);

beforeEach(() => {
  db.exec("DELETE FROM ai_prompts; DELETE FROM filter_searches; DELETE FROM directory_students; DELETE FROM settings WHERE key = 'filter.report'");
  saveAiSettings({ timeZone: "America/Denver" });
});

test("cleanKeepDays: 0 is forever, otherwise 7 to 3650 days", () => {
  assert.equal(rc.cleanKeepDays(undefined, 5), 5);
  assert.equal(rc.cleanKeepDays(0), 0);
  assert.equal(rc.cleanKeepDays("-3"), 0);
  assert.equal(rc.cleanKeepDays(2), 7);
  assert.equal(rc.cleanKeepDays(99999), 3650);
  assert.equal(rc.cleanKeepDays("365"), 365);
});

test("zoneMidnight finds local midnight, also across a clock change", () => {
  assert.equal(new Date(rc.zoneMidnight("2026-12-16", "America/Denver")).toISOString(), "2026-12-16T07:00:00.000Z");
  assert.equal(new Date(rc.zoneMidnight("2026-07-01", "America/Denver")).toISOString(), "2026-07-01T06:00:00.000Z");
  assert.equal(new Date(rc.zoneMidnight("2026-03-08", "America/Denver")).toISOString(), "2026-03-08T07:00:00.000Z");
  assert.equal(new Date(rc.zoneMidnight("2026-12-16", "UTC")).toISOString(), "2026-12-16T00:00:00.000Z");
});

test("csvCell quotes commas, quotes and new lines, and defuses formulas", () => {
  assert.equal(rc.csvCell("plain"), "plain");
  assert.equal(rc.csvCell('say "hi", ok'), '"say ""hi"", ok"');
  assert.equal(rc.csvCell("two\nlines"), '"two\nlines"');
  assert.equal(rc.csvCell("=HYPERLINK(\"x\")"), `"'=HYPERLINK(""x"")"`);
  assert.equal(rc.csvCell("-1+2"), "'-1+2");
  assert.equal(rc.csvCell(null), "");
});

test("listPrompts filters by words, student, site and local dates, newest first, with a total and paging", () => {
  db.prepare("INSERT INTO directory_students (email, name, ou_path, active, synced_at) VALUES ('ann@s.test', 'Ann Lee', '/', 1, 0)").run();
  const t = Date.parse("2026-12-16T17:00:00Z"); // 10 AM in Denver
  addPrompt("ann@s.test", "chatgpt.com", "Explain photosynthesis", t);
  addPrompt("ann@s.test", "gemini.google.com", "write my essay", t + DAY);
  addPrompt("bob@s.test", "chatgpt.com", "100% of 50_ is?", t + 2 * DAY);
  let r = rc.listPrompts({});
  assert.equal(r.total, 3);
  assert.deepEqual(r.rows.map((x: any) => x.email), ["bob@s.test", "ann@s.test", "ann@s.test"]);
  assert.equal(r.rows[1].name, "Ann Lee");
  assert.equal(r.rows[1].siteName, "Gemini");
  assert.equal(rc.listPrompts({ q: "PHOTO" }).total, 1);
  assert.equal(rc.listPrompts({ q: "100%" }).total, 1, "% is a letter, not a wildcard");
  assert.equal(rc.listPrompts({ q: "0%" }).total, 1);
  assert.equal(rc.listPrompts({ q: "_" }).total, 1);
  assert.equal(rc.listPrompts({ email: "ANN@s.test" }).total, 2);
  assert.equal(rc.listPrompts({ email: "bo" }).total, 1);
  assert.equal(rc.listPrompts({ site: "chatgpt.com" }).total, 2);
  assert.equal(rc.listPrompts({ from: "2026-12-17", to: "2026-12-17" }).total, 1);
  assert.equal(rc.listPrompts({ from: "2026-12-17" }).total, 2);
  assert.equal(rc.listPrompts({ to: "2026-12-16" }).total, 1);
  r = rc.listPrompts({ limit: 2 });
  assert.equal(r.rows.length, 2);
  const older = rc.listPrompts({ before: r.next, limit: 2 });
  assert.deepEqual(older.rows.map((x: any) => x.text), ["Explain photosynthesis"]);
  assert.equal(older.total, 3, "the total ignores paging");
  assert.equal(older.next, null);
});

test("prompt export: every row oldest first in the school's time zone, and a summary per student with per-site counts", async () => {
  const t = Date.parse("2026-12-16T17:05:09Z");
  addPrompt("ann@s.test", "chatgpt.com", 'He said "hi", then\nleft', t);
  addPrompt("ann@s.test", "gemini.google.com", "=1+1", t + DAY, 1);
  addPrompt("bob@s.test", "chatgpt.com", "hello", t + 2 * DAY);
  const rows = await csv("prompts", "rows");
  assert.equal(rows[0], "Date,Time,Time zone,Student email,Student name,Class,AI site,Site address,Message,Flagged by safety check");
  assert.equal(rows[1], '2026-12-16,10:05:09,America/Denver,ann@s.test,,,ChatGPT,chatgpt.com,"He said ""hi"", then\nleft",no');
  assert.equal(rows[2], "2026-12-17,10:05:09,America/Denver,ann@s.test,,,Gemini,gemini.google.com,'=1+1,yes");
  assert.equal((await csv("prompts", "rows", { email: "bob@s.test" })).length, 2);
  const sum = await csv("prompts", "summary");
  assert.equal(sum[0], "Student email,Student name,Messages,Days used,First,Last,Flagged by safety check,ChatGPT (messages),Gemini (messages)");
  assert.equal(sum[1], "ann@s.test,,2,2,2026-12-16 10:05:09,2026-12-17 10:05:09,1,1,1");
  assert.equal(sum[2], "bob@s.test,,1,1,2026-12-18 10:05:09,2026-12-18 10:05:09,0,1,0");
  assert.match(rc.exportCsv("prompts", "summary", {}).filename, /^ai-chatbot-summary-all-students-\d{4}-\d\d-\d\d\.csv$/);
  assert.match(rc.exportCsv("searches", "rows", { email: "Ann@s.test" }).filename, /^searches-history-ann-/);
});

test("search history: kept forever by default, a set number of days prunes, export and summary", async () => {
  saveReportSettings({ searches: true }, "admin@s.test");
  assert.equal(reportSettings().searchKeepDays, 0);
  const now = Date.now();
  recordSearch("ann@s.test", "www.google.com", "volcano facts", now - 400 * DAY);
  recordSearch("ann@s.test", "www.youtube.com", "volcano video", now - DAY);
  recordSearch("bob@s.test", "www.google.com", "math help", now);
  pruneFilterEvents(now);
  assert.equal(rc.listSearchRecords({}).total, 3, "forever keeps the old one");
  assert.equal(rc.listSearchRecords({ site: "www.youtube.com" }).total, 1);
  assert.equal(rc.listSearchRecords({ q: "volcano", email: "ann@s.test" }).total, 2);
  const rows = await csv("searches", "rows");
  assert.equal(rows[0], "Date,Time,Time zone,Student email,Student name,Searched on,Searched for");
  assert.match(rows[1], /,ann@s\.test,,google\.com,volcano facts$/);
  const sum = await csv("searches", "summary");
  assert.equal(sum[0], "Student email,Student name,Searches,Days used,First,Last,google.com (searches),youtube.com (searches)");
  assert.match(sum[1], /^ann@s\.test,,2,2,.*,1,1$/);
  // Keeping 365 days drops the 400-day-old search; saving without the field keeps the setting.
  saveReportSettings({ searches: true, searchKeepDays: 365 }, "admin@s.test");
  saveReportSettings({ searches: true, visits: true }, "admin@s.test");
  assert.equal(reportSettings().searchKeepDays, 365);
  pruneFilterEvents(now);
  assert.equal(rc.listSearchRecords({}).total, 2);
  assert.deepEqual(rc.recordSites().searches.map((s) => s.name).sort(), ["google.com", "youtube.com"]);
});

test("exportDetail says what was exported, for the activity log", () => {
  assert.equal(rc.exportDetail("prompts", "summary", { email: "Ann@S.test", from: "2026-09-01" }), "AI chatbot history, summary per student, student ann@s.test, 2026-09-01 to today");
  assert.equal(rc.exportDetail("searches", "rows", {}), "search history, every row, all students");
});

test("student lookup: find by name words or email; one timeline of searches and AI chats, newest first, with paging", async () => {
  db.prepare("INSERT INTO directory_students (email, name, ou_path, active, synced_at) VALUES ('ann@s.test', 'Ann Marie Lee', '/', 1, 0), ('bob@s.test', 'Bob Ray', '/', 1, 0)").run();
  const t = Date.parse("2026-12-16T17:00:00Z");
  addPrompt("ann@s.test", "chatgpt.com", "write my essay", t);
  db.prepare("INSERT INTO filter_searches (at, email, engine, query) VALUES (?, ?, ?, ?)").run(t + 1000, "ann@s.test", "www.google.com", "essay help");
  db.prepare("INSERT INTO filter_searches (at, email, engine, query) VALUES (?, ?, ?, ?)").run(t + 2000, "bob@s.test", "www.google.com", "bob search");
  addPrompt("ann@s.test", "claude.ai", "second question", t + DAY, 1);
  addPrompt("zed@s.test", "claude.ai", "not in the directory", t);
  assert.deepEqual(rc.findStudents("a"), [], "two letters at least");
  const f = rc.findStudents("ann lee");
  assert.deepEqual(f, [{ email: "ann@s.test", name: "Ann Marie Lee", prompts: 2, searches: 1 }]);
  assert.equal(rc.findStudents("zed")[0].email, "zed@s.test", "found from kept history too");
  assert.equal(rc.studentTimeline({ email: "ann" }), null, "a whole email only");
  const tl = rc.studentTimeline({ email: "Ann@s.test" })!;
  assert.equal(tl.name, "Ann Marie Lee");
  assert.deepEqual([tl.prompts, tl.searches], [2, 1]);
  assert.deepEqual(tl.rows.map((r) => `${r.kind}:${r.text}`), ["ai:second question", "search:essay help", "ai:write my essay"]);
  assert.equal(tl.rows[0].flagged, true);
  assert.equal(tl.rows[1].siteName, "google.com");
  assert.deepEqual(rc.studentTimeline({ email: "ann@s.test", q: "ESSAY" })!.rows.length, 2);
  assert.deepEqual(rc.studentTimeline({ email: "ann@s.test", type: "search" })!.rows.map((r) => r.text), ["essay help"]);
  assert.equal(rc.studentTimeline({ email: "ann@s.test", from: "2026-12-17" })!.rows.length, 1);
  const p1 = rc.studentTimeline({ email: "ann@s.test", limit: 2 })!;
  assert.ok(p1.next);
  const p2 = rc.studentTimeline({ email: "ann@s.test", limit: 2, before: p1.next! })!;
  assert.deepEqual(p2.rows.map((r) => r.text), ["write my essay"]);
  assert.equal(p2.next, null);
  const lines = (await text(rc.exportStudentCsv({ email: "ann@s.test" })!.stream)).replace(/^\uFEFF/, "").trim().split("\r\n");
  assert.equal(lines[0], "Date,Time,Time zone,Student email,Student name,Type,Site,Searched for or sent to AI,Class,Flagged by safety check");
  assert.equal(lines.length, 4);
  assert.equal(lines[1], "2026-12-16,10:00:00,America/Denver,ann@s.test,Ann Marie Lee,AI chatbot,ChatGPT,write my essay,,no");
  assert.equal(lines[2], "2026-12-16,10:00:01,America/Denver,ann@s.test,Ann Marie Lee,Search,google.com,essay help,,");
  assert.ok(!lines.join().includes("bob"), "only that student");
  assert.equal(rc.exportStudentCsv({ email: "" }), null);
});

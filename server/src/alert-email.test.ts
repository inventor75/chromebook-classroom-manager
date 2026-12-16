// Tests for alert-email.ts (node:test, run through tsx). Run just this file: npx tsx --test src/alert-email.test.ts
// Uses a fresh in-memory database and a fake sender, so no email ever leaves.
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.DB_PATH = ":memory:";
process.env.PUBLIC_URL = "https://classroom.example";
const { db } = await import("./db.js");
const m = await import("./alert-email.js");
const { logConcerning, saveConcerningSettings } = await import("./concerning.js");
const { logFilterEvent } = await import("./filtering.js");
const { setHandled } = await import("./counselor.js");

const sent: { to: string; subject: string; text: string; html: string }[] = [];
let fail = false;
m.setSendFn(async (mail) => {
  if (fail) throw Object.assign(new Error("535-5.7.8 Username and Password not accepted"), { responseCode: 535 });
  sent.push(mail);
});
const ZONE = "America/Denver";
const at = (iso: string) => new Date(iso).getTime(); // a UTC time
const hit = (email: string, category: string, when: number, source = "search") =>
  logConcerning({ email, classId: null, category, term: "secretword", source, url: "https://google.com/search?q=secretword", title: "secret title" }, when);

db.prepare("INSERT INTO users (email, role, created_at) VALUES ('c1@test', 'counselor', 1), ('c2@test', 'counselor', 1), ('a@test', 'admin', 1), ('t@test', 'teacher', 1)").run();

test("High covers self-harm, violence, abuse and minors only", () => {
  for (const c of ["Self-harm", "Violence", "Violence or threats", "Abuse or danger", "Sexual content involving minors"]) assert.ok(m.isHigh(c), c);
  for (const c of ["Drugs", "Drugs or illegal acts", "Adult", "Gambling", "Harassment or hate", "Dating"]) assert.equal(m.isHigh(c), false, c);
});

test("the sender password is write-only and an address is required", () => {
  assert.equal(m.senderReady(), false);
  assert.throws(() => m.saveSender({ from: "not an address" }));
  const r = m.saveSender({ from: "Alerts@School.test", password: "abcd efgh ijkl mnop", timeZone: ZONE });
  assert.equal(r.from, "alerts@school.test");
  assert.equal(r.passwordSet, true);
  assert.ok(!JSON.stringify(r).includes("abcd"));
  assert.equal(m.senderReady(), true);
});

test("the email holds no student details", () => {
  const mail = m.buildMail("c1@test", [{ at: at("2026-12-16T20:09:00Z"), high: true }], ZONE, at("2026-12-16T20:10:00Z"));
  assert.equal(mail.subject, "New safety alert (High)");
  assert.match(mail.text, /High at 1:09 PM/);
  assert.match(mail.text, /https:\/\/classroom\.example\/#alerts/);
  const two = m.buildMail("c1@test", [{ at: 1, high: false }, { at: 2, high: true }], ZONE, 3);
  assert.equal(two.subject, "2 new safety alerts (1 High)");
});

test("first run only sets the cursors: old alerts are never emailed", async () => {
  hit("old@test", "Self-harm", Date.now() - 60_000);
  m.savePrefs("c1@test", { enabled: true, which: "all", timing: "now" });
  const r = await m.tick();
  assert.equal(r.queued, 0);
  assert.equal(sent.length, 0);
});

test("right away: one email per tick for everything new, every source, no student details", async () => {
  saveConcerningSettings({ enabled: true });
  const now = Date.now();
  hit("kid1@test", "Self-harm", now - 3000);
  hit("kid2@test", "Violence or threats", now - 2000, "ai");
  hit("kid3@test", "Drugs", now - 1000, "prompt");
  logFilterEvent("kid4@test", "blocked", "https://example.com/how-to-kill-myself", "", now - 500); // word "kill myself"
  logFilterEvent("kid5@test", "blocked", "https://games.example/play", "", now - 400); // ordinary block: no alert
  const r = await m.tick(now);
  assert.equal(r.sent, 1);
  assert.equal(sent.length, 1);
  const mail = sent[0];
  assert.equal(mail.to, "c1@test");
  assert.equal(mail.subject, "4 new safety alerts (3 High)");
  for (const bad of ["kid", "secret", "example.com", "Self-harm", "Drugs", "kill"]) {
    assert.ok(!mail.text.includes(bad) && !mail.html.includes(bad), `email mentions ${bad}`);
  }
  assert.equal(Number((db.prepare("SELECT COUNT(*) AS n FROM alert_email_queue").get() as any).n), 0);
});

test("High only, teachers never, and handled alerts are left out", async () => {
  sent.length = 0;
  m.savePrefs("c2@test", { enabled: true, which: "high", timing: "now" });
  m.savePrefs("t@test", { enabled: true }); // a teacher can't get these
  const now = Date.now();
  hit("kid6@test", "Drugs", now - 100);
  await m.tick(now);
  assert.deepEqual(sent.map((s) => s.to), ["c1@test"]);
  sent.length = 0;
  hit("kid7@test", "Self-harm", now);
  const id = Number((db.prepare("SELECT MAX(id) AS id FROM concerning_log").get() as any).id);
  m.savePrefs("c1@test", { timing: "daily", dailyAt: "23:59" }); // c1 now waits
  await m.tick(now);
  assert.deepEqual(sent.map((s) => s.to), ["c2@test"]);
  assert.equal(Number((db.prepare("SELECT COUNT(*) AS n FROM alert_email_queue WHERE user_email = 'c1@test'").get() as any).n), 1);
  setHandled("concern", id, true, "c2@test");
  await m.tick(now);
  assert.equal(Number((db.prepare("SELECT COUNT(*) AS n FROM alert_email_queue WHERE user_email = 'c1@test'").get() as any).n), 0);
  m.savePrefs("c1@test", { timing: "now" });
  m.savePrefs("c2@test", { enabled: false });
});

test("timing: 15 minutes, daily, quiet hours across midnight", () => {
  const base = { enabled: true, which: "all" as const, dailyAt: "07:00", quietOn: false, quietStart: "20:00", quietEnd: "07:00" };
  const noon = at("2026-12-16T19:00:00Z"); // 12:00 in Denver
  assert.equal(m.dueNow({ ...base, timing: "15m" }, noon - 10 * 60_000, noon, ZONE), false);
  assert.equal(m.dueNow({ ...base, timing: "15m" }, noon - 16 * 60_000, noon, ZONE), true);
  assert.equal(m.dueNow({ ...base, timing: "daily" }, at("2026-12-15T15:00:00Z"), noon, ZONE), true); // yesterday 8 AM
  assert.equal(m.dueNow({ ...base, timing: "daily" }, at("2026-12-16T14:30:00Z"), noon, ZONE), false); // already sent today at 7:30
  assert.equal(m.dueNow({ ...base, timing: "daily" }, 0, at("2026-12-16T13:00:00Z"), ZONE), false); // 6 AM: not yet
  const night = at("2026-12-17T05:00:00Z"); // 10 PM Denver
  const early = at("2026-12-17T13:00:00Z"); // 6 AM Denver
  const morning = at("2026-12-17T14:30:00Z"); // 7:30 AM Denver
  const q = { ...base, timing: "now" as const, quietOn: true };
  assert.equal(m.inQuiet(q, night, ZONE), true);
  assert.equal(m.inQuiet(q, early, ZONE), true);
  assert.equal(m.inQuiet(q, morning, ZONE), false);
  assert.equal(m.inQuiet(q, noon, ZONE), false);
  assert.equal(m.dueNow(q, 0, night, ZONE), false);
});

test("a failed send keeps the alerts, shows the error and retries after 5 minutes", async () => {
  sent.length = 0;
  fail = true;
  const now = Date.now();
  hit("kid8@test", "Self-harm", now);
  const r = await m.tick(now);
  assert.equal(r.failed, 1);
  assert.match(m.getPrefs("c1@test").lastError, /app password/);
  fail = false;
  assert.equal((await m.tick(now + 60_000)).sent, 0); // still waiting for the retry
  assert.equal((await m.tick(now + 6 * 60_000)).sent, 1);
  assert.equal(m.getPrefs("c1@test").lastError, "");
});

test("test email: needs an address and a ready sender", async () => {
  sent.length = 0;
  await assert.rejects(m.sendTest("nope"));
  await m.sendTest("c1@school.test");
  assert.equal(sent[0].subject, "Test: Classroom Manager alert emails");
  m.saveSender({ clearPassword: true });
  await assert.rejects(m.sendTest("c1@school.test"), /app password/);
});

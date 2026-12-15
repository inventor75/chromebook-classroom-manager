// Tests for chat.ts (node:test, run through tsx). Run all: cd server && npm test.
// Run just this file: npx tsx --test src/chat.test.ts   (uses a fresh in-memory database, never classroom.db)
import { test } from "node:test";
import assert from "node:assert/strict";

import * as nodefs from "node:fs";
import * as nodeos from "node:os";
import * as nodepath from "node:path";

process.env.DB_PATH = ":memory:";
process.env.MESSAGE_ARCHIVE_DIR = nodefs.mkdtempSync(nodepath.join(nodeos.tmpdir(), "arch0-")); // tests never write into the project folder
await import("./db.js");
const { addChat, allowStudentChat, awaitingReply, chatLogDays, chatRecipients, cleanChatText, clearChat, getChat, lastChatClass, listChatLog, logChat, pruneChat, pruneChatLog, saveChatLogDays, studentChat } = await import("./chat.js");

test("a thread keeps order and flags a student who is waiting for an answer", () => {
  addChat(1, "a@x", { from: "student", text: "help", by: "", at: 1 });
  assert.deepEqual(awaitingReply(1, ["a@x", "b@x"]), ["a@x"]);
  assert.deepEqual(awaitingReply(2, ["a@x"]), []); // another class doesn't see it
  addChat(1, "a@x", { from: "teacher", text: "coming", by: "Ms T", at: 2 });
  assert.deepEqual(awaitingReply(1, ["a@x"]), []); // answered
  assert.deepEqual(getChat(1, "a@x").map((m) => m.text), ["help", "coming"]);
});

test("each class has its own conversation; the student sees all of theirs", () => {
  addChat(10, "s@x", { from: "teacher", text: "period 1", by: "Ms A", at: 100 });
  addChat(20, "s@x", { from: "teacher", text: "period 2", by: "Mr B", at: 200 });
  addChat(10, "s@x", { from: "student", text: "ok A", by: "", at: 300 });
  assert.deepEqual(getChat(10, "s@x").map((m) => m.text), ["period 1", "ok A"]);
  assert.deepEqual(getChat(20, "s@x").map((m) => m.text), ["period 2"]);
  assert.deepEqual(studentChat("s@x").map((m) => m.text), ["period 1", "period 2", "ok A"]);
  assert.equal(lastChatClass("s@x"), 10);
  clearChat(10); // End class in period 1
  assert.deepEqual(getChat(10, "s@x"), []);
  assert.deepEqual(studentChat("s@x").map((m) => m.text), ["period 2"]);
  clearChat(20);
  assert.equal(lastChatClass("s@x"), undefined);
});

test("clearing and pruning forget conversations", () => {
  addChat(1, "c@x", { from: "student", text: "hi", by: "", at: 1000 });
  pruneChat(3600_000, 1000 + 1800_000);
  assert.equal(getChat(1, "c@x").length, 1); // not idle long enough
  pruneChat(3600_000, 1000 + 7200_000);
  assert.equal(getChat(1, "c@x").length, 0);
  addChat(3, "d@x", { from: "student", text: "hi", by: "", at: Date.now() });
  clearChat(3);
  assert.equal(getChat(3, "d@x").length, 0);
});

test("a thread is capped at 100 messages", () => {
  for (let i = 0; i < 130; i++) addChat(1, "e@x", { from: "student", text: String(i), by: "", at: i });
  const t = getChat(1, "e@x");
  assert.equal(t.length, 100);
  assert.equal(t[0].text, "30");
});

test("text is cleaned and students are rate limited", () => {
  assert.equal(cleanChatText("  hello \n\n  there ", 50), "hello there");
  assert.equal(cleanChatText("abcdef", 3), "abc");
  assert.equal(cleanChatText(42, 3), "");
  const times: number[] = [];
  for (let i = 0; i < 6; i++) assert.equal(allowStudentChat(times, 1000 + i), true);
  assert.equal(allowStudentChat(times, 1010), false);
  assert.equal(allowStudentChat(times, 1000 + 61_000), true); // a minute later
});

test("the message log keeps both directions, filters by student and prunes by age", () => {
  logChat({ student: "kid@x", teacher: "", sender: "student", classId: null, text: "help" }, 1_000);
  logChat({ student: "kid@x", teacher: "t@x", sender: "teacher", classId: null, text: "coming" }, 2_000);
  logChat({ student: "other@x", teacher: "", sender: "student", classId: null, text: "hi" }, 3_000);
  const all = listChatLog();
  assert.deepEqual(all.map((m) => m.text), ["hi", "coming", "help"]); // newest first
  assert.deepEqual(listChatLog({ student: "kid" }).map((m) => m.sender), ["teacher", "student"]);
  assert.equal(listChatLog({ student: "%" }).length, 3); // a wildcard typed in the filter is not a wildcard
  assert.equal(listChatLog({ before: all[0].id }).length, 2);
  saveChatLogDays(30);
  assert.equal(chatLogDays(), 30);
  assert.equal(pruneChatLog(30 * 86_400_000 + 1_500), 1); // the cutoff lands at 1500, so only the oldest goes
  assert.equal(listChatLog().length, 2);
});

test("every message is also appended to a permanent text file that nothing deletes", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arch-"));
  process.env.MESSAGE_ARCHIVE_DIR = dir;
  const a = await import("./archive.js");
  logChat({ student: "kid@x", teacher: "t@x", sender: "teacher", classId: null, text: "Come see me\nafter class" }, Date.UTC(2026, 11, 4, 17, 21, 3));
  logChat({ student: "kid@x", teacher: "", sender: "student", classId: null, text: "ok" }, Date.UTC(2026, 11, 4, 17, 22, 0));
  logChat({ student: "kid@x", teacher: "t@x", sender: "teacher", classId: null, text: "Eyes up front", kind: "lock screen" }, Date.UTC(2027, 0, 2, 9, 0, 0));
  const info = a.archiveInfo();
  assert.deepEqual(info.files.map((f) => f.name), ["messages-2027-01.txt", "messages-2026-12.txt"]); // one file per month
  const dec = fs.readFileSync(path.join(dir, "messages-2026-12.txt"), "utf8").trim().split("\n");
  assert.equal(dec.length, 2);
  assert.equal(dec[0], "2026-12-04T17:21:03.000Z | no class | teacher t@x -> student kid@x | Come see me after class");
  assert.match(dec[1], /student kid@x -> teachers \| ok$/);
  assert.match(fs.readFileSync(path.join(dir, "messages-2027-01.txt"), "utf8"), /\[lock screen\] Eyes up front/);
  // pruning the searchable log never touches the files
  pruneChatLog(Date.now() + 3650 * 86_400_000);
  assert.equal(listChatLog().length, 0);
  assert.equal(a.archiveInfo().files.length, 2);
  // only our own file names can be fetched
  assert.equal(a.archivePath("../../etc/passwd"), null);
  assert.ok(a.archivePath("messages-2026-12.txt"));
  // a folder that can't be written is reported, not hidden
  process.env.MESSAGE_ARCHIVE_DIR = path.join(dir, "messages-2026-12.txt", "nope");
  assert.equal(a.archiveMessage({ student: "k@x", teacher: "", sender: "student", classId: null, text: "x" }), false);
  assert.notEqual(a.archiveInfo().lastError, "");
  fs.rmSync(dir, { recursive: true, force: true });
  delete process.env.MESSAGE_ARCHIVE_DIR;
});

test("teachers can turn student chat off per class or per student", async () => {
  const { chatOff, setChatOff, chatPermission } = await import("./chat.js");
  assert.equal(chatPermission([1], "a@x.org").allowed, true);
  setChatOff("class", 1, true);
  assert.equal(chatPermission([1], "a@x.org").allowed, false);
  // Being in another class where chat is on doesn't open the class where it's off (the bug: it used to).
  assert.deepEqual(chatPermission([1, 2], "a@x.org").open, [2]);
  assert.equal(chatPermission([1], "a@x.org").allowed, false);
  setChatOff("student", "a@x.org", true);
  assert.equal(chatPermission([2], "a@x.org").allowed, false); // off for this student: every class
  assert.equal(chatPermission([2], "b@x.org").allowed, true); // another student in class 2
  setChatOff("class", 1, false); setChatOff("student", "a@x.org", false);
  assert.deepEqual(chatOff(), { classes: [], students: [] });
});

test("chat off: one reply per teacher message, not stacking; chat on: unlimited", async () => {
  const { setChatOff, chatPermission, grantReply, useReply, clearReplies, replyAllowances } = await import("./chat.js");
  const can = () => chatPermission([7], "r@x.org");
  // on: any number
  for (let i = 0; i < 5; i++) assert.deepEqual(can(), { open: [7], once: [], allowed: true });
  setChatOff("class", 7, true);
  assert.equal(can().allowed, false); // can't start a message
  grantReply(7, "r@x.org");
  assert.deepEqual(can(), { open: [], once: [7], allowed: true }); // the teacher wrote: one reply
  assert.equal(chatPermission([8], "r@x.org").allowed, true); // (class 8 is on anyway)
  assert.equal(chatPermission([7], "other@x.org").allowed, false); // only that student
  useReply(7, "r@x.org");
  assert.equal(can().allowed, false); // second reply refused
  grantReply(7, "r@x.org"); grantReply(7, "r@x.org"); // two teacher messages in a row...
  useReply(7, "r@x.org");
  assert.equal(can().allowed, false); // ...still just one reply
  grantReply(7, "r@x.org");
  assert.ok(replyAllowances().has("7|r@x.org")); // kept in the settings table
  clearReplies("class", 7); // chat switched on/off or the class ended
  assert.equal(can().allowed, false);
  grantReply(7, "r@x.org"); grantReply(70, "r@x.org");
  clearReplies("student", "r@x.org");
  assert.equal(replyAllowances().size, 0);
  // off for the student (not the class): a teacher message still gives one reply
  setChatOff("class", 7, false); setChatOff("student", "r@x.org", true);
  assert.equal(can().allowed, false);
  grantReply(7, "r@x.org");
  assert.deepEqual(can().once, [7]);
  setChatOff("student", "r@x.org", false); clearReplies("student", "r@x.org");
  assert.equal(can().allowed, true);
});

test("a student's message goes to the class's teacher, not an admin looking in; an admin gets it only when no teacher has it open", () => {
  const admin = { user: { role: "admin" } }, teacher = { user: { role: "teacher" } }, coteacher = { user: { role: "teacher" } };
  assert.deepEqual(chatRecipients([["a", admin], ["t", teacher]]), [["t", teacher]]);
  assert.deepEqual(chatRecipients([["t", teacher], ["a", admin], ["c", coteacher]]), [["t", teacher], ["c", coteacher]]);
  assert.deepEqual(chatRecipients([["a", admin]]), [["a", admin]]); // no teacher running it: the admin gets it
  assert.deepEqual(chatRecipients([]), []);
});

// Short text chats between a teacher and one student. The live conversation is kept in memory, one thread per CLASS and
// student, so a teacher only ever sees what was said in the class they have open (never another class's or another
// teacher's class's conversation). A thread is forgotten when its class ends (End class, or the class session going
// idle), after a few hours of quiet, or when the server restarts. Every message is ALSO written to the message log
// (chat_log) that only admins can read and search. That log is pruned after the number of days set in Settings (90 by
// default); the permanent text archive in archive.ts is never pruned.
//
// Live side: index.ts (teacher {type:"chat"/"announce"}, student {type:"chat"/"reply"/"chatHistory"}, onStudentChat).
// Admin side: routes.ts /api/chat-log and /api/chat-archive. Extension side: the toolbar pop-up (popup.js) and the
// message window (announce.js), which both show the student's conversation as bubbles.
import { db } from "./db.js";
import { getSetting, setSetting } from "./config.js";
import { archiveMessage } from "./archive.js";
export interface ChatMsg {
  from: "student" | "teacher";
  text: string;
  by: string; // teacher's name (empty for a student)
  at: number;
}

const MAX_PER_STUDENT = 100;
type ClassKey = number | null; // null: a teacher with no class open (rare)
const keyOf = (classId: ClassKey, email: string) => `${classId ?? "-"}|${email}`;
const threads = new Map<string, { classId: ClassKey; email: string; msgs: ChatMsg[] }>(); // oldest message first

/** Adds a message to the student's live thread in this class (in memory only; logChat is what keeps a record). */
export function addChat(classId: ClassKey, email: string, msg: ChatMsg): ChatMsg {
  const k = keyOf(classId, email);
  const t = threads.get(k) ?? { classId, email, msgs: [] };
  t.msgs.push(msg);
  if (t.msgs.length > MAX_PER_STUDENT) t.msgs.splice(0, t.msgs.length - MAX_PER_STUDENT);
  threads.set(k, t);
  return msg;
}

/** The conversation with one student in one class (what that class's teacher sees). */
export const getChat = (classId: ClassKey, email: string): ChatMsg[] => threads.get(keyOf(classId, email))?.msgs ?? [];

/** Everything this student said or was told in their live threads, oldest first (what the student sees). */
export function studentChat(email: string): ChatMsg[] {
  const all: ChatMsg[] = [];
  for (const t of threads.values()) if (t.email === email) all.push(...t.msgs);
  return all.sort((a, b) => a.at - b.at).slice(-MAX_PER_STUDENT);
}

/** The class of this student's most recent live thread, if any (where a message goes when no teacher is watching). */
export function lastChatClass(email: string): ClassKey | undefined {
  let best: { at: number; classId: ClassKey } | undefined;
  for (const t of threads.values()) {
    const at = t.email === email ? t.msgs.at(-1)?.at : undefined;
    if (at !== undefined && (!best || at > best.at)) best = { at, classId: t.classId };
  }
  return best?.classId;
}

/** Students (of this class) whose last message is their own: they wrote and no teacher has answered yet. */
export function awaitingReply(classId: ClassKey, emails: Iterable<string>): string[] {
  const out: string[] = [];
  for (const e of emails) if (getChat(classId, e).at(-1)?.from === "student") out.push(e);
  return out;
}

/** Forgets every live thread of this class (End class). The log and archive keep their copies. */
export function clearChat(classId: ClassKey) {
  for (const [k, t] of threads) if (t.classId === classId) threads.delete(k);
}

/** Forgets conversations with nothing new for `idleMs`. */
export function pruneChat(idleMs = 3 * 3600_000, now = Date.now()) {
  for (const [k, t] of threads) if (now - (t.msgs.at(-1)?.at ?? 0) > idleMs) threads.delete(k);
}

/** Cleans what a person typed: one trimmed line of at most `max` characters. */
export const cleanChatText = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");

/** A student may send 6 messages a minute. Returns false when this one is too many. */
export function allowStudentChat(times: number[], now = Date.now()): boolean {
  while (times.length && now - times[0] > 60_000) times.shift();
  if (times.length >= 6) return false;
  times.push(now);
  return true;
}

// ---- teachers turning student chat off (per class or per student) ----
// Stored as one setting so it survives restarts. "Off" only stops a student starting or answering a chat; teachers can
// still message students.
interface ChatOff { classes: number[]; students: string[] }
export function chatOff(): ChatOff {
  try {
    const v = JSON.parse(getSetting("chat.off") ?? "{}");
    return { classes: Array.isArray(v.classes) ? v.classes.filter((x: unknown) => Number.isInteger(x)) : [], students: Array.isArray(v.students) ? v.students.filter((x: unknown) => typeof x === "string") : [] };
  } catch { return { classes: [], students: [] }; }
}
export function setChatOff(scope: "class" | "student", key: number | string, off: boolean) {
  const c = chatOff();
  const list: (number | string)[] = scope === "class" ? c.classes : c.students;
  const i = list.indexOf(key);
  if (off && i < 0) list.push(key);
  if (!off && i >= 0) list.splice(i, 1);
  setSetting("chat.off", JSON.stringify(c));
}

// ---- "one reply" while chat is off ----
// With student chat off (for the class, or for that student) a student can't start a message. When a teacher (or an
// admin) sends that student a one-to-one message, the student may send exactly ONE reply in that class; the reply uses
// it up, and the next teacher message gives one again (two teacher messages in a row still give just one). A
// class-wide or group announcement does NOT give replies (it would unlock the whole class at once). Turning chat on or
// off for the class/student, or the class ending, clears them. Kept in the settings table ("chat.replyOk", a list of
// "classId|email") so a server restart doesn't take an answer away from a student who was just asked something.
const REPLY_KEY = "chat.replyOk";
const replyKey = (classId: ClassKey, email: string) => `${classId ?? "-"}|${email}`;
export function replyAllowances(): Set<string> {
  try {
    const v = JSON.parse(getSetting(REPLY_KEY) ?? "[]");
    return new Set(Array.isArray(v) ? v.filter((x: unknown) => typeof x === "string") : []);
  } catch { return new Set(); }
}
function saveReplies(r: Set<string>) { setSetting(REPLY_KEY, JSON.stringify([...r].slice(-5000))); }
/** A teacher wrote to this student one-to-one in this class: they may answer once, even with chat off. */
export function grantReply(classId: ClassKey, email: string) {
  const r = replyAllowances();
  if (r.has(replyKey(classId, email))) return;
  r.add(replyKey(classId, email));
  saveReplies(r);
}
/** The student sent their one reply in this class. */
export function useReply(classId: ClassKey, email: string) {
  const r = replyAllowances();
  if (r.delete(replyKey(classId, email))) saveReplies(r);
}
/** Forgets the waiting replies of a class (chat switched on/off for it, or the class ended) or of one student. */
export function clearReplies(scope: "class" | "student", key: number | string) {
  const r = replyAllowances();
  let changed = false;
  for (const k of r) {
    const i = k.indexOf("|");
    const hit = scope === "class" ? k.slice(0, i) === String(key) : k.slice(i + 1) === key;
    if (hit) { r.delete(k); changed = true; }
  }
  if (changed) saveReplies(r);
}

/** Whether chat is switched off for this student's messages to this class (for them, or for the class). */
export const chatIsOff = (classId: ClassKey, email: string, c: ChatOff = chatOff()) =>
  c.students.includes(email) || (classId !== null && c.classes.includes(classId));

/**
 * Of the classes a student's message would go to, which may take it: `open` (chat on: any number of messages) and
 * `once` (chat off, but a teacher's message there is waiting for its one reply). A class in neither is closed.
 */
export function chatPermission(classIds: ClassKey[], email: string, c: ChatOff = chatOff(), r: Set<string> = replyAllowances()) {
  const open: ClassKey[] = [], once: ClassKey[] = [];
  for (const id of classIds) {
    if (!chatIsOff(id, email, c)) open.push(id);
    else if (r.has(replyKey(id, email))) once.push(id);
  }
  return { open, once, allowed: open.length + once.length > 0 };
}
export const CHAT_OFF_ERROR = "Your teacher has chat turned off. You can reply once when your teacher messages you.";

// ---- the admin-only message log ----
export interface ChatLogEntry { id: number; at: number; student: string; teacher: string; sender: "student" | "teacher"; classId: number | null; className: string | null; text: string }

export type ChatKind = "chat" | "announcement" | "lock screen";

/** Records one message: first in the permanent text archive (see archive.ts), then in the searchable log. */
export function logChat(e: { student: string; teacher: string; sender: "student" | "teacher"; classId: number | null; text: string; kind?: ChatKind }, now = Date.now()) {
  const text = (e.kind && e.kind !== "chat" ? `[${e.kind}] ` : "") + e.text;
  archiveMessage({ student: e.student, teacher: e.teacher, sender: e.sender, classId: e.classId, text }, now);
  db.prepare("INSERT INTO chat_log (at, student, teacher, sender, class_id, text) VALUES (?, ?, ?, ?, ?, ?)")
    .run(now, e.student, e.teacher.slice(0, 200), e.sender, e.classId, text.slice(0, 600));
}

export function listChatLog(opts: { limit?: number; before?: number; student?: string } = {}): ChatLogEntry[] {
  const limit = Math.max(1, Math.min(500, opts.limit ?? 100));
  const like = opts.student ? `%${opts.student.replace(/[%_\\]/g, "")}%` : null;
  return db
    .prepare(
      `SELECT m.id, m.at, m.student, m.teacher, m.sender, m.class_id AS classId, c.name AS className, m.text
       FROM chat_log m LEFT JOIN classes c ON c.id = m.class_id
       WHERE (? IS NULL OR m.id < ?) AND (? IS NULL OR m.student LIKE ?)
       ORDER BY m.id DESC LIMIT ?`,
    )
    .all(opts.before ?? null, opts.before ?? null, like, like, limit) as unknown as ChatLogEntry[];
}

export const chatLogDays = () => {
  const n = Number(getSetting("chatlog.retentionDays") ?? 90);
  return Number.isFinite(n) ? Math.max(30, Math.min(3650, Math.round(n))) : 90;
};
export const saveChatLogDays = (v: unknown) => setSetting("chatlog.retentionDays", String(Math.max(30, Math.min(3650, Math.round(Number(v) || 90)))));

export function pruneChatLog(now = Date.now()) {
  return Number(db.prepare("DELETE FROM chat_log WHERE at < ?").run(now - chatLogDays() * 86_400_000).changes);
}

/** Of the people who have a student's class open, the ones a student's message goes to: teachers first, admins only
 *  when no teacher has it open (an admin looking in on a teacher's class shouldn't take that student's message). */
export function chatRecipients<K, T extends { user: { role: string } }>(watchers: [K, T][]): [K, T][] {
  const teachersOnly = watchers.filter(([, t]) => t.user.role !== "admin");
  return teachersOnly.length ? teachersOnly : watchers;
}

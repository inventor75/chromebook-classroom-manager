import Fastify from "fastify";
import cookie from "@fastify/cookie";
import helmet from "@fastify/helmet";
import websocket from "@fastify/websocket";
import fastifyStatic from "@fastify/static";
import { createHash, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";
import type { WebSocket } from "ws";
import { COOKIE, bootstrapAdmins, userFromToken } from "./auth.js";
import {
  classExists,
  classIdsForStudent,
  db,
  normEmail,
  visibleStudentEmails,
  watchableStudents,
  type User,
} from "./db.js";
import { registerRoutes } from "./routes.js";
import { registerFilterRoutes } from "./filter-routes.js";
import { startOnlineListScheduler } from "./online-lists.js";
import * as unblock from "./unblock.js";
import { checkHost, compileFor, logFilterEvent, pruneFilterEvents, recordSearch, recordVisit, EVENT_KINDS, type EventKind } from "./filtering.js";
import { startDirectoryScheduler } from "./directory.js";
import { getConfig } from "./config.js";
import { screenForExtension } from "./screen.js";
import { addChat, allowStudentChat, awaitingReply, cleanChatText, clearChat, getChat, logChat, pruneChat, pruneChatLog } from "./chat.js";
import { bootstrapLocalAdmin } from "./accounts.js";
import { recordSeenStudent } from "./students.js";
import { ensureStudentKey, studentKey } from "./secrets.js";
import { needsSetup, setupCode } from "./setup.js";
import { SERVER_PROTOCOL, isSupportedProtocol, parseExtVersion, parseProtocol } from "./protocol.js";
import { extensionDistDir } from "./paths.js";
import { startBackupScheduler } from "./backup.js";
import { normSites } from "./rulesets.js";
import { checkDeviceKey, deviceKeysOn, enrollDevice, enrollmentOpen, looksLikeDeviceKey, verifyGoogleToken, verifyMode } from "./security.js";
import { endSession, pruneSessions, readHistory, recordNav, runningSessions, sessionRunning, touchSession } from "./history.js";
import { concerningSettings, logConcerning, pruneConcerning, rulesForExtension, startSourceScheduler } from "./concerning.js";
import { describeStudents, logActivity, startActivityPruning } from "./activity.js";
import {
  classDeviceIds,
  classIdsForDevice,
  cleanDeviceId,
  deviceIdsVisibleTo,
  getDevice,
  recordDevice,
  redeemJoinCode,
} from "./devices.js";

const PORT = Number(getConfig("PORT", "3000"));
const sameKey = (a: unknown, b: string) => {
  const x = createHash("sha256").update(String(a ?? "")).digest();
  return timingSafeEqual(x, createHash("sha256").update(b).digest());
};
const MAX_FRAME_CHARS = 600_000;

type MonitorMode = "off" | "thumb" | "full";

/** Picture rate, size and sharpness from Settings → Screen pictures (see screen.ts). */
const frameSettings = () => screenForExtension();

interface Student {
  deviceId: string; // the extension's own random ID for this Chromebook profile (one connection each)
  hw: string; // Google Admin's device ID for the Chromebook ("" if unknown); ties it to classes by hardware
  email: string;
  connectedAt: number;
  socket: WebSocket;
  proto: number; // protocol number the extension speaks
  version: string; // the extension's own version, e.g. "0.6.0" ("unknown" if it didn't say)
  monitor: MonitorMode;
  lockKey: string; // what lock state this student's extension was last told ("" = unlocked, "?" = not told yet)
  rulesKey: string; // same idea for website rules
  rulesClassId: number | null; // the class whose website rules this student is under right now
  blockedSeen: Map<string, number>; // site -> last time a blocked visit was reported (stops a flood of alerts)
  blockedTimes: number[]; // recent blocked reports, to cap them per minute
  joinTimes: number[]; // recent join-code tries, to stop guessing
  idle: "active" | "idle" | "locked"; // from the extension (0.9.0+); "active" until it says otherwise
  health: Health | null; // last health report from the extension (0.9.0+)
  healthAt: number;
  verified: boolean; // Google confirmed the signed-in account (only when verified sign-in is on)
  historyKey: string; // whether this student's extension was last told to record history ("?" = not told yet)
  concernSeen: Map<string, number>; // term -> last time it was reported (stops repeats)
  chatTimes: number[]; // when this student last wrote to a teacher (rate limit)
  lowBattery: boolean;
  classesKey?: string; // the class names last sent to this Chromebook
  filterKey: string; // version of the school web filter last sent ("off" = filtering off, "?" = not told yet)
  filterV: string; // version the extension says it has installed ("" = none / older extension)
  incognitoAccess: boolean | null; // can the extension see incognito windows? (null = didn't say)
  filterEventTimes: number[]; // recent filter reports, to cap them per minute
  filterSeen: Map<string, number>; // "kind|host" -> last time it was logged (stops repeats)
  filterPolicy?: ReturnType<typeof compileFor>; // the compiled policy last sent (answers online-list checks)
  checkTimes: number[]; // recent online-list checks, to cap them per minute
  requestTimes: number[]; // recent unblock requests, to cap them
  approvedKey: string; // the sites a teacher opened for this student, as last sent
  visitTimes: number[]; // recent visit reports, to cap them per minute
}

/** What an extension reports about itself every 30 seconds or so (cleaned in cleanHealth). */
interface Health {
  uptimeSec: number;
  connectedSec: number;
  reconnects: number;
  errors: { at: number; what: string }[];
  locked: boolean;
  rules: string;
  oneTab: boolean;
  muted: boolean;
  battery: { level: number; charging: boolean } | null; // 0..1
  model: string;
  cpu: { cores: number; name: string } | null;
  mem: { total: number; free: number } | null; // bytes
  storage: { total: number; free: number } | null; // bytes, built-in storage
}

/** True if the student's extension is at least `min` (e.g. "0.7.0"). Unknown versions count as old. */
function extAtLeast(s: Student, min: string) {
  if (s.version === "unknown") return false;
  const a = s.version.split(".").map(Number), b = min.split(".").map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return true;
}
/** Extension version that understands messages, closing tabs, the tab list and blocked-site reports. */
const EXT_CLASSROOM_TOOLS = "0.7.0";
/** Extension version that understands mute, one-tab mode, idle status and health reports. */
const EXT_MODES = "0.9.0";
const EXT_TIMER = "0.12.0"; // countdown timer shown on students' screens
const EXT_SOUND = "0.12.0"; // sounds a teacher plays on a Chromebook, and students' replies to messages
/** Sounds a teacher can play on a Chromebook. Files live in public/sounds. */
const SOUNDS: Record<string, string> = { ding: "Ding", chime: "Chime", buzzer: "Buzzer", siren: "Siren" };
/** Extension version with page history, concerning-content checks, device keys and verified sign-in. */
const EXT_V10 = "0.10.0";

interface TeacherConn {
  user: User;
  token: string; // the login session this dashboard opened with; re-checked when accounts change
  watchClassId: number | null;
  watching: Set<string>; // student emails in the class being watched
  focus: string | null; // student currently zoomed in on
}

const students = new Map<string, Student>();
const teachers = new Map<WebSocket, TeacherConn>();

// Screen locks by class id. In memory on purpose: a server restart releases every lock.
interface LockInfo {
  message: string;
  by: string;
  className: string; // shown small on the lock screen ("Algebra 2 · Period 2")
  until: number;
}
const locks = new Map<number, LockInfo>();
// Locks on single students (by email), set from a class's live view. classId is the class it was set from, so
// only that class's teacher (or an admin) sees and releases it, and "Unlock"/"End class" there clears it.
const studentLocks = new Map<string, LockInfo & { classId: number }>();
const LOCK_MAX_MS = 60 * 60 * 1000; // locks always expire so a forgotten lock can't strand a class
const DEFAULT_LOCK_MSG = "Eyes up — your teacher has locked your screen.";
/** "Algebra 2 · Period 2", for the student's lock screen and message pop-up. */
function classLabel(id: number): string {
  const c = db.prepare("SELECT name, period FROM classes WHERE id = ?").get(id) as { name: string; period: string | null } | undefined;
  return c ? (c.period ? `${c.name} · Period ${c.period}` : c.name) : "";
}

// Website rules by class id (in memory; expire on their own like locks).
interface RulesInfo {
  mode: "allow" | "block" | "open"; // "open" = no website limits, only the options below
  sites: string[];
  oneTab: boolean; // close every other tab and window (test mode)
  mute: boolean; // keep audio muted
  name: string; // the mode's name ("Unit 3 test"), shown to students on the blocked page and in the pop-up; may be ""
  by: string;
  until: number;
}
const rules = new Map<number, RulesInfo>();
const RULES_MAX_MS = 2 * 60 * 60 * 1000;

const send = (socket: WebSocket, msg: unknown) => {
  if (socket.readyState === 1) socket.send(JSON.stringify(msg));
};

/**
 * Who a teacher may see: students in their classes, plus whoever is on a Chromebook tied to one of their classes.
 * Admins see everyone. Returns a test to run on each connected student.
 */
function visibilityFor(user: User) {
  const emails = visibleStudentEmails(user);
  const devices = deviceIdsVisibleTo(user);
  return (s: Student) => emails === "all" || emails.has(s.email) || (!!s.hw && devices !== "all" && devices.has(s.hw));
}

/** Online students this teacher is allowed to see. `hw` lets the dashboard show which Chromebook they're on. */
function presenceFor(user: User) {
  const canSee = visibilityFor(user);
  return [...students.values()]
    .filter(canSee)
    .map(({ deviceId, hw, email, connectedAt, idle, lowBattery }) => ({ deviceId, hw, email, connectedAt, idle, low: lowBattery }));
}

/**
 * Everyone in a class right now: its students (by email) plus whoever is signed in on its Chromebooks.
 * Null if this user can't watch the class.
 */
function classMembers(user: User, classId: number): string[] | null {
  const list = watchableStudents(user, classId);
  if (!list) return null;
  const devices = classDeviceIds(classId);
  if (!devices.size) return list;
  const out = new Set(list);
  for (const s of students.values()) if (s.hw && devices.has(s.hw)) out.add(s.email);
  return [...out];
}

/** Every class a connected student is in: by their email and by the Chromebook they're on. */
function classIdsFor(s: Student): number[] {
  const ids = classIdsForStudent(s.email);
  if (!s.hw) return ids;
  return [...new Set([...ids, ...classIdsForDevice(s.hw)])];
}

const sendPresence = (socket: WebSocket, t: TeacherConn) =>
  send(socket, { type: "presence", students: presenceFor(t.user) });

const broadcastPresence = () => {
  for (const [socket, t] of teachers) sendPresence(socket, t);
};

/**
 * Privacy core: a student's extension only captures while a teacher is actively watching
 * a class that student belongs to. Tell each student connection what mode it should be in.
 */
function recomputeMonitoring() {
  for (const s of students.values()) {
    let mode: MonitorMode = "off";
    for (const t of teachers.values()) {
      if (!t.watching.has(s.email)) continue;
      mode = t.focus === s.email ? "full" : mode === "full" ? "full" : "thumb";
    }
    if (mode !== s.monitor) {
      s.monitor = mode;
      send(s.socket, { type: "monitor", mode, ...frameSettings() });
    }
  }
}

/** Re-read the watched class from the DB (roster edits, deletes, ownership changes). */
function refreshWatch(t: TeacherConn) {
  if (t.watchClassId === null) return;
  const list = classMembers(t.user, t.watchClassId);
  if (!list) {
    t.watchClassId = null;
    t.watching = new Set();
    t.focus = null;
    return;
  }
  t.watching = new Set(list);
  if (t.focus && !t.watching.has(t.focus)) t.focus = null;
}

/** Tell each student's extension whether it should be locked (only sends on change). */
function recomputeLocks() {
  for (const s of students.values()) {
    if (!locks.size && !studentLocks.size && !s.lockKey) continue;
    let info: LockInfo | null = studentLocks.get(s.email) ?? null;
    for (const cid of locks.size ? classIdsFor(s) : []) {
      const l = locks.get(cid);
      if (l && (!info || l.until > info.until)) info = l;
    }
    const key = info ? `${info.until}|${info.message}` : "";
    if (key === s.lockKey) continue;
    s.lockKey = key;
    send(
      s.socket,
      info ? { type: "lock", locked: true, message: info.message, by: info.by, className: info.className, until: info.until } : { type: "lock", locked: false },
    );
  }
}

/** Let each teacher's dashboard know which of their classes are locked. */
function sendLocks(only?: [WebSocket, TeacherConn]) {
  for (const [socket, t] of only ? [only] : teachers) {
    const ids = [...locks.keys()].filter((id) => watchableStudents(t.user, id) !== null);
    // Single students locked from one of this teacher's classes: { classId: [emails] }
    const single: Record<number, string[]> = {};
    for (const [email, l] of studentLocks) {
      if (watchableStudents(t.user, l.classId) === null) continue;
      (single[l.classId] ??= []).push(email);
    }
    send(socket, { type: "locks", classIds: ids, students: single });
  }
}

/** Same as recomputeLocks, for website rules. */
function recomputeRules() {
  for (const s of students.values()) {
    if (!rules.size && !s.rulesKey) continue;
    let info: RulesInfo | null = null;
    s.rulesClassId = null;
    for (const cid of classIdsFor(s)) {
      const r = rules.get(cid);
      if (r && (!info || r.until > info.until)) (info = r), (s.rulesClassId = cid);
    }
    const key = info ? `${info.name}|${info.mode}|${info.until}|${info.oneTab}|${info.mute}|${info.sites.join(",")}` : "";
    if (key === s.rulesKey) continue;
    s.rulesKey = key;
    send(
      s.socket,
      info
        ? { type: "rules", mode: info.mode, name: info.name, sites: info.sites, by: info.by, until: info.until, oneTab: info.oneTab, mute: info.mute }
        : { type: "rules", mode: "off" },
    );
  }
}

function sendRulesState(only?: [WebSocket, TeacherConn]) {
  for (const [socket, t] of only ? [only] : teachers) {
    const out: Record<number, { mode: string; name: string; sites: string[]; oneTab: boolean; mute: boolean }> = {};
    for (const [id, r] of rules)
      if (watchableStudents(t.user, id) !== null) out[id] = { mode: r.mode, name: r.name, sites: r.sites, oneTab: r.oneTab, mute: r.mute };
    send(socket, { type: "rulesState", rules: out });
  }
}

/** Tell each student's extension whether to record the pages they open (only while a class they're in is in session). */
function recomputeHistory() {
  for (const s of students.values()) {
    const on = classIdsFor(s).some(sessionRunning);
    const key = on ? "1" : "0";
    if (key === s.historyKey) continue;
    s.historyKey = key;
    send(s.socket, { type: "history", on });
  }
}
/** A class is now in session (a teacher opened or acted on it). */
function openSession(classId: number) {
  if (touchSession(classId)) recomputeHistory();
}
/** Push the concerning-content word lists (or "off") to every connected extension. */
function sendConcerningRules(only?: Student) {
  const msg = { type: "concerning", ...rulesForExtension() };
  for (const s of only ? [only] : students.values()) if (extAtLeast(s, EXT_V10)) send(s.socket, msg);
}

function pruneLocks() {
  let locksChanged = false;
  for (const [id, l] of locks) {
    if (l.until <= Date.now() || !classExists(id)) {
      locks.delete(id);
      locksChanged = true;
    }
  }
  for (const [email, l] of studentLocks) {
    if (l.until <= Date.now() || !classExists(l.classId)) {
      studentLocks.delete(email);
      locksChanged = true;
    }
  }
  let rulesChanged = false;
  for (const [id, r] of rules) {
    if (r.until <= Date.now() || !classExists(id)) {
      rules.delete(id);
      rulesChanged = true;
    }
  }
  if (locksChanged) {
    recomputeLocks();
    sendLocks();
  }
  if (rulesChanged) {
    recomputeRules();
    sendRulesState();
  }
}
setInterval(pruneLocks, 15_000);
setInterval(() => {
  const watched = [...teachers.values()].flatMap((t) => (t.watchClassId === null ? [] : [t.watchClassId]));
  if (pruneSessions(watched).length) recomputeHistory();
  endedRequests();
  pruneChat();
  let gone = false;
  for (const [e, x] of timers) if (x.endsAt < Date.now() - 60_000) { timers.delete(e); gone = true; }
  if (gone) sendTimerStates();
}, 60_000).unref();
setInterval(() => { try { pruneConcerning(); pruneChatLog(); } catch { /* not important */ } }, 6 * 3600_000).unref();

/**
 * A student wrote to their teacher: from the toolbar pop-up ("chat") or as a reply to a teacher's message ("reply").
 * It goes to the teachers who are watching a class this student is in, and waits in the chat until a teacher answers.
 */
function onStudentChat(s: Student, m: any) {
  const answer = (r: object) => { if (m.id !== undefined) send(s.socket, { type: "chatResult", id: m.id, ...r }); };
  const text = cleanChatText(m.text, 300);
  if (!text) return answer({ ok: false, error: "Type a message first." });
  if (!classIdsFor(s).length) return answer({ ok: false, error: "You aren't in a class yet, so there is no teacher to send this to." });
  if (!allowStudentChat(s.chatTimes)) return answer({ ok: false, error: "That's a lot of messages. Wait a minute and try again." });
  const msg = addChat(s.email, { from: "student", text, by: "", at: Date.now() });
  let delivered = 0;
  const seenBy = new Set<string>(); // the teachers who had this student's class open and so received it
  for (const [ts, t] of teachers) if (t.watching.has(s.email)) { send(ts, { type: "chat", email: s.email, msg }); delivered++; seenBy.add(t.user.email); }
  logChat({ student: s.email, teacher: [...seenBy].join(", "), sender: "student", classId: classIdsFor(s)[0] ?? null, text });
  answer({ ok: true, delivered: delivered > 0 });
}

/** Countdown timers a teacher started: student email -> when it ends. Kept in memory (a restart forgets them). */
const timers = new Map<string, { endsAt: number; label: string; by: string }>();

/** Tells each watching teacher whether a timer is running for their class (the latest end time among its students). */
function sendTimerStates() {
  const now = Date.now();
  for (const [ts, t] of teachers) {
    let best: { endsAt: number; label: string } | null = null;
    for (const e of t.watching) {
      const x = timers.get(e);
      if (x && x.endsAt > now && (!best || x.endsAt > best.endsAt)) best = x;
    }
    send(ts, { type: "timerState", endsAt: best?.endsAt ?? null, label: best?.label ?? "" });
  }
}
/** A Chromebook that connects (or reconnects) during a timer gets the time that is left. */
function sendTimer(s: Student) {
  const x = timers.get(s.email);
  if (x && x.endsAt > Date.now()) send(s.socket, { type: "timer", remainingMs: x.endsAt - Date.now(), label: x.label, by: x.by });
}

/** Tells a Chromebook which classes its student is in, for the toolbar pop-up (sent only when it changes). */
function sendClassNames(s: Student) {
  const names = classIdsFor(s).map(classLabel).filter(Boolean).sort();
  const key = names.join("|");
  if (key === s.classesKey) return;
  s.classesKey = key;
  send(s.socket, { type: "classes", names });
}

const onRosterChange = () => {
  recomputeApprovals();
  for (const s of students.values()) sendClassNames(s);
  for (const t of teachers.values()) refreshWatch(t);
  broadcastPresence();
  recomputeMonitoring();
  pruneLocks();
  recomputeLocks();
  recomputeRules();
};

/** Accepts http/https only; returns a normalised URL or null. */
function safeUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let s = raw.trim();
  if (!s || s.length > 2000) return null;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = "https://" + s;
  try {
    const u = new URL(s);
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : null;
  } catch {
    return null;
  }
}

function handleTeacherMessage(socket: WebSocket, t: TeacherConn, raw: string) {
  let m: any;
  try {
    m = JSON.parse(raw);
  } catch {
    return;
  }
  if (m.type === "watch") {
    if (m.classId === null || m.classId === undefined) {
      t.watchClassId = null;
      t.watching = new Set();
      t.focus = null;
    } else {
      const list = classMembers(t.user, Number(m.classId));
      if (!list) return send(socket, { type: "error", error: "no access to that class" });
      t.watchClassId = Number(m.classId);
      t.watching = new Set(list);
      t.focus = null;
      send(socket, { type: "chatAwaiting", emails: awaitingReply(list) });
      sendTimerStates();
      openSession(t.watchClassId);
    }
    recomputeMonitoring();
  } else if (m.type === "focus") {
    t.focus = typeof m.email === "string" && t.watching.has(normEmail(m.email)) ? normEmail(m.email) : null;
    recomputeMonitoring();
  } else if (m.type === "lock") {
    const tg = targets(socket, t, m);
    if (!tg) return;
    const by = t.user.name ?? t.user.email;
    const message = String(m.message ?? "").trim().slice(0, 200) || DEFAULT_LOCK_MSG;
    if (tg.only) {
      // Lock or unlock just the chosen students.
      for (const e of tg.only) {
        if (m.locked) studentLocks.set(e, { message, by, className: classLabel(tg.classId), until: Date.now() + LOCK_MAX_MS, classId: tg.classId });
        else studentLocks.delete(e);
      }
    } else if (m.locked) {
      locks.set(tg.classId, { message, by, className: classLabel(tg.classId), until: Date.now() + LOCK_MAX_MS });
    } else {
      // Unlocking the class also releases students locked one by one from it.
      locks.delete(tg.classId);
      for (const [e, l] of studentLocks) if (l.classId === tg.classId) studentLocks.delete(e);
    }
    // A custom lock-screen message is something a student is told, so it goes in the message record too.
    if (m.locked && message !== DEFAULT_LOCK_MSG)
      for (const st of students.values()) if (tg.members.has(st.email)) logChat({ student: st.email, teacher: t.user.email, sender: "teacher", classId: tg.classId, text: message, kind: "lock screen" });
    recomputeLocks();
    sendLocks();
    logActivity({ actor: t.user.email, action: m.locked ? "lock" : "unlock", classId: tg.classId,
      target: describeStudents(tg.only), detail: m.locked ? message : "" });
  } else if (m.type === "rules") {
    const id = Number(m.classId);
    if (watchableStudents(t.user, id) === null) return send(socket, { type: "error", error: "no access to that class" });
    openSession(id);
    if (m.mode === "off") {
      if (!rules.delete(id)) return sendRulesState([socket, t]);
      logActivity({ actor: t.user.email, action: "rules-off", classId: id });
    } else if (m.mode === "allow" || m.mode === "block" || m.mode === "open") {
      const sites = m.mode === "open" ? [] : normSites(m.sites);
      const oneTab = m.oneTab === true, mute = m.mute === true;
      if (m.mode !== "open" && !sites.length) return send(socket, { type: "error", error: "add at least one website" });
      if (m.mode === "open" && !oneTab && !mute) return send(socket, { type: "error", error: "choose at least one option, or a site list" });
      rules.set(id, { mode: m.mode, name: typeof m.name === "string" ? m.name.trim().slice(0, 60) : "", sites, oneTab, mute, by: t.user.name ?? t.user.email, until: Date.now() + RULES_MAX_MS });
      const opts = [oneTab && "one tab only", mute && "muted"].filter(Boolean).join(", ");
      logActivity({ actor: t.user.email, action: "rules", classId: id,
        target: m.mode === "allow" ? "only allow" : m.mode === "block" ? "block" : "no site limits",
        detail: [sites.join(", "), opts].filter(Boolean).join(" | ") });
    } else {
      return send(socket, { type: "error", error: "unknown mode" });
    }
    recomputeRules();
    sendRulesState();
  } else if (m.type === "openUrl") {
    const tg = targets(socket, t, m);
    if (!tg) return;
    const url = safeUrl(m.url);
    if (!url) return send(socket, { type: "error", error: "enter a valid http(s) address" });
    const r = sendToStudents(tg.members, { type: "openUrl", url, by: t.user.name ?? t.user.email });
    send(socket, { type: "sent", what: "openUrl", ...r, url });
    logActivity({ actor: t.user.email, action: "open-url", classId: tg.classId, target: describeStudents(tg.only), detail: url });
  } else if (m.type === "announce") {
    // A message that pops up on the students' screens.
    const tg = targets(socket, t, m);
    if (!tg) return;
    const text = String(m.message ?? "").trim().slice(0, 500);
    if (!text) return send(socket, { type: "error", error: "type a message first" });
    const r = sendToStudents(tg.members, { type: "announce", message: text, by: t.user.name ?? t.user.email, className: classLabel(tg.classId) }, EXT_CLASSROOM_TOOLS);
    // Keep it in each student's chat so their reply has something to answer.
    for (const st of students.values()) {
      if (!tg.members.has(st.email) || !extAtLeast(st, EXT_CLASSROOM_TOOLS)) continue;
      addChat(st.email, { from: "teacher", text, by: t.user.name ?? t.user.email, at: Date.now() });
      logChat({ student: st.email, teacher: t.user.email, sender: "teacher", classId: tg.classId, text, kind: "announcement" }); // required record of what students were told
    }
    send(socket, { type: "sent", what: "announce", ...r });
    logActivity({ actor: t.user.email, action: "announce", classId: tg.classId, target: describeStudents(tg.only), detail: text });
  } else if (m.type === "chat") {
    // One-to-one chat from the zoomed-in view: shows on the student's Chromebook as a message they can answer.
    const email = typeof m.email === "string" ? normEmail(m.email) : "";
    if (!t.watching.has(email)) return send(socket, { type: "error", error: "that student isn't in the class you're watching" });
    const text = cleanChatText(m.text, 500);
    if (!text) return;
    const by = t.user.name ?? t.user.email;
    const r = sendToStudents(new Set([email]), { type: "announce", message: text, by, className: t.watchClassId === null ? "" : classLabel(t.watchClassId) }, EXT_CLASSROOM_TOOLS);
    if (!r.count) return send(socket, { type: "error", error: r.old ? "That Chromebook's extension needs to update before it can get messages." : "That student is offline." });
    const msg = addChat(email, { from: "teacher", text, by, at: Date.now() });
    logChat({ student: email, teacher: t.user.email, sender: "teacher", classId: t.watchClassId, text });
    for (const [ts, tt] of teachers) if (tt.watching.has(email)) send(ts, { type: "chat", email, msg });
    logActivity({ actor: t.user.email, action: "announce", classId: t.watchClassId ?? undefined, target: email, detail: text });
  } else if (m.type === "chatHistory") {
    const email = typeof m.email === "string" ? normEmail(m.email) : "";
    if (t.watching.has(email)) send(socket, { type: "chatHistory", email, msgs: getChat(email) });
  } else if (m.type === "timer") {
    // A countdown that appears in a corner of the students' screens. Stop removes it.
    const tg = targets(socket, t, m);
    if (!tg) return;
    if (m.stop === true) {
      for (const e of tg.members) timers.delete(e);
      const r = sendToStudents(tg.members, { type: "timer", stop: true }, EXT_TIMER);
      send(socket, { type: "sent", what: "timerStop", ...r });
      sendTimerStates();
      return void logActivity({ actor: t.user.email, action: "timer", classId: tg.classId, target: describeStudents(tg.only), detail: "stopped" });
    }
    const seconds = Math.round(Number(m.seconds));
    if (!(seconds >= 10 && seconds <= 4 * 3600)) return send(socket, { type: "error", error: "pick a time between 10 seconds and 4 hours" });
    const label = cleanChatText(m.label, 40);
    const by = t.user.name ?? t.user.email;
    const endsAt = Date.now() + seconds * 1000;
    for (const e of tg.members) timers.set(e, { endsAt, label, by });
    const r = sendToStudents(tg.members, { type: "timer", remainingMs: seconds * 1000, label, by }, EXT_TIMER);
    send(socket, { type: "sent", what: "timer", ...r });
    sendTimerStates();
    logActivity({ actor: t.user.email, action: "timer", classId: tg.classId, target: describeStudents(tg.only), detail: `${Math.round(seconds / 6) / 10} min${label ? ": " + label : ""}` });
  } else if (m.type === "sound") {
    // Play a short sound out loud on the chosen students' Chromebooks (or stop it).
    const tg = targets(socket, t, m);
    if (!tg) return;
    if (m.stop === true) {
      const r = sendToStudents(tg.members, { type: "sound", stop: true }, EXT_SOUND);
      return send(socket, { type: "sent", what: "soundStop", ...r });
    }
    const name = String(m.name ?? "");
    if (!Object.hasOwn(SOUNDS, name)) return send(socket, { type: "error", error: "pick a sound" });
    const volume = Math.min(1, Math.max(0.1, Number(m.volume) || 1));
    const r = sendToStudents(tg.members, { type: "sound", url: `/sounds/${name}.wav`, volume }, EXT_SOUND);
    send(socket, { type: "sent", what: "sound", ...r });
    logActivity({ actor: t.user.email, action: "sound", classId: tg.classId, target: describeStudents(tg.only), detail: SOUNDS[name] });
  } else if (m.type === "closeTabs") {
    // Either close given tabs on one student ({email, tabIds}) or every web tab on the chosen students.
    const tg = targets(socket, t, m);
    if (!tg) return;
    const tabIds = Array.isArray(m.tabIds)
      ? m.tabIds.filter((x: unknown) => Number.isInteger(x) && (x as number) >= 0).slice(0, 100)
      : null;
    if (tabIds && (!tg.only || tg.only.length !== 1 || !tabIds.length))
      return send(socket, { type: "error", error: "pick tabs on one student" });
    const r = sendToStudents(tg.members, tabIds ? { type: "closeTabs", tabIds } : { type: "closeTabs" }, EXT_CLASSROOM_TOOLS);
    send(socket, { type: "sent", what: "closeTabs", ...r });
    const titles = Array.isArray(m.titles) ? m.titles.map((x: unknown) => String(x).slice(0, 80)).slice(0, 5).join(", ") : "";
    logActivity({ actor: t.user.email, action: "close-tabs", classId: tg.classId, target: describeStudents(tg.only),
      detail: tabIds ? `${tabIds.length} tab(s)${titles ? ": " + titles : ""}` : "all web tabs" });
  } else if (m.type === "mute") {
    // Silence (or restore) audio on every web tab of the chosen students.
    const tg = targets(socket, t, m);
    if (!tg) return;
    const muted = m.muted !== false;
    const r = sendToStudents(tg.members, { type: "mute", muted }, EXT_MODES);
    send(socket, { type: "sent", what: muted ? "mute" : "unmute", ...r });
    logActivity({ actor: t.user.email, action: muted ? "mute" : "unmute", classId: tg.classId, target: describeStudents(tg.only) });
  } else if (m.type === "history") {
    // This class's pages recorded so far (only exists while the class is in session).
    const id = Number(m.classId);
    const list = classMembers(t.user, id);
    if (list === null) return send(socket, { type: "error", error: "no access to that class" });
    const only = Array.isArray(m.students) ? new Set<string>(m.students.map((x: unknown) => normEmail(String(x)))) : undefined;
    const h = readHistory(id, only ? new Set([...only].filter((e) => list.includes(e))) : new Set(list));
    send(socket, { type: "historyData", classId: id, startedAt: h?.startedAt ?? null, students: h?.students ?? {} });
    logActivity({ actor: t.user.email, action: "history-view", classId: id, target: only && only.size === 1 ? [...only][0] : "class" });
  } else if (m.type === "unblockAnswer") {
    onUnblockAnswer(socket, t, m);
  } else if (m.type === "unblockForward") {
    const r = unblock.getRequest(Number(m.id));
    if (!r || r.classId === null || watchableStudents(t.user, r.classId) === null) return send(socket, { type: "error", error: "no access to that request" });
    try {
      unblock.forwardToAdmins(r.id, t.user.name ?? t.user.email, m.note);
    } catch (e) {
      return send(socket, { type: "error", error: (e as Error).message });
    }
    send(socket, { type: "unblockForwarded", id: r.id });
  } else if (m.type === "endClass") {
    // One click at the end of the lesson: release every lock and website rule this class set.
    const id = Number(m.classId);
    if (watchableStudents(t.user, id) === null) return send(socket, { type: "error", error: "no access to that class" });
    locks.delete(id);
    for (const [e, l] of studentLocks) if (l.classId === id) studentLocks.delete(e);
    rules.delete(id);
    approvals.delete(id); // sites the teacher opened for the lesson
    sendToStudents(new Set(classMembers(t.user, id) ?? []), { type: "mute", muted: false }, EXT_MODES);
    endSession(id); // forget this class's browsing history
    clearChat(classMembers(t.user, id) ?? []); // and its chats
    const ended = new Set(classMembers(t.user, id) ?? []);
    for (const e of ended) timers.delete(e);
    sendToStudents(ended, { type: "timer", stop: true }, EXT_TIMER); // and its timer
    sendTimerStates();
    recomputeHistory();
    recomputeLocks();
    recomputeRules();
    sendLocks();
    sendRulesState();
    endedRequests();
    logActivity({ actor: t.user.email, action: "end-class", classId: id });
    send(socket, { type: "ended", classId: id });
  }
}

/**
 * Who a classroom command is for: the whole class, or (with `students: [emails]`) some of its students.
 * Sends an error to the teacher and returns null if they can't act on that class or named someone outside it.
 */
function targets(socket: WebSocket, t: TeacherConn, m: any) {
  const classId = Number(m.classId);
  const list = classMembers(t.user, classId);
  if (list === null) {
    send(socket, { type: "error", error: "no access to that class" });
    return null;
  }
  openSession(classId);
  let only: string[] | null = null;
  if (Array.isArray(m.students)) {
    const inClass = new Set(list);
    const asked = new Set<string>((m.students as unknown[]).map((x) => normEmail(String(x))));
    only = [...asked].filter((e) => inClass.has(e)).slice(0, 500);
    if (!only.length) {
      send(socket, { type: "error", error: "none of the chosen students are in this class" });
      return null;
    }
  }
  return { classId, only, members: new Set(only ?? list) };
}

/** Sends a message to every connected Chromebook of these students. `needs` = minimum extension version. */
function sendToStudents(emails: Set<string>, msg: unknown, needs?: string) {
  let count = 0, old = 0;
  for (const s of students.values()) {
    if (!emails.has(s.email)) continue;
    if (needs && !extAtLeast(s, needs)) {
      old++;
      continue;
    }
    send(s.socket, msg);
    count++;
  }
  return { count, old };
}

/** The extension matched something concerning in a search (or title). Logged for admins; teachers only see a red mark. */
function onConcerning(s: Student, m: any) {
  const cfg = concerningSettings();
  if (!cfg.enabled) return;
  const term = String(m.term ?? "").toLowerCase().slice(0, 60);
  const category = String(m.cat ?? "").slice(0, 40);
  if (!term || !category) return;
  const now = Date.now();
  if (now - (s.concernSeen.get(term) ?? 0) < 5 * 60_000) return; // the same word again within 5 minutes
  s.concernSeen.set(term, now);
  if (s.concernSeen.size > 100) s.concernSeen.clear();
  const ids = classIdsFor(s);
  const classId = ids.find(sessionRunning) ?? ids[0] ?? null;
  logConcerning({ email: s.email, classId, category, term, source: m.source === "title" ? "title" : "search",
    url: String(m.url ?? ""), title: String(m.title ?? "") }, now);
  // Teachers get only a red mark on the student's tile: no words, no address.
  for (const [ts, t] of teachers) if (t.watching.has(s.email)) send(ts, { type: "flag", email: s.email, at: now });
}

const num = (x: unknown, max: number) => Math.max(0, Math.min(max, Math.round(Number(x) || 0)));
function cleanHealth(m: any): Health {
  const errors = Array.isArray(m.errors)
    ? m.errors.slice(-5).map((e: any) => ({ at: num(e?.at, 8.64e15), what: String(e?.what ?? "").slice(0, 160) }))
    : [];
  return {
    uptimeSec: num(m.uptimeSec, 1e9), connectedSec: num(m.connectedSec, 1e9), reconnects: num(m.reconnects, 1e6), errors,
    locked: m.locked === true, rules: String(m.rules ?? "").slice(0, 10), oneTab: m.oneTab === true, muted: m.muted === true,
    battery: m.battery && typeof m.battery.level === "number"
      ? { level: Math.max(0, Math.min(1, Number(m.battery.level))), charging: m.battery.charging === true } : null,
    model: String(m.model ?? "").slice(0, 80),
    cpu: m.cpu ? { cores: num(m.cpu.cores, 512), name: String(m.cpu.name ?? "").slice(0, 80) } : null,
    mem: m.mem ? { total: num(m.mem.total, 1e13), free: num(m.mem.free, 1e13) } : null,
    storage: m.storage ? { total: num(m.storage.total, 1e15), free: num(m.storage.free, 1e15) } : null,
  };
}

/** Cleans the tab list an extension reports with its screen frames. */
function cleanTabs(raw: unknown) {
  if (!Array.isArray(raw)) return undefined;
  return raw.slice(0, 60).flatMap((x: any) =>
    x && Number.isInteger(x.id)
      ? [{ id: x.id as number, url: String(x.url ?? "").slice(0, 500), title: String(x.title ?? "").slice(0, 200), active: x.active === true }]
      : [],
  );
}

// ---------- school web filter ----------
/** Send this student's extension its web filter, if it changed since the last time (or "off"). */
function sendFilter(s: Student, cache?: Map<string, ReturnType<typeof compileFor>>) {
  let p = cache?.get(s.email);
  if (p === undefined) {
    try {
      p = compileFor(s.email);
    } catch (e) {
      app.log.error(e, "building the web filter failed");
      return;
    }
    cache?.set(s.email, p);
  }
  s.filterPolicy = p;
  const key = p ? p.v : "off";
  if (key === s.filterKey) return;
  s.filterKey = key;
  send(s.socket, p ? { type: "filter", ...p } : { type: "filter", off: true });
}
/** Re-check every connected Chromebook (after a change on the Filters page, and every minute for end dates and OU moves). */
function recomputeFilters() {
  const cache = new Map<string, ReturnType<typeof compileFor>>();
  for (const s of students.values()) sendFilter(s, cache);
}
setInterval(recomputeFilters, 60_000).unref();
// Online block lists: downloaded when switched on, refreshed every night; students get the new version afterwards.
startOnlineListScheduler(recomputeFilters);
// Imported safety-alert word lists: downloaded again every night.
startSourceScheduler(() => sendConcerningRules());

/**
 * The extension asks about sites it hasn't seen yet ({type:"check", hosts:[...]}), when the student's policy uses
 * online block lists. Answered with the ones that are blocked, and how hard; capped so one Chromebook can't flood it.
 */
const serverHostName = () => {
  try {
    return new URL(getConfig("PUBLIC_URL")).hostname;
  } catch {
    return "";
  }
};
function onCheck(s: Student, m: any) {
  const p = s.filterPolicy;
  if (!p || !Array.isArray(m.hosts)) return;
  const now = Date.now();
  s.checkTimes = s.checkTimes.filter((x) => now - x < 60_000);
  if (s.checkTimes.length >= 120) return;
  const hosts = [...new Set(m.hosts.slice(0, 20).map((h: unknown) => String(h ?? "").toLowerCase()))] as string[];
  s.checkTimes.push(...hosts.map(() => now));
  const sh = serverHostName();
  const results = hosts.map((host) => {
    try {
      const v = checkHost(p, host, sh);
      return v ? { host, tier: v.tier, domain: v.domain, list: v.list } : { host, tier: null };
    } catch (e) {
      app.log.error(e, "online list check failed");
      return { host, tier: null, error: true };
    }
  });
  send(s.socket, { type: "checked", v: p.v, results });
}
setInterval(() => { try { pruneFilterEvents(); unblock.pruneRequests(); } catch { /* not important */ } }, 6 * 3600_000).unref();

// ---------- unblock requests (see unblock.ts) ----------
// Sites a teacher opened for the rest of the lesson, by class: for one student, or ("*") for the whole class.
// In memory on purpose, like a class mode: they end with the class (End class, or the session timing out).
const approvals = new Map<number, Map<string, Set<string>>>();
const inClassNow = (cid: number) => sessionRunning(cid) || rules.has(cid);

function approvedFor(s: Student): string[] {
  const out = new Set<string>();
  for (const cid of classIdsFor(s)) {
    const a = approvals.get(cid);
    if (!a || !inClassNow(cid)) continue;
    for (const h of [...(a.get("*") ?? []), ...(a.get(s.email) ?? [])]) out.add(h);
  }
  return [...out].sort();
}
function sendApproved(s: Student) {
  const sites = approvedFor(s);
  const key = sites.join(",");
  if (key === s.approvedKey) return;
  s.approvedKey = key;
  send(s.socket, { type: "approved", sites });
}
function recomputeApprovals() {
  for (const cid of [...approvals.keys()]) if (!inClassNow(cid)) approvals.delete(cid);
  for (const s of students.values()) sendApproved(s);
}

/** Each teacher's dashboard gets the requests waiting on classes it can see. */
function sendUnblockQueues(only?: [WebSocket, TeacherConn]) {
  const running = [...new Set([...runningSessions(), ...rules.keys()])];
  for (const [socket, t] of only ? [only] : teachers) {
    const mine = running.filter((cid) => watchableStudents(t.user, cid) !== null);
    send(socket, { type: "unblockRequests", requests: unblock.teacherQueue(mine) });
  }
}
/** Requests whose class has ended move on to the admins (or lapse); teachers' lists and students' sites update. */
function endedRequests() {
  try {
    if (unblock.expireTeacherRequests(inClassNow).length) sendUnblockQueues();
  } catch (e) {
    app.log.error(e, "moving unblock requests on failed");
  }
  recomputeApprovals();
}

/** Tell a student (if their Chromebook is connected) how their request was answered. */
function tellStudent(r: unblock.UnblockRequest, by: string): boolean {
  let told = false;
  for (const s of students.values()) {
    if (s.email !== r.email) continue;
    send(s.socket, {
      type: "unblockDecision", id: r.id, host: r.host, url: r.url, approved: r.status === "approved", by,
      scope: r.decision ?? r.teacherAnswer, note: r.decision ? r.note : r.teacherNote,
    });
    told = true;
  }
  return told;
}
function tellDecisions(s: Student) {
  try {
    for (const r of unblock.untold(s.email)) if (tellStudent(r, "the school")) unblock.markTold(r.id);
  } catch { /* not important */ }
}

/** A student asked for a blocked site from the block page: {type:"unblockRequest", id, url, reason}. */
function onUnblockRequest(s: Student, m: any) {
  const answer = (r: object) => send(s.socket, { type: "unblockResult", id: m.id, ...r });
  const target = unblock.requestHost(m.url);
  if (!target) return answer({ ok: false, error: "That page can't be requested." });
  const now = Date.now();
  s.requestTimes = s.requestTimes.filter((x) => now - x < 10 * 60_000);
  if (s.requestTimes.length >= 5) return answer({ ok: false, error: "You've sent a lot of requests. Wait a few minutes and try again." });
  const open = unblock.openRequestFor(s.email, target.host);
  if (open) return answer({ ok: true, again: true, to: open.status === "teacher" ? "teacher" : "admins" });
  let check: { ok: boolean; filterBlocks: boolean };
  try {
    check = unblock.requestable(s.email, target.url);
  } catch (e) {
    app.log.error(e, "checking an unblock request failed");
    return answer({ ok: false, error: "Something went wrong. Try again later." });
  }
  if (!check.ok) return answer({ ok: false, error: "This site is blocked for everyone at school and can't be unblocked." });
  // In class: the class whose mode is in force, else any class of theirs that is in session.
  const running = classIdsFor(s).filter(inClassNow);
  const classId = s.rulesClassId !== null && running.includes(s.rulesClassId) ? s.rulesClassId : running[0] ?? null;
  if (classId === null && !check.filterBlocks) return answer({ ok: false, error: "This site isn't blocked any more. Try opening it again." });
  s.requestTimes.push(now);
  const r = unblock.createRequest({
    email: s.email, url: target.url, host: target.host, reason: m.reason, classId, className: classId !== null ? classLabel(classId) : "",
    blockedBy: check.filterBlocks ? "filter" : "class", now,
  });
  if (r.status === "teacher") sendUnblockQueues();
  answer({ ok: true, to: r.status === "teacher" ? "teacher" : "admins" });
}

/** The teacher's yes or no: {type:"unblockAnswer", id, answer: "student" | "class" | "no", note}. */
function onUnblockAnswer(socket: WebSocket, t: TeacherConn, m: any) {
  const r = unblock.getRequest(Number(m.id));
  if (!r || r.classId === null || watchableStudents(t.user, r.classId) === null) return send(socket, { type: "error", error: "no access to that request" });
  const ans = m.answer === "student" || m.answer === "class" || m.answer === "no" ? m.answer : null;
  if (!ans) return;
  let done: unblock.UnblockRequest;
  try {
    done = unblock.teacherAnswer(r.id, t.user.name ?? t.user.email, ans, m.note);
  } catch (e) {
    sendUnblockQueues([socket, t]);
    return send(socket, { type: "error", error: (e as Error).message });
  }
  if (ans !== "no") {
    let a = approvals.get(r.classId);
    if (!a) approvals.set(r.classId, (a = new Map()));
    const who = ans === "class" ? "*" : r.email;
    if (!a.has(who)) a.set(who, new Set());
    a.get(who)!.add(r.host);
    openSession(r.classId);
    recomputeApprovals();
  }
  tellStudent(done, t.user.name ?? t.user.email);
  sendUnblockQueues();
  // After a yes for a site the school filter blocks, the dashboard asks whether to pass it on to the admins.
  send(socket, { type: "unblockAnswered", id: r.id, answer: ans, host: r.host, email: r.email, canForward: ans !== "no" && r.blockedBy === "filter" });
  logActivity({ actor: t.user.email, action: ans === "no" ? "unblock-deny" : "unblock-allow", classId: r.classId, target: r.email, detail: r.host });
}

/**
 * The extension reports a blocked try or a bypass attempt (incognito window, another extension changing the proxy,
 * a VPN extension it switched off...). Logged for the Filters page, with limits so one Chromebook can't flood it.
 */
function onFilterEvent(s: Student, m: any) {
  const kind = String(m.kind ?? "") as EventKind;
  if (!EVENT_KINDS.includes(kind)) return;
  let url = "", host = "";
  if (m.url) {
    try {
      const u = new URL(String(m.url));
      url = u.toString().slice(0, 400);
      host = u.protocol === "data:" ? "data:" : u.hostname;
    } catch {
      /* keep empty */
    }
  }
  const now = Date.now();
  const k = `${kind}|${host}|${String(m.detail ?? "").slice(0, 60)}`;
  if (now - (s.filterSeen.get(k) ?? 0) < 60_000) return;
  s.filterEventTimes = s.filterEventTimes.filter((x) => now - x < 60_000);
  if (s.filterEventTimes.length >= 20) return;
  s.filterEventTimes.push(now);
  s.filterSeen.set(k, now);
  if (s.filterSeen.size > 300) s.filterSeen.clear();
  logFilterEvent(s.email, kind, url, String(m.detail ?? ""), now);
}

/** A student's Chromebook reached a site the class's website rules don't allow: log it and tell their teachers. */
function onBlocked(s: Student, rawUrl: unknown) {
  if (!s.rulesKey || s.rulesKey === "?") return; // only while the server has rules in force for this student
  let host = "", url = "";
  try {
    const u = new URL(String(rawUrl ?? ""));
    if (u.protocol !== "http:" && u.protocol !== "https:") return;
    host = u.hostname.replace(/^www\./, "");
    url = u.toString().slice(0, 300);
  } catch {
    return;
  }
  const now = Date.now();
  if (now - (s.blockedSeen.get(host) ?? 0) < 60_000) return; // same site again within a minute
  s.blockedTimes = s.blockedTimes.filter((x) => now - x < 60_000);
  if (s.blockedTimes.length >= 10) return; // at most 10 alerts a minute from one Chromebook
  s.blockedTimes.push(now);
  s.blockedSeen.set(host, now);
  if (s.blockedSeen.size > 200) s.blockedSeen.clear();
  logActivity({ actor: s.email, action: "blocked-site", classId: s.rulesClassId, target: host, detail: url });
  const out = { type: "blocked", email: s.email, host, url, at: now, classId: s.rulesClassId };
  for (const [ts, t] of teachers) if (visibilityFor(t.user)(s)) send(ts, out);
}

/**
 * A student typed a join code into the extension's popup. Adds them, or the Chromebook they're on, to the class,
 * answers the extension, and tells the class's teachers so their page updates.
 */
function onJoin(s: Student, m: any) {
  const reply = (r: object) => send(s.socket, { type: "joinResult", id: m.id, ...r });
  const now = Date.now();
  s.joinTimes = s.joinTimes.filter((x) => now - x < 60_000);
  if (s.joinTimes.length >= 5) return reply({ ok: false, error: "Too many tries. Wait a minute, then try again." });
  s.joinTimes.push(now);
  const r = redeemJoinCode(m.code, { email: s.email, deviceId: s.hw }, now);
  if (!r.ok) return reply(r);
  const device = r.kind === "devices" ? getDevice(s.hw) : null;
  reply({ ok: true, kind: r.kind, className: r.className, already: r.already, device: device?.label ?? "" });
  if (r.already) return;
  logActivity({ actor: s.email, action: "joined", classId: r.classId,
    target: r.kind === "devices" ? `Chromebook ${device?.label ?? s.hw}` : s.email });
  onRosterChange();
  const out = { type: "joined", classId: r.classId, kind: r.kind, email: s.email, device: device?.label ?? "" };
  for (const [ts, t] of teachers) if (watchableStudents(t.user, r.classId) !== null) send(ts, out);
}

bootstrapAdmins();
await bootstrapLocalAdmin();
// The shared key in the extension policy (Google Admin). Made automatically if nobody configured one.
if (ensureStudentKey()) console.log("No STUDENT_KEY was set, so a random one was created. An admin can see it on the Settings page.");
if (needsSetup()) {
  console.log(
    `\n=============================================\n` +
      ` FIRST-TIME SETUP\n` +
      ` Open the server's address in a browser and enter this setup code:\n\n` +
      `     ${setupCode()}\n` +
      `=============================================\n`,
  );
}

// Never write the shared student key to the logs, even from older extensions that still send it in the URL.
const redactUrl = (u: string) => u.replace(/([?&]key=)[^&]*/gi, "$1[redacted]");
const app = Fastify({
  logger: {
    serializers: {
      req: (r) => ({ method: r.method, url: redactUrl(r.url ?? ""), host: r.host, remoteAddress: r.ip, remotePort: r.socket?.remotePort }),
    },
  },
});
startDirectoryScheduler((m) => app.log.info(m));
startBackupScheduler((m) => app.log.info(m), (m) => app.log.error(m));
startActivityPruning();
await app.register(cookie);
// Standard browser protections on every response. The content security policy only lets the dashboard run its own
// script (public/app.js) and Google's sign-in, so a script injected into the page would be refused; and no other
// site may show the dashboard inside a frame (prevents tricking a signed-in teacher into clicking things).
const GSI = "https://accounts.google.com/gsi/";
await app.register(helmet, {
  contentSecurityPolicy: {
    useDefaults: false,
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", GSI + "client"],
      styleSrc: ["'self'", "'unsafe-inline'", GSI + "style"], // inline styles are only looks, not code
      imgSrc: ["'self'", "data:"], // live screen thumbnails arrive as data: images
      connectSrc: ["'self'", GSI],
      frameSrc: [GSI],
      fontSrc: ["'self'"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      frameAncestors: ["'none'"],
    },
  },
  // Google's sign-in popup needs to talk back to this page, and Google needs to see which site is asking.
  crossOriginOpenerPolicy: { policy: "same-origin-allow-popups" },
  referrerPolicy: { policy: "strict-origin-when-cross-origin" },
});
await app.register(websocket, { options: { maxPayload: 1_000_000 } });
await app.register(fastifyStatic, {
  root: path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public"),
});

// Self-hosted extension (Google Admin "custom URL" install): update.xml + the signed .crx. Public on purpose
// (Chrome fetches them with no login) and contains no secrets. Built by tools/pack-extension.mjs and copied
// into <data folder>/extension-dist/ (see paths.ts). Skipped if that folder doesn't exist at startup.
const extDist = extensionDistDir();
if (extDist) {
  await app.register(fastifyStatic, {
    root: extDist,
    prefix: "/ext/",
    decorateReply: false,
    cacheControl: false,
    setHeaders: (reply, p) => {
      reply.header("Cache-Control", "no-cache");
      if (p.endsWith(".crx")) reply.header("Content-Type", "application/x-chrome-extension");
      else if (p.endsWith(".xml")) reply.header("Content-Type", "text/xml; charset=utf-8");
    },
  });
  app.log.info(`serving the self-hosted extension from ${extDist} at /ext/`);
}

registerFilterRoutes(app, {
  changed: recomputeFilters,
  decided: (r) => {
    if (tellStudent(r, "the school")) unblock.markTold(r.id);
  },
  status: () => {
    const cache = new Map<string, string>();
    return [...students.values()].map((s) => {
      if (!cache.has(s.email)) cache.set(s.email, compileFor(s.email)?.v ?? "");
      return { email: s.email, version: s.version, filterV: s.filterV, expectedV: cache.get(s.email)!, incognitoAccess: s.incognitoAccess };
    }).sort((a, b) => a.email.localeCompare(b.email));
  },
});

registerRoutes(app, onRosterChange, {
  onStudentKeyChange: () => {
    // The student key was rotated: drop every Chromebook. They reconnect only once their policy has the new key.
    for (const s of students.values()) s.socket.close(4401, "key changed");
  },
  // Every connected Chromebook with its self-reported health (Settings → Chromebook health, admins only).
  studentHealth: () =>
    [...students.values()]
      .map((s) => ({
        email: s.email, version: s.version, connectedAt: s.connectedAt, idle: s.idle, hw: s.hw,
        healthAt: s.healthAt, health: s.health, verified: s.verified,
      }))
      .sort((a, b) => a.email.localeCompare(b.email)),
  // Close one Chromebook's connection (a device key was revoked or removed).
  dropDevice: (deviceId: string, code: number, reason: string) => students.get(deviceId)?.socket.close(code, reason),
  // The concerning-content settings changed: give every extension the new word lists.
  concerningChanged: () => sendConcerningRules(),
  // New picture settings: tell every Chromebook that is being watched right now, so it takes effect straight away.
  screenChanged: () => { for (const st of students.values()) if (st.monitor !== "off") send(st.socket, { type: "monitor", mode: st.monitor, ...frameSettings() }); },
  // How many connected Chromebooks run each extension version (shown on the Settings page).
  connectedVersions: () => {
    const counts = new Map<string, number>();
    for (const s of students.values()) counts.set(s.version, (counts.get(s.version) ?? 0) + 1);
    return [...counts].map(([version, count]) => ({ version, count })).sort((a, b) => b.count - a.count);
  },
});

// Polled every 30 s by Docker's health check, so it's kept out of the log.
app.get("/health", { logLevel: "silent" }, async () => ({ ok: true, students: students.size }));

app.get("/ws/student", { websocket: true }, (socket, req) => {
  const q = req.query as Record<string, string>;
  // The key (or this Chromebook's own device key) and, when sign-in checking is on, the Google token travel in the
  // WebSocket subprotocol header ("classroom, <key>, <token>"), so they are not in the URL or the logs.
  // The old ?key= form is still accepted so extensions that haven't updated yet keep working.
  const offered = String(req.headers["sec-websocket-protocol"] ?? "").split(",").map((s) => s.trim());
  const secret = offered[0] === "classroom" && offered[1] ? offered[1] : q.key;
  const googleToken = offered[0] === "classroom" ? offered[2] ?? "" : "";
  if (!q.deviceId || !q.email) {
    socket.close(4401, "unauthorized");
    return;
  }
  // Which kind of key was shown.
  let deviceKeyOk = false;
  if (looksLikeDeviceKey(secret)) {
    const c = deviceKeysOn() ? checkDeviceKey(secret, q.deviceId) : ({ ok: false, code: 4412 } as const);
    if (!c.ok) {
      socket.close(c.code, c.code === 4411 ? "this Chromebook was blocked" : "unknown device key");
      return;
    }
    deviceKeyOk = true;
  } else if (!sameKey(secret, studentKey())) {
    socket.close(4401, "unauthorized");
    return;
  } else if (deviceKeysOn() && !enrollmentOpen()) {
    socket.close(4413, "registration is closed"); // the shared key alone no longer lets a new Chromebook in
    return;
  }
  const proceed = (verified: boolean, enrolledKey: string | null) => {
  const deviceId = q.deviceId;
  // Google Admin's ID for this Chromebook (extension 0.8.0+ on a managed Chromebook), plus what Admin knows about it.
  const hw = cleanDeviceId(q.hw);
  if (hw) recordDevice(hw, { serial: q.serial, assetId: q.asset, location: q.loc, email: q.email });
  // Which conversation version the extension speaks (see protocol.ts). Very old extensions send nothing = 1.
  const proto = parseProtocol(q.proto);
  if (!isSupportedProtocol(proto)) {
    socket.close(4426, "extension too old"); // update the extension (it normally does this by itself)
    return;
  }
  // Remember this student so teachers can find them when building a class (no roster or Google sync needed).
  recordSeenStudent(q.email, q.group);
  students.get(deviceId)?.socket.close(4409, "replaced");
  const student: Student = {
    deviceId,
    hw,
    email: normEmail(q.email),
    connectedAt: Date.now(),
    socket,
    proto,
    version: parseExtVersion(q.ext),
    monitor: "off",
    // "?" = extension state unknown, so the first recompute always tells it explicitly. This is what
    // releases a lock/rules the extension kept across a server restart that forgot them.
    lockKey: "?",
    rulesKey: "?",
    rulesClassId: null,
    blockedSeen: new Map(),
    blockedTimes: [],
    joinTimes: [],
    idle: "active",
    health: null,
    healthAt: 0,
    verified,
    historyKey: "?",
    concernSeen: new Map(),
    chatTimes: [],
    lowBattery: false,
    filterKey: "?",
    filterV: "",
    incognitoAccess: null,
    filterEventTimes: [],
    filterSeen: new Map(),
    checkTimes: [],
    requestTimes: [],
    approvedKey: "",
    visitTimes: [],
  };
  students.set(deviceId, student);
  send(socket, { type: "hello", protocol: SERVER_PROTOCOL }); // lets a newer extension adapt to an older server
  if (enrolledKey) send(socket, { type: "enrolled", key: enrolledKey }); // this Chromebook's own key from now on
  sendConcerningRules(student);
  recomputeHistory();
  if (hw) for (const t of teachers.values()) refreshWatch(t); // on a classroom's Chromebook: now part of that class
  broadcastPresence();
  recomputeMonitoring(); // a class may already be being watched
  recomputeLocks(); // ...or locked: a reloaded Chromebook is re-locked right away
  recomputeRules(); // ...and gets its website rules back
  sendTimer(student); // ...and a running timer
  sendClassNames(student);
  sendFilter(student); // the school web filter, which applies all the time
  sendApproved(student); // sites a teacher opened for this lesson
  tellDecisions(student); // answers to unblock requests that came while this Chromebook was away

  socket.on("message", (data) => {
    let m: any;
    try {
      m = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (m.type === "blocked") return onBlocked(student, m.url);
    if (m.type === "filterApplied") {
      student.filterV = String(m.v ?? "").slice(0, 20);
      if (typeof m.incognitoAccess === "boolean") student.incognitoAccess = m.incognitoAccess;
      return;
    }
    if (m.type === "filterEvent") return onFilterEvent(student, m);
    if (m.type === "check") return onCheck(student, m);
    if (m.type === "unblockRequest") return onUnblockRequest(student, m);
    if (m.type === "visit") {
      // School-wide records for the Filters page (only while switched on there; see filtering.ts).
      student.visitTimes = student.visitTimes.filter((x) => Date.now() - x < 60_000);
      if (student.visitTimes.length >= 60) return;
      student.visitTimes.push(Date.now());
      recordVisit(m.host);
      if (m.search) recordSearch(student.email, m.host, m.search);
      return;
    }
    if (m.type === "join") return onJoin(student, m);
    if (m.type === "idle") {
      const st = m.state === "idle" || m.state === "locked" ? m.state : "active";
      if (st !== student.idle) { student.idle = st; broadcastPresence(); }
      return;
    }
    if (m.type === "health") {
      student.health = cleanHealth(m);
      student.healthAt = Date.now();
      const b = student.health.battery;
      const low = !!b && !b.charging && b.level <= 0.2;
      if (low !== student.lowBattery) { student.lowBattery = low; broadcastPresence(); }
      return;
    }
    if (m.type === "nav") {
      if (student.historyKey === "1") recordNav(classIdsFor(student), student.email, m.url, m.title);
      return;
    }
    if (m.type === "concerning") return onConcerning(student, m);
    if (m.type === "reply" || m.type === "chat") return onStudentChat(student, m);
    if (m.type !== "frame" || student.monitor === "off") return; // ignore frames nobody asked for
    const image =
      typeof m.image === "string" && m.image.length < MAX_FRAME_CHARS && m.image.startsWith("data:image/jpeg;base64,")
        ? m.image
        : null;
    const out = {
      type: "frame",
      email: student.email,
      image,
      url: typeof m.url === "string" ? m.url.slice(0, 500) : "",
      title: typeof m.title === "string" ? m.title.slice(0, 200) : "",
      tabs: cleanTabs(m.tabs), // every open tab (extension 0.7.0+); undefined from older extensions
      ts: Date.now(),
    };
    // Relay only; frames are never stored.
    for (const [ts, t] of teachers) if (t.watching.has(student.email)) send(ts, out);
  });

  socket.on("close", () => {
    if (students.get(deviceId)?.socket === socket) students.delete(deviceId);
    if (hw) for (const t of teachers.values()) refreshWatch(t);
    broadcastPresence();
    if (hw) recomputeMonitoring();
  });
  }; // end of proceed

  const vmode = verifyMode();
  const begin = (verified: boolean) => {
    if (socket.readyState !== 1) return; // went away while we were checking
    let enrolledKey: string | null = null;
    if (!deviceKeyOk && deviceKeysOn()) enrolledKey = enrollDevice(q.deviceId, cleanDeviceId(q.hw), q.email);
    proceed(verified, enrolledKey);
  };
  if (vmode === "off") begin(false);
  else if (!googleToken) {
    if (vmode === "required") socket.close(4403, "sign-in could not be verified");
    else begin(false);
  } else {
    verifyGoogleToken(googleToken, q.email).then((r) => {
      if (!r.ok && vmode === "required") return void socket.close(4403, "sign-in could not be verified");
      begin(r.ok);
    });
  }
});

const originHost = (o: string) => {
  try {
    return new URL(o).host;
  } catch {
    return null;
  }
};

/**
 * Re-check every open dashboard against the database. An account that was removed, signed out, given a new
 * password or sent back to "choose a new password" loses its live connection at once (close code 4401); an account
 * whose role changed is asked to reload (4403) so the page shows the right controls.
 */
function revalidateTeachers() {
  let changed = false;
  for (const [socket, t] of teachers) {
    const u = userFromToken(t.token);
    if (!u || u.mustChange) {
      teachers.delete(socket);
      socket.close(4401, "signed out");
      changed = true;
    } else if (u.role !== t.user.role) {
      teachers.delete(socket);
      socket.close(4403, "account changed");
      changed = true;
    } else {
      t.user = u; // picks up a new display name
    }
  }
  if (changed) recomputeMonitoring(); // stop any screen capture that teacher was causing
}
// Account changes all go through the admin/account API, so check right after any successful change there.
app.addHook("onResponse", async (req, reply) => {
  if (req.method !== "GET" && req.url.startsWith("/api/") && reply.statusCode < 400 && teachers.size) revalidateTeachers();
});
// ...and once a minute for sessions that simply expired.
setInterval(revalidateTeachers, 60_000).unref();

app.get("/ws/teacher", { websocket: true }, (socket, req) => {
  // Browsers send the login cookie on same-origin WebSockets; reject cross-site pages.
  const origin = req.headers.origin;
  const token = req.cookies[COOKIE];
  const user = userFromToken(token);
  if (!user || user.mustChange || (origin && originHost(origin) !== req.headers.host)) {
    socket.close(4401, "unauthorized");
    return;
  }
  if (user.role === "filter") {
    socket.close(4403, "filter admins have no live view"); // their account only reaches the Filters page
    return;
  }
  const t: TeacherConn = { user, token: token!, watchClassId: null, watching: new Set(), focus: null };
  teachers.set(socket, t);
  sendPresence(socket, t);
  sendLocks([socket, t]);
  sendRulesState([socket, t]);
  sendUnblockQueues([socket, t]);
  socket.on("message", (data) => handleTeacherMessage(socket, t, data.toString()));
  socket.on("close", () => {
    teachers.delete(socket);
    recomputeMonitoring(); // teacher left: stop capturing immediately
  });
});

await app.listen({ port: PORT, host: "0.0.0.0" });

// Clean shutdown (docker stop, systemctl stop, Ctrl+C): stop accepting connections, then close the database so
// nothing is cut off halfway through a write. Chromebooks reconnect by themselves when the server is back.
let stopping = false;
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, async () => {
    if (stopping) return;
    stopping = true;
    app.log.info(`${sig} received, shutting down`);
    const force = setTimeout(() => process.exit(1), 8000);
    force.unref();
    try {
      for (const s of students.values()) s.socket.close(1012, "server restarting");
      for (const sock of teachers.keys()) sock.close(1012, "server restarting");
      await app.close();
      db.close();
    } finally {
      process.exit(0);
    }
  });
}

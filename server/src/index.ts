// =====================================================================================================================
// index.ts: the server's entry point and its live "switchboard"
// =====================================================================================================================
//
// WHAT THIS FILE DOES
//   Starts the web server (Fastify) and holds everything that is LIVE and IN MEMORY:
//     - every connected Chromebook (the `students` map, keyed by the extension's deviceId)
//     - every open teacher dashboard (the `teachers` map, keyed by its WebSocket)
//     - class locks, class modes ("website rules"), timers and teacher-approved sites (all in memory on purpose:
//       a server restart releases them, so nothing can get stuck on forever)
//   and routes messages between the two kinds of WebSocket:
//     /ws/student  one per Chromebook (extension/background.js connects here)
//     /ws/teacher  one per open dashboard tab (server/public/app.js connects here)
//
//   Everything that is STORED (accounts, classes, filter policies, logs...) lives in the SQLite database and is
//   handled by the other modules; the HTTP API for it is in routes.ts (dashboard/admin) and filter-routes.ts
//   (Filters page). This file wires those in near the bottom (registerRoutes / registerFilterRoutes) and hands them
//   callbacks so a change saved over HTTP is pushed to live connections at once.
//
// HOW TO READ IT (top to bottom)
//   1. Types and in-memory state       Student, TeacherConn, locks, rules, timers, approvals
//   2. "recompute*" functions          the core pattern (see below)
//   3. handleTeacherMessage            every command a dashboard can send (watch, lock, rules, openUrl, announce...)
//   4. Student message handlers        onStudentChat, onConcerning, onBlocked, onJoin, onFilterEvent, onCheck...
//   5. School web filter + unblock     sendFilter / recomputeFilters, onCheck, approvals, onUnblockRequest/Answer
//   6. Startup                         bootstrap accounts, Fastify plugins (cookie, helmet CSP, websocket, static)
//   7. Routes                          registerFilterRoutes, registerRoutes, /health, /ws/student, /ws/teacher
//   8. Shutdown                        SIGTERM/SIGINT handling
//
// THE "RECOMPUTE" PATTERN (most important idea in this file)
//   State changes never send messages directly. Instead, a change updates the in-memory maps and then calls a
//   recompute function (recomputeLocks, recomputeRules, recomputeMonitoring, recomputeHistory, recomputeFilters,
//   recomputeApprovals). Each one works out what EVERY connected Chromebook should have, compares it with a "key"
//   remembered on the Student (lockKey, rulesKey, historyKey, filterKey, approvedKey, classesKey...) and sends a
//   message only when the key changed. A key of "?" means "this extension hasn't been told anything yet", which
//   forces the first send after a (re)connect; that is what clears a lock an extension kept across a server restart.
//   Debugging tip: if a Chromebook isn't getting an update, check that the change calls the right recompute*, and
//   that the key string actually includes the field that changed.
//
// WEBSOCKET CLOSE CODES SENT TO CHROMEBOOKS (the extension reacts to these; see extension/background.js)
//   4401 unauthorized / key changed     wrong student key, or the admin rotated the key
//   4403 sign-in could not be verified  verified sign-in is "required" and Google didn't confirm the account
//   4409 replaced                       the same deviceId connected again (a newer connection wins)
//   4411 this Chromebook was blocked    its device key was revoked (security.ts)
//   4412 unknown device key             a device key the server doesn't know (or device keys are off)
//   4413 registration is closed         device keys are on and enrollment is closed; the shared key isn't enough
//   4426 extension too old              protocol below MIN_EXTENSION_PROTOCOL (protocol.ts)
//   1012 server restarting              clean shutdown; the extension reconnects by itself
//   Close codes sent to DASHBOARDS: 4401 signed out / unauthorized, 4403 account changed or filter-admin account.
//
// MESSAGES FROM A CHROMEBOOK (/ws/student, handled at the bottom of this file)
//   frame, nav, idle, health, blocked, join, chat/reply, concerning, filterApplied, filterEvent, check,
//   unblockRequest, visit, unlockAsk, pasteTry, aiPrompt
// MESSAGES TO A CHROMEBOOK
//   hello, enrolled, monitor, lock, rules, history, concerning, classes, filter, checked, approved, timer, sound,
//   openUrl, announce, closeTabs, mute, joinResult, chatResult, unblockResult, unblockDecision, unlockAskResult, aiPrompts
//
// DEBUGGING
//   - GET /health returns { ok, students: <connected Chromebooks> } (silent in the log, Docker polls it).
//   - Fastify logs every HTTP request; the student key is redacted from URLs (redactUrl below).
//   - Admin Settings -> Chromebook health shows each connection's version, idle state and last health report
//     (studentHealth callback below), and Filters -> Overview shows which Chromebooks run the current filter
//     (the `status` callback passed to registerFilterRoutes).
//   - Timers in this file: pruneLocks every 15 s; sessions/unblock/chat/timer cleanup every 60 s; recomputeFilters
//     every 60 s; revalidateTeachers every 60 s; log pruning every 6 h.
// =====================================================================================================================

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
  watchOnlyFor,
  setWatchOnly,
  type User,
} from "./db.js";
import { registerRoutes } from "./routes.js";
import { registerFilterRoutes } from "./filter-routes.js";
import { PRELOAD_MAX, pruneHits, recordHit, startOnlineListScheduler, topHits } from "./online-lists.js";
import * as unblock from "./unblock.js";
import { checkHost, compileFor, entryCovers, logFilterEvent, pruneFilterEvents, recordSearch, recordVisit, EVENT_KINDS, type EventKind } from "./filtering.js";
import { startDirectoryScheduler } from "./directory.js";
import { getConfig } from "./config.js";
import { screenForExtension } from "./screen.js";
import { addChat, allowStudentChat, awaitingReply, chatOff, chatRecipients, cleanChatText, clearChat, getChat, lastChatClass, logChat, pruneChat, pruneChatLog, setChatOff, studentChat, chatPermission, grantReply, useReply, clearReplies, replyAllowances, CHAT_OFF_ERROR, type ChatMsg } from "./chat.js";
import { bootstrapLocalAdmin } from "./accounts.js";
import { recordSeenStudent } from "./students.js";
import { TOUCH_EVERY_MS, compareVersions, latestOf, listExtVersions, recordExtVersion } from "./extversions.js";
import { ensureStudentKey, studentKey } from "./secrets.js";
import { needsSetup, setupCode } from "./setup.js";
import { SERVER_PROTOCOL, isSupportedProtocol, parseExtVersion, parseProtocol } from "./protocol.js";
import { extensionDistDir } from "./paths.js";
import { startBackupScheduler } from "./backup.js";
import { normSites } from "./rulesets.js";
import { checkDeviceKey, deviceKeysOn, enrollDevice, enrollmentOpen, looksLikeDeviceKey, verifyGoogleToken, verifyMode } from "./security.js";
import { endSession, pruneSessions, readHistory, recordNav, runningSessions, sessionRunning, touchSession } from "./history.js";
import { pruneBatches, startAiScheduler } from "./ai-check.js";
import { claim, claimedBy, claimOf, freeFor, pruneClaims, release } from "./claims.js";
import { pruneReviews } from "./counselor.js";
import { startAlertEmails } from "./alert-email.js";
import { concerningSettings, logConcerning, pruneConcerning, rulesForExtension, startSourceScheduler } from "./concerning.js";
import { promptSettings, prunePrompts, savePrompt, wordListsChanged } from "./prompts.js";
import { describeStudents, logActivity, startActivityPruning } from "./activity.js";
import { pruneScreenshots, saveScreenshot } from "./screenshots.js";
import { forgetFrames, lastFramesFor, pruneFrames, rememberFrame } from "./lastframes.js";
import {
  classDeviceIds,
  classIdsForDevice,
  cleanDeviceId,
  deviceIdsVisibleTo,
  getDevice,
  recordDevice,
  redeemJoinCode,
} from "./devices.js";

// ---------- 1. Types and in-memory state ----------

const PORT = Number(getConfig("PORT", "3000"));
/** Constant-time comparison of the key a Chromebook offered with the real student key (hashing first evens out lengths). */
const sameKey = (a: unknown, b: string) => {
  const x = createHash("sha256").update(String(a ?? "")).digest();
  return timingSafeEqual(x, createHash("sha256").update(b).digest());
};
const MAX_FRAME_CHARS = 600_000; // biggest screen picture (base64 data: URL) relayed to teachers; larger ones are dropped
const SCREENSHOT_MAX_AGE_MS = 15_000; // the Screenshot button refuses a picture older than this (screen went stale)

/** What a Chromebook is asked to capture: nothing, small thumbnails (class grid) or a big picture (zoomed-in view). */
type MonitorMode = "off" | "thumb" | "full";

/** Picture rate, size and sharpness from Settings → Screen pictures (see screen.ts). */
const frameSettings = () => screenForExtension();

/**
 * One live Chromebook connection (/ws/student). Created in `proceed` inside the /ws/student handler and removed when
 * the socket closes. Nothing here is saved: the fields ending in "Key" remember what this extension was last told
 * (see "the recompute pattern" at the top), and the arrays/maps of times are per-connection rate limits.
 */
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
  chatKey: string; // the last {type:"chatState"} sent (only sent again when it changes)
  // The last picture this Chromebook sent while zoomed in on ("full" mode). Kept in memory only, so a teacher's
  // Screenshot button saves exactly what the Chromebook sent, not anything the dashboard could change.
  lastFull?: { image: string; url: string; title: string; at: number };
  lowBattery: boolean;
  classesKey?: string; // the class names last sent to this Chromebook
  filterKey: string; // version of the school web filter last sent ("off" = filtering off, "?" = not told yet)
  filterV: string; // version the extension says it has installed ("" = none / older extension)
  incognitoAccess: boolean | null; // can the extension see incognito windows? (null = didn't say)
  filterEventTimes: number[]; // recent filter reports, to cap them per minute
  filterSeen: Map<string, number>; // "kind|host" -> last time it was logged (stops repeats)
  filterPolicy?: ReturnType<typeof compileFor>; // the compiled policy last sent (answers online-list checks)
  checkTimes: number[]; // recent online-list checks, to cap them per minute
  preloadV: string; // the policy version the shared answers in preloadSent belong to
  preloadSent: Set<string>; // shared online-list answers already sent for preloadV (sendPreload)
  requestTimes: number[]; // recent unblock requests, to cap them
  approvedKey: string; // the sites a teacher opened for this student, as last sent
  visitTimes: number[]; // recent visit reports, to cap them per minute
  pasteTryAt: number; // last "tried to paste" flash sent to teachers (onPasteTry)
  promptTimes: number[]; // when this Chromebook's last AI chatbot prompts arrived (onAiPrompt rate limit)
  lastPrompt: string; // the last prompt text, so the same one twice in a row is kept once
  versionSavedAt: number; // when this connection last wrote its version and "last seen" time (extversions.ts)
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

// Feature gates by extension version. Chromebooks update on their own schedule, so before sending a message an older
// extension wouldn't understand, the server checks the version it reported when it connected (`?ext=`). Commands
// skipped this way are counted as "old" in the teacher's "sent to N" reply (see sendToStudents).
/** True if the student's extension is at least `min` (e.g. "0.7.0"). Unknown versions count as old. */
function extAtLeast(s: Student, min: string) {
  if (s.version === "unknown") return false;
  const a = s.version.split(".").map(Number), b = min.split(".").map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return true;
}
/** Saves this Chromebook's version and "now" as its last-seen time (kept after it disconnects). */
function saveExtVersion(s: Student) {
  s.versionSavedAt = Date.now();
  try { recordExtVersion({ email: s.email, version: s.version, deviceId: s.deviceId, hw: s.hw }, s.versionSavedAt); }
  catch (e) { app.log.warn({ err: e }, "could not save extension version"); }
}
/** Extension version that understands messages, closing tabs, the tab list and blocked-site reports. */
const EXT_CLASSROOM_TOOLS = "0.7.0";
/** Extension version that understands mute, one-tab mode, idle status and health reports. */
const EXT_MODES = "0.9.0";
const EXT_TIMER = "0.12.0"; // countdown timer shown on students' screens
const EXT_SOUND = "0.12.0"; // sounds a teacher plays on a Chromebook, and students' replies to messages
const EXT_FOCUS_TAB = "0.17.0"; // "go to this tab": bring one of the student's open tabs to the front
const EXT_UPDATE_CHECK = "0.17.2"; // "check for updates now" from Settings -> Chromebooks
/** Sounds a teacher can play on a Chromebook. Files live in public/sounds. */
const SOUNDS: Record<string, string> = { ding: "Ding", chime: "Chime", buzzer: "Buzzer", siren: "Siren" };
/** Extension version with page history, concerning-content checks, device keys and verified sign-in. */
const EXT_V10 = "0.10.0";

/** One open dashboard tab (/ws/teacher). A teacher watches at most one class at a time per tab. */
interface TeacherConn {
  user: User;
  token: string; // the login session this dashboard opened with; re-checked when accounts change
  watchClassId: number | null;
  watching: Set<string>; // student emails in the class being watched
  focus: string | null; // student currently zoomed in on
  /**
   * Watch only (admins, on by default; users.watch_only): in a class the admin doesn't own, this dashboard can look
   * (screens, tabs, page history, screenshots) but changes nothing on students' Chromebooks, doesn't start or keep a
   * class session going, and never receives that class's unblock requests or student messages. The admin's own
   * classes work as usual. "Take control" on the live view turns it off. See lookingOnly().
   */
  watchOnly: boolean;
}

/** Commands a watch-only dashboard may not send (everything that changes a student's Chromebook or answers them). */
const CHANGES_STUDENTS = new Set([
  "lock", "rules", "openUrl", "announce", "chat", "chatControl", "timer", "sound", "closeTabs", "focusTab", "mute",
  "unlockAskClear", "unblockAnswer", "unblockForward", "lockIn", "lockInRelease", "endClass",
]);
/** Is this dashboard only looking at this class (watch only, and the class isn't the admin's own)? */
function lookingOnly(t: TeacherConn, cid: number | null): boolean {
  if (!t.watchOnly) return false;
  if (cid === null || !Number.isFinite(cid)) return true;
  return classOwner(cid) !== t.user.email;
}

// The two live registries. Note: `students` is keyed by deviceId (one entry per Chromebook profile), so the same
// student signed in on two Chromebooks appears twice. Code that targets "a student" loops over students.values()
// and matches on .email.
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
// "Request to unlock" from a locked student's lock screen: email -> when they asked. The teacher's live view makes that
// student's tile glow until they are unlocked (recomputeLocks clears it) or the teacher clears it (unlockAskClear).
const unlockAsks = new Map<string, number>();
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
  noCopyPaste: boolean; // block copy, cut, paste and drag-drop on web pages ("Essay" modes)
  name: string; // the mode's name ("Unit 3 test"), shown to students on the blocked page and in the pop-up; may be ""
  by: string;
  until: number;
}
const rules = new Map<number, RulesInfo>();
// Modes started on some students of a class (a group, or ticked tiles), by student email. More specific than the
// class's mode, so it wins over it while both run. Starting or stopping a mode for the whole class clears these.
const studentRules = new Map<string, RulesInfo & { classId: number }>();
const RULES_MAX_MS = 2 * 60 * 60 * 1000;

/** Sends one JSON message if the socket is still open (readyState 1); silently skips closed sockets. */
const send = (socket: WebSocket, msg: unknown) => {
  if (socket.readyState === 1) socket.send(JSON.stringify(msg));
};

// ---------- 2. Who sees whom, and the recompute* functions ----------

/**
 * Who a teacher may see: students in their classes, plus whoever is on a Chromebook tied to one of their classes.
 * Admins see everyone. Returns a test to run on each connected student.
 */
function visibilityFor(user: User) {
  const emails = visibleStudentEmails(user);
  const devices = deviceIdsVisibleTo(user);
  // A shared Chromebook locked into another teacher's class (claims.ts) stops counting for this teacher.
  const heldOk = new Map<number, boolean>();
  const notHeldAway = (hw: string) => {
    const c = claimOf(hw);
    if (!c) return true;
    if (!heldOk.has(c.classId)) heldOk.set(c.classId, watchableStudents(user, c.classId) !== null);
    return heldOk.get(c.classId)!;
  };
  return (s: Student) => emails === "all" || emails.has(s.email) || (!!s.hw && devices !== "all" && devices.has(s.hw) && notHeldAway(s.hw));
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
  for (const s of students.values()) if (s.hw && devices.has(s.hw) && freeFor(s.hw, classId)) out.add(s.email);
  return [...out];
}

/** Every class a connected student is in: by their email and by the Chromebook they're on. */
/** Tells a teacher which classes / students (in the class they watch) have student chat switched off. */
function sendChatOff(socket: WebSocket, t: TeacherConn) {
  const c = chatOff();
  send(socket, { type: "chatOff", classes: c.classes, students: c.students.filter((e) => t.watching.has(e)) });
}
function classIdsFor(s: Student): number[] {
  const ids = classIdsForStudent(s.email);
  if (!s.hw) return ids;
  // A Chromebook locked into one class (claims.ts) counts only for that class.
  return [...new Set([...ids, ...classIdsForDevice(s.hw).filter((c) => freeFor(s.hw, c))])];
}

const sendPresence = (socket: WebSocket, t: TeacherConn) => {
  send(socket, { type: "presence", students: presenceFor(t.user) });
  sendClaims(socket, t);
};

/**
 * "Lock in" state of the class a teacher is watching (claims.ts): which of its Chromebooks it holds, how many of its
 * online Chromebooks are still free to lock in, and which are locked into another class (and by whom).
 */
function sendClaims(socket: WebSocket, t: TeacherConn) {
  const id = t.watchClassId;
  if (id === null) return;
  const devs = classDeviceIds(id);
  if (!devs.size) return send(socket, { type: "claims", classId: id, mine: [], free: 0, elsewhere: [], shared: false });
  const mine = claimedBy(id).filter((hw) => devs.has(hw));
  const onlineHw = new Set([...students.values()].filter((s) => s.hw && devs.has(s.hw)).map((s) => s.hw));
  let free = 0;
  for (const hw of onlineHw) if (!claimOf(hw)) free++;
  const elsewhere: { hw: string; className: string; by: string }[] = [];
  for (const hw of devs) {
    const c = claimOf(hw);
    if (c && c.classId !== id) elsewhere.push({ hw, className: classLabel(c.classId), by: c.by });
  }
  // Only Chromebooks also tied to another class need locking in; the dashboard shows the button only then.
  const shared = [...devs].some((hw) => classIdsForDevice(hw).some((c) => c !== id));
  send(socket, { type: "claims", classId: id, mine, free, elsewhere, shared });
}

/** After Chromebooks were locked in or let go: everyone's membership, presence, locks and modes follow at once. */
function onClaimsChange() {
  recomputeHistory();
  onRosterChange();
}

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
      if (mode !== "full") s.lastFull = undefined;
      send(s.socket, { type: "monitor", mode, ...frameSettings() });
    }
  }
  pushChatStates(); // who has the class open decides where a message goes, and so whether chat is on for it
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

/**
 * Tell each student's extension whether it should be locked (only sends on change).
 * A student can be under several locks at once (a class lock for each of their classes, plus a single-student lock);
 * the one that lasts longest wins. Debugging: a Chromebook that stays locked after "Unlock" usually means another of
 * its classes (or a single-student lock from another class) is still locked; the `locks` message to dashboards shows both.
 */
function recomputeLocks() {
  let asksChanged = false;
  const off = chatOff(), replies = replyAllowances();
  for (const s of students.values()) {
    if (!locks.size && !studentLocks.size && !s.lockKey) continue;
    let info: LockInfo | null = studentLocks.get(s.email) ?? null;
    for (const cid of locks.size ? classIdsFor(s) : []) {
      const l = locks.get(cid);
      if (l && (!info || l.until > info.until)) info = l;
    }
    if (!info && unlockAsks.delete(s.email)) asksChanged = true; // unlocked: the request is answered
    // chat: whether the lock screen offers "Message my teacher": chat is on, or it's off but a teacher's message is
    // waiting for its one reply (the same rule as everywhere else, see chatPlan).
    const chat = info ? chatPlan(s, off, replies).perm.allowed : false;
    const key = info ? `${info.until}|${info.message}|${chat}` : "";
    if (key === s.lockKey) continue;
    s.lockKey = key;
    send(
      s.socket,
      info ? { type: "lock", locked: true, message: info.message, by: info.by, className: info.className, until: info.until, chat } : { type: "lock", locked: false },
    );
  }
  if (asksChanged) sendLocks();
}

/** {type:"unlockAsk", id} from a locked student's lock screen ("Request to unlock"). */
function onUnlockAsk(s: Student, m: any) {
  const answer = (r: object) => send(s.socket, { type: "unlockAskResult", id: m.id, ...r });
  if (!s.lockKey) return answer({ ok: false, error: "Your screen isn't locked." });
  if (!unlockAsks.has(s.email)) {
    unlockAsks.set(s.email, Date.now());
    sendLocks();
  }
  answer({ ok: true });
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
    // Students asking to be unlocked ({ email: when }), for the ones this teacher can see.
    const canSee = visibilityFor(t.user);
    const asks: Record<string, number> = {};
    for (const [email, at] of unlockAsks) if ([...students.values()].some((st) => st.email === email && canSee(st))) asks[email] = at;
    send(socket, { type: "locks", classIds: ids, students: single, asks });
  }
}

/**
 * Same as recomputeLocks, for website rules (a teacher's "class mode"). The longest-lasting mode among the student's
 * classes wins, and `rulesClassId` remembers which class that is (blocked-site alerts and unblock requests go to it).
 * Class modes are separate from the school web filter (sendFilter below): the extension combines the two.
 */
function recomputeRules() {
  for (const s of students.values()) {
    if (!rules.size && !studentRules.size && !s.rulesKey) continue;
    let info: RulesInfo | null = null;
    s.rulesClassId = null;
    const cids = classIdsFor(s);
    const own = studentRules.get(s.email);
    if (own && cids.includes(own.classId)) (info = own), (s.rulesClassId = own.classId);
    else for (const cid of cids) {
      const r = rules.get(cid);
      if (r && (!info || r.until > info.until)) (info = r), (s.rulesClassId = cid);
    }
    const key = info ? `${info.name}|${info.mode}|${info.until}|${info.oneTab}|${info.mute}|${info.noCopyPaste}|${info.sites.join(",")}` : "";
    if (key === s.rulesKey) continue;
    s.rulesKey = key;
    send(
      s.socket,
      info
        ? { type: "rules", mode: info.mode, name: info.name, sites: info.sites, by: info.by, until: info.until, oneTab: info.oneTab, mute: info.mute, noCopyPaste: info.noCopyPaste }
        : { type: "rules", mode: "off" },
    );
  }
}

/** Tells dashboards which of their classes have a mode running (so the live view shows it and offers "Stop"). */
function sendRulesState(only?: [WebSocket, TeacherConn]) {
  for (const [socket, t] of only ? [only] : teachers) {
    const out: Record<number, { mode: string; name: string; sites: string[]; oneTab: boolean; mute: boolean; noCopyPaste: boolean }> = {};
    for (const [id, r] of rules)
      if (watchableStudents(t.user, id) !== null) out[id] = { mode: r.mode, name: r.name, sites: r.sites, oneTab: r.oneTab, mute: r.mute, noCopyPaste: r.noCopyPaste };
    // Modes on some students (groups): only for the class this dashboard has open. { email: { name, mode } }
    const some: Record<string, { name: string; mode: string }> = {};
    for (const [e, r] of studentRules) if (r.classId === t.watchClassId) some[e] = { name: r.name, mode: r.mode };
    send(socket, { type: "rulesState", rules: out, students: some });
  }
  if (!only) sendUnblockQueues(); // the "blocked by your class mode" label on open requests follows the mode
}

/**
 * Starts a mode on a class ({mode:"allow"|"block"|"open", name, sites, oneTab, mute}) or turns it off ({mode:"off"}).
 * Used by the Mode buttons and by a timer's "when it ends" choice. Returns an error message, "unchanged" when
 * there was nothing to turn off, or null when it worked (dashboards and Chromebooks are then told).
 */
function setClassMode(t: TeacherConn, id: number, m: any, via = ""): string | null {
  const err0 = checkModeMessage(m);
  if (err0) return err0;
  // A mode for the whole class replaces (or, turned off, ends) the modes running on its groups too.
  let hadSome = false;
  for (const [e, r] of studentRules) if (r.classId === id) (studentRules.delete(e), (hadSome = true));
  if (m.mode === "off") {
    if (!rules.delete(id) && !hadSome) return "unchanged";
    logActivity({ actor: t.user.email, action: "rules-off", classId: id, detail: via });
  } else if (m.mode === "allow" || m.mode === "block" || m.mode === "open") {
    const err = checkModeMessage(m);
    if (err) return err;
    const sites = m.mode === "open" ? [] : normSites(m.sites);
    const oneTab = m.oneTab === true, mute = m.mute === true, noCopyPaste = m.noCopyPaste === true;
    rules.set(id, { mode: m.mode, name: typeof m.name === "string" ? m.name.trim().slice(0, 60) : "", sites, oneTab, mute, noCopyPaste, by: t.user.name ?? t.user.email, until: Date.now() + RULES_MAX_MS });
    const opts = [oneTab && "one tab only", mute && "muted", noCopyPaste && "no copy and paste", via].filter(Boolean).join(", ");
    logActivity({ actor: t.user.email, action: "rules", classId: id,
      target: m.mode === "allow" ? "only allow" : m.mode === "block" ? "block" : "no site limits",
      detail: [sites.join(", "), opts].filter(Boolean).join(" | ") });
  } else {
    return "unknown mode";
  }
  recomputeRules();
  sendRulesState();
  return null;
}
/**
 * Same as setClassMode, for some students of a class (a group, or ticked tiles): their mode wins over the class's
 * while it runs. {mode:"off"} ends theirs (they go back to the class's mode, if one is running).
 */
function setStudentsMode(t: TeacherConn, id: number, emails: string[], m: any, via = ""): string | null {
  const err = checkModeMessage(m);
  if (err) return err;
  const who = describeStudents(emails);
  if (m.mode === "off") {
    let any = false;
    for (const e of emails) if (studentRules.get(e)?.classId === id) (studentRules.delete(e), (any = true));
    if (!any) return "unchanged";
    logActivity({ actor: t.user.email, action: "rules-off", classId: id, target: who, detail: via });
  } else {
    const sites = m.mode === "open" ? [] : normSites(m.sites);
    const oneTab = m.oneTab === true, mute = m.mute === true, noCopyPaste = m.noCopyPaste === true;
    const info = { mode: m.mode, name: typeof m.name === "string" ? m.name.trim().slice(0, 60) : "", sites, oneTab, mute, noCopyPaste, by: t.user.name ?? t.user.email, until: Date.now() + RULES_MAX_MS, classId: id };
    for (const e of emails) studentRules.set(e, info);
    const opts = [oneTab && "one tab only", mute && "muted", noCopyPaste && "no copy and paste", via].filter(Boolean).join(", ");
    logActivity({ actor: t.user.email, action: "rules", classId: id,
      target: `${m.mode === "allow" ? "only allow" : m.mode === "block" ? "block" : "no site limits"} for ${who}`,
      detail: [sites.join(", "), opts].filter(Boolean).join(" | ") });
  }
  recomputeRules();
  sendRulesState();
  return null;
}
/**
 * Locks or unlocks a class (only = null) or some of its students. Used by the Lock/Unlock buttons and by a timer's
 * "when it ends: lock screens" choice (`via` then says so in the activity log).
 */
function setLock(t: TeacherConn, classId: number, only: string[] | null, locked: boolean, msg: unknown, via = "") {
  const by = t.user.name ?? t.user.email;
  const message = String(msg ?? "").trim().slice(0, 200) || DEFAULT_LOCK_MSG;
  if (only) {
    // Lock or unlock just the chosen students.
    for (const e of only) {
      if (locked) studentLocks.set(e, { message, by, className: classLabel(classId), until: Date.now() + LOCK_MAX_MS, classId });
      else studentLocks.delete(e);
    }
  } else if (locked) {
    locks.set(classId, { message, by, className: classLabel(classId), until: Date.now() + LOCK_MAX_MS });
  } else {
    // Unlocking the class also releases students locked one by one from it.
    locks.delete(classId);
    for (const [e, l] of studentLocks) if (l.classId === classId) studentLocks.delete(e);
  }
  // A custom lock-screen message is something a student is told, so it goes in the message record too.
  if (locked && message !== DEFAULT_LOCK_MSG) {
    const members = new Set(only ?? classMembers(t.user, classId) ?? []);
    for (const st of students.values()) if (members.has(st.email)) logChat({ student: st.email, teacher: t.user.email, sender: "teacher", classId, text: message, kind: "lock screen" });
  }
  recomputeLocks();
  sendLocks();
  logActivity({ actor: t.user.email, action: locked ? "lock" : "unlock", classId,
    target: describeStudents(only), detail: [locked ? message : "", via].filter(Boolean).join(" | ") });
}
/** Checks a mode before it is started (or saved on a timer to start later). Returns an error message or null. */
function checkModeMessage(m: any): string | null {
  if (m.mode === "off") return null;
  if (m.mode !== "allow" && m.mode !== "block" && m.mode !== "open") return "unknown mode";
  const oneTab = m.oneTab === true, mute = m.mute === true, noCopyPaste = m.noCopyPaste === true;
  if (m.mode !== "open" && !normSites(m.sites).length) return "add at least one website";
  if (m.mode === "open" && !oneTab && !mute && !noCopyPaste) return "choose at least one option, or a site list";
  return null;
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
/**
 * Tell Chromebooks whether to send what students type to AI chatbots (prompts.ts; off by default). Extensions older
 * than 0.23.0 don't know the message and ignore it.
 */
function sendPromptState(only?: Student) {
  const msg = { type: "aiPrompts", on: promptSettings().enabled };
  for (const s of only ? [only] : students.values()) send(s.socket, msg);
}
/** Push the concerning-content word lists (or "off") to every connected extension. */
function sendConcerningRules(only?: Student) {
  const msg = { type: "concerning", ...rulesForExtension() };
  for (const s of only ? [only] : students.values()) if (extAtLeast(s, EXT_V10)) send(s.socket, msg);
}

/** Drops locks and class modes that have run out (or whose class was deleted), then tells everyone. Runs every 15 s. */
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
  for (const [e, r] of studentRules) {
    if (r.until <= Date.now() || !classExists(r.classId)) {
      studentRules.delete(e);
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
setInterval(() => pruneFrames(), 10 * 60_000).unref();
// Once a minute: end class sessions nobody is watching any more (history.ts), move unanswered unblock requests on
// to the admins when their class has ended, drop old chats and finished timers.
setInterval(() => {
  const watched = [...teachers.values()].flatMap((t) => (t.watchClassId === null || lookingOnly(t, t.watchClassId) ? [] : [t.watchClassId]));
  const ended = pruneSessions(watched);
  if (ended.length) recomputeHistory();
  if (pruneClaims()) onClaimsChange(); // a class that went idle lets go of its locked-in Chromebooks
  for (const id of ended) { clearChat(id); clearReplies("class", id); } // a class that went idle takes its conversations with it
  if (ended.length) pushChatStates();
  endedRequests();
  pruneChat();
  let gone = false;
  for (const [e, x] of timers) if (x.endsAt < Date.now() - 60_000) { timers.delete(e); gone = true; }
  if (gone) sendTimerStates();
}, 60_000).unref();
setInterval(() => { try { pruneConcerning(); pruneReviews(); pruneBatches(); pruneChatLog(); pruneScreenshots(); } catch { /* not important */ } }, 6 * 3600_000).unref();
// Unflagged AI chatbot prompts go after their few days (prompts.ts); checked hourly so they don't stay much longer.
setInterval(() => { try { prunePrompts(); } catch { /* not important */ } }, 3600_000).unref();
try { prunePrompts(); } catch { /* not important */ }

// ---------- Messages, timers and class names (student side) ----------

/**
 * A student wrote to their teacher: from the toolbar pop-up ("chat") or as a reply to a teacher's message ("reply").
 * It goes to the teachers who are watching a class this student is in, and waits in the chat until a teacher answers.
 */
function onStudentChat(s: Student, m: any) {
  const answer = (r: object) => { if (m.id !== undefined) send(s.socket, { type: "chatResult", id: m.id, ...r }); };
  const text = cleanChatText(m.text, 300);
  if (!text) return answer({ ok: false, error: "Type a message first." });
  const plan = chatPlan(s);
  if (!plan.mine.length) return answer({ ok: false, error: "You aren't in a class yet, so there is no teacher to send this to." });
  // Chat off: no new messages, only the one reply to a teacher's message (chatPermission in chat.ts).
  if (!plan.perm.allowed) { pushChatStates(); return answer({ ok: false, error: CHAT_OFF_ERROR, chatOff: true }); }
  if (!allowStudentChat(s.chatTimes)) return answer({ ok: false, error: "That's a lot of messages. Wait a minute and try again." });
  const classes = [...plan.perm.open, ...plan.perm.once];
  for (const id of plan.perm.once) useReply(id, s.email); // that was their one reply there
  // Only the teachers of a class that takes it get it (a co-watched class with chat off and no reply waiting doesn't).
  const watchers = plan.watchers.filter(([, t]) => classes.includes(t.watchClassId));
  const msg: ChatMsg = { from: "student", text, by: "", at: Date.now() };
  for (const id of classes) addChat(id, s.email, msg);
  const seenBy = new Set<string>(); // the teachers who had this student's class open and so received it
  for (const [ts, t] of watchers) { send(ts, { type: "chat", email: s.email, msg }); seenBy.add(t.user.email); }
  logChat({ student: s.email, teacher: [...seenBy].join(", "), sender: "student", classId: classes[0] ?? null, text });
  pushStudentChat(s.email, msg);
  answer({ ok: true, delivered: watchers.length > 0 });
  if (plan.perm.once.length) { pushChatStates(); recomputeLocks(); } // the reply is used up: locked again
}

/**
 * Where a message from this student would go right now, and whether it may. Who gets it: the teachers who have this
 * student's class open; a teacher running the class comes first, and an admin who has it open (to look in on it) only
 * gets it when no teacher has it open. Which class conversation(s) it belongs to: the class each of those has open.
 * With nobody watching, the class the student was last talking in, else one of their classes that is in session,
 * else their first class. perm: which of those classes take it (chat on, or off with a teacher's message waiting for
 * its one reply).
 */
function chatPlan(s: Student, off = chatOff(), replies = replyAllowances()) {
  const mine = classIdsFor(s);
  const watchers = chatRecipients([...teachers].filter(([, t]) => t.watching.has(s.email) && t.watchClassId !== null && !lookingOnly(t, t.watchClassId)));
  let classes: number[] = [...new Set(watchers.map(([, t]) => t.watchClassId as number))];
  if (!classes.length && mine.length) {
    const last = lastChatClass(s.email);
    classes = [last !== undefined && last !== null && mine.includes(last) ? last : (mine.find((id) => sessionRunning(id)) ?? mine[0])];
  }
  return { mine, watchers, classes, perm: chatPermission(classes, s.email, off, replies) };
}

/**
 * Tells each Chromebook whether its student may write to a teacher now: {type:"chatState", allowed, once}. once = chat
 * is off and this is their one reply. The pop-up, message window and lock screen hide the send box when not allowed.
 * Only sent when it changes. Not in a class yet counts as allowed (the server explains when they try).
 */
function pushChatStates() {
  const off = chatOff(), replies = replyAllowances();
  for (const s of students.values()) {
    const p = chatPlan(s, off, replies);
    const allowed = !p.mine.length || p.perm.allowed;
    const once = allowed && p.mine.length > 0 && !p.perm.open.length;
    const key = `${allowed}|${once}`;
    if (key === s.chatKey) continue;
    s.chatKey = key;
    send(s.socket, { type: "chatState", allowed, once });
  }
}

/** Shows a new chat message on every Chromebook this student is signed in to (the pop-up and message window draw it
 *  as a bubble). Older extensions ignore the message. */
function pushStudentChat(email: string, msg: ChatMsg) {
  for (const st of students.values()) if (st.email === email) send(st.socket, { type: "chatMsg", msg });
}
/** A class ended: its conversations are gone, so open chat windows on those Chromebooks reload theirs. */
function resetStudentChats(emails: Iterable<string>) {
  const set = new Set(emails);
  for (const st of students.values()) if (set.has(st.email)) send(st.socket, { type: "chatReset" });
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
    const end = t.watchClassId === null ? undefined : timerEnds.get(String(t.watchClassId));
    // Each watched student's own timer, so the live view can show a countdown on each group.
    const each: Record<string, { endsAt: number; label: string; then?: { lock: true } | { off: true } | { name: string } }> = {};
    for (const e of t.watching) {
      const x = timers.get(e);
      if (x && x.endsAt > now) each[e] = { endsAt: x.endsAt, label: x.label };
    }
    for (const [key, x] of timerEnds) {
      if (!x.emails || x.classId !== t.watchClassId || x.endsAt <= now) continue;
      for (const e of x.emails) if (each[e]) each[e].then = endInfo(x);
    }
    send(ts, { type: "timerState", endsAt: best?.endsAt ?? null, label: best?.label ?? "", students: each,
      then: end && end.endsAt > now ? endInfo(end) : null });
  }
}
/** What a timer's "when it ends" will do, for the dashboard: { lock } | { off } | { name } (a mode starts). */
const endInfo = (x: { then: any; name: string }): { lock: true } | { off: true } | { name: string } =>
  x.then.lock === true ? { lock: true } : x.then.mode === "off" ? { off: true } : { name: x.name };
/**
 * What happens to a class when its timer reaches zero (the teacher's "When it ends" pick): start a mode, or turn the
 * class's mode off. In memory like the timers themselves; a new timer or Stop replaces or cancels it.
 */
// Keyed "<classId>" for a whole-class timer, or "<classId>:<sorted emails>" for a timer on some students (a group),
// whose "when it ends" mode then starts on just those students.
const timerEnds = new Map<string, { handle: NodeJS.Timeout; endsAt: number; then: any; name: string; classId: number; emails: string[] | null }>();
/**
 * Cancels "when it ends" actions: with no emails, every one of the class (whole class and groups); with emails, the
 * class-wide one is kept and group ones that include any of those students are cancelled.
 */
function cancelTimerEnd(classId: number, emails?: string[]) {
  const hit = emails ? new Set(emails) : null;
  for (const [key, x] of timerEnds) {
    if (x.classId !== classId) continue;
    if (hit && (!x.emails || !x.emails.some((e) => hit.has(e)))) continue;
    clearTimeout(x.handle);
    timerEnds.delete(key);
  }
  sendTimerStates();
}
function scheduleTimerEnd(classId: number, t: TeacherConn, then: any, endsAt: number, emails: string[] | null = null) {
  const key = emails ? `${classId}:${[...emails].sort().join(",")}` : String(classId);
  const handle = setTimeout(() => {
    timerEnds.delete(key);
    if (!classExists(classId)) return;
    // "Lock screens" locks the same students the timer was for; otherwise start (or end) a mode.
    if (then.lock === true) return void (setLock(t, classId, emails, true, then.message, "when the timer ended"), sendTimerStates());
    const err = emails
      ? setStudentsMode(t, classId, emails, then, "when the timer ended")
      : setClassMode(t, classId, then, "when the timer ended");
    if (err && err !== "unchanged") console.error("timer end action failed", classId, err);
    sendTimerStates();
  }, Math.max(0, endsAt - Date.now()));
  handle.unref?.();
  const name = then.lock === true || then.mode === "off" ? "" : (typeof then.name === "string" ? then.name.trim().slice(0, 60) : "") || "a mode";
  timerEnds.set(key, { handle, endsAt, then, name, classId, emails });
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

/**
 * Called whenever class membership may have changed (a class was edited/deleted, a student joined with a code,
 * a Chromebook was tied to a class...). routes.ts calls it after every roster change over HTTP. It re-runs every
 * recompute so locks, modes, watching and approvals follow the new membership straight away.
 */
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

// ---------- 3. Commands from a teacher's dashboard (/ws/teacher) ----------

/**
 * Every live-view command a dashboard sends arrives here as JSON {type, ...}. The sending side is server/public/app.js
 * (search there for `type: "lock"` etc.). Each branch checks the teacher may act on the class (via targets() or
 * watchableStudents/classMembers), changes the in-memory state, calls the matching recompute*, records the action
 * in the activity log (activity.ts) and usually answers {type:"sent", what, count, old} so the page can say
 * "sent to N Chromebooks (M need an update)". Problems are answered with {type:"error", error} and shown to the teacher.
 *
 *   watch / focus     which class (and which zoomed-in student) this tab watches -> drives screen capture
 *   lock              lock/unlock a class or chosen students          rules      start/stop a class mode
 *   openUrl           open a page on students' Chromebooks            announce   pop-up message
 *   chat / chatHistory one-to-one messages with a student             timer      countdown on screens
 *   sound             play a sound                                    closeTabs  close tabs
 *   focusTab          bring one of a student's open tabs to the front (the tab list in the zoomed view)
 *   mute              mute/unmute audio                               history    pages visited this session
 *   unblockAnswer / unblockForward   answer a student's unblock request (see unblock.ts)
 *   unlockAskClear                   stop a "Request to unlock" glow without unlocking the student
 *   screenshot        save the zoomed student's screen with an audit record (see screenshots.ts)
 *   endClass          release everything this class set and forget its session data
 */
function handleTeacherMessage(socket: WebSocket, t: TeacherConn, raw: string) {
  let m: any;
  try {
    m = JSON.parse(raw);
  } catch {
    return;
  }
  if (m.type === "watchOnly") {
    // An admin switches watch only on or off ({type:"watchOnly", on}). Remembered on their account.
    if (t.user.role !== "admin") return;
    const on = m.on !== false;
    setWatchOnly(t.user.email, on);
    for (const [ts, tt] of teachers) if (tt.user.email === t.user.email) { tt.watchOnly = on; send(ts, { type: "watchOnly", on, can: true }); }
    logActivity({ actor: t.user.email, action: "watch-only", detail: on ? "watch only on" : "took control" });
    if (!on && t.watchClassId !== null) openSession(t.watchClassId);
    sendUnblockQueues();
    pushChatStates();
    return;
  }
  if (CHANGES_STUDENTS.has(m.type) && !m.type.startsWith("unblock") && lookingOnly(t, m.classId !== undefined && m.classId !== null ? Number(m.classId) : t.watchClassId))
    return send(socket, { type: "error", error: "Watch only is on: you can look but not change anything. Click “Take control” to act on this class." });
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
      send(socket, { type: "chatAwaiting", emails: awaitingReply(t.watchClassId, list) });
      // The last picture of each student, for the "All students" view of offline and idle students (lastframes.ts).
      send(socket, { type: "lastFrames", frames: lastFramesFor(list) });
      sendChatOff(socket, t);
      sendTimerStates();
      sendRulesState([socket, t]); // its groups' modes
      if (!lookingOnly(t, t.watchClassId)) openSession(t.watchClassId); // an admin only looking doesn't put the class "in session"
      sendClaims(socket, t); // which of its Chromebooks are locked in here or into another class
    }
    if (t.user.role === "admin") sendUnblockQueues([socket, t]); // an admin in control covers the class they have open
    recomputeMonitoring();
  } else if (m.type === "focus") {
    t.focus = typeof m.email === "string" && t.watching.has(normEmail(m.email)) ? normEmail(m.email) : null;
    recomputeMonitoring();
  } else if (m.type === "lock") {
    const tg = targets(socket, t, m);
    if (!tg) return;
    setLock(t, tg.classId, tg.only, m.locked === true, m.message);
  } else if (m.type === "rules") {
    const id = Number(m.classId);
    if (watchableStudents(t.user, id) === null) return send(socket, { type: "error", error: "no access to that class" });
    openSession(id);
    let err: string | null;
    if (Array.isArray(m.students)) {
      // A mode for a group (or ticked students) only.
      const tg = targets(socket, t, m);
      if (!tg) return;
      err = setStudentsMode(t, id, tg.only ?? [...tg.members], m);
    } else err = setClassMode(t, id, m);
    if (err === "unchanged") return sendRulesState([socket, t]);
    if (err) return send(socket, { type: "error", error: err });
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
      const msg = addChat(tg.classId, st.email, { from: "teacher", text, by: t.user.name ?? t.user.email, at: Date.now() });
      send(st.socket, { type: "chatMsg", msg });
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
    const msg = addChat(t.watchClassId, email, { from: "teacher", text, by, at: Date.now() });
    logChat({ student: email, teacher: t.user.email, sender: "teacher", classId: t.watchClassId, text });
    // With student chat off, a one-to-one message lets the student answer once (they don't stack). Announcements to
    // the class or a group don't.
    grantReply(t.watchClassId, email);
    pushChatStates();
    recomputeLocks();
    // Only teachers looking at this same class see it (a co-teacher, or this teacher in another tab).
    for (const [ts, tt] of teachers) if (tt.watching.has(email) && tt.watchClassId === t.watchClassId) send(ts, { type: "chat", email, msg });
    pushStudentChat(email, msg);
    logActivity({ actor: t.user.email, action: "announce", classId: t.watchClassId ?? undefined, target: email, detail: text });
  } else if (m.type === "chatControl") {
    // Turns student chat off/on for a whole class or one student (teachers of that class, and admins).
    const off = m.off === true;
    if (m.scope === "class") {
      const id = Number(m.classId);
      if (classMembers(t.user, id) === null) return send(socket, { type: "error", error: "no access to that class" });
      setChatOff("class", id, off);
      clearReplies("class", id); // switching it either way starts fresh
      logActivity({ actor: t.user.email, action: "announce", classId: id, target: "Student chat", detail: off ? "chat turned off for the class" : "chat turned on for the class" });
    } else if (m.scope === "student") {
      const email = typeof m.email === "string" ? normEmail(m.email) : "";
      if (!t.watching.has(email)) return send(socket, { type: "error", error: "that student isn't in the class you're watching" });
      setChatOff("student", email, off);
      clearReplies("student", email);
      logActivity({ actor: t.user.email, action: "announce", classId: t.watchClassId ?? undefined, target: email, detail: off ? "chat turned off for this student" : "chat turned on for this student" });
    } else return;
    for (const [ts, tt] of teachers) sendChatOff(ts, tt);
    pushChatStates(); // the pop-up / message window show or hide their send box
    recomputeLocks(); // a lock screen shows "Message my teacher" only while chat is allowed
  } else if (m.type === "screenshot") {
    // Saves the zoomed student's current screen with a record of who took it (screenshots.ts). Only the student this
    // dashboard is zoomed in on, so the picture is the sharp one. The teacher's page downloads the copy sent back.
    const email = typeof m.email === "string" ? normEmail(m.email) : "";
    if (!t.watching.has(email) || t.focus !== email) return send(socket, { type: "error", error: "Open that student's screen first." });
    let shot: Student["lastFull"];
    for (const st of students.values()) if (st.email === email && st.lastFull && (!shot || st.lastFull.at > shot.at)) shot = st.lastFull;
    if (!shot || Date.now() - shot.at > SCREENSHOT_MAX_AGE_MS)
      return send(socket, { type: "error", error: "There is no current picture of that screen yet. Wait a moment and try again." });
    try {
      const rec = saveScreenshot({ dataUrl: shot.image, teacher: t.user.email, student: email, classId: t.watchClassId,
        className: t.watchClassId === null ? "" : classLabel(t.watchClassId), url: shot.url, title: shot.title });
      send(socket, { type: "screenshot", id: rec.id, email, image: shot.image, takenAt: rec.takenAt, url: rec.url });
      logActivity({ actor: t.user.email, action: "screenshot", classId: t.watchClassId ?? undefined, target: email, detail: `#${rec.id} ${rec.url}` });
    } catch (err) {
      console.error("screenshot save failed", err);
      send(socket, { type: "error", error: "The screenshot could not be saved on the server." });
    }
  } else if (m.type === "chatHistory") {
    const email = typeof m.email === "string" ? normEmail(m.email) : "";
    if (t.watching.has(email)) send(socket, { type: "chatHistory", email, msgs: getChat(t.watchClassId, email) });
  } else if (m.type === "timer") {
    // A countdown that appears in a corner of the students' screens. Stop removes it.
    const tg = targets(socket, t, m);
    if (!tg) return;
    if (m.stop === true) {
      cancelTimerEnd(tg.classId, tg.only ?? undefined);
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
    // "When it ends": start a mode, or turn the mode off, on the class (or, for a timer on a group or ticked
    // students, on just them).
    const then = m.then && typeof m.then === "object" ? m.then : null;
    if (then && then.lock !== true) {
      const err = checkModeMessage(then);
      if (err) return send(socket, { type: "error", error: err });
    }
    const endsAt = Date.now() + seconds * 1000;
    cancelTimerEnd(tg.classId, tg.only ?? undefined);
    if (then) scheduleTimerEnd(tg.classId, t, then, endsAt, tg.only);
    for (const e of tg.members) timers.set(e, { endsAt, label, by });
    const r = sendToStudents(tg.members, { type: "timer", remainingMs: seconds * 1000, label, by }, EXT_TIMER);
    send(socket, { type: "sent", what: "timer", ...r });
    sendTimerStates();
    logActivity({ actor: t.user.email, action: "timer", classId: tg.classId, target: describeStudents(tg.only), detail: `${Math.round(seconds / 6) / 10} min${label ? ": " + label : ""}${then ? (then.lock === true ? "; then lock" : then.mode === "off" ? "; then mode off" : `; then mode ${then.name || then.mode}`) : ""}` });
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
  } else if (m.type === "focusTab") {
    // Send one student back to one of their open tabs ({students: [email], tabId}).
    const tg = targets(socket, t, m);
    if (!tg) return;
    if (!tg.only || tg.only.length !== 1 || !Number.isInteger(m.tabId) || m.tabId < 0)
      return send(socket, { type: "error", error: "pick a tab on one student" });
    const r = sendToStudents(tg.members, { type: "focusTab", tabId: m.tabId }, EXT_FOCUS_TAB);
    // Skipped because the Chromebook's extension is too old: say so plainly instead of a quiet status line.
    if (r.old && !r.count) {
      const v = [...students.values()].find((s) => tg.members.has(s.email))?.version ?? "unknown";
      return send(socket, { type: "error", error: `Go here needs extension ${EXT_FOCUS_TAB} or newer; this Chromebook has ${v}. It will work once the Chromebook updates (restarting it usually does that).` });
    }
    send(socket, { type: "sent", what: "focusTab", ...r });
    logActivity({ actor: t.user.email, action: "focus-tab", classId: tg.classId, target: describeStudents(tg.only),
      detail: String(m.title ?? "").slice(0, 120) });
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
  } else if (m.type === "unlockAskClear") {
    // The teacher saw a "Request to unlock" and leaves the student locked: stop the glow.
    const email = typeof m.email === "string" ? normEmail(m.email) : "";
    if (!t.watching.has(email)) return send(socket, { type: "error", error: "that student isn't in the class you're watching" });
    if (unlockAsks.delete(email)) sendLocks();
  } else if (m.type === "unblockAnswer") {
    onUnblockAnswer(socket, t, m);
  } else if (m.type === "unblockForward") {
    const r = unblock.getRequest(Number(m.id));
    if (!r || r.classId === null || watchableStudents(t.user, r.classId) === null) return send(socket, { type: "error", error: "no access to that request" });
    if (r.status === "teacher" && !requestClassesFor(t, [r.classId]).length) return send(socket, { type: "error", error: "The class's teacher answers this request." });
    try {
      unblock.forwardToAdmins(r.id, t.user.name ?? t.user.email, m.note);
    } catch (e) {
      return send(socket, { type: "error", error: (e as Error).message });
    }
    sendUnblockQueues(); // a request sent on before any answer leaves the teacher's list
    send(socket, { type: "unblockForwarded", id: r.id });
    logActivity({ actor: t.user.email, action: "unblock-forward", classId: r.classId, target: r.email, detail: r.host });
  } else if (m.type === "lockIn") {
    // "Lock in Chromebooks": every Chromebook of this class that is online and not locked into another class now
    // counts only for this class, until End class (claims.ts). The other class sharing the cart gets the rest.
    const id = Number(m.classId);
    if (watchableStudents(t.user, id) === null) return send(socket, { type: "error", error: "no access to that class" });
    openSession(id);
    const devs = classDeviceIds(id);
    const online = [...students.values()].filter((s) => s.hw && devs.has(s.hw)).map((s) => s.hw);
    const n = claim(id, online, t.user.name ?? t.user.email);
    send(socket, { type: "lockedIn", classId: id, count: n });
    if (n) {
      onClaimsChange();
      logActivity({ actor: t.user.email, action: "lock-in", classId: id, detail: `${n} Chromebook${n === 1 ? "" : "s"}` });
    }
  } else if (m.type === "lockInRelease") {
    // Let go of one Chromebook ("Not in my class", {hw}) or all of them: they count for every class they're tied to again.
    const id = Number(m.classId);
    if (watchableStudents(t.user, id) === null) return send(socket, { type: "error", error: "no access to that class" });
    const hw = typeof m.hw === "string" ? cleanDeviceId(m.hw) : "";
    const n = release(id, hw ? [hw] : undefined);
    if (n) {
      onClaimsChange();
      logActivity({ actor: t.user.email, action: "lock-in-release", classId: id, detail: hw ? (getDevice(hw)?.label ?? hw) : `${n} Chromebook${n === 1 ? "" : "s"}` });
    } else sendClaims(socket, t);
  } else if (m.type === "endClass") {
    // One click at the end of the lesson: release every lock and website rule this class set.
    const id = Number(m.classId);
    if (watchableStudents(t.user, id) === null) return send(socket, { type: "error", error: "no access to that class" });
    locks.delete(id);
    for (const [e, l] of studentLocks) if (l.classId === id) studentLocks.delete(e);
    rules.delete(id);
    for (const [e, r] of studentRules) if (r.classId === id) studentRules.delete(e); // and its groups' modes
    cancelTimerEnd(id); // and a mode waiting on its timer
    approvals.delete(id); // sites the teacher opened for the lesson
    sendToStudents(new Set(classMembers(t.user, id) ?? []), { type: "mute", muted: false }, EXT_MODES);
    endSession(id); // forget this class's browsing history
    forgetFrames(classMembers(t.user, id) ?? []); // and its students' last screen pictures
    clearChat(id); // and its chats
    clearReplies("class", id); // and any one reply a student still had
    pushChatStates();
    resetStudentChats(classMembers(t.user, id) ?? []);
    const ended = new Set(classMembers(t.user, id) ?? []);
    for (const e of ended) timers.delete(e);
    sendToStudents(ended, { type: "timer", stop: true }, EXT_TIMER); // and its timer
    sendTimerStates();
    release(id); // its locked-in Chromebooks go back to every class sharing them
    onClaimsChange();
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

// ---------- 4. Reports from a Chromebook (/ws/student) ----------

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

/**
 * A student sent a message to an AI chatbot (extension/aiprompts.js, only while prompts are on). Stored and checked
 * against the word lists (prompts.ts); the AI check looks at it later. Only admins and counselors ever see a flagged
 * one, on the Alerts page. Teachers get nothing, not even a red mark. At most 30 in 10 minutes per Chromebook.
 */
function onAiPrompt(s: Student, m: any) {
  if (!promptSettings().enabled) return;
  const now = Date.now();
  s.promptTimes = s.promptTimes.filter((t) => now - t < 10 * 60_000);
  if (s.promptTimes.length >= 30) return;
  const text = String(m.text ?? "");
  if (text === s.lastPrompt) return;
  s.lastPrompt = text;
  s.promptTimes.push(now);
  const ids = classIdsFor(s);
  savePrompt({ email: s.email, classId: ids.find(sessionRunning) ?? ids[0] ?? null, site: m.site, text }, now);
}

/** Clamps an untrusted number into 0..max (anything odd becomes 0). */
const num = (x: unknown, max: number) => Math.max(0, Math.min(max, Math.round(Number(x) || 0)));
/** Turns an extension's raw health report into a safe, size-limited Health object (never trust the Chromebook's JSON). */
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

// ---------- 5. School web filter ----------
// The filter policy for each student is worked out by filtering.ts (compileFor), from the settings saved on the
// Filters page (filter-routes.ts). Here we only deliver it: each Chromebook gets {type:"filter", ...policy} when
// the policy's version string `v` changes, and the extension answers {type:"filterApplied", v} once it has installed
// the rules (extension/filter.js). Filters -> Overview compares the two to list Chromebooks not on the current rules.
// Debugging: if a Chromebook ignores a filter change, compare its filterV with expectedV on that Overview; an
// extension older than 0.13.0 never sends filterApplied, so its filterV stays "".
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
  if (key !== s.filterKey) {
    s.filterKey = key;
    send(s.socket, p ? { type: "filter", ...p } : { type: "filter", off: true });
  }
  sendPreload(s);
}

/**
 * Shared online-list answers (online-lists.ts, topHits): sites that some Chromebook found on a list, sent ahead of time
 * as {type:"checked"} answers so this Chromebook blocks them on the first visit, with no flash. Only once the
 * extension says it runs this policy (filterV), since it ignores answers for any other version; each answer is sent
 * once per policy version, 20 per message (what extensions 0.14.0 and later accept). Runs every minute through
 * recomputeFilters, so a site one student hits reaches every Chromebook within about a minute.
 */
const preloadCache = new Map<string, { at: number; results: { host: string; tier: string; domain: string; list: number }[] }>();
let hitsCache: { at: number; domains: string[] } = { at: 0, domains: [] };
function preloadFor(p: NonNullable<ReturnType<typeof compileFor>>) {
  const now = Date.now();
  if (now - hitsCache.at > 50_000) {
    hitsCache = { at: now, domains: topHits(PRELOAD_MAX) };
    preloadCache.clear();
  }
  let c = preloadCache.get(p.v);
  if (!c) {
    const sh = serverHostName();
    const results: { host: string; tier: string; domain: string; list: number }[] = [];
    for (const d of hitsCache.domains) {
      const v = checkHost(p, d, sh);
      if (v) results.push({ host: d, tier: v.tier, domain: v.domain, list: v.list });
    }
    preloadCache.set(p.v, (c = { at: now, results }));
  }
  return c.results;
}
function sendPreload(s: Student) {
  const p = s.filterPolicy;
  if (!p || !p.online || !(p.online.block.length + p.online.hard.length + p.online.always.length) || s.filterV !== p.v) return;
  if (s.preloadV !== p.v) (s.preloadV = p.v), (s.preloadSent = new Set());
  let fresh: ReturnType<typeof preloadFor>;
  try {
    fresh = preloadFor(p).filter((r) => !s.preloadSent.has(r.host));
  } catch (e) {
    return app.log.error(e, "building shared online-list answers failed");
  }
  for (let i = 0; i < fresh.length; i += 20) send(s.socket, { type: "checked", v: p.v, results: fresh.slice(i, i + 20) });
  for (const r of fresh) s.preloadSent.add(r.host);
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
startAiScheduler(() => app.log.info("AI check flagged searches (see Settings -> Safety alerts)"));
// Emails to counselors and admins who asked for them when a new alert shows up (alert-email.ts), checked every minute.
startAlertEmails((m) => app.log.info(m));

/** This server's own host name (from PUBLIC_URL), so a check never reports the server itself as blocked. */
const serverHostName = () => {
  try {
    return new URL(getConfig("PUBLIC_URL")).hostname;
  } catch {
    return "";
  }
};
/**
 * The extension asks about sites it hasn't seen yet ({type:"check", hosts:[...]}), when the student's policy uses
 * online block lists (online-lists.ts; the lists are far too big to send to a Chromebook). Answered with the ones
 * that are blocked, and how hard ("tier"); capped at 120 hosts a minute so one Chromebook can't flood it. The answer
 * carries the policy version `v` so the extension can ignore answers meant for an older policy.
 */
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
      if (v) recordHit(v.domain, v.list, now); // shared with every Chromebook (sendPreload)
      return v ? { host, tier: v.tier, domain: v.domain, list: v.list } : { host, tier: null };
    } catch (e) {
      app.log.error(e, "online list check failed");
      return { host, tier: null, error: true };
    }
  });
  send(s.socket, { type: "checked", v: p.v, results });
}
setInterval(() => { try { pruneFilterEvents(); unblock.pruneRequests(); pruneHits(); } catch { /* not important */ } }, 6 * 3600_000).unref();

// ---------- Unblock requests (see unblock.ts for the stored side, deploy/FILTER.md for the user-facing rules) ----------
// Flow: block page (extension/blocked.js + unblock.js) -> {type:"unblockRequest"} -> onUnblockRequest. In class, the
// request goes to the class's teacher (sendUnblockQueues -> dashboard pop-up) who answers with
// {type:"unblockAnswer"} -> onUnblockAnswer, which adds the site to `approvals` below. Out of class (or when a teacher
// didn't answer before class ended) it goes to Filters -> Unblock requests, answered over HTTP in filter-routes.ts,
// which calls the `decided` callback below to tell the student.
// Sites a teacher opened for the rest of the lesson, by class: for one student, or ("*") for the whole class.
// In memory on purpose, like a class mode: they end with the class (End class, or the session timing out).
const approvals = new Map<number, Map<string, Set<string>>>();
/** A class counts as "in class now" while its session is running (a teacher has it open) or a class mode is on. */
const inClassNow = (cid: number) => sessionRunning(cid) || rules.has(cid) || [...studentRules.values()].some((r) => r.classId === cid);

/** Sites teachers opened for this student right now, from every class of theirs that is in class now. */
function approvedFor(s: Student): string[] {
  const out = new Set<string>();
  for (const cid of classIdsFor(s)) {
    const a = approvals.get(cid);
    if (!a || !inClassNow(cid)) continue;
    for (const h of [...(a.get("*") ?? []), ...(a.get(s.email) ?? [])]) out.add(h);
  }
  return [...out].sort();
}
/** Sends {type:"approved", sites} when the list changed; the extension lets these through both the filter and class mode. */
function sendApproved(s: Student) {
  const sites = approvedFor(s);
  const key = sites.join(",");
  if (key === s.approvedKey) return;
  s.approvedKey = key;
  send(s.socket, { type: "approved", sites });
}
/** Forgets approvals of classes that are no longer in class, then re-sends every Chromebook's list if it changed. */
function recomputeApprovals() {
  for (const cid of [...approvals.keys()]) if (!inClassNow(cid)) approvals.delete(cid);
  for (const s of students.values()) sendApproved(s);
}

/**
 * Each dashboard gets the requests waiting on the classes it answers for. Teacher first, like student messages:
 * a class's requests go to its own teacher's dashboards (open on any page). Only when that teacher has no dashboard
 * open do they go to an admin who has that class open in the live view and isn't in watch only. A watch-only
 * admin gets requests only for their own classes.
 */
function requestClassesFor(t: TeacherConn, running: number[]): number[] {
  return running.filter((cid) => {
    const owner = classOwner(cid);
    if (owner === null) return false;
    if (owner === t.user.email) return true;
    if (t.watchOnly || t.user.role !== "admin" || t.watchClassId !== cid) return false;
    return ![...teachers.values()].some((o) => o.user.email === owner && !o.watchOnly);
  });
}
function classOwner(cid: number): string | null {
  const r = db.prepare("SELECT owner_email AS o FROM classes WHERE id = ?").get(cid) as { o: string } | undefined;
  return r ? r.o : null;
}
function sendUnblockQueues(only?: [WebSocket, TeacherConn]) {
  const running = [...new Set([...runningSessions(), ...rules.keys()])];
  for (const [socket, t] of only ? [only] : teachers) {
    const mine = requestClassesFor(t, running);
    const requests = unblock.teacherQueue(mine).map((r) => ({ ...r, modeBlocks: r.blockedBy === "class" ? modeBlocks(r.email, r.classId, r.url) : false }));
    send(socket, { type: "unblockRequests", requests });
  }
}
/**
 * Does the class mode a student is under right now block this address? (Only for the teacher's label: a request the
 * school filter didn't cause is stored as blocked_by "class", but the mode may have changed or never blocked it.)
 * Same rules as the extension: "allow" blocks what isn't listed, "block" blocks what is, "open" blocks nothing.
 */
function modeBlocks(email: string, classId: number | null, url: string): boolean {
  if (classId === null) return false;
  const own = studentRules.get(email);
  const info = own && own.classId === classId ? own : rules.get(classId);
  if (!info || info.mode === "open") return false;
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  const listed = info.sites.some((e) => entryCovers(e, u));
  return info.mode === "allow" ? !listed : listed;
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
      scope: r.decision ?? r.teacherAnswer, note: r.decision ? r.note : r.teacherNote, until: r.expiresAt ?? undefined,
    });
    told = true;
  }
  return told;
}
/** On connect: deliver decisions made while this Chromebook was offline, and mark them told so they aren't sent twice. */
function tellDecisions(s: Student) {
  try {
    for (const r of unblock.untold(s.email)) if (tellStudent(r, "the school")) unblock.markTold(r.id);
  } catch { /* not important */ }
}

/**
 * A student asked for a blocked site from the block page: {type:"unblockRequest", id, url, reason}.
 * Order of checks: valid page -> rate limit (5 per 10 min) -> already an open request for this site -> not on the
 * Always-blocked list (unblock.requestable) -> in class or actually blocked by the filter. Every refusal is answered
 * with {type:"unblockResult", ok:false, error} which the block page shows as-is.
 */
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

/**
 * The teacher's yes or no: {type:"unblockAnswer", id, answer: "student" | "class" | "no", note}.
 * A yes is kept only in memory (`approvals`) and ends with the class; nothing is written into the filter settings.
 */
function onUnblockAnswer(socket: WebSocket, t: TeacherConn, m: any) {
  const r = unblock.getRequest(Number(m.id));
  if (!r || r.classId === null || watchableStudents(t.user, r.classId) === null) return send(socket, { type: "error", error: "no access to that request" });
  if (!requestClassesFor(t, [r.classId]).length) return send(socket, { type: "error", error: "The class's teacher answers this request." });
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

/**
 * A student's Chromebook reached a site the class's website rules don't allow: log it and tell their teachers.
 * (Not the school filter: filter blocks arrive as {type:"filterEvent", kind:"blocked"} and go to onFilterEvent.)
 */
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
 * {type:"pasteTry"}: the student tried to copy, cut, paste or drag while their mode blocks it. Their tile on the
 * teacher's live view flashes for a moment; nothing is saved. At most one every 3 seconds per Chromebook.
 */
function onPasteTry(s: Student) {
  if (!s.rulesKey || s.rulesKey === "?") return; // only while a mode is in force for this student
  const now = Date.now();
  if (now - s.pasteTryAt < 3000) return;
  s.pasteTryAt = now;
  const out = { type: "pasteTry", email: s.email, classId: s.rulesClassId };
  for (const [ts, t] of teachers) if (t.watching.has(s.email) && visibilityFor(t.user)(s)) send(ts, out);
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

// ---------- 6. Startup ----------
// Order matters: the database is already open and migrated (importing db.ts does that), then the first accounts and
// the student key are made, then Fastify and its plugins start, then the routes are registered and we listen.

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

// ---------- 7. Routes ----------
// HTTP routes live in filter-routes.ts (Filters page) and routes.ts (everything else). They can't reach the live
// maps in this file directly, so they get small callbacks: "something changed, push it out" or "tell me who's online".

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
  // Every student whose extension ever reported in, online or not, with its last version and (when connected) its
  // self-reported health. Settings → Chromebooks, admins only. Behind = older than the newest version anyone runs.
  // "Check for updates now": asks every connected Chromebook new enough to understand it to check right away.
  requestUpdateChecks: () => {
    let asked = 0, old = 0;
    for (const s of students.values()) {
      if (extAtLeast(s, EXT_UPDATE_CHECK)) { send(s.socket, { type: "checkUpdate" }); asked++; } else old++;
    }
    return { asked, old, needs: EXT_UPDATE_CHECK };
  },
  studentHealth: () => {
    const saved = listExtVersions().rows;
    const online = new Map<string, Student>();
    for (const s of students.values()) {
      const o = online.get(s.email);
      if (!o || s.connectedAt > o.connectedAt) online.set(s.email, s); // two Chromebooks: show the newest connection
    }
    const latest = latestOf([...saved.map((r) => r.version), ...[...online.values()].map((s) => s.version)]);
    const rows = new Map<string, any>();
    for (const r of saved) rows.set(r.email, { email: r.email, version: r.version, hw: r.hw, lastSeen: r.lastSeen, online: false });
    for (const s of online.values()) {
      rows.set(s.email, {
        email: s.email, version: s.version, hw: s.hw, lastSeen: Date.now(), online: true, connectedAt: s.connectedAt,
        idle: s.idle, healthAt: s.healthAt, health: s.health, verified: s.verified,
      });
    }
    const list = [...rows.values()].map((r) => ({ ...r, behind: latest !== null && compareVersions(r.version, latest) < 0 }));
    // Behind first (oldest version first), then by name.
    list.sort((a, b) => (Number(b.behind) - Number(a.behind)) || (a.behind ? compareVersions(a.version, b.version) : 0) || a.email.localeCompare(b.email));
    return { latest, rows: list };
  },
  // Close one Chromebook's connection (a device key was revoked or removed).
  dropDevice: (deviceId: string, code: number, reason: string) => students.get(deviceId)?.socket.close(code, reason),
  // The concerning-content settings changed: give every extension the new word lists.
  concerningChanged: () => { wordListsChanged(); sendConcerningRules(); },
  // AI chatbot prompts were switched on or off (prompts.ts): tell every Chromebook.
  promptsChanged: () => sendPromptState(),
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

/**
 * A Chromebook connects. Query string (set by extension/background.js): deviceId, email, ext (version), proto,
 * hw/serial/asset/loc (Google Admin device info, managed Chromebooks only), group (optional OU label from policy).
 * Steps: check the key (shared student key, or this Chromebook's own device key) -> optionally verify the Google
 * sign-in (security.ts) -> enroll a device key if that feature is on -> `proceed` registers the Student and sends
 * it everything it should have right now. If a Chromebook won't connect, its close code (top of file) says why.
 */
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
    chatKey: "",
    lowBattery: false,
    filterKey: "?",
    filterV: "",
    preloadV: "",
    preloadSent: new Set(),
    incognitoAccess: null,
    filterEventTimes: [],
    filterSeen: new Map(),
    checkTimes: [],
    requestTimes: [],
    approvedKey: "",
    visitTimes: [],
    versionSavedAt: 0,
    pasteTryAt: 0,
    promptTimes: [],
    lastPrompt: "",
  };
  students.set(deviceId, student);
  saveExtVersion(student); // remembered after it goes offline (Settings -> Chromebooks)
  send(socket, { type: "hello", protocol: SERVER_PROTOCOL }); // lets a newer extension adapt to an older server
  if (enrolledKey) send(socket, { type: "enrolled", key: enrolledKey }); // this Chromebook's own key from now on
  sendConcerningRules(student);
  sendPromptState(student);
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

  // Every message from this Chromebook. Unknown types are ignored on purpose (see protocol.ts), so a newer
  // extension can send things this server doesn't know yet.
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
      return sendPreload(student); // now that it runs this policy, it can take the shared answers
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
      if (student.healthAt - student.versionSavedAt >= TOUCH_EVERY_MS) saveExtVersion(student);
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
    if (m.type === "aiPrompt") return onAiPrompt(student, m);
    if (m.type === "reply" || m.type === "chat") return onStudentChat(student, m);
    if (m.type === "unlockAsk") return onUnlockAsk(student, m);
    if (m.type === "pasteTry") return onPasteTry(student);
    if (m.type === "chatHistory") return send(student.socket, { type: "chatHistory", id: m.id, msgs: studentChat(student.email) });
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
      ext: student.version, // so the tab list can say "Go here" needs a newer extension instead of offering it
      canFocus: extAtLeast(student, EXT_FOCUS_TAB),
      ts: Date.now(),
    };
    // Relayed, never written to disk. Each student's newest grid picture stays in memory for the "All students" view
    // (lastframes.ts), so a teacher can see what an offline or idle student was last working on.
    if (image) rememberFrame({ email: student.email, image, url: out.url, title: out.title, ts: out.ts });
    // The latest sharp picture is kept in memory for the Screenshot button (screenshots.ts).
    if (image && student.monitor === "full") student.lastFull = { image, url: out.url, title: out.title, at: out.ts };
    for (const [ts, t] of teachers) if (t.watching.has(student.email)) send(ts, out);
  });

  socket.on("close", () => {
    saveExtVersion(student); // its "last seen" time is when it went offline
    if (students.get(deviceId)?.socket === socket) students.delete(deviceId);
    if (hw) for (const t of teachers.values()) refreshWatch(t);
    broadcastPresence();
    if (hw) recomputeMonitoring();
  });
  }; // end of proceed

  // Verified sign-in (security.ts, deploy/VERIFIED-SIGNIN.md): "off" skips Google entirely; "warn" checks the
  // token when one is sent and just marks the student verified or not; "required" refuses anyone not confirmed.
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

/**
 * A dashboard tab connects (server/public/app.js). Authenticated by the login cookie (auth.ts), same-origin only.
 * On connect it gets presence, locks, running modes and waiting unblock requests; then every message goes to
 * handleTeacherMessage. Closing the tab stops any screen capture it caused.
 */
app.get("/ws/teacher", { websocket: true }, (socket, req) => {
  // Browsers send the login cookie on same-origin WebSockets; reject cross-site pages.
  const origin = req.headers.origin;
  const token = req.cookies[COOKIE];
  const user = userFromToken(token);
  if (!user || user.mustChange || (origin && originHost(origin) !== req.headers.host)) {
    socket.close(4401, "unauthorized");
    return;
  }
  if (user.role !== "teacher" && user.role !== "admin") {
    socket.close(4403, "no live view for this account"); // filter admins and counselors only reach their own page
    return;
  }
  const t: TeacherConn = { user, token: token!, watchClassId: null, watching: new Set(), focus: null, watchOnly: watchOnlyFor(user) };
  teachers.set(socket, t);
  send(socket, { type: "watchOnly", on: t.watchOnly, can: user.role === "admin" });
  sendPresence(socket, t);
  sendLocks([socket, t]);
  sendRulesState([socket, t]);
  sendUnblockQueues(); // everyone: a teacher signing in takes their class's requests back from an admin covering it
  socket.on("message", (data) => handleTeacherMessage(socket, t, data.toString()));
  socket.on("close", () => {
    teachers.delete(socket);
    sendUnblockQueues(); // and signing out hands them to an admin who has the class open, if any
    recomputeMonitoring(); // teacher left: stop capturing immediately
  });
});

await app.listen({ port: PORT, host: "0.0.0.0" });

// ---------- 8. Shutdown ----------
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

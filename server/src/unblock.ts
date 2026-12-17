// unblock.ts: unblock requests, the stored side. A student asks for a blocked site from the block page.
// Live delivery (to the teacher's dashboard and back to the student's Chromebook) is in index.ts ("Unblock requests"
// section); the admins' queue is served by filter-routes.ts (/api/filter/requests). Extension side:
// extension/unblock.js, blocked.js (the request form on the block page) and lock.js (the same form on the lock screen). User guide: deploy/FILTER.md.
//
//   - In class (a class they're in is in session), the request goes to the class's teacher. The teacher answers:
//       "for this student" or "for the whole class" opens the site until the class ends (in memory, index.ts), "no",
//       or "Send to admin" (passes it on without opening it). A teacher can never open a site for the whole school.
//     After a yes for a site the SCHOOL FILTER blocks, the teacher is asked whether to pass it on to the admins so it
//     can be unblocked for the whole school.
//   - Out of class, or passed on by a teacher, the request waits in the admins' queue (Filters → Unblock requests),
//     where an admin or filter admin approves it for the whole school (the school default's allowed sites), for that
//     student only for a set time (1 hour by default; the row's expires_at, read by filtering.ts layersFor), or denies it.
//   - A teacher request still unanswered when the class ends goes to the admins if the school filter blocks the site,
//     and otherwise lapses (a class mode's block ends with the class anyway).
// Sites on the Always blocked list can't be requested at all (checked in index.ts before a request is made).
//
// Status of a request (column `status` in table unblock_requests):
//
//   new request ──in class──> "teacher" ──yes──> "approved" ──(teacher passes it on)──> "admin"
//        │                        │      ├─no──> "denied"
//        │                        │      └─"Send to admin" (no answer of their own)──> "admin"
//        │                        └─class ended, unanswered──> "admin" (school filter blocks it) or "expired"
//        └─out of class──> "admin" ──admin decides──> "approved" / "denied"
//
// `told` = 0 means the student hasn't been told the decision yet; index.ts delivers it the next time their Chromebook
// connects (tellDecisions) and then calls markTold.
//
// Debugging: a request "disappeared" from a teacher's pop-up -> it most likely moved to "admin" or "expired" when the
// class session ended (expireTeacherRequests, run every minute from index.ts). Look it up in the table by email.
import { db, normEmail } from "./db.js";
import { FilterError, logFilterChange, saveException, savePolicy, listPolicies, testSite } from "./filtering.js";
import { normSites } from "./rulesets.js";

export type Status = "teacher" | "admin" | "approved" | "denied" | "expired";
export type TeacherAnswer = "student" | "class" | "no";
export type Decision = "school" | "student" | "denied";

export interface UnblockRequest {
  id: number; at: number; email: string; url: string; host: string; reason: string;
  classId: number | null; className: string; blockedBy: "filter" | "class"; status: Status;
  teacherAnswer: TeacherAnswer | null; teacher: string; teacherAt: number | null; teacherNote: string; forwarded: boolean;
  decision: Decision | null; entry: string; decidedBy: string; decidedAt: number | null; note: string;
  expiresAt: number | null; // "allow for this student": when the site closes again (null for older, lasting approvals)
}
const toReq = (r: any): UnblockRequest => ({
  id: r.id, at: r.at, email: r.email, url: r.url, host: r.host, reason: r.reason, classId: r.class_id, className: r.class_name,
  blockedBy: r.blocked_by, status: r.status, teacherAnswer: r.teacher_answer, teacher: r.teacher, teacherAt: r.teacher_at,
  teacherNote: r.teacher_note, forwarded: r.forwarded === 1, decision: r.decision, entry: r.entry, decidedBy: r.decided_by,
  decidedAt: r.decided_at, note: r.note, expiresAt: r.expires_at ?? null,
});
// How long an admin's "allow for this student" lasts. The admin picks one of these (Filters → Unblock requests).
export const DURATIONS = [30, 60, 120, 480, 1440, 10080]; // minutes: 30 min, 1 hour, 2 hours, 8 hours, 1 day, 1 week
export const DEFAULT_MINUTES = 60;
const cleanMinutes = (m: unknown) => (DURATIONS.includes(Number(m)) ? Number(m) : DEFAULT_MINUTES);
const forHowLong = (ms: number) => {
  const m = Math.round(ms / 60_000);
  return m % 1440 === 0 ? (m === 1440 ? "1 day" : m === 10080 ? "1 week" : `${m / 1440} days`) : m % 60 === 0 ? (m === 60 ? "1 hour" : `${m / 60} hours`) : `${m} minutes`;
};
const cut = (s: unknown, max: number) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, max);

/** One request by id, or null. */
export function getRequest(id: number): UnblockRequest | null {
  const r = db.prepare("SELECT * FROM unblock_requests WHERE id = ?").get(id);
  return r ? toReq(r) : null;
}

/** "https://www.example.com/x" -> "example.com" (what a request is for). */
export function requestHost(rawUrl: unknown): { url: string; host: string } | null {
  try {
    const u = new URL(String(rawUrl ?? ""));
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    const host = u.hostname.toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
    if (!host.includes(".")) return null;
    u.hash = "";
    return { url: u.toString().slice(0, 400), host };
  } catch {
    return null;
  }
}

/** The request this student is still waiting on for this site, if any (one at a time per site). */
export function openRequestFor(email: string, host: string): UnblockRequest | null {
  const r = db.prepare("SELECT * FROM unblock_requests WHERE email = ? AND host = ? AND status IN ('teacher', 'admin') ORDER BY id DESC LIMIT 1").get(normEmail(email), host);
  return r ? toReq(r) : null;
}

/** Saves a new request: to the teacher when it has a class, otherwise straight to the admins' queue. */
export function createRequest(b: {
  email: string; url: string; host: string; reason: unknown; classId: number | null; className: string; blockedBy: "filter" | "class"; now?: number;
}): UnblockRequest {
  const status: Status = b.classId !== null ? "teacher" : "admin";
  const id = Number(db.prepare(
    `INSERT INTO unblock_requests (at, email, url, host, reason, class_id, class_name, blocked_by, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(b.now ?? Date.now(), normEmail(b.email), b.url, b.host, cut(b.reason, 300), b.classId, b.className, b.blockedBy, status).lastInsertRowid);
  return getRequest(id)!;
}

/** Requests waiting on the teachers of these classes. */
export function teacherQueue(classIds: number[]): UnblockRequest[] {
  if (!classIds.length) return [];
  return (db.prepare(`SELECT * FROM unblock_requests WHERE status = 'teacher' AND class_id IN (${classIds.map(() => "?").join(",")}) ORDER BY at`)
    .all(...classIds) as any[]).map(toReq);
}

/** The teacher's answer. A yes opens the site for the lesson (index.ts does that); the request is then done unless passed on. */
export function teacherAnswer(id: number, teacher: string, answer: TeacherAnswer, note: unknown, now = Date.now()): UnblockRequest {
  const r = getRequest(id);
  if (!r) throw new FilterError("No such request.", 404);
  if (r.status !== "teacher") throw new FilterError("This request was already answered.", 409);
  db.prepare("UPDATE unblock_requests SET status = ?, teacher_answer = ?, teacher = ?, teacher_at = ?, teacher_note = ? WHERE id = ?")
    .run(answer === "no" ? "denied" : "approved", answer, teacher, now, cut(note, 300), id);
  return getRequest(id)!;
}

/**
 * The teacher passes the request on to the admins, who can unblock the site for the whole school (a teacher can only
 * open it for their own class). Either instead of answering ("Send to admin" on a waiting request: the class gets
 * nothing meanwhile), or after a yes for this student or the class.
 */
export function forwardToAdmins(id: number, teacher: string, note: unknown, now = Date.now()): UnblockRequest {
  const r = getRequest(id);
  if (!r) throw new FilterError("No such request.", 404);
  const extra = cut(note, 300);
  if (r.status === "teacher") {
    db.prepare("UPDATE unblock_requests SET status = 'admin', forwarded = 1, teacher = ?, teacher_at = ?, teacher_note = ? WHERE id = ?")
      .run(teacher, now, extra, id);
    return getRequest(id)!;
  }
  if (r.status !== "approved" || !r.teacherAnswer || r.teacherAnswer === "no" || r.forwarded) throw new FilterError("This request can't be passed on.", 409);
  db.prepare("UPDATE unblock_requests SET status = 'admin', forwarded = 1, teacher_note = CASE WHEN ? != '' THEN ? ELSE teacher_note END WHERE id = ?")
    .run(extra, extra, id);
  return getRequest(id)!;
}

/** Teacher requests whose class has ended: to the admins if the school filter blocks the site, otherwise lapsed. */
export function expireTeacherRequests(running: (classId: number) => boolean): UnblockRequest[] {
  const moved: UnblockRequest[] = [];
  for (const r of (db.prepare("SELECT * FROM unblock_requests WHERE status = 'teacher'").all() as any[]).map(toReq)) {
    if (r.classId !== null && running(r.classId)) continue;
    const next = r.blockedBy === "filter" ? "admin" : "expired";
    db.prepare("UPDATE unblock_requests SET status = ?, teacher_note = ? WHERE id = ?")
      .run(next, next === "admin" ? "The class ended before the teacher answered." : r.teacherNote, r.id);
    moved.push({ ...r, status: next });
  }
  return moved;
}

/** The admins' queue (status 'admin') or the decided ones, newest first. */
export function adminList(which: "open" | "done", before?: number, limit = 100): UnblockRequest[] {
  const sql = which === "open"
    ? "SELECT * FROM unblock_requests WHERE status = 'admin' ORDER BY at LIMIT ?"
    : `SELECT * FROM unblock_requests WHERE status IN ('approved', 'denied', 'expired') ${before ? "AND at < ?" : ""} ORDER BY at DESC LIMIT ?`;
  const args = which === "open" ? [limit] : before ? [before, limit] : [limit];
  return (db.prepare(sql).all(...args) as any[]).map(toReq);
}
/** How many requests wait on the admins (the number shown on the Filters page's Unblock requests tab). */
export const adminCount = () => (db.prepare("SELECT COUNT(*) AS n FROM unblock_requests WHERE status = 'admin'").get() as { n: number }).n;

/**
 * An admin's decision. "school" adds the site to the school default's allowed sites; "student" opens it for that
 * student for `minutes` (one of DURATIONS, 1 hour by default), then it closes by itself. `entry` lets the admin widen or narrow what is allowed (defaults to the requested site).
 * Returns the request and, for an approval, whether the student can now open it (an org unit or stricter rule may
 * still block it).
 */
export function adminDecide(id: number, actor: string, decision: Decision, entryRaw: unknown, note: unknown, now = Date.now(), minutes: unknown = DEFAULT_MINUTES) {
  const r = getRequest(id);
  if (!r) throw new FilterError("No such request.", 404);
  if (r.status !== "admin") throw new FilterError("This request was already decided.", 409);
  let entry = "";
  let expiresAt: number | null = null;
  if (decision !== "denied") {
    [entry] = normSites([String(entryRaw ?? "").trim() || r.host]);
    if (!entry) throw new FilterError("That isn't a site address.");
    if (decision === "school") {
      const def = listPolicies().find((p) => p.scope === "default")!;
      const s = def.settings;
      s.allow = [...new Set([...(s.allow ?? []), entry])];
      s.block = (s.block ?? []).filter((e) => e !== entry);
      savePolicy("default", "", s, actor);
    } else {
      // Only for a while: the site opens through a time-limited layer (filtering.ts layersFor reads expires_at on this
      // row), not the student's own exception, so it turns off by itself. Filters → Unblock requests → Decided can end it early.
      const ex = db.prepare("SELECT kind FROM filter_students WHERE email = ? AND (expires_at IS NULL OR expires_at > ?)").get(r.email, now) as { kind: string } | undefined;
      if (ex?.kind === "stricter") throw new FilterError("This student has a stricter exception, which can't open sites. Change it on the Students page instead.", 409);
      expiresAt = now + cleanMinutes(minutes) * 60_000;
    }
  }
  db.prepare("UPDATE unblock_requests SET status = ?, decision = ?, entry = ?, decided_by = ?, decided_at = ?, note = ?, told = 0, expires_at = ? WHERE id = ?")
    .run(decision === "denied" ? "denied" : "approved", decision, entry, actor, now, cut(note, 300), expiresAt, id);
  logFilterChange(actor, decision === "denied" ? "request-deny" : "request-approve", r.host,
    `${r.email}${decision === "school" ? ": allowed for the whole school" : decision === "student" ? `: allowed for this student for ${forHowLong(expiresAt! - now)}` : ": denied"}`);
  const after = decision === "denied" ? null : testSite(r.email, r.url);
  return { request: getRequest(id)!, stillBlocked: after && !after.allowed ? { why: after.why, from: after.from } : null };
}

/** Ends a time-limited "allow for this student" now (the student's Chromebook gets the new rules within a minute). */
export function endTempUnblock(id: number, actor: string, now = Date.now()): UnblockRequest {
  const r = getRequest(id);
  if (!r) throw new FilterError("No such request.", 404);
  if (r.decision !== "student" || !r.expiresAt || r.expiresAt <= now) throw new FilterError("This site isn't open for the student any more.", 409);
  db.prepare("UPDATE unblock_requests SET expires_at = ? WHERE id = ?").run(now, id);
  logFilterChange(actor, "request-end", r.host, `${r.email}: ended early`);
  return getRequest(id)!;
}

/** Decisions the student hasn't been told about yet (they were offline). */
export function untold(email: string): UnblockRequest[] {
  return (db.prepare("SELECT * FROM unblock_requests WHERE email = ? AND told = 0 ORDER BY decided_at LIMIT 20").all(normEmail(email)) as any[]).map(toReq);
}
/** The student's Chromebook received the decision. */
export const markTold = (id: number) => db.prepare("UPDATE unblock_requests SET told = 1 WHERE id = ?").run(id);

/** Requests by one student, newest first (for the Students page). */
export const requestsBy = (email: string) =>
  (db.prepare("SELECT * FROM unblock_requests WHERE email = ? ORDER BY at DESC LIMIT 50").all(normEmail(email)) as any[]).map(toReq);

/** Can this site be requested at all? Not if it's on the Always blocked list (nothing can open those). */
export function requestable(email: string, url: string): { ok: boolean; filterBlocks: boolean } {
  const t = testSite(email, url);
  if (!t.enabled || t.allowed) return { ok: true, filterBlocks: false };
  return { ok: t.teacherCanOpen, filterBlocks: true };
}

/** Keep a year of requests. */
export function pruneRequests(now = Date.now()) {
  db.prepare("DELETE FROM unblock_requests WHERE at < ? AND status NOT IN ('teacher', 'admin')").run(now - 365 * 86400_000);
}

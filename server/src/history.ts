// history.ts: browsing history of a class, kept ONLY while the class is in session, and only in memory.
//
// It also owns the idea of a class being "in session", which other features rely on: index.ts uses sessionRunning()
// to decide whether Chromebooks record history (recomputeHistory), whether an unblock request goes to the teacher
// (inClassNow), and when a teacher's approvals and unanswered requests end. Used only by index.ts.
//
// A class is "in session" from the first time a teacher opens or acts on it until a teacher presses End class (or
// nobody has touched it for IDLE_LIMIT_MS). While in session, each student's extension reports the pages they open;
// when the session ends, everything is thrown away. Nothing is written to the database, so backups never contain it,
// and a server restart also clears it. The extension only records while the server says "history on" (and shows the
// student a notice), and it stops the moment the session ends.
export interface HistoryEntry { at: number; url: string; title: string }

interface Session { startedAt: number; lastActive: number; students: Map<string, HistoryEntry[]> }
const sessions = new Map<number, Session>();

export const IDLE_LIMIT_MS = 3 * 60 * 60 * 1000; // a forgotten class clears itself
const MAX_PER_STUDENT = 400;

/** Starts the class's session if it isn't running, or keeps it alive. Returns true if it just started. */
export function touchSession(classId: number, now = Date.now()): boolean {
  const s = sessions.get(classId);
  if (s) {
    s.lastActive = now;
    return false;
  }
  sessions.set(classId, { startedAt: now, lastActive: now, students: new Map() });
  return true;
}

/** Ends a session and forgets every page recorded in it. Returns true if one was running. */
export const endSession = (classId: number) => sessions.delete(classId);

export const sessionRunning = (classId: number) => sessions.has(classId);
export const runningSessions = () => [...sessions.keys()];

/** Ends sessions nobody has touched for a long time; `keepAlive` are classes a teacher is looking at right now. */
export function pruneSessions(keepAlive: Iterable<number>, now = Date.now()): number[] {
  for (const id of keepAlive) {
    const s = sessions.get(id);
    if (s) s.lastActive = now;
  }
  const ended: number[] = [];
  for (const [id, s] of sessions) {
    if (now - s.lastActive > IDLE_LIMIT_MS) {
      sessions.delete(id);
      ended.push(id);
    }
  }
  return ended;
}

const cleanUrl = (u: unknown) => {
  try {
    const x = new URL(String(u ?? ""));
    if (x.protocol !== "http:" && x.protocol !== "https:") return "";
    x.hash = "";
    return x.toString().slice(0, 300);
  } catch {
    return "";
  }
};

/** Records a page for a student in each of these classes that is in session. */
export function recordNav(classIds: number[], email: string, rawUrl: unknown, rawTitle: unknown, now = Date.now()) {
  const url = cleanUrl(rawUrl);
  if (!url) return;
  const title = String(rawTitle ?? "").slice(0, 150);
  for (const id of classIds) {
    const s = sessions.get(id);
    if (!s) continue;
    const list = s.students.get(email) ?? [];
    const last = list[list.length - 1];
    if (last && last.url === url) {
      if (title) last.title = title; // the title usually arrives after the address
    } else {
      list.push({ at: now, url, title });
      if (list.length > MAX_PER_STUDENT) list.shift();
    }
    s.students.set(email, list);
  }
}

/** The recorded pages of a class, newest first, for the students named (or all). */
export function readHistory(classId: number, only?: Set<string>) {
  const s = sessions.get(classId);
  if (!s) return null;
  const out: Record<string, HistoryEntry[]> = {};
  for (const [email, list] of s.students) if (!only || only.has(email)) out[email] = [...list].reverse();
  return { startedAt: s.startedAt, students: out };
}

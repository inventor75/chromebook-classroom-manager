// archive.ts: permanent text archive of every message between teachers and students.
// Written only by chat.ts (logChat); listed and downloaded through routes.ts (/api/chat-log, /api/chat-archive/:name).
// Debugging: if writing fails (disk full, folder not writable), the server logs "MESSAGE ARCHIVE WRITE FAILED" and
// Settings -> Message log shows the error (archiveInfo().lastError); the message is still sent and logged in the database.
//
// Why: some places (Utah, for example) require that all communication between a teacher and a student is kept so it can
// be audited. The Message log in Settings is a searchable window of recent messages (90 days by default); this archive is
// the long-term record. Every message is appended to a plain text file the moment it is sent, one file per month, and
// NOTHING in this program ever deletes or rewrites these files. Keep the folder in your backups.
//
//   <DATA_DIR>/message-archive/messages-2026-12.txt
//   2026-12-04T17:21:03.123Z | 7th grade | teacher t@school.org -> student kid@school.org | chat: Come see me
import fs from "node:fs";
import path from "node:path";
import { db } from "./db.js";
import { dataDir } from "./paths.js";

export const archiveDir = () => process.env.MESSAGE_ARCHIVE_DIR || path.join(dataDir(), "message-archive");

let lastError = "";

export interface ArchiveEntry {
  student: string;
  teacher: string; // the teacher's email; empty when a student wrote and no particular teacher is involved
  sender: "student" | "teacher";
  classId: number | null;
  text: string;
}

const oneLine = (v: string) => v.replace(/[\r\n|]+/g, " ").trim();

/** The line written for one message (no trailing newline). */
export function archiveLine(e: ArchiveEntry, className: string, now: number): string {
  const who = e.sender === "student" ? `student ${e.student} -> teacher${e.teacher ? " " + e.teacher : "s"}` : `teacher ${e.teacher} -> student ${e.student}`;
  return `${new Date(now).toISOString()} | ${oneLine(className) || "no class"} | ${who} | ${oneLine(e.text)}`;
}

/** Appends one message to this month's file. Returns false (and remembers why) if the file couldn't be written. */
export function archiveMessage(e: ArchiveEntry, now = Date.now()): boolean {
  try {
    const name = (e.classId !== null && (db.prepare("SELECT name FROM classes WHERE id = ?").get(e.classId) as { name: string } | undefined)?.name) || "";
    fs.mkdirSync(archiveDir(), { recursive: true, mode: 0o700 });
    const file = path.join(archiveDir(), `messages-${new Date(now).toISOString().slice(0, 7)}.txt`);
    fs.appendFileSync(file, archiveLine(e, name, now) + "\n", { mode: 0o600 });
    lastError = "";
    return true;
  } catch (err: any) {
    lastError = String(err?.message ?? err);
    console.error("MESSAGE ARCHIVE WRITE FAILED:", lastError);
    return false;
  }
}

const FILE = /^messages-\d{4}-\d{2}\.txt$/;

export function archiveInfo() {
  let files: { name: string; bytes: number }[] = [];
  try {
    files = fs.readdirSync(archiveDir()).filter((n) => FILE.test(n)).sort().reverse()
      .map((name) => ({ name, bytes: fs.statSync(path.join(archiveDir(), name)).size }));
  } catch { /* no folder yet: nothing has been archived */ }
  return { folder: archiveDir(), files, lastError };
}

/** Full path of an archive file by name, or null if the name isn't one of ours (stops ../ tricks). */
export function archivePath(name: string): string | null {
  if (!FILE.test(name)) return null;
  const p = path.join(archiveDir(), name);
  return fs.existsSync(p) ? p : null;
}

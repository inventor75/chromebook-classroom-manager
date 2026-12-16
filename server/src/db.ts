// db.ts: the one SQLite database connection, plus a few small helpers about classes and who may see which students.
//
// Importing this module OPENS AND MIGRATES the database (top-level code below), so any module that imports `db`
// can assume the tables exist. The tables themselves are defined in migrations.ts; the upgrade runner is migrate.ts.
// Uses Node's built-in `node:sqlite` (no native add-on to compile), which is why the server needs a recent Node.
//
// The class/visibility helpers here are the basis of the permission rules used all over the server:
//   watchableStudents(user, classId)  -> may this user watch this class? (owner or admin)
//   visibleStudentEmails(user)        -> which students may this user see at all? (admins: "all")
// Chromebooks tied to a class (devices.ts) widen these in index.ts (classMembers / visibilityFor).
//
// Debugging: tests use an in-memory database (DB_PATH=":memory:"), so each run starts empty. To inspect a real
// database while the server runs, open a copy; in WAL mode the newest writes may still be in classroom.db-wal.

import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { migrate } from "./migrate.js";
import { migrations } from "./migrations.js";
import { dbFile } from "./paths.js";

export const DB_FILE = dbFile();
if (DB_FILE !== ":memory:") fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });

/** The one shared database connection for the whole server. */
export const db = new DatabaseSync(DB_FILE);

// These must be set outside a transaction, so they are not part of the migrations. Foreign keys are switched on
// only after the migrations ran: a migration that rebuilds a table (SQLite's documented way to change a constraint)
// must not trigger ON DELETE CASCADE in the tables that point at it.
db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = OFF;");

// Create or upgrade the tables. Before changing an existing database, save a copy next to it
// (skipped for in-memory test databases) so a bad upgrade can always be undone by hand.
migrate(db, migrations, (from, to) => {
  if (DB_FILE === ":memory:") return;
  const copy = `${DB_FILE}.before-v${to}-${Date.now()}.bak`;
  db.exec(`VACUUM INTO '${copy.replace(/'/g, "''")}'`);
  console.log(`Database upgrade v${from} -> v${to}: saved a copy at ${copy}`);
});
db.exec("PRAGMA foreign_keys = ON;");
const broken = db.prepare("PRAGMA foreign_key_check").all();
if (broken.length) console.warn(`Database: ${broken.length} row(s) point at missing rows (foreign_key_check).`);

export interface User {
  email: string;
  name: string | null;
  /** "filter" = filter admin: reaches only the Filters page. */
  role: "teacher" | "admin" | "filter" | "counselor";
  /** True while the account must choose a new password before it can do anything else. */
  mustChange?: boolean;
}

export interface ClassRow {
  id: number;
  name: string;
  period: string | null;
  owner_email: string;
}

/** Emails are always stored and compared trimmed and lower-case. */
export const normEmail = (s: string) => s.trim().toLowerCase();

/** Accepts a list or pasted text (separated by spaces, commas, semicolons or new lines); keeps valid-looking, unique emails. */
export function parseEmails(input: unknown): string[] {
  const list = Array.isArray(input) ? input : String(input ?? "").split(/[\s,;]+/);
  const out = new Set<string>();
  for (const raw of list) {
    const e = normEmail(String(raw));
    if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) out.add(e);
  }
  return [...out];
}

/** Replaces a class's whole student list in one transaction (all or nothing). Callers then run onRosterChange. */
export function setClassStudents(classId: number, emails: string[]) {
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM class_students WHERE class_id = ?").run(classId);
    const ins = db.prepare("INSERT INTO class_students (class_id, student_email) VALUES (?, ?)");
    for (const e of emails) ins.run(classId, e);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/** A class row plus its student emails, as the dashboard's class list expects it. */
export function classWithStudents(c: ClassRow) {
  const students = db
    .prepare("SELECT student_email FROM class_students WHERE class_id = ? ORDER BY student_email")
    .all(c.id) as { student_email: string }[];
  return { ...c, students: students.map((s) => s.student_email) };
}

/** Classes a student is in by email (not counting classes they're in only because of the Chromebook they use). */
export function classIdsForStudent(email: string): number[] {
  const rows = db.prepare("SELECT class_id AS id FROM class_students WHERE student_email = ?").all(email) as {
    id: number;
  }[];
  return rows.map((r) => r.id);
}

export const classExists = (id: number) => !!db.prepare("SELECT 1 FROM classes WHERE id = ?").get(id);

/** Student emails in a class the user may watch (owner or admin); null if no access. */
export function watchableStudents(user: User, classId: number): string[] | null {
  const c = db.prepare("SELECT owner_email FROM classes WHERE id = ?").get(classId) as
    | { owner_email: string }
    | undefined;
  if (!c || (user.role !== "admin" && c.owner_email !== user.email)) return null;
  const rows = db.prepare("SELECT student_email AS e FROM class_students WHERE class_id = ?").all(classId) as {
    e: string;
  }[];
  return rows.map((r) => r.e);
}

/** Student emails a given teacher may see (their own classes); admins see all. */
export function visibleStudentEmails(user: User): Set<string> | "all" {
  if (user.role === "admin") return "all";
  const rows = db
    .prepare(
      `SELECT DISTINCT cs.student_email AS e FROM class_students cs
       JOIN classes c ON c.id = cs.class_id WHERE c.owner_email = ?`,
    )
    .all(user.email) as { e: string }[];
  return new Set(rows.map((r) => r.e));
}

/** Watch only (admins): their live view can look but changes nothing on Chromebooks (users.watch_only, see index.ts). */
export function watchOnlyFor(user: User): boolean {
  if (user.role !== "admin") return false;
  const r = db.prepare("SELECT watch_only AS w FROM users WHERE email = ?").get(user.email) as { w: number } | undefined;
  return r ? r.w !== 0 : true;
}
export function setWatchOnly(email: string, on: boolean) {
  db.prepare("UPDATE users SET watch_only = ? WHERE email = ?").run(on ? 1 : 0, email);
}

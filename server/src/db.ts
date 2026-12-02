import { DatabaseSync } from "node:sqlite";

export const db = new DatabaseSync(process.env.DB_PATH ?? "classroom.db");

db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  email      TEXT PRIMARY KEY,
  name       TEXT,
  role       TEXT NOT NULL CHECK (role IN ('teacher','admin')),
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  email      TEXT NOT NULL REFERENCES users(email) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS classes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  period      TEXT,
  owner_email TEXT NOT NULL REFERENCES users(email),
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS class_students (
  class_id      INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  student_email TEXT NOT NULL,
  PRIMARY KEY (class_id, student_email)
);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Students pulled from Google Admin org units. Rows are never deleted, only deactivated.
CREATE TABLE IF NOT EXISTS directory_students (
  email     TEXT PRIMARY KEY,
  name      TEXT,
  ou_path   TEXT NOT NULL,
  active    INTEGER NOT NULL DEFAULT 1,
  synced_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dirstu_ou ON directory_students (ou_path);
`);

export interface User {
  email: string;
  name: string | null;
  role: "teacher" | "admin";
}

export interface ClassRow {
  id: number;
  name: string;
  period: string | null;
  owner_email: string;
}

export const normEmail = (s: string) => s.trim().toLowerCase();

export function parseEmails(input: unknown): string[] {
  const list = Array.isArray(input) ? input : String(input ?? "").split(/[\s,;]+/);
  const out = new Set<string>();
  for (const raw of list) {
    const e = normEmail(String(raw));
    if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) out.add(e);
  }
  return [...out];
}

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

export function classWithStudents(c: ClassRow) {
  const students = db
    .prepare("SELECT student_email FROM class_students WHERE class_id = ? ORDER BY student_email")
    .all(c.id) as { student_email: string }[];
  return { ...c, students: students.map((s) => s.student_email) };
}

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

import type { Migration } from "./migrate.js";

/**
 * The full history of the database structure, oldest first. To change the schema, append a new entry;
 * never edit or reorder an existing one (see migrate.ts).
 */
export const migrations: Migration[] = [
  {
    version: 1,
    name: "baseline (Alpha 1 schema)",
    // Uses IF NOT EXISTS so installs created before migrations existed (version 0 but already full of data)
    // are adopted as-is instead of being rebuilt.
    up: (db) =>
      db.exec(`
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
`),
  },
];

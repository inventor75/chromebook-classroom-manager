// screenshots.ts: saved pictures of a student's screen, taken on purpose by a teacher (for discipline or safety).
//
// The live screen pictures are only relayed and never stored (index.ts). A screenshot is different: the teacher clicks
// Screenshot in the zoomed-in view, and the server saves the picture it last got from that Chromebook, together with a
// record of who took it, when, of whom, in which class and on which page. The teacher's browser downloads the same
// picture. The teacher can add a note on why (optional), right away or later.
//
// These are student records, so:
//   - only admins can list, view or delete them (GET/DELETE /api/screenshots..., routes.ts); a teacher only gets the
//     copy downloaded at the moment they take one, and may write the note on their own screenshots;
//   - every view, download and deletion by an admin goes in the activity log;
//   - each picture's SHA-256 is stored, so it can be shown later that the file was not changed;
//   - they are deleted automatically after the number of days set in Settings → Screenshots (default 365).
//
// Files: <DATA_DIR>/screenshots/<YYYY-MM>/<id>-<random>.jpg (paths.ts). Table: screenshots (migration v14).
// Written from index.ts ({type:"screenshot"} from a dashboard); read through routes.ts.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { db } from "./db.js";
import { getSetting, setSetting } from "./config.js";
import { screenshotDir } from "./paths.js";

export interface Screenshot {
  id: number;
  takenAt: number;
  teacher: string;
  student: string;
  classId: number | null;
  className: string;
  url: string;
  title: string;
  bytes: number;
  sha256: string;
  note: string;
  noteAt: number | null;
  noteBy: string;
}

const COLS = `id, taken_at AS takenAt, teacher, student, class_id AS classId, class_name AS className, url, title, bytes,
  sha256, note, note_at AS noteAt, note_by AS noteBy`;

const DEFAULT_DAYS = 365;
export const screenshotDays = () => {
  const n = Number(getSetting("screenshots.retentionDays") ?? DEFAULT_DAYS);
  return Number.isFinite(n) ? Math.max(30, Math.min(1825, Math.round(n))) : DEFAULT_DAYS;
};
export const saveScreenshotDays = (v: unknown) =>
  setSetting("screenshots.retentionDays", String(Math.max(30, Math.min(1825, Math.round(Number(v) || DEFAULT_DAYS)))));

/** Saves a JPEG data: URL and its record. Returns the record, or throws if the picture is not a JPEG. */
export function saveScreenshot(e: {
  dataUrl: string;
  teacher: string;
  student: string;
  classId: number | null;
  className: string;
  url: string;
  title: string;
  now?: number;
}): Screenshot {
  const prefix = "data:image/jpeg;base64,";
  if (!e.dataUrl.startsWith(prefix)) throw new Error("not a JPEG picture");
  const buf = Buffer.from(e.dataUrl.slice(prefix.length), "base64");
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) throw new Error("not a JPEG picture");
  const now = e.now ?? Date.now();
  const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
  const month = new Date(now).toISOString().slice(0, 7);
  const dir = path.join(screenshotDir(), month);
  fs.mkdirSync(dir, { recursive: true });
  // Insert first to get the id, then write the file; if the write fails, take the row back out.
  const id = Number(
    db
      .prepare(
        `INSERT INTO screenshots (taken_at, teacher, student, class_id, class_name, url, title, file, bytes, sha256)
         VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, ?)`,
      )
      .run(now, e.teacher.slice(0, 200), e.student.slice(0, 200), e.classId, e.className.slice(0, 200), e.url.slice(0, 500),
        e.title.slice(0, 200), buf.length, sha256).lastInsertRowid,
  );
  const rel = `${month}/${id}-${crypto.randomBytes(6).toString("hex")}.jpg`;
  try {
    fs.writeFileSync(path.join(screenshotDir(), rel), buf, { flag: "wx" });
  } catch (err) {
    db.prepare("DELETE FROM screenshots WHERE id = ?").run(id);
    throw err;
  }
  db.prepare("UPDATE screenshots SET file = ? WHERE id = ?").run(rel, id);
  return getScreenshot(id)!;
}

export function getScreenshot(id: number): Screenshot | null {
  return (db.prepare(`SELECT ${COLS} FROM screenshots WHERE id = ?`).get(id) as unknown as Screenshot) ?? null;
}

/** Full path of the picture file, or null when the record or the file is gone. */
export function screenshotFile(id: number): string | null {
  const row = db.prepare("SELECT file FROM screenshots WHERE id = ?").get(id) as { file: string } | undefined;
  if (!row?.file) return null;
  const full = path.join(screenshotDir(), row.file);
  return fs.existsSync(full) ? full : null;
}

/** Sets the "why" note. Only the teacher who took it (or an admin) may; returns false otherwise. */
export function setScreenshotNote(id: number, by: { email: string; admin: boolean }, note: string, now = Date.now()) {
  const s = getScreenshot(id);
  if (!s || (!by.admin && s.teacher !== by.email)) return false;
  db.prepare("UPDATE screenshots SET note = ?, note_at = ?, note_by = ? WHERE id = ?").run(note.trim().slice(0, 1000), now, by.email, id);
  return true;
}

export function listScreenshots(opts: { limit?: number; before?: number; student?: string; teacher?: string } = {}): Screenshot[] {
  const limit = Math.max(1, Math.min(200, opts.limit ?? 50));
  const like = (s?: string) => (s ? `%${s.replace(/[%_\\]/g, "")}%` : null);
  const st = like(opts.student), te = like(opts.teacher);
  return db
    .prepare(
      `SELECT ${COLS} FROM screenshots
       WHERE (? IS NULL OR id < ?) AND (? IS NULL OR student LIKE ?) AND (? IS NULL OR teacher LIKE ?)
       ORDER BY id DESC LIMIT ?`,
    )
    .all(opts.before ?? null, opts.before ?? null, st, st, te, te, limit) as unknown as Screenshot[];
}

/** Deletes one screenshot (record and file). Returns the deleted record, or null if there was none. */
export function deleteScreenshot(id: number): Screenshot | null {
  const s = getScreenshot(id);
  if (!s) return null;
  const file = screenshotFile(id);
  db.prepare("DELETE FROM screenshots WHERE id = ?").run(id);
  if (file) fs.rmSync(file, { force: true });
  return s;
}

/** Deletes screenshots older than the retention setting. index.ts runs it every 6 hours. */
export function pruneScreenshots(now = Date.now()) {
  const old = db.prepare("SELECT id FROM screenshots WHERE taken_at < ?").all(now - screenshotDays() * 86_400_000) as { id: number }[];
  for (const { id } of old) deleteScreenshot(id);
  return old.length;
}

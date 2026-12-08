// backup.ts: the server's own daily database backups. Started from index.ts (startBackupScheduler); Settings ->
// Backups lists, makes and downloads them through routes.ts (/api/settings/backups). Separate from deploy/backup.mjs,
// the older stand-alone backup script for systemd installs.
// Debugging: a failed backup is logged as "backup FAILED: <reason>" and nothing is kept (the .partial file is removed).
// To restore: stop the server, copy a backup over classroom.db (delete any classroom.db-wal/-shm next to it), start.

import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { DB_FILE, db } from "./db.js";
import { backupDir } from "./paths.js";

// Database backups, made by the server itself (no cron or systemd timer needed). Once a day the server writes a
// consistent copy of the database into <data folder>/backups/, checks it, and deletes copies older than
// BACKUP_KEEP_DAYS (default 14). Set BACKUPS=off to turn this off (for example if you back up the whole volume).
//
// Login sessions are removed from each copy: a stolen backup then can't be used to sign in as someone, and
// restoring one just means everybody signs in again.

const NAME = /^classroom-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}(-\d{2})?\.db$/;
const DAY = 24 * 3600_000;

export const backupsEnabled = () => DB_FILE !== ":memory:" && (process.env.BACKUPS ?? "").toLowerCase() !== "off";
const keepDays = () => {
  const n = Number(process.env.BACKUP_KEEP_DAYS);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 14;
};

export interface BackupFile {
  name: string;
  size: number;
  at: number;
}

/** Backups in the folder, newest first. */
export function listBackups(dir = backupDir()): BackupFile[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => NAME.test(f))
    .map((name) => {
      const st = fs.statSync(path.join(dir, name));
      return { name, size: st.size, at: st.mtimeMs };
    })
    .sort((a, b) => b.at - a.at);
}

/** Full path of a backup by name, or null if the name isn't one of ours (no path tricks). */
export function backupPath(name: string, dir = backupDir()): string | null {
  if (!NAME.test(name)) return null;
  const p = path.join(dir, name);
  return fs.existsSync(p) ? p : null;
}

/** Make one backup now. Returns the new file; throws if the copy fails its check (nothing is kept then). */
export function runBackup(dir = backupDir(), source: DatabaseSync = db): BackupFile {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 19); // 2026-12-01-23-30-05
  const name = `classroom-${stamp}.db`;
  const final = path.join(dir, name);
  const tmp = final + ".partial";
  fs.rmSync(tmp, { force: true });
  try {
    // VACUUM INTO makes a consistent snapshot while the server keeps running.
    source.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    const copy = new DatabaseSync(tmp);
    try {
      copy.exec("DELETE FROM sessions");
      const ok = copy.prepare("PRAGMA integrity_check").get() as { integrity_check: string };
      if (ok.integrity_check !== "ok") throw new Error("backup failed its integrity check: " + ok.integrity_check);
    } finally {
      copy.close();
    }
    fs.renameSync(tmp, final);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  fs.chmodSync(final, 0o600);
  const st = fs.statSync(final);
  return { name, size: st.size, at: st.mtimeMs };
}

/** Delete backups older than `days`, but always keep the newest one. Returns the names removed. */
export function pruneBackups(days = keepDays(), dir = backupDir(), now = Date.now()): string[] {
  const removed: string[] = [];
  const [, ...older] = listBackups(dir);
  for (const b of older) {
    if (now - b.at > days * DAY) {
      fs.rmSync(path.join(dir, b.name), { force: true });
      removed.push(b.name);
    }
  }
  return removed;
}

/** Checked hourly (and shortly after startup); backs up when the newest backup is about a day old or missing. */
export function startBackupScheduler(log: (m: string) => void, logError: (m: string) => void) {
  if (!backupsEnabled()) return;
  const tick = () => {
    const newest = listBackups()[0];
    if (newest && Date.now() - newest.at < DAY - 3600_000) return;
    try {
      const b = runBackup();
      const pruned = pruneBackups();
      log(`backup saved: ${b.name} (${b.size} bytes)${pruned.length ? `, removed ${pruned.length} old` : ""}`);
    } catch (e: any) {
      logError(`backup FAILED: ${e?.message ?? e}`);
    }
  };
  setInterval(tick, 3600_000).unref();
  setTimeout(tick, 60_000).unref();
}

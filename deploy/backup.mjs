// Nightly SQLite snapshot. Uses VACUUM INTO, which makes a consistent copy while the server keeps running.
// Usage: node backup.mjs [dbPath] [backupDir] [keepDays]
//
// The OLDER stand-alone backup for systemd installs: run each night by classroom-backup.service, started by
// classroom-backup.timer. The server now also makes its own daily backups (server/src/backup.ts, Settings ->
// Backups), which is what Docker installs use. Both write classroom-<date>.db files and remove those older than
// keepDays. To restore: stop the server, copy a backup over classroom.db (delete classroom.db-wal / -shm next to it),
// start it again.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, readdirSync, statSync, unlinkSync, renameSync } from "node:fs";
import path from "node:path";

const dbPath = process.argv[2] ?? "/opt/classroom/server/classroom.db";
const dir = process.argv[3] ?? "/opt/classroom/backups";
const keepDays = Number(process.argv[4] ?? 14);

mkdirSync(dir, { recursive: true, mode: 0o700 });
const stamp = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 16); // 2026-12-01-23-30
const final = path.join(dir, `classroom-${stamp}.db`);
const tmp = final + ".partial";

const db = new DatabaseSync(dbPath, { readOnly: true });
try {
  db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
} finally {
  db.close();
}

// Verify the copy before keeping it.
const chk = new DatabaseSync(tmp, { readOnly: true });
const ok = chk.prepare("PRAGMA integrity_check").get();
const users = chk.prepare("SELECT COUNT(*) AS n FROM users").get().n;
chk.close();
if (ok.integrity_check !== "ok") {
  unlinkSync(tmp);
  throw new Error("backup failed integrity check: " + JSON.stringify(ok));
}
renameSync(tmp, final);
console.log(`backup ok: ${final} (${statSync(final).size} bytes, ${users} users)`);

// Prune old backups.
const cutoff = Date.now() - keepDays * 86400_000;
for (const f of readdirSync(dir)) {
  if (!/^classroom-.*\.db$/.test(f)) continue;
  const p = path.join(dir, f);
  if (statSync(p).mtimeMs < cutoff) {
    unlinkSync(p);
    console.log("pruned " + f);
  }
}

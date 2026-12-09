// paths.ts: where the server keeps its files on disk. Used by db.ts, backup.ts, archive.ts, directory.ts,
// routes.ts and index.ts (the /ext/ static route). In Docker, DATA_DIR is the mounted volume (see docker-compose.yml);
// in a plain install it is the folder the server was started from (usually server/).
// Debugging "my data is gone after a restart": check which folder DATA_DIR / DB_PATH point at; when the database is
// upgraded, db.ts logs the path of the copy it saved, which also shows where the database is.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Everything the server keeps between restarts lives in ONE data folder, so a Docker volume (or a single backup of
// that folder) covers it all:
//
//   <DATA_DIR>/classroom.db                 the database
//   <DATA_DIR>/backups/                     nightly database backups (see backup.ts)
//   <DATA_DIR>/google-service-account.json  optional key for the Google directory sync
//   <DATA_DIR>/extension-dist/              optional self-hosted extension files, served at /ext/
//   <DATA_DIR>/screenshots/                 screenshots teachers took of a student's screen (screenshots.ts)
//
// DATA_DIR defaults to the folder the server is started from. Older installs that set DB_PATH or
// GOOGLE_SERVICE_ACCOUNT_FILE keep working: those settings still win.

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export const dataDir = () => path.resolve(process.env.DATA_DIR || ".");

/** The database file, or ":memory:" in tests. */
export const dbFile = () => process.env.DB_PATH || path.join(dataDir(), "classroom.db");

/** Saved screenshots of students' screens, one folder per month (screenshots.ts). */
export const screenshotDir = () => process.env.SCREENSHOT_DIR || path.join(dataDir(), "screenshots");

export const backupDir = () => process.env.BACKUP_DIR || path.join(dataDir(), "backups");

/** Where the Google service-account key is looked for when GOOGLE_SERVICE_ACCOUNT_FILE isn't set. */
export const defaultGoogleKeyFile = () => path.join(dataDir(), "google-service-account.json");

/**
 * Folder with a self-hosted extension build (update.xml + .crx), or null if there is none.
 * The data folder is checked first; the repository's own extension-dist/ is the fallback for older installs.
 */
export function extensionDistDir(): string | null {
  for (const dir of [path.join(dataDir(), "extension-dist"), path.join(repoRoot, "extension-dist")]) {
    if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) return dir;
  }
  return null;
}

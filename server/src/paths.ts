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
//
// DATA_DIR defaults to the folder the server is started from. Older installs that set DB_PATH or
// GOOGLE_SERVICE_ACCOUNT_FILE keep working: those settings still win.

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export const dataDir = () => path.resolve(process.env.DATA_DIR || ".");

/** The database file, or ":memory:" in tests. */
export const dbFile = () => process.env.DB_PATH || path.join(dataDir(), "classroom.db");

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

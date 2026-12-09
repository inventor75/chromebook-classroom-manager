// extversions.ts: the last extension version each student's Chromebook reported, kept after it goes offline.
// Used by index.ts (recordExtVersion when a Chromebook connects, sends a health report or disconnects) and by the
// admin's Settings -> Chromebooks table (listExtVersions, merged with the live connections there).
// Debugging: a student missing from the table has never connected since this table was added (server 15th migration).
// "Behind" means older than the newest version any student has reported, which is the version Chromebooks update to
// once Chrome fetches the new package; a Chromebook that stays behind for days is usually switched off or offline.

import { db, normEmail } from "./db.js";

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
/** How often an online Chromebook's "last seen" time is written (its health reports come every 30 seconds). */
export const TOUCH_EVERY_MS = 5 * 60_000;

/** Compares two versions like "0.17.1" part by part. "unknown" sorts before every real version. */
export function compareVersions(a: string, b: string): number {
  if (a === b) return 0;
  if (a === "unknown") return -1;
  if (b === "unknown") return 1;
  const x = a.split(".").map(Number), y = b.split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** Remembers what this student's Chromebook runs and when it was last heard from. Returns false for a bad email. */
export function recordExtVersion(
  r: { email: unknown; version: string; deviceId?: string; hw?: string },
  now = Date.now(),
): boolean {
  const email = normEmail(String(r.email ?? ""));
  if (!EMAIL.test(email) || email.length > 200) return false;
  db.prepare(
    `INSERT INTO extension_reports (email, version, device_id, hw, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(email) DO UPDATE SET version = excluded.version, device_id = excluded.device_id, hw = excluded.hw,
       last_seen = excluded.last_seen`,
  ).run(email, r.version.slice(0, 20), String(r.deviceId ?? "").slice(0, 100), String(r.hw ?? "").slice(0, 100), now, now);
  return true;
}

export interface ExtVersionRow {
  email: string;
  version: string;
  hw: string;
  firstSeen: number;
  lastSeen: number;
}

/** Every student ever seen, with the newest version reported by anyone ("latest") and whether each one is behind. */
export function listExtVersions(): { latest: string | null; rows: (ExtVersionRow & { behind: boolean })[] } {
  const rows = db
    .prepare(`SELECT email, version, hw, first_seen AS firstSeen, last_seen AS lastSeen FROM extension_reports`)
    .all() as unknown as ExtVersionRow[];
  const latest = latestOf(rows.map((r) => r.version));
  return { latest, rows: rows.map((r) => ({ ...r, behind: latest !== null && compareVersions(r.version, latest) < 0 })) };
}

/** The highest real version in the list (null if none is known). */
export function latestOf(versions: string[]): string | null {
  let best: string | null = null;
  for (const v of versions) if (v !== "unknown" && (best === null || compareVersions(v, best) > 0)) best = v;
  return best;
}

import { existsSync, readFileSync } from "node:fs";
import { JWT } from "google-auth-library";
import { db, normEmail } from "./db.js";
import { getConfig } from "./config.js";
import { defaultGoogleKeyFile } from "./paths.js";

// Read-only sync of students/teachers from Google Workspace org units (Admin SDK Directory API).
// Needs a service account with domain-wide delegation for these two scopes (see deploy/DIRECTORY.md).
// The key is GOOGLE_SERVICE_ACCOUNT_FILE if set, otherwise google-service-account.json in the data folder.
const KEY_FILE =
  getConfig("GOOGLE_SERVICE_ACCOUNT_FILE") || (existsSync(defaultGoogleKeyFile()) ? defaultGoogleKeyFile() : "");
const IMPERSONATE = normEmail(getConfig("DIRECTORY_ADMIN_EMAIL") || getConfig("ADMIN_EMAILS").split(",")[0] || "");
const SCOPES = [
  "https://www.googleapis.com/auth/admin.directory.user.readonly",
  "https://www.googleapis.com/auth/admin.directory.orgunit.readonly",
];
const API = "https://admin.googleapis.com/admin/directory/v1";

export const directoryConfigured = () => !!KEY_FILE && !!IMPERSONATE;

let client: JWT | null = null;
function getClient(): JWT {
  if (!directoryConfigured()) throw new Error("Directory sync is not configured on the server (see deploy/DIRECTORY.md).");
  if (!client) {
    const key = JSON.parse(readFileSync(KEY_FILE, "utf8"));
    client = new JWT({ email: key.client_email, key: key.private_key, scopes: SCOPES, subject: IMPERSONATE });
  }
  return client;
}

async function gget<T>(path: string, params: Record<string, string>): Promise<T> {
  try {
    const r = await getClient().request<T>({ url: `${API}${path}`, params });
    return r.data;
  } catch (e: any) {
    const msg = e?.response?.data?.error?.message ?? e?.response?.data?.error_description ?? e?.message ?? "request failed";
    throw new Error(`Google: ${msg}`);
  }
}

export interface Ou {
  path: string;
  name: string;
  parent: string;
}

export async function listOus(): Promise<Ou[]> {
  const d = await gget<{ organizationUnits?: any[] }>("/customer/my_customer/orgunits", { type: "all" });
  return (d.organizationUnits ?? [])
    .map((o) => ({ path: String(o.orgUnitPath), name: String(o.name), parent: String(o.parentOrgUnitPath ?? "/") }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

// ---- settings (which OUs to import) ----
export interface DirSettings {
  studentOus: string[];
  teacherOus: string[];
}

export function getSettings(): DirSettings {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'directory'").get() as { value: string } | undefined;
  try {
    const v = JSON.parse(row?.value ?? "{}");
    return { studentOus: Array.isArray(v.studentOus) ? v.studentOus : [], teacherOus: Array.isArray(v.teacherOus) ? v.teacherOus : [] };
  } catch {
    return { studentOus: [], teacherOus: [] };
  }
}

export function saveSettings(s: DirSettings) {
  db.prepare("INSERT INTO settings (key, value) VALUES ('directory', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
    JSON.stringify(s),
  );
}

export interface SyncStatus {
  at: number;
  ok: boolean;
  message: string;
  students: number;
  teachers: number;
}

export function getStatus(): SyncStatus | null {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'directory_status'").get() as { value: string } | undefined;
  return row ? (JSON.parse(row.value) as SyncStatus) : null;
}

function saveStatus(s: SyncStatus) {
  db.prepare("INSERT INTO settings (key, value) VALUES ('directory_status', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
    JSON.stringify(s),
  );
}

// Selecting an OU includes everything beneath it.
function expand(selected: string[], all: Ou[]): string[] {
  const out = new Set<string>();
  for (const sel of selected) {
    for (const o of all) if (o.path === sel || o.path.startsWith(sel + "/")) out.add(o.path);
  }
  return [...out];
}

interface GUser {
  email: string;
  name: string;
  ou: string;
}

async function usersInOu(path: string): Promise<GUser[]> {
  const out: GUser[] = [];
  let pageToken: string | undefined;
  do {
    const params: Record<string, string> = {
      customer: "my_customer",
      query: `orgUnitPath='${path.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`,
      maxResults: "500",
    };
    if (pageToken) params.pageToken = pageToken;
    const d = await gget<{ users?: any[]; nextPageToken?: string }>("/users", params);
    for (const u of d.users ?? []) {
      if (u.suspended || u.archived) continue;
      const email = normEmail(String(u.primaryEmail ?? ""));
      // The query is exact-match on the OU, but double check so a sub-OU can't sneak in unselected.
      if (email && u.orgUnitPath === path) out.push({ email, name: String(u.name?.fullName ?? ""), ou: path });
    }
    pageToken = d.nextPageToken;
  } while (pageToken);
  return out;
}

async function collect(selected: string[], all: Ou[]): Promise<Map<string, GUser>> {
  const m = new Map<string, GUser>();
  for (const path of expand(selected, all)) for (const u of await usersInOu(path)) m.set(u.email, u);
  return m;
}

let running = false;

/** Pull the selected OUs from Google into the local directory. Safe to call repeatedly. */
export async function runSync(): Promise<SyncStatus> {
  if (running) throw new Error("A sync is already running.");
  running = true;
  try {
    const settings = getSettings();
    if (!settings.studentOus.length && !settings.teacherOus.length) throw new Error("No OUs are selected yet.");
    const all = await listOus();
    const students = await collect(settings.studentOus, all);
    const teachers = await collect(settings.teacherOus, all);
    const now = Date.now();

    db.exec("BEGIN");
    try {
      // Students: upsert, then deactivate anyone no longer in a selected OU (never delete: classes keep their rows).
      const up = db.prepare(
        `INSERT INTO directory_students (email, name, ou_path, active, synced_at) VALUES (?, ?, ?, 1, ?)
         ON CONFLICT(email) DO UPDATE SET name = excluded.name, ou_path = excluded.ou_path, active = 1, synced_at = excluded.synced_at`,
      );
      for (const s of students.values()) up.run(s.email, s.name, s.ou, now);
      db.prepare("UPDATE directory_students SET active = 0 WHERE synced_at < ?").run(now);

      // Teachers: add as teacher accounts. Existing accounts (incl. admins) keep their role; nobody is removed.
      const ins = db.prepare("INSERT OR IGNORE INTO users (email, google_email, name, role, created_at) VALUES (?, ?, ?, 'teacher', ?)");
      const nm = db.prepare("UPDATE users SET name = ? WHERE email = ? AND (name IS NULL OR name = '')");
      for (const t of teachers.values()) {
        ins.run(t.email, t.email, t.name || null, now);
        if (t.name) nm.run(t.name, t.email);
      }
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
    const st: SyncStatus = { at: now, ok: true, message: "Sync complete", students: students.size, teachers: teachers.size };
    saveStatus(st);
    return st;
  } catch (e: any) {
    const prev = getStatus();
    saveStatus({ at: Date.now(), ok: false, message: e.message ?? "Sync failed", students: prev?.students ?? 0, teachers: prev?.teachers ?? 0 });
    throw e;
  } finally {
    running = false;
  }
}

/** Nightly refresh: checked hourly, runs when the last successful sync is over 23h old. */
export function startDirectoryScheduler(log: (m: string) => void) {
  if (!directoryConfigured()) return;
  const tick = async () => {
    const s = getSettings();
    if (!s.studentOus.length && !s.teacherOus.length) return;
    const last = getStatus();
    if (last?.ok && Date.now() - last.at < 23 * 3600_000) return;
    try {
      const r = await runSync();
      log(`directory sync: ${r.students} students, ${r.teachers} teachers`);
    } catch (e: any) {
      log(`directory sync failed: ${e.message}`);
    }
  };
  setInterval(tick, 3600_000).unref();
  setTimeout(tick, 30_000).unref();
}

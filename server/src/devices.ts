// devices.ts: Chromebooks tied to classes, and the join codes that tie them.
// Used by index.ts (recordDevice on connect, onJoin redeems codes, classMembers/visibilityFor widen who a teacher
// sees) and routes.ts (join-code and device routes). Tables: devices, class_devices, join_codes (migration v5).
//
// A class can have two kinds of members:
//   - students (by email): the class sees that student on whatever Chromebook they use;
//   - Chromebooks (by device ID): the class sees whoever is signed in on that Chromebook ("the laptops in room 204").
// Teachers don't type device IDs. They put up a join code; a student types it into the extension's popup, and the
// server adds that student (a student code) or the Chromebook they're on (a Chromebook code) to the class.
//
// The device ID is Google Admin's directory device ID, read by the extension with chrome.enterprise.deviceAttributes
// (only works on school-managed Chromebooks with the extension force-installed). On an unmanaged test machine the
// extension uses "local-<random id>" instead, so the feature can be tried without Google Admin.
// Like the student email, the device ID is reported by the extension and trusted because it comes with the student key.
//
// Debugging: "This Chromebook can't be identified" when redeeming a Chromebook code means the extension sent no
// device ID (not a managed Chromebook, or the extension isn't force-installed so deviceAttributes is unavailable).
import { randomInt } from "node:crypto";
import { db, normEmail, type User } from "./db.js";

export type JoinKind = "students" | "devices";

export interface DeviceInfo {
  id: string;
  name: string | null; // given by a teacher
  label: string; // what to show: the name, else what Google Admin knows (asset ID, location), else a short ID
  assetId: string;
  location: string;
  lastEmail: string;
  lastSeen: number;
}

const cut = (s: unknown, max: number) => String(s ?? "").trim().slice(0, max);

/** A device ID as sent by the extension, or "" if it doesn't look like one. */
export function cleanDeviceId(raw: unknown): string {
  const s = String(raw ?? "").trim();
  return /^[A-Za-z0-9._:-]{4,100}$/.test(s) ? s : "";
}

interface DeviceRow {
  device_id: string;
  name: string | null;
  serial: string | null;
  asset_id: string | null;
  location: string | null;
  last_email: string | null;
  last_seen: number;
}

/**
 * Database row -> what the dashboard shows. The label prefers a teacher's name, then what Google Admin knows.
 * The serial number is still recorded (for a later admin device page) but never sent to the dashboard: nothing
 * is based on it, and teachers know a Chromebook by who is on it.
 */
function toInfo(r: DeviceRow): DeviceInfo {
  const label = r.name || r.asset_id || r.location || `Chromebook ${r.device_id.replace(/^local-/, "").slice(0, 8)}`;
  return {
    id: r.device_id,
    name: r.name,
    label,
    assetId: r.asset_id ?? "",
    location: r.location ?? "",
    lastEmail: r.last_email ?? "",
    lastSeen: r.last_seen,
  };
}

/** Called whenever a Chromebook connects: remember it and what Google Admin says about it. */
export function recordDevice(id: string, info: { serial?: unknown; assetId?: unknown; location?: unknown; email: string }, now = Date.now()) {
  if (!id) return;
  db.prepare(
    `INSERT INTO devices (device_id, serial, asset_id, location, last_email, first_seen, last_seen)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (device_id) DO UPDATE SET serial = excluded.serial, asset_id = excluded.asset_id,
       location = excluded.location, last_email = excluded.last_email, last_seen = excluded.last_seen`,
  ).run(id, cut(info.serial, 60) || null, cut(info.assetId, 100) || null, cut(info.location, 200) || null, normEmail(info.email), now, now);
}

export function getDevice(id: string): DeviceInfo | null {
  const r = db.prepare("SELECT * FROM devices WHERE device_id = ?").get(id) as DeviceRow | undefined;
  return r ? toInfo(r) : null;
}

/** Chromebooks tied to a class, sorted by label so "Seat 2" comes before "Seat 10". */
export function classDevices(classId: number): DeviceInfo[] {
  const rows = db
    .prepare("SELECT d.* FROM class_devices cd JOIN devices d ON d.device_id = cd.device_id WHERE cd.class_id = ?")
    .all(classId) as unknown as DeviceRow[];
  return rows.map(toInfo).sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: "base" }));
}

/** Just the device IDs tied to a class (index.ts uses these to find who is on them right now). */
export function classDeviceIds(classId: number): Set<string> {
  const rows = db.prepare("SELECT device_id AS d FROM class_devices WHERE class_id = ?").all(classId) as { d: string }[];
  return new Set(rows.map((r) => r.d));
}

/** Classes a Chromebook is tied to (so whoever signs in on it is part of those classes). */
export function classIdsForDevice(id: string): number[] {
  if (!id) return [];
  const rows = db.prepare("SELECT class_id AS c FROM class_devices WHERE device_id = ?").all(id) as { c: number }[];
  return rows.map((r) => r.c);
}

/** Chromebooks in the classes this user may watch (admins: every Chromebook in any class). */
export function deviceIdsVisibleTo(user: User): Set<string> | "all" {
  if (user.role === "admin") return "all";
  const rows = db
    .prepare("SELECT DISTINCT cd.device_id AS d FROM class_devices cd JOIN classes c ON c.id = cd.class_id WHERE c.owner_email = ?")
    .all(user.email) as { d: string }[];
  return new Set(rows.map((r) => r.d));
}

export function removeDeviceFromClass(classId: number, deviceId: string): boolean {
  return Number(db.prepare("DELETE FROM class_devices WHERE class_id = ? AND device_id = ?").run(classId, deviceId).changes) > 0;
}

/** A teacher may rename a Chromebook that is in one of their classes; an admin may rename any. */
export function canManageDevice(user: User, deviceId: string): boolean {
  if (user.role === "admin") return !!getDevice(deviceId);
  return !!db
    .prepare("SELECT 1 FROM class_devices cd JOIN classes c ON c.id = cd.class_id WHERE cd.device_id = ? AND c.owner_email = ?")
    .get(deviceId, user.email);
}

export function renameDevice(deviceId: string, name: unknown) {
  db.prepare("UPDATE devices SET name = ? WHERE device_id = ?").run(cut(name, 60) || null, deviceId);
}

// ---------- join codes ----------
// Six characters with no look-alikes (no I/L/1, O/0), shown as "ABC-DEF". Case and the dash don't matter when typed.
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const CODE_MINUTES = 30;

export const normCode = (raw: unknown) => String(raw ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12);
export const showCode = (code: string) => (code.length === 6 ? `${code.slice(0, 3)}-${code.slice(3)}` : code);

export interface JoinCode {
  kind: JoinKind;
  code: string; // as shown, "ABC-DEF"
  expiresAt: number;
}

/** Makes a new code for this class and kind (replacing any earlier one), valid for CODE_MINUTES. */
export function createJoinCode(classId: number, kind: JoinKind, by: string, now = Date.now()): JoinCode {
  db.prepare("DELETE FROM join_codes WHERE expires_at <= ? OR (class_id = ? AND kind = ?)").run(now, classId, kind);
  for (;;) {
    let code = "";
    for (let i = 0; i < 6; i++) code += ALPHABET[randomInt(ALPHABET.length)];
    const expiresAt = now + CODE_MINUTES * 60_000;
    const r = db
      .prepare("INSERT OR IGNORE INTO join_codes (code, class_id, kind, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(code, classId, kind, by, now, expiresAt);
    if (Number(r.changes)) return { kind, code: showCode(code), expiresAt };
  }
}

export function stopJoinCode(classId: number, kind: JoinKind) {
  return Number(db.prepare("DELETE FROM join_codes WHERE class_id = ? AND kind = ?").run(classId, kind).changes) > 0;
}

/** Codes that still work for a class (shown on the dashboard). */
export function activeJoinCodes(classId: number, now = Date.now()): JoinCode[] {
  const rows = db
    .prepare("SELECT code, kind, expires_at AS e FROM join_codes WHERE class_id = ? AND expires_at > ? ORDER BY kind")
    .all(classId, now) as { code: string; kind: JoinKind; e: number }[];
  return rows.map((r) => ({ kind: r.kind, code: showCode(r.code), expiresAt: r.e }));
}

export type JoinResult =
  | { ok: true; kind: JoinKind; classId: number; className: string; already: boolean }
  | { ok: false; error: string };

/**
 * A student typed a code into the extension. Adds them (student code) or the Chromebook they're on
 * (Chromebook code) to the class. `deviceId` is "" when the Chromebook couldn't be identified.
 */
export function redeemJoinCode(raw: unknown, who: { email: string; deviceId: string }, now = Date.now()): JoinResult {
  const code = normCode(raw);
  const row = code
    ? (db
        .prepare(
          `SELECT j.class_id AS classId, j.kind, c.name, c.period FROM join_codes j JOIN classes c ON c.id = j.class_id
           WHERE j.code = ? AND j.expires_at > ?`,
        )
        .get(code, now) as { classId: number; kind: JoinKind; name: string; period: string | null } | undefined)
    : undefined;
  if (!row) return { ok: false, error: "That code didn't work. Check it against the board; codes only work for a while." };
  const className = row.period ? `${row.name} (Period ${row.period})` : row.name;
  if (row.kind === "students") {
    const r = db.prepare("INSERT OR IGNORE INTO class_students (class_id, student_email) VALUES (?, ?)").run(row.classId, normEmail(who.email));
    return { ok: true, kind: "students", classId: row.classId, className, already: !Number(r.changes) };
  }
  if (!who.deviceId) {
    return {
      ok: false,
      error: "This Chromebook can't be identified, so it can't be added to a room. Only school-managed Chromebooks can.",
    };
  }
  const r = db
    .prepare("INSERT OR IGNORE INTO class_devices (class_id, device_id, added_at) VALUES (?, ?, ?)")
    .run(row.classId, who.deviceId, now);
  return { ok: true, kind: "devices", classId: row.classId, className, already: !Number(r.changes) };
}

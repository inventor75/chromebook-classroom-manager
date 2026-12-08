// security.ts: how a Chromebook proves who it is.
// Used by index.ts (/ws/student checks keys and tokens on every connection), routes.ts (Settings -> Security, the
// device-key list) and setup.ts (the wizard's security step). Guide for admins: deploy/VERIFIED-SIGNIN.md.
//
// Three layers, each optional and each switched on in Settings (or the setup wizard); with all of them off the
// server behaves exactly as before (one shared student key, email reported by the extension):
//   1. Verified Google sign-in: the extension sends a Google ID token for the signed-in account and the server
//      asks Google whether it is real, belongs to this school's sign-in client, and matches the email claimed.
//      Mode "off" ignores tokens, "warn" checks and marks unverified students, "required" refuses unverified ones.
//   2. Device keys: after a Chromebook first connects with the shared key, the server gives it a private key of its
//      own. With enrollment closed, the shared key alone no longer lets a new device in, and one device can be revoked.
//   3. The shared student key itself (always).
//
// Debugging:
//   - Students show as unverified in "warn" mode: the reason is in verifyGoogleToken's result (wrong client ID,
//     account outside ALLOWED_DOMAIN, email mismatch, Google unreachable from the server...). Checks are cached for
//     10 minutes per token, so a fix on the Google side can take that long to show.
//   - A Chromebook closed with 4412 forgets its device key and registers again (while enrollment is open);
//     4411 means an admin revoked it. Settings -> Security lists every registered device key.
import { createHash, randomBytes } from "node:crypto";
import { db, normEmail } from "./db.js";
import { getConfig, getSetting, setSetting } from "./config.js";

export type VerifyMode = "off" | "warn" | "required";

export const verifyMode = (): VerifyMode => {
  const v = getSetting("security.verifyMode");
  return v === "warn" || v === "required" ? v : "off";
};
/** The school's Google OAuth client (type "Web application"). The extension learns it from /api/extension-config. */
export const verifyClientId = () => getSetting("security.verifyClientId") ?? "";
export const deviceKeysOn = () => getSetting("security.deviceKeys") === "1";
/** While open, a Chromebook that shows the shared key gets its own device key. */
export const enrollmentOpen = () => getSetting("security.enrollOpen") !== "0";

export interface SecuritySettings { verifyMode: VerifyMode; verifyClientId: string; deviceKeys: boolean; enrollmentOpen: boolean }
export const securitySettings = (): SecuritySettings => ({
  verifyMode: verifyMode(), verifyClientId: verifyClientId(), deviceKeys: deviceKeysOn(), enrollmentOpen: enrollmentOpen(),
});

/** Returns what is wrong with these settings (so the page can show it), or null if they are fine. Saves nothing. */
export function checkSecuritySettings(b: Partial<{ verifyMode: unknown; verifyClientId: unknown }>): string | null {
  if (b.verifyMode !== undefined) {
    if (b.verifyMode !== "off" && b.verifyMode !== "warn" && b.verifyMode !== "required") return "Choose off, warn or required.";
  }
  if (b.verifyClientId !== undefined) {
    const id = String(b.verifyClientId).trim();
    if (id && !/^[\w-]+\.apps\.googleusercontent\.com$/.test(id))
      return "That doesn't look like a Google client ID (it should end in .apps.googleusercontent.com).";
  }
  const mode = (b.verifyMode as VerifyMode | undefined) ?? verifyMode();
  const id = b.verifyClientId !== undefined ? String(b.verifyClientId).trim() : verifyClientId();
  if (mode !== "off" && !id) return "Enter the Google client ID first.";
  return null;
}

/** Saves only the fields given (undefined = leave as is). Returns a problem message instead of saving, or null. */
export function saveSecuritySettings(b: Partial<{ verifyMode: unknown; verifyClientId: unknown; deviceKeys: unknown; enrollmentOpen: unknown }>): string | null {
  const problem = checkSecuritySettings(b);
  if (problem) return problem;
  const id = b.verifyClientId !== undefined ? String(b.verifyClientId).trim() : verifyClientId();
  if (b.verifyMode !== undefined) setSetting("security.verifyMode", b.verifyMode as string);
  if (b.verifyClientId !== undefined) setSetting("security.verifyClientId", id);
  if (b.deviceKeys !== undefined) setSetting("security.deviceKeys", b.deviceKeys === true ? "1" : "0");
  if (b.enrollmentOpen !== undefined) setSetting("security.enrollOpen", b.enrollmentOpen === true ? "1" : "0");
  return null;
}

// ---------- Google token check ----------
const cache = new Map<string, { email: string; until: number }>(); // hash of a token we already checked
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export type VerifyResult = { ok: true; email: string } | { ok: false; reason: string };

/**
 * Asks Google about an ID token. It must be live, issued to our client ID, for a verified email on the school's
 * domain (when one is configured), and that email must be the one the extension claims.
 */
export async function verifyGoogleToken(token: string, claimed: string, fetchImpl: typeof fetch = fetch): Promise<VerifyResult> {
  const clientId = verifyClientId();
  if (!clientId) return { ok: false, reason: "verification is not set up on the server" };
  if (!token) return { ok: false, reason: "no sign-in token" };
  const h = sha(token);
  const hit = cache.get(h);
  if (hit && hit.until > Date.now()) return hit.email === normEmail(claimed) ? { ok: true, email: hit.email } : { ok: false, reason: "email mismatch" };
  let info: any;
  try {
    const r = await fetchImpl("https://oauth2.googleapis.com/tokeninfo?id_token=" + encodeURIComponent(token), { signal: AbortSignal.timeout(5000) });
    if (!r.ok) return { ok: false, reason: "Google rejected the token" };
    info = await r.json();
  } catch {
    return { ok: false, reason: "could not reach Google to check the token" };
  }
  const email = normEmail(String(info?.email ?? ""));
  if (String(info?.aud ?? info?.azp ?? "") !== clientId && String(info?.azp ?? "") !== clientId) return { ok: false, reason: "token was issued to a different app" };
  if (String(info?.email_verified) !== "true" || !email) return { ok: false, reason: "the account's email is not verified" };
  const domain = getConfig("ALLOWED_DOMAIN").toLowerCase();
  if (domain && !email.endsWith("@" + domain)) return { ok: false, reason: "the account is outside the school's domain" };
  if (email !== normEmail(claimed)) return { ok: false, reason: "email mismatch" };
  cache.set(h, { email, until: Date.now() + 10 * 60_000 });
  if (cache.size > 2000) cache.clear();
  return { ok: true, email };
}

// ---------- device keys ----------
// Stored in the `device_tokens` table. Only a SHA-256 hash of each key is kept, so a copy of the database can't be
// used to impersonate a Chromebook. The extension stores its key locally and offers it instead of the shared key.
const DEVICE_PREFIX = "dk_";
export const looksLikeDeviceKey = (s: unknown) => typeof s === "string" && s.startsWith(DEVICE_PREFIX) && s.length > 20;

export type DeviceKeyCheck = { ok: true; id: number } | { ok: false; code: 4411 | 4412 };

/** 4412 = unknown key (the extension forgets it and asks to register again), 4411 = revoked by an admin. */
export function checkDeviceKey(key: string, deviceId: string, now = Date.now()): DeviceKeyCheck {
  const row = db.prepare("SELECT id, device_id, revoked_at FROM device_tokens WHERE token_hash = ?").get(sha(key)) as
    | { id: number; device_id: string; revoked_at: number | null } | undefined;
  if (!row || row.device_id !== deviceId) return { ok: false, code: 4412 };
  if (row.revoked_at) return { ok: false, code: 4411 };
  db.prepare("UPDATE device_tokens SET last_seen = ? WHERE id = ?").run(now, row.id);
  return { ok: true, id: row.id };
}

/** Registers a Chromebook and returns its new private key (shown once; only its hash is kept). */
export function enrollDevice(deviceId: string, hw: string, email: string, now = Date.now()): string {
  // A Chromebook that registers again (reinstalled extension) replaces its old, non-revoked key.
  db.prepare("DELETE FROM device_tokens WHERE device_id = ? AND revoked_at IS NULL").run(deviceId);
  const key = DEVICE_PREFIX + randomBytes(32).toString("base64url");
  db.prepare("INSERT INTO device_tokens (token_hash, device_id, hw, email, created_at, last_seen) VALUES (?, ?, ?, ?, ?, ?)")
    .run(sha(key), deviceId, hw, normEmail(email), now, now);
  return key;
}

export interface DeviceKeyRow { id: number; deviceId: string; hw: string; email: string; createdAt: number; lastSeen: number; revoked: boolean }
export const listDeviceKeys = (): DeviceKeyRow[] =>
  (db.prepare("SELECT * FROM device_tokens ORDER BY last_seen DESC LIMIT 1000").all() as any[]).map((r) => ({
    id: r.id, deviceId: r.device_id, hw: r.hw, email: r.email, createdAt: r.created_at, lastSeen: r.last_seen, revoked: !!r.revoked_at,
  }));
export const revokeDeviceKey = (id: number, now = Date.now()) =>
  Number(db.prepare("UPDATE device_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(now, id).changes) > 0;
/** Removes a registration completely, so that Chromebook can register again while enrollment is open. */
export const forgetDeviceKey = (id: number) => Number(db.prepare("DELETE FROM device_tokens WHERE id = ?").run(id).changes) > 0;
export const deviceIdOfKey = (id: number) => (db.prepare("SELECT device_id FROM device_tokens WHERE id = ?").get(id) as { device_id: string } | undefined)?.device_id;

// rulesets.ts: saved class modes, plus normSites(), the site-list cleaner used everywhere (class modes, the web
// filter in filtering.ts, unblock.ts). HTTP side: routes.ts /api/rule-sets. Running a mode lives in memory in
// index.ts (the `rules` map); nothing here is involved once a mode is started.
//
// Saved website rule sets ("Testing", "Research", ...): a name, a mode and a list of sites that a teacher can apply
// to a class with one click. A set belongs to a teacher (owner_email) or is shared with every teacher
// (owner_email NULL, made by an admin). Applying one just sends the usual "rules" message with its mode and sites.
// Teachers can also send each other a copy of a mode: by typing the other teacher's email (copyRuleSetTo), or with
// a link (modeLinkToken / ruleSetFromLinkToken) that adds a copy for whoever opens it. A copy is the recipient's own
// mode from then on: later edits on either side don't reach the other.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { db, normEmail } from "./db.js";
import { getSetting, setSetting } from "./config.js";

export type RuleMode = "allow" | "block" | "open"; // "open" = no website limits, only the options
export interface RuleOptions { oneTab: boolean; mute: boolean; noCopyPaste: boolean }
export interface RuleSet { id: number; name: string; mode: RuleMode; sites: string[]; options: RuleOptions; shared: boolean; owner: string | null }
/** Only `true` turns an option on; anything else from the browser counts as off. */
export const cleanOptions = (o: any): RuleOptions => ({ oneTab: o?.oneTab === true, mute: o?.mute === true, noCopyPaste: o?.noCopyPaste === true });

/**
 * Tidies a list of sites. Each entry is a whole site ("youtube.com", which also covers its subdomains) or one part of a
 * site ("docs.google.com/forms", which covers that address and everything under it).
 * "https://www.YouTube.com/watch?v=1, khanacademy.org/" -> ["youtube.com/watch", "khanacademy.org"]
 * Keeps at most 200 entries (enough for a class mode); filtering.ts calls it in batches for longer lists (normMany).
 * The extension's matching assumes entries in exactly this form, so change both sides together.
 */
export function normSites(raw: unknown): string[] {
  const parts = Array.isArray(raw) ? raw : String(raw ?? "").split(/[\s,;]+/);
  const out = new Set<string>();
  for (const p of parts) {
    let s = String(p).trim().toLowerCase();
    if (!s) continue;
    if (!/^[a-z][a-z0-9+.-]*:\/\//.test(s)) s = "https://" + s;
    try {
      const u = new URL(s);
      const host = u.hostname.replace(/^www\./, "");
      if (!/^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(host)) continue;
      const path = u.pathname.replace(/\*+$/, "").replace(/\/+$/, "");
      if (!path) out.add(host);
      else if (/^(\/[A-Za-z0-9._~%@:+-]+)+$/.test(path) && path.length <= 100) out.add(host + path);
      else out.add(host); // an odd path: fall back to the whole site rather than dropping the entry
    } catch {
      /* ignore junk */
    }
  }
  return [...out].slice(0, 200);
}

interface Row { id: number; name: string; mode: RuleMode; sites: string; options: string; owner_email: string | null }
const toSet = (r: Row): RuleSet => ({
  id: r.id, name: r.name, mode: r.mode, sites: JSON.parse(r.sites), options: cleanOptions(JSON.parse(r.options || "{}")),
  shared: r.owner_email === null, owner: r.owner_email,
});

/** Shared sets first, then the teacher's own. */
export function listRuleSets(email: string): RuleSet[] {
  const rows = db
    .prepare("SELECT * FROM rule_sets WHERE owner_email IS NULL OR owner_email = ? ORDER BY owner_email IS NOT NULL, name COLLATE NOCASE")
    .all(email) as unknown as Row[];
  return rows.map(toSet);
}

/** One set by id (any owner; callers check canChangeRuleSet before changing it). */
export function getRuleSet(id: number): RuleSet | null {
  const r = db.prepare("SELECT * FROM rule_sets WHERE id = ?").get(id) as unknown as Row | undefined;
  return r ? toSet(r) : null;
}

/** Creates a set (id null) or overwrites one. Returns its id. Input must already be cleaned (routes.ts ruleBody). */
export function saveRuleSet(
  id: number | null, owner: string | null, name: string, mode: RuleMode, sites: string[], options: RuleOptions,
): number {
  const now = Date.now();
  if (id === null) {
    return Number(
      db.prepare("INSERT INTO rule_sets (name, mode, sites, options, owner_email, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(name, mode, JSON.stringify(sites), JSON.stringify(options), owner, now).lastInsertRowid,
    );
  }
  // The owner is saved too: an admin can share a mode (owner null) or take a shared one back.
  db.prepare("UPDATE rule_sets SET name = ?, mode = ?, sites = ?, options = ?, owner_email = ?, updated_at = ? WHERE id = ?")
    .run(name, mode, JSON.stringify(sites), JSON.stringify(options), owner, now, id);
  return id;
}

export function deleteRuleSet(id: number) {
  db.prepare("DELETE FROM rule_sets WHERE id = ?").run(id);
}

/** Can this person change this set? Admins can change anything; teachers only their own. */
export const canChangeRuleSet = (s: RuleSet, user: { email: string; role: string }) =>
  user.role === "admin" || s.owner === user.email;

/** Can this person see (and so send on) this set? Shared sets and their own; admins any. */
export const canSeeRuleSet = (s: RuleSet, user: { email: string; role: string }) =>
  s.shared || user.role === "admin" || s.owner === user.email;

/**
 * The account a typed address belongs to: its account id, sign-in username or linked Google address. Only teacher and
 * admin accounts can hold modes (filter admins have no Modes page). Null when nobody matches.
 */
export function findModeRecipient(typed: unknown): { email: string; name: string | null } | null {
  const e = normEmail(String(typed ?? "")).slice(0, 200);
  if (!e) return null;
  const row = db
    .prepare("SELECT email, name FROM users WHERE (email = ? OR username = ? OR google_email = ?) AND role IN ('teacher', 'admin')")
    .get(e, e, e) as { email: string; name: string | null } | undefined;
  return row ?? null;
}

/** Teachers and admins a mode can be sent to (for the "send to" suggestions), by name, leaving out the sender. */
export function modeRecipients(except: string): { email: string; name: string | null }[] {
  return db
    .prepare(
      `SELECT COALESCE(google_email, email) AS email, name FROM users WHERE role IN ('teacher', 'admin') AND email != ?
       ORDER BY COALESCE(name, email) COLLATE NOCASE`,
    )
    .all(except) as unknown as { email: string; name: string | null }[];
}

/** A name not already used by one of this teacher's own modes: "Math test", then "Math test (2)", ... */
function freeName(owner: string, name: string): string {
  const taken = new Set(
    (db.prepare("SELECT name FROM rule_sets WHERE owner_email = ?").all(owner) as { name: string }[]).map((r) => r.name.toLowerCase()),
  );
  if (!taken.has(name.toLowerCase())) return name;
  for (let n = 2; ; n++) {
    const suffix = ` (${n})`;
    const candidate = name.slice(0, 60 - suffix.length) + suffix;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

/** Adds a copy of a set to another teacher's own modes. Returns the new set. */
export function copyRuleSetTo(s: RuleSet, owner: string): RuleSet {
  const id = saveRuleSet(null, owner, freeName(owner, s.name), s.mode, s.sites, s.options);
  return getRuleSet(id)!;
}

// ---- share links ----
// A link carries the mode's id and a signature made with a random server key, so ids can't be guessed or changed.
// Opening it shows the mode as it is now (if the owner edited it since, the newer version). Deleting the mode ends
// the link.
function linkKey(): Buffer {
  let k = getSetting("modeLinkKey");
  if (!k) {
    k = randomBytes(32).toString("hex");
    setSetting("modeLinkKey", k);
  }
  return Buffer.from(k, "hex");
}
const sign = (id: number) => createHmac("sha256", linkKey()).update(`mode-link:${id}`).digest("base64url").slice(0, 22);

/** The token that goes in a share link, e.g. "12-Xb3...". */
export const modeLinkToken = (id: number) => `${id}-${sign(id)}`;

/** The set a link token points at, or null if the token is wrong or the mode was deleted. */
export function ruleSetFromLinkToken(token: unknown): RuleSet | null {
  const m = /^(\d{1,12})-([A-Za-z0-9_-]{22})$/.exec(String(token ?? ""));
  if (!m) return null;
  const id = Number(m[1]);
  const want = Buffer.from(sign(id));
  const got = Buffer.from(m[2]);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  return getRuleSet(id);
}

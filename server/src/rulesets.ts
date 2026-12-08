// rulesets.ts: saved class modes, plus normSites(), the site-list cleaner used everywhere (class modes, the web
// filter in filtering.ts, unblock.ts). HTTP side: routes.ts /api/rule-sets. Running a mode lives in memory in
// index.ts (the `rules` map); nothing here is involved once a mode is started.
//
// Saved website rule sets ("Testing", "Research", ...): a name, a mode and a list of sites that a teacher can apply
// to a class with one click. A set belongs to a teacher (owner_email) or is shared with every teacher
// (owner_email NULL, made by an admin). Applying one just sends the usual "rules" message with its mode and sites.
import { db } from "./db.js";

export type RuleMode = "allow" | "block" | "open"; // "open" = no website limits, only the options
export interface RuleOptions { oneTab: boolean; mute: boolean }
export interface RuleSet { id: number; name: string; mode: RuleMode; sites: string[]; options: RuleOptions; shared: boolean; owner: string | null }
/** Only `true` turns an option on; anything else from the browser counts as off. */
export const cleanOptions = (o: any): RuleOptions => ({ oneTab: o?.oneTab === true, mute: o?.mute === true });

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

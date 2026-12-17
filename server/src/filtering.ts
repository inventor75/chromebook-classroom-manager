// filtering.ts: the school web filter's rules engine (no HTTP here; the Filters page API is filter-routes.ts).
// User-facing description of everything below: deploy/FILTER.md.
//
// School web filter. Always on for every student (when an admin has switched filtering on), whether or not a class is
// running, and separate from a teacher's class modes (rulesets.ts), which sit on top of it.
//
// Who gets which rules: each student ends up with ONE effective policy, built in layers from broad to specific:
//   1. the school default,
//   2. org unit policies, from the top of the OU tree down ("/Students", then "/Students/Grade 7"); the OU comes from
//      Google directory sync, and a policy label set in the extension's Google Admin policy counts too,
//   3. "looser" groups the student is in (e.g. a class that needs extra sites),
//   4. a looser per-student exception,
// and then the stricter layers: "stricter" groups (e.g. past misuse) and a stricter per-student exception. Within
// the first four the more specific layer wins (an OU can allow what the school default blocks). Anything a stricter
// layer blocks stays blocked whatever any other layer allows, so a restricted student who is also in a looser
// group stays restricted.
//
// Teachers are in charge of their class: while a class mode with an allowed-sites list is running, the sites on the
// teacher's list open even when this filter blocks them (health sites a filter catches by mistake, for example).
// The one exception is the school's "Always blocked" list, which nothing opens, not even a teacher.
//
// The server turns the layers into one compiled policy (compileFor) and sends it to the student's extension, which
// installs it as persistent Chrome network rules (buildFilterRules in extension/filter.js, which background.js
// loads). Online block lists (online-lists.ts) are too big to send, so the policy only names them; the extension asks
// the server about each new site (checkHost). The same matching logic runs here for "Test a site" on the Filters
// page (decide), so what the page says is what the Chromebook does.
//
// MAP OF THIS FILE
//   Types                        FilterLayer (one layer's settings), CompiledFilter (what a Chromebook gets)
//   on/off, Always blocked       filteringEnabled, alwaysBlocked/saveAlwaysBlocked   (settings filter.enabled/.always)
//   Change log                   logFilterChange/listFilterLog                        (table filter_log, kept 1 year)
//   Policies                     school default / OU / label                          (table filter_policies)
//   Groups + members             looser/stricter groups                               (filter_groups, filter_group_members)
//   Student exceptions           one per student, with a reason and optional end date (filter_students)
//   School's own lists           pasted site lists, used as categories "list:<id>"     (filter_lists)
//   Matching                     entryCovers, decide                 <- keep in step with extension/filter.js
//   Building a policy            layersFor -> explainLayers -> compileFor (+ `v` version hash)
//   Online lists                 onlineVerdict, checkHost            (asks online-lists.ts)
//   Test a site                  testSite / testExplained
//   Records                      filter events (blocked tries, bypass attempts), visits, searches, pruning
//   Teachers                     restrictedAmong (the "Stricter filter" mark), checkForTeacher ("Check a site")
//
// DEBUGGING
//   - "Why is X blocked for this student?": Filters -> Students -> Test a site calls testSite(), which reports the
//     rule and the layer it came from. explain(email) returns the full policy and the source of every entry.
//   - A Chromebook is "not on the current rules": compare its filterV with compileFor(email).v (Filters -> Overview).
//     `v` is a hash of the whole compiled policy, so ANY change (even report settings) gives a new version.
//   - If decide() and the Chromebook disagree, the two matching implementations have drifted apart: decide() here
//     and buildFilterRules()/filterBlocks() in extension/filter.js must apply the same steps in the same order.
//   - Policies change every minute on their own when an exception or group membership reaches its end date
//     (index.ts re-runs recomputeFilters every 60 s).
import { createHash } from "node:crypto";
import { db, normEmail } from "./db.js";
import { getSetting, setSetting } from "./config.js";
import { normSites } from "./rulesets.js";
import { FILTER_CATEGORIES } from "./filter-categories.js";
import { enabledOnline, listsContaining, onlineEnabled, onlineGens, onlineName } from "./online-lists.js";
import { cleanKeepDays, keepText } from "./keep.js";

export type FilterMode = "block" | "allowOnly";
export type YoutubeMode = "off" | "moderate" | "strict";
/** What to do about other extensions on a student's Chromebook (VPNs and proxies are the usual bypass). */
export type ExtensionsMode = "off" | "report" | "vpn" | "all";
export type Kind = "looser" | "stricter";

/**
 * One layer's settings. Everything is optional: a layer only says what it changes. `mode`, `allow`, `block` and
 * `categories` are the website rules; the rest are browsing settings.
 */
export interface FilterLayer {
  /** block = everything except what is blocked; allowOnly = only the allowed sites (and a few essentials). */
  mode?: FilterMode;
  allow?: string[];
  block?: string[];
  /**
   * Category keys to block: a built-in key (see filter-categories.ts), "list:<id>" for one of the school's lists or
   * "online:<id>" for an online block list.
   */
  categories?: string[];
  /** Category keys a more specific layer lifts again (an OU that needs games, for example). */
  unblockCategories?: string[];
  safeSearch?: boolean;
  youtube?: YoutubeMode;
  blockIpUrls?: boolean;
  blockDataUrls?: boolean;
  closeIncognito?: boolean;
  extensions?: ExtensionsMode;
}

/** What the extension receives. Lists are already expanded (categories turned into sites). */
export interface CompiledFilter {
  v: string; // short hash, so the server knows whether a Chromebook runs the current rules
  mode: FilterMode;
  allow: string[];
  block: string[]; // blocked unless allowed
  hard: string[]; // blocked even if allowed (stricter layers); a teacher's class mode can still open them
  always: string[]; // the school's "Always blocked" list: nothing opens these, not even a teacher
  safeSearch: boolean;
  youtube: YoutubeMode;
  blockIpUrls: boolean;
  blockDataUrls: boolean;
  closeIncognito: boolean;
  extensions: ExtensionsMode;
  report: ReportSettings; // what the extension reports for the Filters page's records
  /** Online block lists by id, at each strength; the extension asks the server about new sites when any are set. */
  online: OnlineIds;
}
export interface OnlineIds { block: number[]; hard: number[]; always: number[]; gen: string }

/** Where each part of a student's effective policy came from, for the Students view and "Test a site". */
export interface Explained {
  email: string;
  ou: string | null;
  label: string | null;
  layers: { kind: string; name: string; id?: number; reason?: string; until?: number | null }[];
  policy: CompiledFilter;
  sources: { mode: string; allow: Record<string, string>; block: Record<string, string>; hard: Record<string, string>; always: Record<string, string>; settings: Record<string, string>; online: Record<string, string> };
  categories: { key: string; name: string; hard: boolean; from: string }[];
}

// Allowed values, used by cleanLayer to drop anything else that arrives from the browser or an old database row.
const MODES: FilterMode[] = ["block", "allowOnly"];
const YT: YoutubeMode[] = ["off", "moderate", "strict"];
const EXT: ExtensionsMode[] = ["off", "report", "vpn", "all"];
const SETTINGS = ["safeSearch", "youtube", "blockIpUrls", "blockDataUrls", "closeIncognito", "extensions"] as const;
const MAX_SITES = 2000;

/** A problem the filter admin can fix (bad input, missing item). filter-routes.ts turns it into an HTTP error. */
export class FilterError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

/** Settings are stored as JSON text; a damaged value reads as {} instead of crashing the filter. */
const parse = (s: string | null | undefined): any => {
  try {
    return JSON.parse(s || "{}");
  } catch {
    return {};
  }
};
const cut = (s: unknown, max: number) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, max);

/** "online:7" -> 7; any other key -> null. */
const onlineId = (key: string) => {
  const m = /^online:(\d+)$/.exec(key);
  return m ? Number(m[1]) : null;
};

/** Category keys that exist right now: built-in ones, the school's own lists and the online lists switched on. */
function knownCategory(key: string) {
  if (FILTER_CATEGORIES.some((c) => c.key === key)) return true;
  const o = onlineId(key);
  if (o !== null) return onlineEnabled(o);
  const m = /^list:(\d+)$/.exec(key);
  return !!m && !!db.prepare("SELECT 1 FROM filter_lists WHERE id = ?").get(Number(m[1]));
}

/** Tidies a layer from the browser or the database: unknown fields dropped, sites cleaned, values checked. */
export function cleanLayer(raw: any): FilterLayer {
  const o: FilterLayer = {};
  if (!raw || typeof raw !== "object") return o;
  if (MODES.includes(raw.mode)) o.mode = raw.mode;
  for (const k of ["allow", "block"] as const) if (raw[k] !== undefined) o[k] = normSites(raw[k]).slice(0, MAX_SITES);
  for (const k of ["categories", "unblockCategories"] as const)
    if (Array.isArray(raw[k])) o[k] = [...new Set(raw[k].map(String).filter(knownCategory))].slice(0, 50);
  for (const k of ["safeSearch", "blockIpUrls", "blockDataUrls", "closeIncognito"] as const) if (typeof raw[k] === "boolean") o[k] = raw[k];
  if (YT.includes(raw.youtube)) o.youtube = raw.youtube;
  if (EXT.includes(raw.extensions)) o.extensions = raw.extensions;
  return o;
}

// normSites keeps 200 entries (enough for a class mode); a school's filter lists can be longer.
function normMany(raw: unknown): string[] {
  const parts = Array.isArray(raw) ? raw.map(String) : String(raw ?? "").split(/[\s,;]+/);
  const out = new Set<string>();
  for (let i = 0; i < parts.length && out.size < 20_000; i += 150) for (const s of normSites(parts.slice(i, i + 150))) out.add(s);
  return [...out];
}

// ---------- on / off ----------
export const filteringEnabled = () => getSetting("filter.enabled") === "true";
export function setFilteringEnabled(on: boolean, actor: string) {
  setSetting("filter.enabled", on ? "true" : "false");
  logFilterChange(actor, on ? "filter-on" : "filter-off");
}

// ---------- the "Always blocked" list ----------
// School-wide sites and categories that stay blocked whatever any policy, group, exception or teacher says.
export interface AlwaysBlocked { sites: string[]; categories: string[] }
export function alwaysBlocked(): AlwaysBlocked {
  const raw = parse(getSetting("filter.always"));
  return {
    sites: Array.isArray(raw.sites) ? raw.sites.map(String) : [],
    categories: Array.isArray(raw.categories) ? raw.categories.map(String).filter(knownCategory) : [],
  };
}
export function saveAlwaysBlocked(b: any, actor: string): AlwaysBlocked {
  const out = {
    sites: normMany(b?.sites).slice(0, MAX_SITES),
    categories: Array.isArray(b?.categories) ? [...new Set(b.categories.map(String).filter(knownCategory))].slice(0, 50) as string[] : [],
  };
  setSetting("filter.always", JSON.stringify(out));
  logFilterChange(actor, "always-save", "Always blocked", `${out.sites.length} site(s); categories: ${out.categories.map(categoryName).join(", ") || "none"}`);
  return out;
}

// ---------- change log ----------
// Every change made on the Filters page, shown under Records -> Change log. Separate from the general activity log.
export function logFilterChange(actor: string, action: string, target = "", detail = "") {
  try {
    db.prepare("INSERT INTO filter_log (at, actor, action, target, detail) VALUES (?, ?, ?, ?, ?)").run(
      Date.now(), cut(actor, 200), cut(action, 40), cut(target, 200), cut(detail, 400));
  } catch {
    /* a logging problem must not stop the change */
  }
}
export function listFilterLog(before?: number, limit = 100) {
  return db.prepare("SELECT id, at, actor, action, target, detail FROM filter_log WHERE (? IS NULL OR id < ?) ORDER BY id DESC LIMIT ?")
    .all(before ?? null, before ?? null, Math.min(limit, 500));
}

// ---------- policies (school default, OU, label) ----------
// One row per place: scope "default" (target ""), "ou" (target = OU path) or "label" (target = the `group` label
// from the extension's Google Admin policy, see students.ts). The (scope, target) pair is unique.
export interface PolicyRow { id: number; scope: "default" | "ou" | "label"; target: string; settings: FilterLayer; updatedAt: number; updatedBy: string }
const toPolicy = (r: any): PolicyRow => ({ id: r.id, scope: r.scope, target: r.target, settings: cleanLayer(parse(r.settings)), updatedAt: r.updated_at, updatedBy: r.updated_by });

export function listPolicies(): PolicyRow[] {
  return (db.prepare("SELECT * FROM filter_policies ORDER BY scope = 'default' DESC, scope, target COLLATE NOCASE").all() as any[]).map(toPolicy);
}

/** OU paths look like "/Students/Grade 7": one leading slash, no trailing slash, "/" is the top. */
export function cleanOuPath(p: unknown): string {
  const s = "/" + String(p ?? "").split("/").map((x) => x.trim()).filter(Boolean).join("/");
  return s.slice(0, 300);
}

/** Creates or replaces the policy for one place (insert-or-update on scope+target). Returns its id. */
export function savePolicy(scope: unknown, target: unknown, settings: unknown, actor: string): number {
  if (scope !== "default" && scope !== "ou" && scope !== "label") throw new FilterError("Choose the school default, an org unit or a policy label.");
  const t = scope === "default" ? "" : scope === "ou" ? cleanOuPath(target) : cut(target, 100);
  if (scope !== "default" && !t) throw new FilterError("Choose which org unit or label this policy is for.");
  const layer = cleanLayer(settings);
  if (scope === "default") {
    // The school default is complete: every setting has a value, so nothing is left undefined.
    layer.mode ??= "block";
  }
  db.prepare(
    `INSERT INTO filter_policies (scope, target, settings, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(scope, target) DO UPDATE SET settings = excluded.settings, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
  ).run(scope, t, JSON.stringify(layer), Date.now(), actor);
  const id = (db.prepare("SELECT id FROM filter_policies WHERE scope = ? AND target = ?").get(scope, t) as { id: number }).id;
  logFilterChange(actor, "policy-save", scope === "default" ? "School default" : t, summarize(layer));
  return id;
}

export function deletePolicy(id: number, actor: string) {
  const r = db.prepare("SELECT scope, target FROM filter_policies WHERE id = ?").get(id) as { scope: string; target: string } | undefined;
  if (!r) throw new FilterError("No such policy.", 404);
  if (r.scope === "default") throw new FilterError("The school default can't be removed.");
  db.prepare("DELETE FROM filter_policies WHERE id = ?").run(id);
  logFilterChange(actor, "policy-delete", r.target);
}

// ---------- groups ----------
// A group is a named layer that applies to its members. Membership can have an end date (expires_at); expired
// members are simply ignored by every query (they are not deleted).
export interface GroupRow { id: number; name: string; kind: Kind; reason: string; settings: FilterLayer; members: number; updatedAt: number; updatedBy: string }
const toGroup = (r: any): GroupRow => ({
  id: r.id, name: r.name, kind: r.kind, reason: r.reason, settings: cleanLayer(parse(r.settings)), members: r.members ?? 0,
  updatedAt: r.updated_at, updatedBy: r.updated_by,
});

export function listGroups(now = Date.now()): GroupRow[] {
  return (db.prepare(
    `SELECT g.*, (SELECT COUNT(*) FROM filter_group_members m WHERE m.group_id = g.id AND (m.expires_at IS NULL OR m.expires_at > ?)) AS members
     FROM filter_groups g ORDER BY g.kind, g.name COLLATE NOCASE`,
  ).all(now) as any[]).map(toGroup);
}

export function saveGroup(id: number | null, b: any, actor: string): number {
  const name = cut(b?.name, 80);
  if (!name) throw new FilterError("Give the group a name.");
  const kind: Kind = b?.kind === "stricter" ? "stricter" : b?.kind === "looser" ? "looser" : (() => { throw new FilterError("Choose Looser or Stricter."); })();
  const reason = cut(b?.reason, 300);
  const layer = cleanLayer(b?.settings);
  const now = Date.now();
  if (id === null) {
    id = Number(db.prepare("INSERT INTO filter_groups (name, kind, reason, settings, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?)")
      .run(name, kind, reason, JSON.stringify(layer), now, actor).lastInsertRowid);
  } else {
    if (!db.prepare("UPDATE filter_groups SET name = ?, kind = ?, reason = ?, settings = ?, updated_at = ?, updated_by = ? WHERE id = ?")
      .run(name, kind, reason, JSON.stringify(layer), now, actor, id).changes) throw new FilterError("No such group.", 404);
  }
  logFilterChange(actor, "group-save", name, `${kind}; ${summarize(layer)}`);
  return id;
}

export function deleteGroup(id: number, actor: string) {
  const g = db.prepare("SELECT name FROM filter_groups WHERE id = ?").get(id) as { name: string } | undefined;
  if (!g) throw new FilterError("No such group.", 404);
  db.prepare("DELETE FROM filter_group_members WHERE group_id = ?").run(id);
  db.prepare("DELETE FROM filter_groups WHERE id = ?").run(id);
  logFilterChange(actor, "group-delete", g.name);
}

export function groupMembers(id: number, now = Date.now()) {
  return db.prepare(
    `SELECT m.email, m.added_at AS addedAt, m.added_by AS addedBy, m.expires_at AS expiresAt, d.name, d.ou_path AS ou
     FROM filter_group_members m LEFT JOIN directory_students d ON d.email = m.email
     WHERE m.group_id = ? AND (m.expires_at IS NULL OR m.expires_at > ?) ORDER BY m.email`,
  ).all(id, now);
}

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
export function cleanEmails(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : String(raw ?? "").split(/[\s,;]+/);
  return [...new Set(list.map((e) => normEmail(String(e))).filter((e) => EMAIL.test(e) && e.length <= 200))].slice(0, 5000);
}
const cleanUntil = (v: unknown): number | null => {
  const n = Number(v);
  return Number.isFinite(n) && n > Date.now() ? Math.round(n) : null;
};

/** Adds students to a group: listed emails, and/or everyone in an OU (with its sub-OUs) or with a policy label. */
export function addMembers(id: number, b: any, actor: string): number {
  const g = db.prepare("SELECT name FROM filter_groups WHERE id = ?").get(id) as { name: string } | undefined;
  if (!g) throw new FilterError("No such group.", 404);
  const emails = new Set(cleanEmails(b?.emails));
  if (b?.ou) {
    const ou = cleanOuPath(b.ou);
    for (const r of db.prepare("SELECT email FROM directory_students WHERE active = 1 AND (ou_path = ? OR ou_path LIKE ? ESCAPE '\\')")
      .all(ou, ou.replace(/[%_\\]/g, "\\$&") + "/%") as { email: string }[]) emails.add(r.email);
  }
  if (b?.label) for (const r of db.prepare("SELECT email FROM seen_students WHERE grp = ?").all(cut(b.label, 100)) as { email: string }[]) emails.add(r.email);
  if (!emails.size) throw new FilterError("No students to add. Paste emails, or pick an org unit or label that has students.");
  const until = cleanUntil(b?.expiresAt);
  const up = db.prepare(
    `INSERT INTO filter_group_members (group_id, email, added_at, added_by, expires_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(group_id, email) DO UPDATE SET expires_at = excluded.expires_at, added_by = excluded.added_by, added_at = excluded.added_at`,
  );
  const now = Date.now();
  db.exec("BEGIN");
  try {
    for (const e of emails) up.run(id, e, now, actor, until);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  logFilterChange(actor, "group-add", g.name, `${emails.size} student(s)${b?.ou ? ` from ${b.ou}` : ""}${until ? `, until ${new Date(until).toISOString().slice(0, 10)}` : ""}`);
  return emails.size;
}

export function removeMember(id: number, email: string, actor: string) {
  const g = db.prepare("SELECT name FROM filter_groups WHERE id = ?").get(id) as { name: string } | undefined;
  if (!g) throw new FilterError("No such group.", 404);
  db.prepare("DELETE FROM filter_group_members WHERE group_id = ? AND email = ?").run(id, normEmail(email));
  logFilterChange(actor, "group-remove", g.name, normEmail(email));
}

// ---------- per-student exceptions ----------
// At most one per student (the email is the key), Looser or Stricter, with a required reason. Also written by
// unblock.ts when an admin answers "Allow for this student only" (it adds the site to a looser exception).
export interface StudentException { email: string; kind: Kind; reason: string; settings: FilterLayer; expiresAt: number | null; updatedAt: number; updatedBy: string }
const toException = (r: any): StudentException => ({
  email: r.email, kind: r.kind, reason: r.reason, settings: cleanLayer(parse(r.settings)), expiresAt: r.expires_at, updatedAt: r.updated_at, updatedBy: r.updated_by,
});
export function listExceptions(now = Date.now()): StudentException[] {
  return (db.prepare("SELECT * FROM filter_students WHERE expires_at IS NULL OR expires_at > ? ORDER BY email").all(now) as any[]).map(toException);
}
export function saveException(emailRaw: unknown, b: any, actor: string) {
  const [email] = cleanEmails([emailRaw]);
  if (!email) throw new FilterError("That isn't a student email address.");
  const kind: Kind = b?.kind === "stricter" ? "stricter" : "looser";
  const reason = cut(b?.reason, 300);
  if (!reason) throw new FilterError("Write down why this student gets an exception, so others know later.");
  const layer = cleanLayer(b?.settings);
  db.prepare(
    `INSERT INTO filter_students (email, kind, reason, settings, expires_at, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(email) DO UPDATE SET kind = excluded.kind, reason = excluded.reason, settings = excluded.settings,
       expires_at = excluded.expires_at, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
  ).run(email, kind, reason, JSON.stringify(layer), cleanUntil(b?.expiresAt), Date.now(), actor);
  logFilterChange(actor, "student-save", email, `${kind}: ${reason}; ${summarize(layer)}`);
}
export function deleteException(email: string, actor: string) {
  db.prepare("DELETE FROM filter_students WHERE email = ?").run(normEmail(email));
  logFilterChange(actor, "student-delete", normEmail(email));
}

// ---------- the school's own lists ----------
// Pasted site lists (up to 20,000 sites, stored as a JSON array). They show up as categories "list:<id>" that any
// layer can block. Not the same as online lists (online-lists.ts), which are downloaded and never sent whole.
export function listLists() {
  return (db.prepare("SELECT id, name, description, sites, updated_at FROM filter_lists ORDER BY name COLLATE NOCASE").all() as any[]).map((r) => ({
    id: r.id, key: `list:${r.id}`, name: r.name, description: r.description, count: parse(r.sites).length ?? 0, updatedAt: r.updated_at,
  }));
}
export function getListSites(id: number): string[] | null {
  const r = db.prepare("SELECT sites FROM filter_lists WHERE id = ?").get(id) as { sites: string } | undefined;
  return r ? (Array.isArray(parse(r.sites)) ? parse(r.sites) : []) : null;
}
export function saveList(id: number | null, b: any, actor: string): number {
  const name = cut(b?.name, 80);
  if (!name) throw new FilterError("Give the list a name.");
  const sites = normMany(b?.sites);
  const description = cut(b?.description, 300);
  if (id === null) id = Number(db.prepare("INSERT INTO filter_lists (name, description, sites, updated_at) VALUES (?, ?, ?, ?)")
    .run(name, description, JSON.stringify(sites), Date.now()).lastInsertRowid);
  else if (!db.prepare("UPDATE filter_lists SET name = ?, description = ?, sites = ?, updated_at = ? WHERE id = ?")
    .run(name, description, JSON.stringify(sites), Date.now(), id).changes) throw new FilterError("No such list.", 404);
  logFilterChange(actor, "list-save", name, `${sites.length} site(s)`);
  return id;
}
export function deleteList(id: number, actor: string) {
  const r = db.prepare("SELECT name FROM filter_lists WHERE id = ?").get(id) as { name: string } | undefined;
  if (!r) throw new FilterError("No such list.", 404);
  db.prepare("DELETE FROM filter_lists WHERE id = ?").run(id);
  logFilterChange(actor, "list-delete", r.name);
}

/** Every category the page can offer: built-in ones first, then the school's lists, then the online lists in use. */
export function listCategories() {
  return [
    ...FILTER_CATEGORIES.map((c) => ({ key: c.key, name: c.name, description: c.description, count: c.sites.length, builtIn: true })),
    ...listLists().map((l) => ({ key: l.key, name: l.name, description: l.description, count: l.count, builtIn: false, id: l.id })),
    ...enabledOnline().map((l) => ({ key: `online:${l.id}`, name: l.name, description: l.description, count: l.count, builtIn: false, online: true, id: l.id })),
  ];
}
/** The sites of a category. Online lists have none here: they are too big, and are looked up one site at a time. */
function categorySites(key: string): string[] {
  const b = FILTER_CATEGORIES.find((c) => c.key === key);
  if (b) return b.sites;
  const m = /^list:(\d+)$/.exec(key);
  return m ? getListSites(Number(m[1])) ?? [] : [];
}
function categoryName(key: string): string {
  const b = FILTER_CATEGORIES.find((c) => c.key === key);
  if (b) return b.name;
  const o = onlineId(key);
  if (o !== null) return onlineName(o);
  const m = /^list:(\d+)$/.exec(key);
  const r = m ? (db.prepare("SELECT name FROM filter_lists WHERE id = ?").get(Number(m[1])) as { name: string } | undefined) : undefined;
  return r?.name ?? key;
}

// ---------- matching (the same logic as the extension) ----------
// A site entry is a host ("youtube.com", which also covers every subdomain) optionally followed by a path
// ("docs.google.com/forms", which covers that path and everything below it). normSites (rulesets.ts) produces them.
const hostMatches = (host: string, domain: string) => host === domain || host.endsWith("." + domain);
/** Does this site entry ("youtube.com" or "docs.google.com/forms") cover the address? */
export function entryCovers(entry: string, u: URL): boolean {
  const [h, ...rest] = entry.split("/");
  if (!hostMatches(u.hostname.replace(/\.$/, ""), h)) return false;
  if (!rest.length) return true;
  const path = "/" + rest.join("/");
  return u.pathname === path || u.pathname.startsWith(path + "/");
}
/** Is entry `inner` inside what `outer` covers? ("m.youtube.com/x" is inside "youtube.com".) */
function entryInside(inner: string, outer: string): boolean {
  try {
    return entryCovers(outer, new URL("https://" + inner));
  } catch {
    return false;
  }
}

// The few sites that must always open, or signing in and the extension itself stop working.
export const ESSENTIAL = ["accounts.google.com"];
const IP_HOST = /^(\d{1,3}\.){3}\d{1,3}$|^\[[0-9a-f:.]+\]$/i;

export interface Decision { allowed: boolean; why: string; entry?: string }

const isPath = (e: string) => e.includes("/");
const under = (inner: string, outer: string) => inner.endsWith("." + outer); // a strict subdomain

/**
 * Would this policy let a student open the address? `serverHost` is always allowed (the extension adds it too).
 * The steps are the same, in the same order, as the extension's network rules (buildFilterRules in
 * extension/filter.js): the most specific entry wins, and a stricter layer's block beats everything.
 *
 * Order of the checks (first match decides):
 *   data: pages -> non-web schemes -> this server -> ESSENTIAL sites -> Always blocked -> stricter (hard) blocks ->
 *   IP-address sites -> blocked paths -> allowed paths -> blocked subdomain inside an allowed site -> allowed sites ->
 *   "only allowed sites" mode -> blocked sites -> allowed.
 * The `why` strings are shown to people AND matched by prefix further down (onlineVerdict, testExplained), so change
 * them together.
 */
export function decide(p: CompiledFilter, rawUrl: string, serverHost = ""): Decision {
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(rawUrl) && !/^[^:/]+:\d/.test(rawUrl) ? rawUrl : "https://" + rawUrl);
  } catch {
    return { allowed: false, why: "That isn't a web address." };
  }
  if (u.protocol === "data:") return p.blockDataUrls ? { allowed: false, why: "Pages typed in as data: addresses are blocked." } : { allowed: true, why: "Not a website." };
  if (u.protocol !== "http:" && u.protocol !== "https:") return { allowed: true, why: "Not a website; the filter only looks at web pages." };
  const host = u.hostname.toLowerCase();
  if (serverHost && host === serverHost) return { allowed: true, why: "This is the classroom server." };
  if (ESSENTIAL.some((e) => hostMatches(host, e))) return { allowed: true, why: "Always allowed (needed to sign in)." };
  const covers = (e: string) => entryCovers(e, u);
  const always = (p.always ?? []).find(covers);
  if (always) return { allowed: false, why: "On the school's Always blocked list. Nothing can open it, not even a class mode.", entry: always };
  const hard = p.hard.find(covers);
  if (hard) return { allowed: false, why: "Blocked by a stricter rule, which no other filter rule can override.", entry: hard };
  if (p.blockIpUrls && IP_HOST.test(host)) return { allowed: false, why: "Sites opened by number (IP address) are blocked." };
  const pathBlock = p.block.filter(isPath).find(covers);
  if (pathBlock) return { allowed: false, why: "This part of the site is on the blocked list.", entry: pathBlock };
  const pathAllow = p.allow.filter(isPath).find(covers);
  if (pathAllow) return { allowed: true, why: "This part of the site is on the allowed list.", entry: pathAllow };
  const allowWhole = p.allow.filter((e) => !isPath(e));
  // A blocked site inside an allowed one ("mail.google.com" blocked, "google.com" allowed) stays blocked, unless an
  // allowed site inside it again covers the address.
  const nested = p.block.filter((b) => !isPath(b) && allowWhole.some((a) => under(b, a))).find((b) => covers(b) && !allowWhole.some((a) => under(a, b) && covers(a)));
  if (nested) return { allowed: false, why: "On the blocked list.", entry: nested };
  const allow = allowWhole.find(covers);
  if (allow) return { allowed: true, why: "On the allowed list.", entry: allow };
  if (p.mode === "allowOnly") return { allowed: false, why: "Only allowed sites can be opened, and this one isn't on the list." };
  const block = p.block.find(covers);
  if (block) return { allowed: false, why: "On the blocked list.", entry: block };
  return { allowed: true, why: "Not blocked." };
}

// ---------- building a student's policy ----------
// layersFor() collects the layers that apply to one student, in order (default, OUs top-down, label, then looser
// groups + exception, then stricter groups + exception). explainLayers() folds them into one CompiledFilter and
// remembers where each entry came from. compileFor() is what index.ts sends to the Chromebook.
interface Layer { kind: "default" | "ou" | "label" | "group" | "student" | "temp"; name: string; strict: boolean; s: FilterLayer; id?: number; reason?: string; until?: number | null }

/** The student's OU (directory sync) and policy label (extension policy). */
export function whereIs(email: string): { ou: string | null; label: string | null } {
  const d = db.prepare("SELECT ou_path FROM directory_students WHERE email = ? AND active = 1").get(email) as { ou_path: string } | undefined;
  const s = db.prepare("SELECT grp FROM seen_students WHERE email = ?").get(email) as { grp: string } | undefined;
  return { ou: d?.ou_path ?? null, label: s?.grp || null };
}

/** Every layer that applies to this student right now, from broadest to most specific, stricter ones last. */
function layersFor(email: string, now: number): Layer[] {
  const { ou, label } = whereIs(email);
  const policies = listPolicies();
  const out: Layer[] = [];
  const def = policies.find((p) => p.scope === "default");
  out.push({ kind: "default", name: "School default", strict: false, s: def?.settings ?? { mode: "block" } });
  if (ou) {
    const chain = policies
      .filter((p) => p.scope === "ou" && (p.target === "/" || ou === p.target || ou.startsWith(p.target + "/")))
      .sort((a, b) => a.target.length - b.target.length);
    for (const p of chain) out.push({ kind: "ou", name: p.target, strict: false, s: p.settings, id: p.id });
  }
  if (label) {
    const p = policies.find((x) => x.scope === "label" && x.target === label);
    if (p) out.push({ kind: "label", name: label, strict: false, s: p.settings, id: p.id });
  }
  const groups = (db.prepare(
    `SELECT g.id, g.name, g.kind, g.reason, g.settings, m.expires_at FROM filter_group_members m JOIN filter_groups g ON g.id = m.group_id
     WHERE m.email = ? AND (m.expires_at IS NULL OR m.expires_at > ?) ORDER BY g.name COLLATE NOCASE`,
  ).all(email, now) as any[]);
  const ex = db.prepare("SELECT * FROM filter_students WHERE email = ? AND (expires_at IS NULL OR expires_at > ?)").get(email, now) as any;
  for (const strict of [false, true]) {
    for (const g of groups) if ((g.kind === "stricter") === strict)
      out.push({ kind: "group", name: g.name, strict, s: cleanLayer(parse(g.settings)), id: g.id, reason: g.reason, until: g.expires_at });
    if (ex && (ex.kind === "stricter") === strict)
      out.push({ kind: "student", name: "This student", strict, s: cleanLayer(parse(ex.settings)), reason: ex.reason, until: ex.expires_at });
    // Sites an admin opened for this student for a limited time (unblock requests, unblock.ts adminDecide). Looser,
    // and last among the looser layers, so it beats the school, OU and group blocks; stricter layers still win.
    if (!strict) {
      const temp = db.prepare(
        "SELECT entry, expires_at FROM unblock_requests WHERE email = ? AND status = 'approved' AND decision = 'student' AND expires_at > ? ORDER BY expires_at",
      ).all(email, now) as { entry: string; expires_at: number }[];
      if (temp.length) out.push({ kind: "temp", name: "Time-limited unblock", strict: false, s: { allow: [...new Set(temp.map((t) => t.entry))] },
        reason: "Unblock request", until: Math.max(...temp.map((t) => t.expires_at)) });
    }
  }
  return out;
}

/** How a layer is named in "where this rule came from" (these names are also shown to filter admins). */
const label = (l: Layer) => (l.kind === "default" ? "School default" : l.kind === "ou" ? `Org unit ${l.name}` : l.kind === "label" ? `Label ${l.name}` :
  l.kind === "group" ? `${l.strict ? "Stricter" : "Looser"} group ${l.name}` : l.kind === "temp" ? "Time-limited unblock for this student" : `${l.strict ? "Stricter" : "Looser"} exception for this student`);

// How strict each setting value is, so a stricter layer can only move a setting up this scale, never down.
const YT_RANK: Record<YoutubeMode, number> = { off: 0, moderate: 1, strict: 2 };
const EXT_RANK: Record<ExtensionsMode, number> = { off: 0, report: 1, vpn: 2, all: 3 };

/** Builds a student's effective policy, and remembers where each part came from. */
export function explain(emailRaw: string, now = Date.now()): Explained {
  const email = normEmail(emailRaw);
  return explainLayers(email, layersFor(email, now));
}
/**
 * Folds the layers into one policy. Also used by checkForTeacher with made-up layer lists (email "") to answer
 * "what would the school default / this OU / this group do?" without a real student.
 */
function explainLayers(email: string, layers: Layer[]): Explained {
  let mode: FilterMode = "block";
  let modeFrom = "School default";
  const allow = new Map<string, string>(), block = new Map<string, string>(), hard = new Map<string, string>();
  const cats = new Map<string, { from: string; hard: boolean }>();
  const settings: Record<string, any> = { safeSearch: false, youtube: "off", blockIpUrls: false, blockDataUrls: false, closeIncognito: false, extensions: "off" };
  const settingFrom: Record<string, string> = {};
  let strictAllow: Map<string, string> | null = null; // set when a stricter layer switches to "only allowed sites"

  for (const l of layers) {
    const s = l.s, from = label(l);
    if (!l.strict) {
      // More specific wins.
      if (s.mode) (mode = s.mode), (modeFrom = from);
      for (const c of s.unblockCategories ?? []) cats.delete(c);
      for (const c of s.categories ?? []) cats.set(c, { from, hard: false });
      for (const e of s.allow ?? []) {
        allow.set(e, from);
        block.delete(e);
      }
      for (const e of s.block ?? []) {
        block.set(e, from);
        allow.delete(e);
      }
      for (const k of SETTINGS) if (s[k] !== undefined) (settings[k] = s[k]), (settingFrom[k] = from);
    } else {
      // Stricter layers can only tighten.
      if (s.mode === "allowOnly") {
        if (!strictAllow) strictAllow = new Map();
        for (const e of s.allow ?? []) strictAllow.set(e, from);
        if (mode !== "allowOnly" || modeFrom !== from) (mode = "allowOnly"), (modeFrom = from);
      }
      for (const c of s.categories ?? []) cats.set(c, { from, hard: true });
      for (const e of s.block ?? []) hard.set(e, from);
      const tighten = <K extends (typeof SETTINGS)[number]>(k: K, better: boolean) => {
        if (better) (settings[k] = s[k]), (settingFrom[k] = from);
      };
      if (s.safeSearch === true) tighten("safeSearch", !settings.safeSearch);
      if (s.blockIpUrls === true) tighten("blockIpUrls", !settings.blockIpUrls);
      if (s.blockDataUrls === true) tighten("blockDataUrls", !settings.blockDataUrls);
      if (s.closeIncognito === true) tighten("closeIncognito", !settings.closeIncognito);
      if (s.youtube) tighten("youtube", YT_RANK[s.youtube] > YT_RANK[settings.youtube as YoutubeMode]);
      if (s.extensions) tighten("extensions", EXT_RANK[s.extensions] > EXT_RANK[settings.extensions as ExtensionsMode]);
    }
  }

  // A stricter "only these sites" list replaces the allowed list: the looser layers' extra sites don't apply.
  const finalAllow = strictAllow ?? allow;
  // Categories become sites. A category from a stricter layer is a hard block. Online lists stay lists (by id).
  const onlineSoft = new Map<number, string>(), onlineHard = new Map<number, string>(), onlineAlways = new Map<number, string>();
  for (const [key, c] of cats) {
    const name = `${categoryName(key)} (${c.from})`;
    const o = onlineId(key);
    if (o !== null) {
      if (onlineEnabled(o)) (c.hard ? onlineHard : onlineSoft).set(o, name);
      continue;
    }
    for (const site of categorySites(key)) {
      if (c.hard) hard.set(site, name);
      else if (!block.has(site)) block.set(site, name);
    }
  }
  // The Always blocked list.
  const always = new Map<string, string>();
  const ab = alwaysBlocked();
  for (const e of ab.sites) always.set(e, "Always blocked");
  for (const key of ab.categories) {
    const o = onlineId(key);
    if (o !== null) {
      if (onlineEnabled(o)) onlineAlways.set(o, `Always blocked: ${categoryName(key)}`);
      continue;
    }
    for (const site of categorySites(key)) if (!always.has(site)) always.set(site, `Always blocked: ${categoryName(key)}`);
  }
  for (const e of always.keys()) hard.delete(e);
  for (const o of onlineAlways.keys()) onlineHard.delete(o), onlineSoft.delete(o);
  for (const o of onlineHard.keys()) onlineSoft.delete(o);
  const ids = (m: Map<number, string>) => [...m.keys()].sort((a, b) => a - b);
  const online: OnlineIds = { block: ids(onlineSoft), hard: ids(onlineHard), always: ids(onlineAlways), gen: "" };
  online.gen = onlineGens([...online.block, ...online.hard, ...online.always]);
  // Nothing a stricter layer blocks can be allowed, not even part of it.
  for (const e of [...finalAllow.keys()]) if ([...hard.keys(), ...always.keys()].some((h) => entryInside(e, h))) finalAllow.delete(e);
  // An allowed entry wins over a blocked one that it covers exactly; anything wider stays in the block list and the
  // allowed part is carved out of it (by the extension, and by decide()).
  for (const e of finalAllow.keys()) block.delete(e);

  const sorted = (m: Map<string, string>) => [...m.keys()].sort();
  const core = {
    mode,
    allow: sorted(finalAllow),
    block: sorted(block),
    hard: sorted(hard),
    always: sorted(always),
    safeSearch: !!settings.safeSearch,
    youtube: settings.youtube as YoutubeMode,
    blockIpUrls: !!settings.blockIpUrls,
    blockDataUrls: !!settings.blockDataUrls,
    closeIncognito: !!settings.closeIncognito,
    extensions: settings.extensions as ExtensionsMode,
    report: reportSettings(),
    online,
  };
  // The version: changes whenever anything in the compiled policy changes. index.ts sends a new policy only when it
  // changes, and the extension reports back the version it installed (filterApplied).
  const v = createHash("sha256").update(JSON.stringify(core)).digest("hex").slice(0, 12);
  const { ou, label: lbl } = email ? whereIs(email) : { ou: null, label: null };
  return {
    email,
    ou,
    label: lbl,
    layers: layers.map((l) => ({ kind: l.kind, name: l.kind === "group" || l.kind === "student" || l.kind === "temp" ? label(l) : l.kind === "default" ? "School default" : l.name, id: l.id, reason: l.reason, until: l.until ?? null })),
    policy: { v, ...core },
    sources: { mode: modeFrom, allow: Object.fromEntries(finalAllow), block: Object.fromEntries(block), hard: Object.fromEntries(hard), always: Object.fromEntries(always), settings: settingFrom,
      online: Object.fromEntries([...onlineSoft, ...onlineHard, ...onlineAlways].map(([k, v]) => [String(k), v])) },
    categories: [...cats].map(([key, c]) => ({ key, name: categoryName(key), hard: c.hard, from: c.from })),
  };
}

/** What a student's extension should be told: their compiled policy, or "off" when filtering is switched off. */
export function compileFor(email: string, now = Date.now()): CompiledFilter | null {
  return filteringEnabled() ? explain(email, now).policy : null;
}

// ---------- online block lists: per-site answers ----------
// Tiers match the compiled policy's strengths: "block" (lifted by allowed sites and teachers), "hard" (stricter
// layer: only a teacher's class mode lifts it), "always" (nothing lifts it). The extension turns each answer into a
// Chrome rule of that strength (extension/filter.js, onChecked).
export type OnlineTier = "block" | "hard" | "always";
export interface OnlineVerdict { tier: OnlineTier; list: number; domain: string }

/**
 * Does an online block list block this address for a student with this policy? Same order as decide() and the
 * extension's rules: an online list in "Always blocked" beats everything; one from a stricter layer beats the allowed
 * list; an ordinary one is lifted by the allowed list (and by nothing being blocked in "only allowed sites" mode,
 * where everything off the list is blocked anyway).
 */
export function onlineVerdict(p: CompiledFilter, rawUrl: string, serverHost = "", d = decide(p, rawUrl, serverHost)): OnlineVerdict | null {
  const o = p.online;
  if (!o || !(o.block.length + o.hard.length + o.always.length)) return null;
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(rawUrl) && !/^[^:/]+:\d/.test(rawUrl) ? rawUrl : "https://" + rawUrl);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (IP_HOST.test(host) || (serverHost && host === serverHost) || ESSENTIAL.some((e) => hostMatches(host, e))) return null;
  if (d.why.startsWith("On the school's Always blocked")) return null; // already blocked as hard as it gets
  const hits = listsContaining(host, [...o.block, ...o.hard, ...o.always]);
  const pick = (ids: number[]) => hits.find((h) => ids.includes(h.id));
  const a = pick(o.always);
  if (a) return { tier: "always", list: a.id, domain: a.domain };
  if (!d.allowed && (d.why.startsWith("Blocked by a stricter") || d.why.startsWith("Sites opened by number"))) return null;
  const h = pick(o.hard);
  if (h) return { tier: "hard", list: h.id, domain: h.domain };
  // An ordinary list only blocks what nothing else decided: not an allowed site, and not something already blocked.
  if (!d.allowed || d.entry) return null;
  const b = pick(o.block);
  return b ? { tier: "block", list: b.id, domain: b.domain } : null;
}

const TIER_WHY: Record<OnlineTier, string> = {
  always: "On an online block list in the school's Always blocked list. Nothing can open it, not even a class mode.",
  hard: "On an online block list from a stricter rule, which no other filter rule can override.",
  block: "On an online block list.",
};

/** The extension asks about a site it hasn't seen: is it on one of this student's online block lists? */
export function checkHost(p: CompiledFilter | null, host: unknown, serverHost = ""): OnlineVerdict | null {
  const h = String(host ?? "").toLowerCase().trim().slice(0, 253);
  if (!p || !h || !/^[a-z0-9.-]+$/.test(h)) return null;
  return onlineVerdict(p, "https://" + h + "/", serverHost);
}

// ---------- Test a site ----------
/** "Test a site": the decision and which layer it came from. */
export function testSite(email: string, url: string, serverHost = "") {
  return testExplained(explain(email), url, serverHost);
}
/** decide() + online lists, plus which layer decided (`from`) and whether a teacher's class mode could still open it. */
function testExplained(ex: Explained, url: string, serverHost = "") {
  let d = decide(ex.policy, url, serverHost);
  let from = d.entry ? ex.sources.always[d.entry] ?? ex.sources.hard[d.entry] ?? ex.sources.allow[d.entry] ?? ex.sources.block[d.entry] : d.why.startsWith("Only allowed") ? ex.sources.mode : d.why.startsWith("Sites opened by number") ? ex.sources.settings.blockIpUrls : undefined;
  let always = !!(d.entry && ex.sources.always[d.entry]);
  const ov = onlineVerdict(ex.policy, url, serverHost, d);
  if (ov) {
    d = { allowed: false, why: TIER_WHY[ov.tier], entry: ov.domain };
    from = ex.sources.online[String(ov.list)];
    always = ov.tier === "always";
  }
  // During class, a teacher's allowed-sites list opens anything except the Always blocked list.
  const teacherCanOpen = !d.allowed && !always && d.why !== "Pages typed in as data: addresses are blocked.";
  return { ...d, from: from ?? null, enabled: filteringEnabled(), teacherCanOpen };
}

/** A short description of a layer for the change log. */
export function summarize(s: FilterLayer): string {
  const parts: string[] = [];
  if (s.mode) parts.push(s.mode === "allowOnly" ? "only allowed sites" : "block listed sites");
  if (s.allow?.length) parts.push(`${s.allow.length} allowed`);
  if (s.block?.length) parts.push(`${s.block.length} blocked`);
  if (s.categories?.length) parts.push(`categories: ${s.categories.map(categoryName).join(", ")}`);
  if (s.unblockCategories?.length) parts.push(`lifts: ${s.unblockCategories.map(categoryName).join(", ")}`);
  for (const k of SETTINGS) if (s[k] !== undefined) parts.push(`${k}=${s[k]}`);
  return parts.join("; ").slice(0, 400) || "no changes";
}

// ---------- blocked tries and bypass attempts ----------
// Reported by the extension as {type:"filterEvent", kind, url, detail} (rate-limited in index.ts onFilterEvent) and
// shown under Filters -> Records. Kept FILTER_EVENT_DAYS days. "bypass" in listFilterEvents means every kind except
// "blocked". The extension side of each kind is in extension/filter.js (search for filterReport).
export const EVENT_KINDS = ["blocked", "incognito", "proxy", "extension", "data-url", "no-incognito-access", "tamper"] as const;
export type EventKind = (typeof EVENT_KINDS)[number];
const hostOf = (url: string) => {
  try {
    const u = new URL(url);
    return u.protocol === "data:" ? "data:" : u.hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
};

export function logFilterEvent(email: string, kind: EventKind, url = "", detail = "", now = Date.now()) {
  db.prepare("INSERT INTO filter_events (at, email, kind, host, url, detail) VALUES (?, ?, ?, ?, ?, ?)")
    .run(now, email, kind, hostOf(url), cut(url, 500), cut(detail, 300));
}
export function listFilterEvents(opts: { kind?: string; email?: string; host?: string; before?: number; limit?: number }) {
  const kind = opts.kind === "bypass" ? "bypass" : EVENT_KINDS.includes(opts.kind as EventKind) ? opts.kind! : "";
  const email = opts.email ? normEmail(opts.email) : "";
  const host = cut(opts.host, 200).toLowerCase();
  return db.prepare(
    `SELECT id, at, email, kind, host, url, detail FROM filter_events
     WHERE (? = '' OR (? = 'bypass' AND kind != 'blocked') OR kind = ?) AND (? = '' OR email = ?) AND (? = '' OR host = ?) AND (? IS NULL OR id < ?)
     ORDER BY id DESC LIMIT ?`,
  ).all(kind, kind, kind, email, email, host, host, opts.before ?? null, opts.before ?? null, Math.min(opts.limit ?? 100, 500));
}
/** The most-blocked sites across the whole school in the last `days` days, to spot sites blocked by mistake. */
export function topBlocked(days = 7, now = Date.now()) {
  return db.prepare(
    `SELECT host, COUNT(*) AS tries, COUNT(DISTINCT email) AS students, MAX(at) AS last FROM filter_events
     WHERE kind = 'blocked' AND at >= ? AND host != '' GROUP BY host ORDER BY tries DESC LIMIT 200`,
  ).all(now - days * 86_400_000);
}

// ---------- what students open and search for (school-wide) ----------
// Two switches on the Filters page, both off until an admin turns them on:
//   - "Count sites visited": the extension reports the site (host name only, no page address) of each page opened,
//     and the server keeps a count per site per day for the whole school. No student names are stored with it.
//   - "Record student searches": the words a student searches for on the main search engines and YouTube, with the
//     student's email, so a filter admin can see what needs blocking, and admins can export it (records.ts). Kept
//     searchKeepDays days (0 = forever, the default since Dec 17; it was 30 days before).
export interface ReportSettings { visits: boolean; searches: boolean; searchKeepDays: number }
export function reportSettings(): ReportSettings {
  const r = parse(getSetting("filter.report"));
  return { visits: r.visits === true, searches: r.searches === true, searchKeepDays: cleanKeepDays(r.searchKeepDays, 0) };
}
export function saveReportSettings(b: any, actor: string): ReportSettings {
  const was = reportSettings();
  const r = { visits: b?.visits === true, searches: b?.searches === true, searchKeepDays: cleanKeepDays(b?.searchKeepDays, was.searchKeepDays) };
  setSetting("filter.report", JSON.stringify(r));
  logFilterChange(actor, "report-save", "Records", `sites visited ${r.visits ? "on" : "off"}; searches ${r.searches ? "on" : "off"}, kept ${keepText(r.searchKeepDays)}`);
  return r;
}
const day = (t: number) => new Date(t).toISOString().slice(0, 10);
const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
export function recordVisit(hostRaw: unknown, now = Date.now()) {
  if (!reportSettings().visits) return;
  const host = String(hostRaw ?? "").toLowerCase().replace(/^www\./, "").slice(0, 200);
  if (!HOST.test(host)) return;
  db.prepare("INSERT INTO filter_visits (day, host, n) VALUES (?, ?, 1) ON CONFLICT(day, host) DO UPDATE SET n = n + 1").run(day(now), host);
}
export function recordSearch(email: string, engine: unknown, query: unknown, now = Date.now()) {
  if (!reportSettings().searches) return;
  const q = cut(query, 200);
  const e = cut(engine, 40).toLowerCase();
  if (!q || !HOST.test(e)) return;
  db.prepare("INSERT INTO filter_searches (at, email, engine, query) VALUES (?, ?, ?, ?)").run(now, email, e, q);
}
/** Sites opened across the school over the last `days` days, most used first, with whether this school blocks them by default. */
export function topVisits(days = 7, q = "", now = Date.now()) {
  const like = `%${cut(q, 100).toLowerCase().replace(/[%_\\]/g, "\\$&")}%`;
  return db.prepare(
    `SELECT host, SUM(n) AS visits, COUNT(*) AS days FROM filter_visits WHERE day >= ? AND host LIKE ? ESCAPE '\\'
     GROUP BY host ORDER BY visits DESC LIMIT 300`,
  ).all(day(now - (days - 1) * 86_400_000), like);
}
export function listSearches(opts: { q?: string; email?: string; before?: number }) {
  const q = cut(opts.q, 100).toLowerCase();
  const like = `%${q.replace(/[%_\\]/g, "\\$&")}%`;
  const email = opts.email ? normEmail(opts.email) : "";
  return db.prepare(
    `SELECT id, at, email, engine, query FROM filter_searches
     WHERE (? = '' OR lower(query) LIKE ? ESCAPE '\\') AND (? = '' OR email = ?) AND (? IS NULL OR id < ?) ORDER BY id DESC LIMIT 200`,
  ).all(q, like, email, email, opts.before ?? null, opts.before ?? null);
}

/**
 * The Overview's "last 24 hours" summary, for comparing with another filter during a test: blocked tries (and the
 * 24 hours before, for a trend), the most blocked sites, and bypass attempts by kind. Student names stay out of it.
 */
export function dailySummary(now = Date.now()) {
  const day = 86_400_000;
  const count = (from: number, to: number) => db.prepare(
    "SELECT COUNT(*) AS tries, COUNT(DISTINCT email) AS students FROM filter_events WHERE kind = 'blocked' AND at >= ? AND at < ?",
  ).get(from, to) as { tries: number; students: number };
  const today = count(now - day, now + 1);
  const before = count(now - 2 * day, now - day);
  const topSites = db.prepare(
    `SELECT host, COUNT(*) AS tries, COUNT(DISTINCT email) AS students FROM filter_events
     WHERE kind = 'blocked' AND at >= ? AND host != '' GROUP BY host ORDER BY tries DESC LIMIT 10`,
  ).all(now - day);
  const bypass = db.prepare(
    `SELECT kind, COUNT(*) AS n, COUNT(DISTINCT email) AS students FROM filter_events
     WHERE kind != 'blocked' AND at >= ? GROUP BY kind ORDER BY n DESC`,
  ).all(now - day);
  return { blocked: today.tries, blockedStudents: today.students, blockedBefore: before.tries, topSites, bypass };
}

export const FILTER_EVENT_DAYS = 90;
/** Deletes old records (events 90 days, change log 1 year, searches as set (forever by default), visit counts 90 days). index.ts runs it every 6 h. */
export function pruneFilterEvents(now = Date.now()) {
  db.prepare("DELETE FROM filter_events WHERE at < ?").run(now - FILTER_EVENT_DAYS * 86_400_000);
  db.prepare("DELETE FROM filter_log WHERE at < ?").run(now - 365 * 86_400_000);
  const keep = reportSettings().searchKeepDays;
  if (keep) db.prepare("DELETE FROM filter_searches WHERE at < ?").run(now - keep * 86_400_000);
  db.prepare("DELETE FROM filter_visits WHERE day < ?").run(day(now - FILTER_EVENT_DAYS * 86_400_000));
}

// ---------- what teachers see ----------
/**
 * For a teacher's class: which students are under a stricter group or a stricter exception, so the teacher knows they
 * may need to open a site for them with a class mode. Only the fact, never the group's name, reason or notes.
 */
export function restrictedAmong(emails: string[], now = Date.now()): string[] {
  if (!filteringEnabled() || !emails.length) return [];
  const set = new Set<string>();
  const inGroup = db.prepare(
    `SELECT 1 FROM filter_group_members m JOIN filter_groups g ON g.id = m.group_id
     WHERE m.email = ? AND g.kind = 'stricter' AND (m.expires_at IS NULL OR m.expires_at > ?) LIMIT 1`,
  );
  const ex = db.prepare("SELECT 1 FROM filter_students WHERE email = ? AND kind = 'stricter' AND (expires_at IS NULL OR expires_at > ?)");
  for (const e of emails) if (inGroup.get(e, now) || ex.get(e, now)) set.add(e);
  return [...set].sort();
}

/** The OUs and labels the page can make policies for, with how many students each has. */
export function knownPlaces() {
  const ous = db.prepare("SELECT ou_path AS path, COUNT(*) AS n FROM directory_students WHERE active = 1 GROUP BY ou_path ORDER BY ou_path").all() as { path: string; n: number }[];
  // Parent OUs that have no students of their own still belong in the tree.
  const all = new Map<string, number>();
  for (const o of ous) {
    const parts = o.path.split("/").filter(Boolean);
    for (let i = 1; i <= parts.length; i++) {
      const p = "/" + parts.slice(0, i).join("/");
      all.set(p, (all.get(p) ?? 0) + o.n);
    }
  }
  const labels = db.prepare("SELECT grp AS label, COUNT(*) AS n FROM seen_students WHERE grp != '' GROUP BY grp ORDER BY grp").all() as { label: string; n: number }[];
  return { ous: [...all].sort(([a], [b]) => a.localeCompare(b)).map(([path, n]) => ({ path, n })), labels };
}

// ---------- "Check a site" for teachers ----------
// Called by filter-routes.ts (GET /api/check-site) from the teacher's classes page and live view. Privacy rule:
// teachers never learn the name or reason of a stricter group or a student's exception, only that one applies.
/** Hides which private rule blocks a site (stricter groups and student exceptions are only for filter admins). */
function teacherFrom(from: string | null): string | null {
  if (!from) return null;
  if (/Stricter group|exception for this student/.test(from)) return /Looser exception/.test(from) ? "a rule for this student" : "a stricter rule for this student";
  return from;
}

/**
 * Before class: is this site blocked, and where? For a teacher. Checks the school default, every org unit, every
 * group on its own (stricter groups without their names), and the students of the teacher's class.
 */
export function checkForTeacher(url: string, classEmails: string[], serverHost = "", now = Date.now()) {
  const policies = listPolicies();
  const def = policies.find((p) => p.scope === "default");
  const base: Layer = { kind: "default", name: "School default", strict: false, s: def?.settings ?? { mode: "block" } };
  const test = (layers: Layer[]) => testExplained(explainLayers("", layers), url, serverHost);
  const school = test([base]);
  // Every org unit that has students or a policy, with the policies from the top down.
  const paths = new Set<string>([...knownPlaces().ous.map((o) => o.path), ...policies.filter((p) => p.scope === "ou").map((p) => p.target)]);
  const ous = [...paths].sort().map((ou) => {
    const chain = policies.filter((p) => p.scope === "ou" && (p.target === "/" || ou === p.target || ou.startsWith(p.target + "/")))
      .sort((a, b) => a.target.length - b.target.length).map((p): Layer => ({ kind: "ou", name: p.target, strict: false, s: p.settings }));
    const t = test([base, ...chain]);
    return { ou, allowed: t.allowed, why: t.why, from: t.from };
  });
  // Groups: only the ones that change the answer for their members.
  const groups = listGroups(now).map((g) => {
    const t = test([base, { kind: "group", name: g.name, strict: g.kind === "stricter", s: g.settings }]);
    return { name: g.kind === "stricter" ? null : g.name, kind: g.kind, members: g.members, allowed: t.allowed };
  }).filter((g) => g.allowed !== school.allowed);
  // The teacher's class: each student's real result.
  const students = classEmails.slice(0, 300).map((email) => {
    const t = testSite(email, url, serverHost);
    return { email, allowed: t.allowed, why: t.why, from: teacherFrom(t.from), teacherCanOpen: t.teacherCanOpen };
  });
  return {
    enabled: filteringEnabled(),
    school: { allowed: school.allowed, why: school.why, from: school.from, teacherCanOpen: school.teacherCanOpen },
    ous,
    groups: groups.map(({ name, kind, members, allowed }) => ({ name: name ?? "A stricter group", kind, members, allowed })),
    students,
  };
}

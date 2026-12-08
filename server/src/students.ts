// students.ts: the student picker's data (who teachers can add to a class).
// Used by index.ts (recordSeenStudent on every Chromebook connection), routes.ts (/api/students, /api/students/groups)
// and filter-routes.ts (student search on the Filters page). The `grp` label recorded here is also what a filter
// policy of scope "label" matches (filtering.ts whereIs).
// Debugging: a student missing from the picker has never connected with the extension (seen_students) and isn't in a
// synced OU (directory_students). Their label comes from the `group` field of the extension's Google Admin policy.

import { db, normEmail } from "./db.js";

// Where the list of "students teachers can pick from" comes from. There are two sources, and both are optional:
//   1. students the extension has reported when a Chromebook connected ("seen"), with an optional group label
//      that comes from the extension's Google Admin policy;
//   2. students imported from Google Admin org units (the optional directory sync), with their OU as the group.
// Teachers see both merged into one list.

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const MAX_GROUP = 100;

/** Cleans a group label from the extension: trimmed, single-line, limited length. */
export const cleanGroup = (g: unknown) => String(g ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_GROUP);

/**
 * Remember that this student account connected. Returns false (and stores nothing) if the value isn't an email
 * address. The email is reported by the extension itself, so it identifies a student for classroom management but
 * is not proof of identity.
 */
export function recordSeenStudent(emailInput: unknown, groupInput: unknown, now = Date.now()): boolean {
  const email = normEmail(String(emailInput ?? ""));
  if (!EMAIL.test(email) || email.length > 200) return false;
  db.prepare(
    `INSERT INTO seen_students (email, grp, first_seen, last_seen) VALUES (?, ?, ?, ?)
     ON CONFLICT(email) DO UPDATE SET last_seen = excluded.last_seen, grp = excluded.grp`,
  ).run(email, cleanGroup(groupInput), now, now);
  return true;
}

export interface StudentRow {
  email: string;
  name: string | null;
  /** Every group this student belongs to: the policy label and/or the Google OU path. */
  groups: string[];
  lastSeen: number | null;
}

const escapeLike = (s: string) => `%${s.replace(/[%_\\]/g, "\\$&")}%`;

/** Students matching a text search (name or email) and/or a group, merged from both sources, best matches first. */
export function searchStudents(opts: { q?: string; group?: string; limit?: number }): StudentRow[] {
  const q = (opts.q ?? "").trim().toLowerCase().slice(0, 100);
  const group = (opts.group ?? "").trim();
  const like = escapeLike(q);
  const merged = new Map<string, StudentRow>();
  const row = (email: string) => {
    let r = merged.get(email);
    if (!r) merged.set(email, (r = { email, name: null, groups: [], lastSeen: null }));
    return r;
  };

  const seen = db
    .prepare(
      `SELECT email, grp, last_seen FROM seen_students
       WHERE (? = '' OR grp = ?) AND (? = '' OR lower(email) LIKE ? ESCAPE '\\')
       ORDER BY email LIMIT 2000`,
    )
    .all(group, group, q, like) as { email: string; grp: string; last_seen: number }[];
  for (const s of seen) {
    const r = row(s.email);
    if (s.grp) r.groups.push(s.grp);
    r.lastSeen = s.last_seen;
  }

  const dir = db
    .prepare(
      `SELECT email, name, ou_path FROM directory_students
       WHERE active = 1 AND (? = '' OR ou_path = ?)
         AND (? = '' OR lower(email) LIKE ? ESCAPE '\\' OR lower(name) LIKE ? ESCAPE '\\')
       ORDER BY name, email LIMIT 2000`,
    )
    .all(group, group, q, like, like) as { email: string; name: string | null; ou_path: string }[];
  for (const d of dir) {
    const r = row(d.email);
    if (d.name) r.name = d.name;
    r.groups.push(d.ou_path);
  }

  // A student who matched in one source may also be in the other (possibly under a different group, which a
  // group filter would have hidden above). Fill in the complete picture for every student in the result.
  const seenOne = db.prepare("SELECT grp, last_seen FROM seen_students WHERE email = ?");
  const dirOne = db.prepare("SELECT name, ou_path FROM directory_students WHERE email = ? AND active = 1");
  for (const r of merged.values()) {
    const s = seenOne.get(r.email) as { grp: string; last_seen: number } | undefined;
    if (s) {
      r.lastSeen = s.last_seen;
      if (s.grp && !r.groups.includes(s.grp)) r.groups.push(s.grp);
    }
    const d = dirOne.get(r.email) as { name: string | null; ou_path: string } | undefined;
    if (d) {
      if (d.name) r.name = d.name;
      if (!r.groups.includes(d.ou_path)) r.groups.push(d.ou_path);
    }
  }

  return [...merged.values()]
    .sort((a, b) => (a.name ?? a.email).localeCompare(b.name ?? b.email))
    .slice(0, Math.min(opts.limit ?? 500, 2000));
}

export interface GroupRow {
  group: string;
  count: number;
  /** "label" = set in the extension policy; "ou" = a Google Admin org unit from directory sync. */
  kind: "label" | "ou";
}

/** Every group teachers can filter by, with how many students are in each. */
export function listGroups(): GroupRow[] {
  const labels = db
    .prepare("SELECT grp AS g, COUNT(*) AS n FROM seen_students WHERE grp != '' GROUP BY grp ORDER BY grp")
    .all() as { g: string; n: number }[];
  const ous = db
    .prepare("SELECT ou_path AS g, COUNT(*) AS n FROM directory_students WHERE active = 1 GROUP BY ou_path ORDER BY ou_path")
    .all() as { g: string; n: number }[];
  return [
    ...labels.map((l) => ({ group: l.g, count: l.n, kind: "label" as const })),
    ...ous.map((o) => ({ group: o.g, count: o.n, kind: "ou" as const })),
  ];
}

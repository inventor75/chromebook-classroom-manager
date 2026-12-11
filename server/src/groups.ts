// groups.ts: groups of students inside a class (e.g. "Table 1", "Reading group B").
//
// A teacher splits a class into a few groups from the live view. The dashboard shows each group's tiles together
// inside a colored border, and a whole group can be selected at once so any classroom command (lock, message, timer,
// mode...) goes to just that group. The server stores only the groups themselves; commands still arrive as a
// normal {students: [emails]} selection (index.ts, targets()), so nothing on the Chromebooks changes.
//
// Rules kept here:
//   - at most MAX_GROUPS groups per class, each with a name and one of COLORS
//   - a student is in at most one group of a class (the first group that lists them wins)
//   - members are emails; they may be on the roster or just signed in on one of the class's Chromebooks
// Saved with PUT /api/classes/:id/groups (routes.ts), which replaces the class's whole list.

import { db, normEmail } from "./db.js";

export const MAX_GROUPS = 12;
const MAX_MEMBERS = 500;
/** Border colors the dashboard offers, in the order new groups take them. Chosen to be told apart on light and dark. */
export const COLORS = ["#2f6fdf", "#e0731a", "#1e9e5a", "#b0359f", "#c9a400", "#0f9fb3", "#d63c3c", "#6b4fd8",
  "#7a8a12", "#a15c2f", "#e05f9e", "#4a6378"];
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface ClassGroup { id: number; name: string; color: string; students: string[] }

/** The groups of a class, in the teacher's order. */
export function classGroups(classId: number): ClassGroup[] {
  const rows = db.prepare("SELECT id, name, color, students FROM class_groups WHERE class_id = ? ORDER BY position, id").all(classId) as any[];
  return rows.map((r) => {
    let students: string[] = [];
    try { const v = JSON.parse(r.students); if (Array.isArray(v)) students = v.filter((x) => typeof x === "string"); } catch { /* bad row: no members */ }
    return { id: r.id, name: r.name, color: r.color, students };
  });
}

/**
 * Checks and tidies a list of groups sent by the dashboard. Returns the clean list, or an error message.
 * Names are trimmed (default "Group N"), colors must be one of COLORS (otherwise the next unused one), emails are
 * lower-cased, and a student listed in two groups stays only in the first.
 */
export function cleanGroups(input: unknown): { groups: Omit<ClassGroup, "id">[] } | { error: string } {
  if (!Array.isArray(input)) return { error: "groups must be a list" };
  if (input.length > MAX_GROUPS) return { error: `at most ${MAX_GROUPS} groups in a class` };
  const taken = new Set<string>();
  const usedColors = new Set<string>();
  const out: Omit<ClassGroup, "id">[] = [];
  input.forEach((g: any, i) => {
    const name = String(g?.name ?? "").trim().slice(0, 40) || `Group ${i + 1}`;
    let color = String(g?.color ?? "").toLowerCase();
    if (!COLORS.includes(color)) color = COLORS.find((c) => !usedColors.has(c)) ?? COLORS[i % COLORS.length];
    usedColors.add(color);
    const students: string[] = [];
    for (const raw of Array.isArray(g?.students) ? g.students : []) {
      const e = normEmail(String(raw ?? ""));
      if (!EMAIL.test(e) || e.length > 200 || taken.has(e)) continue;
      taken.add(e);
      students.push(e);
      if (students.length >= MAX_MEMBERS) break;
    }
    out.push({ name, color, students });
  });
  return { groups: out };
}

/** Replaces all the groups of a class. */
export function setClassGroups(classId: number, groups: Omit<ClassGroup, "id">[]) {
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM class_groups WHERE class_id = ?").run(classId);
    const ins = db.prepare("INSERT INTO class_groups (class_id, position, name, color, students) VALUES (?, ?, ?, ?, ?)");
    groups.forEach((g, i) => ins.run(classId, i, g.name, g.color, JSON.stringify(g.students)));
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

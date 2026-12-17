// Activity log: who did what, and when. Teachers' classroom actions (locks, website rules, pushed pages, messages,
// closed tabs, ended classes), admins' account and settings changes, and students reaching a blocked site.
// Admins read all of it on the Settings page; a teacher can read entries about their own classes and their own
// actions. Entries older than ACTIVITY_KEEP_DAYS (default 180) are removed once a day.
//
// Written from index.ts (live classroom actions) and routes.ts (accounts, classes, settings); read through
// GET /api/activity (routes.ts). Table activity_log (migration v4). Not the same as the Filters page's change log
// (filter_log, filtering.ts) or the message log (chat.ts).
// Adding a new kind of entry: add its name to ActivityAction below AND a wording for it in the dashboard
// (server/public/app.js), or the page shows the raw name.
import { db, type User } from "./db.js";
import { getConfig } from "./config.js";

export interface ActivityEntry {
  id: number;
  at: number;
  actor: string;
  action: string;
  classId: number | null;
  className: string | null;
  target: string;
  detail: string;
}

/** Short action names stored in the log. The dashboard turns them into words. */
export type ActivityAction =
  | "lock"
  | "unlock"
  | "rules"
  | "mute"
  | "history-view"
  | "unmute"
  | "ruleset-save"
  | "ruleset-delete"
  | "ruleset-share"
  | "class-share"
  | "rules-off"
  | "open-url"
  | "announce"
  | "sound"
  | "timer"
  | "close-tabs"
  | "focus-tab"
  | "end-class"
  | "lock-in"
  | "lock-in-release"
  | "watch-only"
  | "alert-handled"
  | "unblock-allow"
  | "unblock-forward"
  | "unblock-deny"
  | "blocked-site"
  | "class-create"
  | "class-edit"
  | "class-groups"
  | "class-delete"
  | "join-code"
  | "joined"
  | "device-remove"
  | "device-rename"
  | "user-create"
  | "user-remove"
  | "user-role"
  | "user-password"
  | "user-google"
  | "screenshot"
  | "screenshot-view"
  | "screenshot-delete"
  | "records-export"
  | "records-lookup"
  | "settings";

const cut = (s: unknown, max: number) => String(s ?? "").slice(0, max);

/** Records one action. Never throws: a logging problem must not stop the action itself. */
export function logActivity(e: {
  actor: string;
  action: ActivityAction;
  classId?: number | null;
  target?: string;
  detail?: string;
}) {
  try {
    const cls =
      e.classId != null
        ? ((db.prepare("SELECT name FROM classes WHERE id = ?").get(e.classId) as { name: string } | undefined)?.name ?? null)
        : null;
    db.prepare(
      "INSERT INTO activity_log (at, actor, action, class_id, class_name, target, detail) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(Date.now(), cut(e.actor, 200), e.action, e.classId ?? null, cls, cut(e.target, 500), cut(e.detail, 500));
  } catch (err) {
    console.error("activity log write failed", err);
  }
}

/** "3 students" / "a@x, b@x" style target for a list of student emails. */
export function describeStudents(emails: string[] | null) {
  if (!emails) return "whole class";
  return emails.length <= 3 ? emails.join(", ") : `${emails.length} students`;
}

/**
 * Newest first. Admins see everything; a teacher sees their own actions plus anything about classes they own.
 * `before` pages backwards (pass the smallest id you already have).
 */
export function listActivity(
  user: User,
  opts: { before?: number; limit?: number; classId?: number; action?: string; since?: number } = {},
): ActivityEntry[] {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (user.role !== "admin") {
    where.push("(actor = ? OR class_id IN (SELECT id FROM classes WHERE owner_email = ?))");
    args.push(user.email, user.email);
  }
  if (opts.before) (where.push("id < ?"), args.push(opts.before));
  if (opts.classId) (where.push("class_id = ?"), args.push(opts.classId));
  // `action` may be one name or several separated by commas ("lock,unlock").
  const actions = (opts.action ?? "").split(",").map((a) => a.trim()).filter(Boolean).slice(0, 30);
  if (actions.length) (where.push(`action IN (${actions.map(() => "?").join(",")})`), args.push(...actions));
  if (opts.since) (where.push("at >= ?"), args.push(opts.since));
  const limit = Math.min(Math.max(Number(opts.limit) || 100, 1), 500);
  return db
    .prepare(
      `SELECT id, at, actor, action, class_id AS classId, class_name AS className, target, detail
       FROM activity_log ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY id DESC LIMIT ${limit}`,
    )
    .all(...args) as unknown as ActivityEntry[];
}

/** How many days entries are kept (ACTIVITY_KEEP_DAYS, environment or saved config; at least 1). */
export const activityKeepDays = () => Math.max(1, Number(getConfig("ACTIVITY_KEEP_DAYS", "180")) || 180);

/** Deletes entries older than the keep period. Returns how many were removed. */
export function pruneActivity(now = Date.now()) {
  const r = db.prepare("DELETE FROM activity_log WHERE at < ?").run(now - activityKeepDays() * 86_400_000);
  return Number(r.changes);
}

/** Prunes 2 minutes after startup, then once a day. Called from index.ts. */
export function startActivityPruning() {
  const run = () => {
    try {
      pruneActivity();
    } catch (e) {
      console.error("activity log cleanup failed", e);
    }
  };
  setTimeout(run, 120_000).unref();
  setInterval(run, 86_400_000).unref();
}

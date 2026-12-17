// records.ts: the kept history of what students searched for and what they sent to AI chatbots, for admins to look
// through and export (Alerts page -> "AI chatbot history" and "Search history" tabs).
//
// SCHOOLS NEED A DISCLOSURE. Both records are off until an admin turns them on (Filters -> Searches -> "Record student
// searches", Settings -> Safety alerts -> AI chatbot prompts). Before that, the school must tell students and parents
// (for example in the acceptable use policy or technology agreement) that searches and messages sent to AI chatbots on
// school Chromebooks are recorded, kept and may be shared with parents, and follow its district's and state's rules.
//
// Where the rows come from: filter_searches (filtering.ts recordSearch) and ai_prompts (prompts.ts savePrompt).
// How long they're kept: an admin-set number of days for each, 0 = forever (the default). prunePrompts (prompts.ts)
// and pruneFilterEvents (filtering.ts) apply it.
// Who sees them: admins only (not counselors, not teachers): search both lists and export them (CSV). Every export
// is written to the activity log with what was exported.
import { Readable } from "node:stream";
import { db, normEmail } from "./db.js";
import { aiSettings } from "./ai-check.js";
import { aiSiteFor } from "./prompts.js";
export { KEEP_CHOICES, cleanKeepDays, keepText } from "./keep.js";

// ---------- searching ----------
export interface RecordQuery {
  q?: string; // words in the message or search
  email?: string; // one student
  site?: string; // AI prompts: a site host (e.g. chatgpt.com); searches: an engine host
  from?: string; // "YYYY-MM-DD", the first day, in the school's time zone
  to?: string; // "YYYY-MM-DD", the last day (included)
  before?: number; // id, for "Show older"
  limit?: number;
}
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** Milliseconds since 1970 of local midnight that starts `day` in `zone`. */
export function zoneMidnight(day: string, zone: string): number {
  const [y, m, d] = day.split("-").map(Number);
  const guess = Date.UTC(y, m - 1, d);
  // The zone's offset at that moment (twice, to land right on days the clocks change).
  let t = guess;
  for (let i = 0; i < 2; i++) t = guess - offsetAt(t, zone);
  return t;
}
function offsetAt(t: number, zone: string): number {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
    .formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(t / 1000) * 1000;
}
const like = (q: string) => `%${q.toLowerCase().replace(/[%_\\]/g, "\\$&")}%`;

/** The WHERE part shared by listing and export. `textCol`/`siteCol` name the table's columns. */
function where(o: RecordQuery, textCol: string, siteCol: string, alias: string) {
  const zone = aiSettings().timeZone;
  const parts: string[] = [];
  const args: any[] = [];
  const q = String(o.q ?? "").trim().slice(0, 200);
  if (q) { parts.push(`lower(${alias}.${textCol}) LIKE ? ESCAPE '\\'`); args.push(like(q)); }
  const email = o.email ? normEmail(String(o.email)) : "";
  if (email) {
    // A whole address matches exactly; part of one ("smith") finds every student whose address has it.
    if (email.includes("@")) { parts.push(`${alias}.email = ?`); args.push(email); }
    else { parts.push(`${alias}.email LIKE ? ESCAPE '\\'`); args.push(like(email)); }
  }
  const site = String(o.site ?? "").trim().toLowerCase().slice(0, 100);
  if (site) { parts.push(`(${alias}.${siteCol} = ? OR ${alias}.${siteCol} LIKE ? ESCAPE '\\')`); args.push(site, like("." + site).slice(0, -1)); }
  if (o.from && DAY.test(o.from)) { parts.push(`${alias}.at >= ?`); args.push(zoneMidnight(o.from, zone)); }
  if (o.to && DAY.test(o.to)) {
    const [y, m, d] = o.to.split("-").map(Number);
    const next = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
    parts.push(`${alias}.at < ?`); args.push(zoneMidnight(next, zone));
  }
  if (o.before) { parts.push(`${alias}.id < ?`); args.push(Number(o.before)); }
  return { sql: parts.length ? "WHERE " + parts.join(" AND ") : "", args };
}

const PROMPT_COLS = `p.id, p.at, p.email, d.name AS name, p.class_id AS classId, cl.name AS className, p.site, p.text, p.flagged`;
const PROMPT_FROM = `FROM ai_prompts p LEFT JOIN classes cl ON cl.id = p.class_id LEFT JOIN directory_students d ON d.email = p.email`;
const SEARCH_COLS = `s.id, s.at, s.email, d.name AS name, s.engine, s.query`;
const SEARCH_FROM = `FROM filter_searches s LEFT JOIN directory_students d ON d.email = s.email`;

/** AI chatbot messages, newest first, 200 at a time. `next` is the id for "Show older". */
export function listPrompts(o: RecordQuery) {
  const limit = Math.max(1, Math.min(500, o.limit ?? 200));
  const w = where(o, "text", "site", "p");
  const rows = db.prepare(`SELECT ${PROMPT_COLS} ${PROMPT_FROM} ${w.sql} ORDER BY p.id DESC LIMIT ?`).all(...w.args, limit) as any[];
  const rest = { ...o, before: undefined };
  const wc = where(rest, "text", "site", "p");
  const total = (db.prepare(`SELECT COUNT(*) AS n FROM ai_prompts p ${wc.sql}`).get(...wc.args) as { n: number }).n;
  return { rows: rows.map((r) => ({ ...r, siteName: aiSiteFor(r.site)?.name ?? r.site, flagged: !!r.flagged })), total, next: rows.length === limit ? rows[rows.length - 1].id : null };
}
/** Searches, newest first, 200 at a time. */
export function listSearchRecords(o: RecordQuery) {
  const limit = Math.max(1, Math.min(500, o.limit ?? 200));
  const w = where(o, "query", "engine", "s");
  const rows = db.prepare(`SELECT ${SEARCH_COLS} ${SEARCH_FROM} ${w.sql} ORDER BY s.id DESC LIMIT ?`).all(...w.args, limit) as any[];
  const wc = where({ ...o, before: undefined }, "query", "engine", "s");
  const total = (db.prepare(`SELECT COUNT(*) AS n FROM filter_searches s ${wc.sql}`).get(...wc.args) as { n: number }).n;
  return { rows, total, next: rows.length === limit ? rows[rows.length - 1].id : null };
}
/** The AI sites and search engines that have rows, for the pages' site menus. */
export function recordSites() {
  const ai = db.prepare("SELECT site, COUNT(*) AS n FROM ai_prompts GROUP BY site ORDER BY n DESC").all() as { site: string; n: number }[];
  const se = db.prepare("SELECT engine, COUNT(*) AS n FROM filter_searches GROUP BY engine ORDER BY n DESC").all() as { engine: string; n: number }[];
  return {
    ai: ai.map((r) => ({ site: r.site, name: aiSiteFor(r.site)?.name ?? r.site, n: r.n })),
    searches: se.map((r) => ({ site: r.engine, name: r.engine.replace(/^www\./, ""), n: r.n })),
  };
}

// ---------- CSV export ----------
/** One CSV cell: quoted when needed, and a leading = + - @ made harmless so spreadsheets don't run it as a formula. */
export function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
const csvLine = (cells: unknown[]) => cells.map(csvCell).join(",") + "\r\n";
/** Date and time in the school's time zone: ["2026-12-16", "09:41"]. */
function localParts(zone: string) {
  const f = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
  return (t: number) => {
    const p = Object.fromEntries(f.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
    return [`${p.year}-${p.month}-${p.day}`, `${p.hour}:${p.minute}:${p.second}`];
  };
}

export type ExportKind = "prompts" | "searches";
/**
 * A CSV file as a stream of lines (so a whole school's years of history don't sit in memory). "rows": one line per
 * message or search, oldest first. "summary": one line per student with counts, first and last use, and (for AI) a
 * column per AI site. Starts with a byte-order mark so Excel reads accents and emoji right.
 */
export function exportCsv(kind: ExportKind, shape: "rows" | "summary", o: RecordQuery): { stream: Readable; filename: string } {
  const zone = aiSettings().timeZone;
  const at = localParts(zone);
  const o2 = { ...o, before: undefined };
  const who = o.email ? normEmail(String(o.email)).replace(/[^a-z0-9.@_-]+/g, "_").replace(/@.*/, "") : "all-students";
  const filename = `${kind === "prompts" ? "ai-chatbot" : "searches"}-${shape === "summary" ? "summary" : "history"}-${who}-${at(Date.now())[0]}.csv`;
  function* lines(): Generator<string> {
    yield "\uFEFF";
    if (kind === "prompts" && shape === "rows") {
      yield csvLine(["Date", "Time", `Time zone`, "Student email", "Student name", "Class", "AI site", "Site address", "Message", "Flagged by safety check"]);
      const w = where(o2, "text", "site", "p");
      for (const r of db.prepare(`SELECT ${PROMPT_COLS} ${PROMPT_FROM} ${w.sql} ORDER BY p.id`).iterate(...w.args) as Iterable<any>) {
        const [d, t] = at(r.at);
        yield csvLine([d, t, zone, r.email, r.name ?? "", r.className ?? "", aiSiteFor(r.site)?.name ?? r.site, r.site, r.text, r.flagged ? "yes" : "no"]);
      }
    } else if (kind === "searches" && shape === "rows") {
      yield csvLine(["Date", "Time", "Time zone", "Student email", "Student name", "Searched on", "Searched for"]);
      const w = where(o2, "query", "engine", "s");
      for (const r of db.prepare(`SELECT ${SEARCH_COLS} ${SEARCH_FROM} ${w.sql} ORDER BY s.id`).iterate(...w.args) as Iterable<any>) {
        const [d, t] = at(r.at);
        yield csvLine([d, t, zone, r.email, r.name ?? "", r.engine.replace(/^www\./, ""), r.query]);
      }
    } else {
      // Summary: walk the rows once, oldest first, counting per student.
      const isAi = kind === "prompts";
      const w = isAi ? where(o2, "text", "site", "p") : where(o2, "query", "engine", "s");
      const sql = isAi
        ? `SELECT p.at, p.email, d.name AS name, p.site AS site, p.flagged ${PROMPT_FROM} ${w.sql} ORDER BY p.id`
        : `SELECT s.at, s.email, d.name AS name, s.engine AS site, 0 AS flagged ${SEARCH_FROM} ${w.sql} ORDER BY s.id`;
      const per = new Map<string, { name: string; n: number; flagged: number; first: number; last: number; days: Set<string>; sites: Map<string, number> }>();
      const siteNames = new Map<string, number>();
      for (const r of db.prepare(sql).iterate(...w.args) as Iterable<any>) {
        const site = isAi ? aiSiteFor(r.site)?.name ?? r.site : String(r.site).replace(/^www\./, "");
        let s = per.get(r.email);
        if (!s) per.set(r.email, (s = { name: r.name ?? "", n: 0, flagged: 0, first: r.at, last: r.at, days: new Set(), sites: new Map() }));
        s.n++; s.flagged += r.flagged ? 1 : 0; s.last = r.at; s.days.add(at(r.at)[0]);
        s.sites.set(site, (s.sites.get(site) ?? 0) + 1);
        siteNames.set(site, (siteNames.get(site) ?? 0) + 1);
      }
      const sites = [...siteNames].sort((a, b) => b[1] - a[1]).map(([s]) => s);
      yield csvLine(["Student email", "Student name", isAi ? "Messages" : "Searches", "Days used", "First", "Last",
        ...(isAi ? ["Flagged by safety check"] : []), ...sites.map((s) => `${s} (${isAi ? "messages" : "searches"})`)]);
      for (const [email, s] of [...per].sort((a, b) => a[0].localeCompare(b[0]))) {
        yield csvLine([email, s.name, s.n, s.days.size, at(s.first).join(" "), at(s.last).join(" "), ...(isAi ? [s.flagged] : []), ...sites.map((x) => s.sites.get(x) ?? 0)]);
      }
    }
  }
  return { stream: Readable.from(lines()), filename };
}
/** Words for the activity log: what was exported. */
export function exportDetail(kind: ExportKind, shape: string, o: RecordQuery) {
  const bits = [kind === "prompts" ? "AI chatbot history" : "search history", shape === "summary" ? "summary per student" : "every row",
    o.email ? `student ${normEmail(String(o.email))}` : "all students"];
  if (o.q) bits.push(`words "${String(o.q).slice(0, 60)}"`);
  if (o.site) bits.push(`site ${String(o.site).slice(0, 60)}`);
  if (o.from || o.to) bits.push(`${o.from || "start"} to ${o.to || "today"}`);
  return bits.join(", ");
}

// ---------- one student, for counselors (and admins): Alerts -> Student lookup ----------
// A counselor looks up ONE student at a time: find them by name or email, then see every kept search and AI chatbot
// message of that student in one list, and export it. Counselors never get the whole-school lists above (those routes
// are admin only), and every student opened is written to the activity log (routes.ts).

/** Students whose name or email has the words, from the directory and from anyone with kept history. At most 20. */
export function findStudents(qRaw: unknown) {
  const q = String(qRaw ?? "").trim().toLowerCase().slice(0, 100);
  if (q.length < 2) return [];
  const l = like(q);
  // Every word must match (so "ann lee" finds "Ann Marie Lee").
  const words = q.split(/\s+/).filter(Boolean).slice(0, 5).map(like);
  const dir = db.prepare(
    `SELECT email, name FROM directory_students WHERE ${words.map(() => "(lower(COALESCE(name, '')) LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\')").join(" AND ")}
     ORDER BY active DESC, name LIMIT 20`,
  ).all(...words.flatMap((w) => [w, w])) as { email: string; name: string | null }[];
  const seen = new Set(dir.map((d) => d.email));
  const extra = db.prepare(
    `SELECT email FROM (SELECT DISTINCT email FROM ai_prompts WHERE email LIKE ? ESCAPE '\\' UNION SELECT DISTINCT email FROM filter_searches WHERE email LIKE ? ESCAPE '\\')
     ORDER BY email LIMIT 20`,
  ).all(l, l) as { email: string }[];
  const out = [...dir.map((d) => ({ email: d.email, name: d.name ?? "" })), ...extra.filter((e) => !seen.has(e.email)).map((e) => ({ email: e.email, name: "" }))].slice(0, 20);
  const n = (t: string) => db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE email = ?`);
  const np = n("ai_prompts"), ns = n("filter_searches");
  return out.map((s) => ({ ...s, prompts: (np.get(s.email) as { n: number }).n, searches: (ns.get(s.email) as { n: number }).n }));
}

/** The student's name from the directory, or "". */
const nameOf = (email: string) => (db.prepare("SELECT name FROM directory_students WHERE email = ?").get(email) as { name: string | null } | undefined)?.name ?? "";

const TIMELINE = `
  SELECT 'ai' AS kind, p.id, p.at, p.site, p.text, p.flagged, cl.name AS className FROM ai_prompts p LEFT JOIN classes cl ON cl.id = p.class_id WHERE p.email = ?
  UNION ALL
  SELECT 'search' AS kind, s.id, s.at, s.engine AS site, s.query AS text, 0 AS flagged, NULL AS className FROM filter_searches s WHERE s.email = ?`;

/**
 * Everything kept for one student (an exact email), searches and AI chatbot messages together, newest first, 200 at a
 * time. `q` narrows to words, `from`/`to` to dates, `type` to "ai" or "search". `before` is "at:kind:id" from `next`.
 */
export function studentTimeline(o: { email: string; q?: string; from?: string; to?: string; type?: string; before?: string; limit?: number }) {
  const email = normEmail(String(o.email ?? ""));
  if (!email.includes("@")) return null;
  const zone = aiSettings().timeZone;
  const limit = Math.max(1, Math.min(500, o.limit ?? 200));
  const parts: string[] = [];
  const args: any[] = [email, email];
  const q = String(o.q ?? "").trim().slice(0, 200);
  if (q) { parts.push(`lower(text) LIKE ? ESCAPE '\\'`); args.push(like(q)); }
  if (o.type === "ai" || o.type === "search") { parts.push("kind = ?"); args.push(o.type); }
  if (o.from && DAY.test(o.from)) { parts.push("at >= ?"); args.push(zoneMidnight(o.from, zone)); }
  if (o.to && DAY.test(o.to)) {
    const [y, m, d] = o.to.split("-").map(Number);
    parts.push("at < ?"); args.push(zoneMidnight(new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10), zone));
  }
  const base = parts.length ? `WHERE ${parts.join(" AND ")}` : "";
  const counts = db.prepare(`SELECT kind, COUNT(*) AS n FROM (${TIMELINE}) ${base} GROUP BY kind`).all(...args) as { kind: string; n: number }[];
  const page = [...parts];
  const pargs = [...args];
  const m = /^(\d+):(ai|search):(\d+)$/.exec(String(o.before ?? ""));
  if (m) { page.push("(at < ? OR (at = ? AND (kind < ? OR (kind = ? AND id < ?))))"); pargs.push(+m[1], +m[1], m[2], m[2], +m[3]); }
  const rows = db.prepare(`SELECT * FROM (${TIMELINE}) ${page.length ? `WHERE ${page.join(" AND ")}` : ""} ORDER BY at DESC, kind DESC, id DESC LIMIT ?`)
    .all(...pargs, limit) as any[];
  const last = rows[rows.length - 1];
  return {
    email, name: nameOf(email),
    prompts: counts.find((c) => c.kind === "ai")?.n ?? 0, searches: counts.find((c) => c.kind === "search")?.n ?? 0,
    rows: rows.map((r) => ({ kind: r.kind, id: r.id, at: r.at, site: r.site, siteName: r.kind === "ai" ? aiSiteFor(r.site)?.name ?? r.site : String(r.site).replace(/^www\./, ""),
      text: r.text, flagged: !!r.flagged, className: r.className ?? "" })),
    next: rows.length === limit && last ? `${last.at}:${last.kind}:${last.id}` : null,
  };
}

/** One student's searches and AI chatbot messages in one CSV, oldest first. */
export function exportStudentCsv(o: { email: string; q?: string; from?: string; to?: string; type?: string }): { stream: Readable; filename: string } | null {
  const email = normEmail(String(o.email ?? ""));
  if (!email.includes("@")) return null;
  const zone = aiSettings().timeZone;
  const at = localParts(zone);
  const name = nameOf(email);
  function* lines(): Generator<string> {
    yield "\uFEFF";
    yield csvLine(["Date", "Time", "Time zone", "Student email", "Student name", "Type", "Site", "Searched for or sent to AI", "Class", "Flagged by safety check"]);
    // Walk the timeline backwards a page at a time, then write it oldest first.
    const all: any[] = [];
    let before: string | undefined;
    for (;;) {
      const t = studentTimeline({ ...o, email, before, limit: 500 })!;
      all.push(...t.rows);
      if (!t.next) break;
      before = t.next;
    }
    for (const r of all.reverse()) {
      const [d, tm] = at(r.at);
      yield csvLine([d, tm, zone, email, name, r.kind === "ai" ? "AI chatbot" : "Search", r.siteName, r.text, r.className, r.kind === "ai" ? (r.flagged ? "yes" : "no") : ""]);
    }
  }
  return { stream: Readable.from(lines()), filename: `student-history-${email.replace(/@.*/, "").replace(/[^a-z0-9._-]+/g, "_")}-${at(Date.now())[0]}.csv` };
}

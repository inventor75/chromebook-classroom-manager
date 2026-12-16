// counselor.ts: the Alerts page, for counselors (role "counselor") and admins. Nothing else is open to a counselor:
// no classes, live view, modes, users, Settings or Filters (auth.ts requireUser turns them away).
//
// Two kinds of alert, each one a row someone can mark handled (table alert_reviews, migration 21):
//   - "concern": a row of concerning_log (concerning.ts): a search or page title that matched a word list, or a
//     search the AI check (ai-check.ts) flagged.
//   - "blocked": a blocked try (filter_events kind 'blocked', filtering.ts) that is flagged because the site is on a
//     sensitive online block list (SENSITIVE_LISTS below, only lists the school switched on), or because its address
//     contains a word from the concerning-content word lists. Ordinary blocks (games, video...) never show up here.
// HTTP side: routes.ts /api/alerts* (requireCounselor).
import { db } from "./db.js";
import { allConcerningWords, listConcerning } from "./concerning.js";
import { listsContaining } from "./online-lists.js";

/** Online block lists (catalog keys, online-lists.ts) whose blocked tries a counselor should see, and their label. */
export const SENSITIVE_LISTS: Record<string, string> = {
  "ut1:adult": "Adult",
  "ut1:mixed_adult": "Adult",
  "hagezi:nsfw": "Adult",
  "ut1:dating": "Dating",
  "ut1:gambling": "Gambling",
  "hagezi:gambling.medium": "Gambling",
  "ut1:drogue": "Drugs",
  "ut1:agressif": "Hate and violence",
};

export type AlertKind = "concern" | "blocked";
interface Review { by: string; at: number; note: string }

function reviewsFor(kind: AlertKind, ids: number[]): Map<number, Review> {
  const out = new Map<number, Review>();
  for (let i = 0; i < ids.length; i += 500) {
    const part = ids.slice(i, i + 500);
    const rs = db.prepare(`SELECT ref_id AS id, by, at, note FROM alert_reviews WHERE kind = ? AND ref_id IN (${part.map(() => "?").join(",")})`)
      .all(kind, ...part) as unknown as ({ id: number } & Review)[];
    for (const r of rs) out.set(r.id, { by: r.by, at: r.at, note: r.note });
  }
  return out;
}

export interface ListOpts { before?: number; email?: string; open?: boolean; limit?: number }

/** Concerning searches and titles (and AI flags), newest first. `open` leaves out the ones marked handled. */
export function listConcernAlerts(o: ListOpts = {}) {
  const limit = Math.max(1, Math.min(200, o.limit ?? 100));
  const out: any[] = [];
  let before = o.before;
  // Page through the log until there are enough rows (open only skips handled ones).
  for (let pass = 0; pass < 20 && out.length < limit; pass++) {
    const rows = listConcerning({ limit: 200, before, email: o.email }) as any[];
    if (!rows.length) { before = undefined; break; }
    const rv = reviewsFor("concern", rows.map((r) => r.id));
    for (const r of rows) {
      before = r.at;
      const review = rv.get(r.id) ?? null;
      if (o.open && review) continue;
      out.push({ ...r, review });
      if (out.length >= limit) break;
    }
    if (rows.length < 200 && out.length < limit) { before = undefined; break; }
  }
  return { rows: out, next: out.length >= limit ? before ?? null : null };
}

// ---------- which blocked tries are flagged ----------
export function sensitiveListIds(): Map<number, string> {
  const keys = Object.keys(SENSITIVE_LISTS);
  const rs = db.prepare(`SELECT id, key FROM online_lists WHERE enabled = 1 AND key IN (${keys.map(() => "?").join(",")})`).all(...keys) as { id: number; key: string }[];
  return new Map(rs.map((r) => [r.id, SENSITIVE_LISTS[r.key]]));
}

/** The words of an address as one spaced, lower-case string: "https://x.com/how-to_die?q=a+b" -> "x com how to die q a b". */
export function addressWords(url: string): string {
  let s = url;
  try { s = decodeURIComponent(url); } catch { /* keep it as it is */ }
  return s.toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/[^\p{L}\p{N}']+/gu, " ").trim();
}

/** Every run of 1 to 6 words, to look up phrases from the word lists. */
function phrases(text: string): string[] {
  const w = text.split(" ").filter(Boolean).slice(0, 80);
  const out: string[] = [];
  for (let i = 0; i < w.length; i++) for (let n = 1; n <= 6 && i + n <= w.length; n++) out.push(w.slice(i, i + n).join(" "));
  return out;
}

export interface Flag { why: "list" | "word"; category: string; match: string }

/** Why a blocked try is worth a counselor's look, or null. Exported for tests. */
export function flagBlocked(host: string, url: string, lists: Map<number, string>, words: Map<string, string>, hostCache = new Map<string, Flag | null>()): Flag | null {
  if (host && lists.size) {
    if (!hostCache.has(host)) {
      const hit = listsContaining(host, [...lists.keys()])[0];
      hostCache.set(host, hit ? { why: "list", category: lists.get(hit.id)!, match: hit.domain } : null);
    }
    const f = hostCache.get(host);
    if (f) return f;
  }
  if (words.size && url) {
    for (const p of phrases(addressWords(url))) {
      const cat = words.get(p);
      if (cat) return { why: "word", category: cat, match: p };
    }
  }
  return null;
}

const SCAN_MAX = 20_000; // blocked tries looked at per request, so one page load stays quick

/** Flagged blocked tries, newest first. `before` is a filter_events id. */
export function listBlockedAlerts(o: ListOpts = {}) {
  const limit = Math.max(1, Math.min(200, o.limit ?? 100));
  const lists = sensitiveListIds();
  const words = allConcerningWords();
  const cache = new Map<string, Flag | null>();
  const out: any[] = [];
  let before = o.before ?? null;
  let scanned = 0;
  let done = false;
  const page = db.prepare(
    `SELECT id, at, email, host, url FROM filter_events WHERE kind = 'blocked' AND (? IS NULL OR id < ?) AND (? = '' OR email = ?)
     ORDER BY id DESC LIMIT 1000`,
  );
  while (out.length < limit && scanned < SCAN_MAX) {
    const rows = page.all(before, before, o.email ?? "", o.email ?? "") as { id: number; at: number; email: string; host: string; url: string }[];
    if (!rows.length) { done = true; break; }
    const hits: { r: (typeof rows)[number]; f: Flag }[] = [];
    for (const r of rows) {
      scanned++;
      before = r.id;
      const f = flagBlocked(r.host, r.url, lists, words, cache);
      if (f) hits.push({ r, f });
    }
    const rv = reviewsFor("blocked", hits.map((h) => h.r.id));
    for (const { r, f } of hits) {
      const review = rv.get(r.id) ?? null;
      if (o.open && review) continue;
      out.push({ ...r, ...f, review });
      if (out.length >= limit) { before = r.id; break; }
    }
    if (rows.length < 1000) { done = out.length < limit; break; }
  }
  return { rows: out, next: done ? null : before, scanned };
}

/** Marks an alert handled (with an optional note), or not handled again. Returns false if there's no such alert. */
export function setHandled(kind: AlertKind, id: number, handled: boolean, by: string, note = "", now = Date.now()): boolean {
  const exists = kind === "concern"
    ? db.prepare("SELECT 1 FROM concerning_log WHERE id = ?").get(id)
    : db.prepare("SELECT 1 FROM filter_events WHERE id = ? AND kind = 'blocked'").get(id);
  if (!exists) return false;
  if (handled) {
    db.prepare("INSERT INTO alert_reviews (kind, ref_id, by, at, note) VALUES (?, ?, ?, ?, ?) ON CONFLICT (kind, ref_id) DO UPDATE SET by = excluded.by, at = excluded.at, note = excluded.note")
      .run(kind, id, by, now, String(note ?? "").replace(/\s+/g, " ").trim().slice(0, 300));
  } else {
    db.prepare("DELETE FROM alert_reviews WHERE kind = ? AND ref_id = ?").run(kind, id);
  }
  return true;
}

/** Open concerning alerts in the last 7 days, for the number on the Alerts tab. */
export function openConcernCount(now = Date.now()): number {
  return Number((db.prepare(
    `SELECT COUNT(*) AS n FROM concerning_log c LEFT JOIN alert_reviews r ON r.kind = 'concern' AND r.ref_id = c.id
     WHERE c.at >= ? AND r.ref_id IS NULL`,
  ).get(now - 7 * 86_400_000) as { n: number }).n);
}

/** Review rows whose alert was pruned (concerning_log and filter_events keep only so many days). index.ts, every 6 hours. */
export function pruneReviews() {
  db.exec(`DELETE FROM alert_reviews WHERE kind = 'concern' AND ref_id NOT IN (SELECT id FROM concerning_log);
           DELETE FROM alert_reviews WHERE kind = 'blocked' AND ref_id NOT IN (SELECT id FROM filter_events);`);
}

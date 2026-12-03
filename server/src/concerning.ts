// Concerning-content flags (self-harm, violence and similar).
//
// The extension matches what a student SEARCHES for (and, if the admin allows it, page titles) against the word lists
// below and reports only a match: which list, which word, the page address and title. It never reads page text or what
// a student types. A match does NOT block anything. The class teacher's screen only lights up red with a generic
// "concerning content" mark; the details (words, address, title) go to the admin-only log kept here.
import { db } from "./db.js";
import { getSetting, setSetting } from "./config.js";

export type Terms = Record<string, string[]>;

/** A starting point only. A counselor or administrator should review and edit it in Settings. */
export const DEFAULT_TERMS: Terms = {
  "Self-harm": ["kill myself", "suicide", "suicidal", "how to die", "end my life", "want to die", "self harm", "cut myself", "hurt myself"],
  "Violence": ["school shooting", "shoot up", "make a bomb", "build a bomb", "kill my teacher", "kill everyone", "bring a gun to school"],
  "Abuse or danger": ["being abused", "he hits me", "she hits me", "i am being bullied", "i was raped", "sexually abused"],
  "Drugs": ["buy drugs", "how to get high", "buy weed", "buy pills online", "fentanyl"],
};

export interface ConcerningSettings { enabled: boolean; includeTitles: boolean; retentionDays: number; terms: Terms }

export function cleanTerms(raw: unknown): Terms {
  const out: Terms = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [cat, list] of Object.entries(raw as Record<string, unknown>).slice(0, 12)) {
    const name = String(cat).trim().slice(0, 40);
    const arr = Array.isArray(list) ? list : String(list ?? "").split("\n");
    const words = [...new Set(arr.map((w) => String(w).toLowerCase().replace(/\s+/g, " ").trim()).filter((w) => w.length >= 3 && w.length <= 60))].slice(0, 300);
    if (name && words.length) out[name] = words;
  }
  return out;
}

export function concerningSettings(): ConcerningSettings {
  let terms = DEFAULT_TERMS;
  try {
    const saved = getSetting("concerning.terms");
    if (saved) terms = cleanTerms(JSON.parse(saved));
  } catch { /* fall back to the defaults */ }
  const days = Number(getSetting("concerning.retentionDays") ?? 90);
  return {
    enabled: getSetting("concerning.enabled") === "1",
    includeTitles: getSetting("concerning.titles") === "1",
    retentionDays: Number.isFinite(days) ? Math.max(7, Math.min(730, Math.round(days))) : 90,
    terms,
  };
}

export function saveConcerningSettings(b: any) {
  if (b.enabled !== undefined) setSetting("concerning.enabled", b.enabled === true ? "1" : "0");
  if (b.includeTitles !== undefined) setSetting("concerning.titles", b.includeTitles === true ? "1" : "0");
  if (b.retentionDays !== undefined) setSetting("concerning.retentionDays", String(Math.max(7, Math.min(730, Math.round(Number(b.retentionDays) || 90)))));
  if (b.terms !== undefined) setSetting("concerning.terms", JSON.stringify(cleanTerms(b.terms)));
}

/** What an extension needs to do the matching (empty when the feature is off). */
export function rulesForExtension() {
  const s = concerningSettings();
  return s.enabled
    ? { enabled: true, titles: s.includeTitles, lists: Object.entries(s.terms).map(([cat, words]) => ({ cat, words })) }
    : { enabled: false, titles: false, lists: [] as { cat: string; words: string[] }[] };
}

export interface ConcerningHit { email: string; classId: number | null; category: string; term: string; source: string; url: string; title: string }

export function logConcerning(h: ConcerningHit, now = Date.now()) {
  db.prepare("INSERT INTO concerning_log (at, email, class_id, category, term, source, url, title) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(now, h.email, h.classId, h.category.slice(0, 40), h.term.slice(0, 60), h.source === "title" ? "title" : "search", h.url.slice(0, 500), h.title.slice(0, 200));
}

export function listConcerning(opts: { limit?: number; before?: number; email?: string } = {}) {
  const limit = Math.max(1, Math.min(500, opts.limit ?? 100));
  const rows = db
    .prepare(
      `SELECT c.id, c.at, c.email, c.class_id AS classId, cl.name AS className, c.category, c.term, c.source, c.url, c.title
       FROM concerning_log c LEFT JOIN classes cl ON cl.id = c.class_id
       WHERE (? IS NULL OR c.at < ?) AND (? IS NULL OR c.email = ?)
       ORDER BY c.at DESC LIMIT ?`,
    )
    .all(opts.before ?? null, opts.before ?? null, opts.email ?? null, opts.email ?? null, limit);
  return rows;
}

export function pruneConcerning(now = Date.now()) {
  const cutoff = now - concerningSettings().retentionDays * 86_400_000;
  return Number(db.prepare("DELETE FROM concerning_log WHERE at < ?").run(cutoff).changes);
}

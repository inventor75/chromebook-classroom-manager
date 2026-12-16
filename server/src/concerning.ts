// concerning.ts: concerning-content flags (self-harm, violence and similar), shown to admins as "safety alerts".
//
// Flow: the admin's word lists (Settings) + imported lists (below) -> rulesForExtension() -> index.ts sends
// {type:"concerning", enabled, titles, lists} to every Chromebook (sendConcerningRules) -> the extension matches
// searches/titles (extension/background.js) and reports {type:"concerning", cat, term, source, url, title} ->
// index.ts onConcerning (5-minute repeat filter) -> logConcerning() here, plus a red mark for watching teachers.
// HTTP side: routes.ts /api/settings/concerning*, /api/concerning (admins only).
//
// Debugging: no alerts arriving? Check concerning.enabled in Settings, that the Chromebook's extension is 0.10.0 or
// later (older ones never get the lists), and that the word is at least 3 characters (shorter ones are dropped by
// cleanTerms/parseTermList). An imported list with status "error" keeps its old words; the error shows next to it.
//
// The extension matches what a student SEARCHES for (and, if the admin allows it, page titles) against the word lists
// below and reports only a match: which list, which word, the page address and title. It never reads page text or what
// a student types (the one exception, off by default, is what a student sends to an AI chatbot: prompts.ts). A match
// does NOT block anything. The class teacher's screen only lights up red with a generic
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

/** Cleans {heading: [words]} from the Settings page: at most 12 headings, 300 words each, 3 to 60 characters per word. */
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

/** Current settings (keys concerning.* in the settings table). Uses DEFAULT_TERMS until an admin saves their own. */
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

/** Saves only the fields given. Callers must then re-send the lists to Chromebooks (concerningChanged in index.ts). */
export function saveConcerningSettings(b: any) {
  if (b.enabled !== undefined) setSetting("concerning.enabled", b.enabled === true ? "1" : "0");
  if (b.includeTitles !== undefined) setSetting("concerning.titles", b.includeTitles === true ? "1" : "0");
  if (b.retentionDays !== undefined) setSetting("concerning.retentionDays", String(Math.max(7, Math.min(730, Math.round(Number(b.retentionDays) || 90)))));
  if (b.terms !== undefined) setSetting("concerning.terms", JSON.stringify(cleanTerms(b.terms)));
}

/** What an extension needs to do the matching (empty when the feature is off). Imported lists are merged in. */
export function rulesForExtension() {
  const s = concerningSettings();
  if (!s.enabled) return { enabled: false, titles: false, lists: [] as { cat: string; words: string[] }[] };
  const merged = new Map<string, Set<string>>();
  for (const [cat, words] of Object.entries(s.terms)) merged.set(cat, new Set(words));
  for (const src of sourceTerms()) {
    const set = merged.get(src.category) ?? new Set<string>();
    for (const w of src.terms) if (set.size < MAX_LIST_WORDS) set.add(w);
    merged.set(src.category, set);
  }
  return { enabled: true, titles: s.includeTitles, lists: [...merged].slice(0, MAX_LISTS).map(([cat, words]) => ({ cat, words: [...words] })) };
}

/** Every word or phrase in use (Settings lists + imported lists), with its heading, whether or not the checks are on. */
export function allConcerningWords(): Map<string, string> {
  const out = new Map<string, string>();
  for (const [cat, words] of Object.entries(concerningSettings().terms)) for (const w of words) out.set(w, cat);
  for (const src of sourceTerms()) for (const w of src.terms) if (!out.has(w)) out.set(w, src.category);
  return out;
}

// ---------- imported word lists ----------
// An admin can add word lists from elsewhere: a web address the server downloads again every night, or a list pasted
// or uploaded once. Each one adds its words to a list heading. Format: one word or phrase per line; "#" starts a
// comment; for a CSV file the first column is used. Short words (under 3 letters) are skipped.
// Stored in table concerning_sources (terms as a JSON array). The extension gets them merged into the headings, so
// it never knows which list a word came from.
export const MAX_LIST_WORDS = 5000; // per heading, what the extension (0.16.0 and later) checks
const MAX_LISTS = 20;
const MAX_SOURCE_WORDS = 5000;

export interface ConcerningSource {
  id: number; name: string; category: string; url: string; count: number; updatedAt: number | null; status: string; error: string;
  createdBy: string; createdAt: number;
}
const toSource = (r: any): ConcerningSource => ({
  id: r.id, name: r.name, category: r.category, url: r.url, count: r.count, updatedAt: r.updated_at, status: r.status, error: r.error,
  createdBy: r.created_by, createdAt: r.created_at,
});
export class SourceError extends Error {}

/** Words from a downloaded or pasted list. */
export function parseTermList(text: string): string[] {
  const out = new Set<string>();
  for (let line of text.split(/\r?\n/)) {
    line = line.replace(/^\uFEFF/, "");
    if (/^\s*#/.test(line)) continue;
    // CSV: the first column (quoted or not)
    const m = /^\s*"((?:[^"]|"")*)"/.exec(line);
    let w = m ? m[1].replace(/""/g, '"') : line.includes(",") && !line.includes(" ,") ? line.split(",")[0] : line;
    w = w.toLowerCase().replace(/\s+/g, " ").trim();
    if (w.length >= 3 && w.length <= 60 && /\p{L}/u.test(w)) out.add(w);
    if (out.size >= MAX_SOURCE_WORDS) break;
  }
  return [...out];
}

/** Every imported list (without its words), for Settings. */
export function listSources(): ConcerningSource[] {
  return (db.prepare("SELECT * FROM concerning_sources ORDER BY category, name").all() as any[]).map(toSource);
}
/** One imported list's words (Settings shows them on request), or null if there is no such list. */
export function sourceWords(id: number): string[] | null {
  const r = db.prepare("SELECT terms FROM concerning_sources WHERE id = ?").get(id) as { terms: string } | undefined;
  return r ? JSON.parse(r.terms) : null;
}
function sourceTerms(): { category: string; terms: string[] }[] {
  return (db.prepare("SELECT category, terms FROM concerning_sources WHERE count > 0 ORDER BY id").all() as any[])
    .map((r) => ({ category: r.category, terms: JSON.parse(r.terms) as string[] }));
}

const cleanName = (s: unknown, max: number) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, max);
function cleanSourceUrl(raw: unknown): string {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  try {
    const u = new URL(s);
    if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error();
    return u.toString().slice(0, 500);
  } catch {
    throw new SourceError("That isn't a web address (it should start with https://).");
  }
}

/** Adds a list: from a web address (downloaded now and every night) or from pasted text. */
export async function addSource(b: any, actor: string, fetchImpl: typeof fetch = fetch, now = Date.now()): Promise<ConcerningSource> {
  const name = cleanName(b?.name, 80);
  const category = cleanName(b?.category, 40);
  if (!name) throw new SourceError("Give the list a name, for example where it comes from.");
  if (!category) throw new SourceError("Choose which list heading its words go under.");
  const url = cleanSourceUrl(b?.url);
  let terms: string[] = [];
  if (!url) {
    terms = parseTermList(String(b?.text ?? "").slice(0, 2_000_000));
    if (!terms.length) throw new SourceError("Paste the words (one per line), upload a file, or give a web address.");
  }
  const id = Number(db.prepare(
    "INSERT INTO concerning_sources (name, category, url, terms, count, updated_at, status, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(name, category, url, JSON.stringify(terms), terms.length, url ? null : now, url ? "waiting" : "ok", actor, now).lastInsertRowid);
  if (url) await refreshSource(id, fetchImpl);
  return listSources().find((x) => x.id === id)!;
}

/** Downloads a list again. On failure the old words stay and the error is shown next to the list. */
export async function refreshSource(id: number, fetchImpl: typeof fetch = fetch, now = Date.now()): Promise<void> {
  const r = db.prepare("SELECT url FROM concerning_sources WHERE id = ?").get(id) as { url: string } | undefined;
  if (!r?.url) return;
  try {
    const res = await fetchImpl(r.url, { headers: { "User-Agent": "classroom-manager-safety-alerts" }, signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`the site answered ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 5 * 1024 * 1024) throw new Error("the file is bigger than 5 MB");
    const terms = parseTermList(buf.toString("utf8"));
    if (!terms.length) throw new Error("no words found in the file");
    db.prepare("UPDATE concerning_sources SET terms = ?, count = ?, updated_at = ?, status = 'ok', error = '' WHERE id = ?")
      .run(JSON.stringify(terms), terms.length, now, id);
  } catch (e) {
    db.prepare("UPDATE concerning_sources SET status = 'error', error = ? WHERE id = ?").run(String((e as Error).message ?? e).slice(0, 300), id);
  }
}

export function deleteSource(id: number): boolean {
  return db.prepare("DELETE FROM concerning_sources WHERE id = ?").run(id).changes > 0;
}

/**
 * Lists from web addresses are downloaded again every night, at about 3 AM server time (checked every 10 minutes,
 * once per day; "server time" is the container's time zone, UTC in Docker unless TZ is set). index.ts starts it.
 */
export function startSourceScheduler(onChange: () => void) {
  let last = "";
  setInterval(async () => {
    const d = new Date();
    const day = d.toDateString();
    if (d.getHours() !== 3 || last === day) return;
    last = day;
    const ids = (db.prepare("SELECT id FROM concerning_sources WHERE url != ''").all() as { id: number }[]).map((r) => r.id);
    if (!ids.length) return;
    for (const id of ids) await refreshSource(id);
    onChange();
  }, 10 * 60_000).unref();
}

export interface ConcerningHit { email: string; classId: number | null; category: string; term: string; source: string; url: string; title: string; promptId?: number | null }

// ---------- the admin-only log ----------
/** Stores one match (table concerning_log). Called from index.ts onConcerning, after its repeat and rate checks. */
export function logConcerning(h: ConcerningHit, now = Date.now()) {
  // source: "search", "title", "ai" (the AI check of a search) or "prompt" (an AI chatbot prompt, prompts.ts; its
  // whole text is in ai_prompts, prompt_id).
  db.prepare("INSERT INTO concerning_log (at, email, class_id, category, term, source, url, title, prompt_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(now, h.email, h.classId, h.category.slice(0, 40), h.term.slice(0, 60), ["title", "ai", "prompt"].includes(h.source) ? h.source : "search",
      h.url.slice(0, 500), h.title.slice(0, 200), h.promptId ?? null);
}

/** Newest first, paged with `before` (a time), optionally for one student. */
export function listConcerning(opts: { limit?: number; before?: number; email?: string } = {}) {
  const limit = Math.max(1, Math.min(500, opts.limit ?? 100));
  const rows = db
    .prepare(
      `SELECT c.id, c.at, c.email, c.class_id AS classId, cl.name AS className, c.category, c.term, c.source, c.url, c.title,
              p.text AS prompt
       FROM concerning_log c LEFT JOIN classes cl ON cl.id = c.class_id LEFT JOIN ai_prompts p ON p.id = c.prompt_id
       WHERE (? IS NULL OR c.at < ?) AND (? IS NULL OR c.email = ?)
       ORDER BY c.at DESC LIMIT ?`,
    )
    .all(opts.before ?? null, opts.before ?? null, opts.email ?? null, opts.email ?? null, limit);
  return rows;
}

/** Deletes log rows older than the retention set in Settings (7 to 730 days). index.ts runs it every 6 hours. */
export function pruneConcerning(now = Date.now()) {
  const cutoff = now - concerningSettings().retentionDays * 86_400_000;
  return Number(db.prepare("DELETE FROM concerning_log WHERE at < ?").run(cutoff).changes);
}

// prompts.ts: what students send to AI chatbots (ChatGPT, Claude, Gemini, Copilot...), checked for safety alerts.
//
// OFF BY DEFAULT. Before an admin turns it on (Settings -> Safety alerts -> AI chatbot prompts), the school must tell
// students and parents that messages sent to AI chatbots on school Chromebooks are read and checked, for example in
// the acceptable use policy, and follow its district's rules. The Settings page says so next to the switch.
//
// Flow: the server tells each Chromebook {type:"aiPrompts", on} (index.ts sendPromptState) -> extension/aiprompts.js,
// a content script that runs only on the sites in AI_SITES, reads the message box when the student presses Enter or
// the send button (one message, never keystrokes, never the chatbot's answer) -> background.js -> {type:"aiPrompt",
// site, text} -> index.ts onAiPrompt -> savePrompt() here, which stores it and checks it against the safety-alert
// word lists right away. The AI check (ai-check.ts runAiCheck) then scores new prompts with the same checker as
// searches (local AI or OpenAI moderation). A prompt that either check flags becomes a safety alert (concerning_log,
// source "prompt", prompt_id) on the Alerts page, which only admins and counselors can open. Teachers see nothing:
// not even the red mark a concerning search gives.
//
// Kept: every prompt, for the number of days an admin sets (Settings -> Safety alerts -> AI chatbot prompts, "Keep
// the history"), forever by default, so the school has the raw record of how students use AI (Dec 17: Brandon's
// school builds parent reports from it). Admins and counselors search them on the Alerts page ("AI chatbot history"
// tab); admins can export them as CSV (records.ts). Turning the feature off stops recording but keeps what was
// recorded. A prompt that is part of a safety alert is kept as long as the alert, even past the days set here.
import { db } from "./db.js";
import { getSetting, setSetting } from "./config.js";
import { allConcerningWords, logConcerning } from "./concerning.js";
import { KEEP_CHOICES, cleanKeepDays } from "./keep.js";

/**
 * The AI chat sites checked. Must match the "matches" of aiprompts.js in extension/manifest.json (a test checks).
 * A site counts with every subdomain (www.perplexity.ai is perplexity.ai). Path prefixes are for sites that host a
 * chatbot under one part of a bigger site.
 */
export const AI_SITES: { host: string; path?: string; name: string }[] = [
  { host: "chatgpt.com", name: "ChatGPT" },
  { host: "chat.openai.com", name: "ChatGPT" },
  { host: "claude.ai", name: "Claude" },
  { host: "gemini.google.com", name: "Gemini" },
  { host: "aistudio.google.com", name: "Google AI Studio" },
  { host: "copilot.microsoft.com", name: "Copilot" },
  { host: "perplexity.ai", name: "Perplexity" },
  { host: "character.ai", name: "Character.AI" },
  { host: "poe.com", name: "Poe" },
  { host: "chat.deepseek.com", name: "DeepSeek" },
  { host: "grok.com", name: "Grok" },
  { host: "meta.ai", name: "Meta AI" },
  { host: "chat.mistral.ai", name: "Mistral" },
  { host: "huggingface.co", path: "/chat", name: "HuggingChat" },
  { host: "pi.ai", name: "Pi" },
  { host: "you.com", name: "You.com" },
  { host: "chat.qwen.ai", name: "Qwen" },
];
/** The site a host belongs to, or null if it isn't an AI chat site we check. */
export function aiSiteFor(host: unknown): (typeof AI_SITES)[number] | null {
  const h = String(host ?? "").toLowerCase().replace(/\.$/, "");
  return AI_SITES.find((s) => h === s.host || h.endsWith("." + s.host)) ?? null;
}

export const MAX_PROMPT = 4000; // characters kept of one prompt
export const PROMPT_VERSION = "0.23.0"; // first extension that sends prompts

// ---------- settings (settings table: prompts.enabled "1"/"0", prompts.retainDays: 0 = forever) ----------
// prompts.keepDays (1 to 30, the old "delete unflagged after" setting before Dec 17) is no longer read.
export interface PromptSettings { enabled: boolean; keepDays: number }
export function promptSettings(): PromptSettings {
  return { enabled: getSetting("prompts.enabled") === "1", keepDays: cleanKeepDays(getSetting("prompts.retainDays"), 0) };
}
/** Saves the fields given. Turning it off stops recording; nothing already kept is deleted. */
export function savePromptSettings(b: any, now = Date.now()): PromptSettings {
  if (b?.enabled !== undefined) setSetting("prompts.enabled", b.enabled === true ? "1" : "0");
  if (b?.keepDays !== undefined) setSetting("prompts.retainDays", String(cleanKeepDays(b.keepDays, 0)));
  prunePrompts(now);
  return promptSettings();
}
/** What the Settings page shows: the settings, the sites, and counts only (the text is on the Alerts page). */
export function promptSettingsForPage(now = Date.now()) {
  const c = db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(flagged), 0) AS f FROM ai_prompts WHERE at >= ?").get(now - 7 * 86_400_000) as { n: number; f: number };
  const all = db.prepare("SELECT COUNT(*) AS n, MIN(at) AS first FROM ai_prompts").get() as { n: number; first: number | null };
  return { ...promptSettings(), keepChoices: KEEP_CHOICES, sites: AI_SITES.map((s) => s.path ? `${s.host}${s.path}` : s.host), lastWeek: Number(c.n),
    flaggedLastWeek: Number(c.f), kept: Number(all.n), firstAt: all.first, extensionVersion: PROMPT_VERSION };
}

// ---------- word lists ----------
/** The words of a text, lower case, punctuation as spaces (like the extension's normText). */
export const textWords = (t: string) => String(t ?? "").toLowerCase().replace(/[^\p{L}\p{N}']+/gu, " ").trim().split(" ").filter(Boolean);
let wordCache: { at: number; words: Map<string, string> } | null = null;
const listWords = (now: number) => {
  if (!wordCache || now - wordCache.at > 60_000) wordCache = { at: now, words: allConcerningWords() };
  return wordCache.words;
};
/** Forget the cached word lists (they changed). */
export const wordListsChanged = () => { wordCache = null; };
/** The first word-list phrase (1 to 6 words) in the text, with its list heading, or null. */
export function matchWords(text: string, words: Map<string, string>): { term: string; category: string } | null {
  if (!words.size) return null;
  const w = textWords(text);
  for (let i = 0; i < w.length; i++) {
    let p = "";
    for (let n = 0; n < 6 && i + n < w.length; n++) {
      p = n ? `${p} ${w[i + n]}` : w[i];
      const cat = words.get(p);
      if (cat) return { term: p, category: cat };
    }
  }
  return null;
}

// ---------- storing ----------
/** Cleans a prompt from the extension: text only, spaces squeezed, at most MAX_PROMPT characters. */
export const cleanPrompt = (t: unknown) => String(t ?? "").replace(/\u0000/g, "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim().slice(0, MAX_PROMPT);

/**
 * Stores a prompt and checks it against the word lists. Returns its id and whether it was flagged, or null if the
 * feature is off, the site isn't one we check, or the text is empty.
 */
export function savePrompt(p: { email: string; classId: number | null; site: unknown; text: unknown }, now = Date.now()): { id: number; flagged: boolean } | null {
  if (!promptSettings().enabled) return null;
  const site = aiSiteFor(p.site);
  const text = cleanPrompt(p.text);
  if (!site || text.length < 2 || !p.email) return null;
  const host = String(p.site).toLowerCase().slice(0, 100);
  const id = Number(db.prepare("INSERT INTO ai_prompts (at, email, class_id, site, text) VALUES (?, ?, ?, ?, ?)").run(now, p.email, p.classId, host, text).lastInsertRowid);
  const hit = matchWords(text, listWords(now));
  if (hit) flagPrompt(id, hit.category, hit.term, now);
  return { id, flagged: !!hit };
}

/** Makes a safety alert for a stored prompt (word list or AI check). Each prompt alerts once per way it was flagged. */
export function flagPrompt(id: number, category: string, term: string, now = Date.now()) {
  const r = db.prepare("SELECT email, class_id AS classId, site, text FROM ai_prompts WHERE id = ?").get(id) as { email: string; classId: number | null; site: string; text: string } | undefined;
  if (!r) return;
  const ai = term.startsWith("AI ");
  const dup = db.prepare(`SELECT 1 FROM concerning_log WHERE prompt_id = ? AND (term LIKE 'AI %') = ?`).get(id, ai ? 1 : 0);
  if (dup) return;
  db.prepare("UPDATE ai_prompts SET flagged = 1 WHERE id = ?").run(id);
  logConcerning({ email: r.email, classId: r.classId, category, term, source: "prompt", url: `https://${r.site}`, title: r.text, promptId: id }, now);
}

/** New prompts for the AI check: those after `afterId`, oldest first. */
export function promptsAfter(afterId: number, limit: number) {
  return db.prepare("SELECT id, text FROM ai_prompts WHERE id > ? ORDER BY id LIMIT ?").all(afterId, limit) as { id: number; text: string }[];
}
export const maxPromptId = () => (db.prepare("SELECT COALESCE(MAX(id), 0) AS m FROM ai_prompts").get() as { m: number }).m;

/**
 * Deletes prompts older than the days set (none when it is "forever", the default), except ones that are part of a
 * safety alert still on the Alerts page. index.ts, hourly.
 */
export function prunePrompts(now = Date.now()) {
  const { keepDays } = promptSettings();
  if (!keepDays) return 0;
  return Number(db.prepare("DELETE FROM ai_prompts WHERE at < ? AND id NOT IN (SELECT prompt_id FROM concerning_log WHERE prompt_id IS NOT NULL)")
    .run(now - keepDays * 86_400_000).changes);
}

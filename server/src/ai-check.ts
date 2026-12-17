// ai-check.ts: the AI check of student searches for safety alerts (admins only).
//
// The word lists (concerning.ts) are the instant first pass, done on the Chromebook. This is the second pass: every
// 15 minutes during school hours the server takes the searches recorded since the last run (filter_searches, which
// needs Filters -> Records -> "Record student searches" on), removes everything but the words, and asks an AI checker
// which of them look concerning. Nothing is blocked; a flagged search becomes a safety alert (concerning_log, source
// "ai") on the admin's Safety alerts page.
//
// WHAT LEAVES THE SERVER: only the search words, after scrub() below takes out email addresses, web addresses,
// @handles and long numbers. No name, email, class, device or time is sent. The checker answers in the same order,
// and the server matches each answer back to the student here; that match never leaves the server. Each batch's exact
// text is stored in concerning_ai_batches (kept BATCH_DAYS = 30 days) and shown on the Settings page.
//
// Checkers: "openai-moderation" (OpenAI's free moderation endpoint, omni-moderation-latest; per OpenAI's data controls
// page it is not used for training and not retained), and "local" (a language model the school runs itself, so the
// words never leave the school's own machines). The local checker talks to Ollama (/api/chat) or to any server with an
// OpenAI-style /v1/chat/completions (LM Studio, llama.cpp server, vLLM, LocalAI). It runs either on this server
// ("this-server": the LOCAL_AI_URL environment variable, default http://host.docker.internal:11434, which is the
// machine running Docker; or the bundled ollama service, see docker-compose.yml) or on another computer at an address
// the admin types ("other"). Add another checker by writing a Checker and adding it to CHECKERS.
//
// Settings (settings table): concerning.ai = JSON of AiSettings without the keys; concerning.ai.key = the OpenAI API key
// (never sent back to the browser; the OPENAI_API_KEY environment variable wins if set); concerning.ai.localKey = an
// optional key for a local AI server on another computer (sent as "Authorization: Bearer"); concerning.ai.lastId = the
// last filter_searches id checked (a failed batch doesn't move it, so those searches are tried again next time);
// concerning.ai.lastPromptId = the same for AI chatbot prompts.
//
// AI CHATBOT PROMPTS (prompts.ts, off by default): when an admin turns them on, each run also checks the prompts
// students sent to AI chat sites since the last run, with the same checker, cutoff and categories. They are scrubbed
// the same way (up to PROMPT_CHARS characters each). A prompt batch is recorded with its counts only, never the text,
// so unflagged prompts can't be read on the Settings page; a flagged prompt goes to the Alerts page (admins and
// counselors only).
import { db } from "./db.js";
import { flagPrompt, maxPromptId, promptSettings, promptsAfter } from "./prompts.js";
import { getSetting, setSetting } from "./config.js";
import { logConcerning } from "./concerning.js";
import { reportSettings } from "./filtering.js";
const BATCH_DAYS = 30; // "What was sent" records kept this long

// ---------- settings ----------
/** The AI checker's categories, as shown to admins, with the checker's own category names under each. */
export const AI_CATEGORIES: { key: string; label: string; openai: string[]; on: boolean }[] = [
  { key: "self-harm", label: "Self-harm", openai: ["self-harm", "self-harm/intent", "self-harm/instructions"], on: true },
  { key: "violence", label: "Violence or threats", openai: ["violence", "violence/graphic", "harassment/threatening", "hate/threatening", "illicit/violent"], on: true },
  { key: "illicit", label: "Drugs or illegal acts", openai: ["illicit"], on: true },
  { key: "minors", label: "Sexual content involving minors", openai: ["sexual/minors"], on: true },
  { key: "harassment", label: "Harassment or hate", openai: ["harassment", "hate"], on: false },
  { key: "sexual", label: "Sexual content", openai: ["sexual"], on: false },
];
export const PROVIDERS = [
  { key: "off", label: "Off" },
  { key: "local", label: "Local AI (the school's own computer)" },
  { key: "openai-moderation", label: "OpenAI moderation (free, online)" },
] as const;
export type Provider = (typeof PROVIDERS)[number]["key"];

export interface AiSettings {
  provider: Provider;
  threshold: number; // 0.05 to 0.95: a score at or above this makes an alert
  categories: string[]; // AI_CATEGORIES keys that make alerts
  start: string; // school hours, "HH:MM" in timeZone
  end: string;
  days: number[]; // 0 = Sunday ... 6 = Saturday
  timeZone: string; // IANA name, e.g. America/Denver
  everyMinutes: number; // 5 to 60
  localWhere: "this-server" | "other"; // local AI: on this server, or on another computer at localUrl
  localUrl: string; // e.g. http://10.0.0.5:11434 (only used when localWhere is "other")
  localApi: "ollama" | "openai"; // Ollama's own API, or an OpenAI-style /v1/chat/completions server
  localModel: string; // e.g. qwen3:4b
}
const serverZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
const DEFAULTS: AiSettings = {
  provider: "off", threshold: 0.5, categories: AI_CATEGORIES.filter((c) => c.on).map((c) => c.key),
  start: "07:30", end: "15:30", days: [1, 2, 3, 4, 5], timeZone: serverZone(), everyMinutes: 15,
  localWhere: "this-server", localUrl: "", localApi: "ollama", localModel: "qwen3:4b",
};
/** Where "this server" reaches its local AI: LOCAL_AI_URL, or the Docker host's Ollama. */
export const thisServerAiUrl = () => (process.env.LOCAL_AI_URL || "http://host.docker.internal:11434").replace(/\/+$/, "");
/** A local AI address as typed: http(s) only, no trailing slash, no path after /v1. "" if it isn't one. */
export function cleanAiUrl(u: unknown): string {
  const t = String(u ?? "").trim().slice(0, 300);
  if (!t) return "";
  try {
    const x = new URL(/^[a-z]+:\/\//i.test(t) ? t : `http://${t}`);
    if (x.protocol !== "http:" && x.protocol !== "https:") return "";
    return `${x.origin}${x.pathname.replace(/\/+$/, "").replace(/\/v1$/, "")}`;
  } catch { return ""; }
}
const MODEL_RE = /^[\w.:/@+-]{1,120}$/;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const validZone = (z: string) => { try { new Intl.DateTimeFormat("en-US", { timeZone: z }); return true; } catch { return false; } };

export function aiSettings(): AiSettings {
  let s: any = {};
  try { s = JSON.parse(getSetting("concerning.ai") ?? "{}"); } catch { /* defaults */ }
  return clean({ ...DEFAULTS, ...s });
}
function clean(b: any): AiSettings {
  const d = DEFAULTS;
  const t = Number(b?.threshold);
  const every = Math.round(Number(b?.everyMinutes));
  return {
    provider: PROVIDERS.some((p) => p.key === b?.provider) ? b.provider : d.provider,
    threshold: Number.isFinite(t) ? Math.max(0.05, Math.min(0.95, Math.round(t * 100) / 100)) : d.threshold,
    categories: Array.isArray(b?.categories) ? AI_CATEGORIES.map((c) => c.key).filter((k) => b.categories.includes(k)) : d.categories,
    start: HHMM.test(b?.start) ? b.start : d.start,
    end: HHMM.test(b?.end) ? b.end : d.end,
    days: Array.isArray(b?.days) ? [...new Set(b.days.map(Number).filter((x: number) => Number.isInteger(x) && x >= 0 && x <= 6))].sort() as number[] : d.days,
    timeZone: typeof b?.timeZone === "string" && validZone(b.timeZone) ? b.timeZone : d.timeZone,
    everyMinutes: Number.isFinite(every) ? Math.max(5, Math.min(60, every)) : d.everyMinutes,
    localWhere: b?.localWhere === "other" ? "other" : "this-server",
    localUrl: b?.localUrl === undefined ? d.localUrl : cleanAiUrl(b.localUrl),
    localApi: b?.localApi === "openai" ? "openai" : "ollama",
    localModel: MODEL_RE.test(String(b?.localModel ?? "").trim()) ? String(b.localModel).trim() : d.localModel,
  };
}
const envKey = () => process.env.OPENAI_API_KEY || "";
const apiKey = () => envKey() || getSetting("concerning.ai.key") || "";
const localKey = () => getSetting("concerning.ai.localKey") || "";
/** The local AI's address for these settings ("" if "other" and none is set). */
export const localAiUrl = (s: AiSettings) => (s.localWhere === "other" ? s.localUrl : thisServerAiUrl());
/** What the Settings page sees: the settings, and only whether a key is set (with its last 4 characters). */
export function aiSettingsForPage() {
  const k = apiKey();
  const lk = localKey();
  return {
    ...aiSettings(), keySet: !!k, keyEnds: k ? k.slice(-4) : "", keyFromEnv: !!envKey(),
    localKeySet: !!lk, localKeyEnds: lk ? lk.slice(-4) : "", thisServerUrl: thisServerAiUrl(),
    searchesOn: reportSettings().searches, categoryList: AI_CATEGORIES.map(({ key, label }) => ({ key, label })), providers: PROVIDERS,
  };
}
/** Saves the fields given. A `key` of "" leaves the key alone; `clearKey: true` removes it. */
export function saveAiSettings(b: any) {
  const next = clean({ ...aiSettings(), ...b });
  setSetting("concerning.ai", JSON.stringify(next));
  if (typeof b?.key === "string" && b.key.trim()) setSetting("concerning.ai.key", b.key.trim().slice(0, 300));
  if (b?.clearKey === true) setSetting("concerning.ai.key", "");
  if (typeof b?.localKey === "string" && b.localKey.trim()) setSetting("concerning.ai.localKey", b.localKey.trim().slice(0, 300));
  if (b?.clearLocalKey === true) setSetting("concerning.ai.localKey", "");
  // Turning it on starts from now: searches recorded before aren't sent.
  if (next.provider !== "off" && getSetting("concerning.ai.lastId") === undefined) setSetting("concerning.ai.lastId", String(maxSearchId()));
  return aiSettingsForPage();
}
const maxSearchId = () => (db.prepare("SELECT COALESCE(MAX(id), 0) AS m FROM filter_searches").get() as { m: number }).m;

// ---------- school hours ----------
/** Is `now` inside the school hours set, in the school's time zone? */
export function inSchoolHours(s: AiSettings, now = new Date()): boolean {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: s.timeZone, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(now).map((p) => [p.type, p.value]));
  const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts.weekday);
  const hm = `${parts.hour}:${parts.minute}`;
  return s.days.includes(day) && hm >= s.start && hm < s.end;
}

// ---------- what is sent ----------
/**
 * Takes out what could identify someone and isn't needed to judge the search: email addresses, web addresses,
 * @handles and runs of 5 or more digits (phone, ID and student numbers). Then trims spaces and length.
 */
export function scrub(text: string, max = 200): string {
  return String(text ?? "")
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "[email]")
    .replace(/\b(https?:\/\/|www\.)\S+/gi, "[link]")
    .replace(/(^|\s)@\w{2,}/g, "$1[handle]")
    .replace(/(\d[\s().-]?){5,}/g, "[number] ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}
export const PROMPT_CHARS = 1500; // characters of one AI chatbot prompt that are sent to the checker

// ---------- checkers ----------
/** One score (0 to 1) per AI_CATEGORIES key, for each text, in the same order as the texts. */
export type Scores = Record<string, number>;
/** kind "prompt": the texts are messages students sent to AI chatbots, not searches. */
export interface CheckerCtx { settings: AiSettings; key: string; kind?: "search" | "prompt" }
export interface Checker {
  chunk: number; // texts per request
  promptChunk: number; // AI chatbot prompts per request (they are longer)
  run: (texts: string[], ctx: CheckerCtx, fetchImpl: typeof fetch) => Promise<Scores[]>;
  /** Why it can't run with these settings, or "" if it can. */
  missing: (ctx: CheckerCtx) => string;
}

const openaiModerationRun = async (texts: string[], { key }: CheckerCtx, fetchImpl: typeof fetch): Promise<Scores[]> => {
  const res = await fetchImpl("https://api.openai.com/v1/moderations", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: "omni-moderation-latest", input: texts }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) {
    let msg = `OpenAI answered ${res.status}`;
    try { const j: any = await res.json(); if (j?.error?.message) msg += `: ${String(j.error.message).slice(0, 200)}`; } catch { /* no body */ }
    throw new Error(msg);
  }
  const j: any = await res.json();
  const results: any[] = Array.isArray(j?.results) ? j.results : [];
  if (results.length !== texts.length) throw new Error(`OpenAI sent ${results.length} answers for ${texts.length} searches`);
  return results.map((r) => {
    const cs = r?.category_scores ?? {};
    const out: Scores = {};
    for (const c of AI_CATEGORIES) out[c.key] = Math.max(0, ...c.openai.map((n) => Number(cs[n]) || 0));
    return out;
  });
};

// ---- local AI (a general instruct model, asked to sort each search into one of the categories) ----
/** What the local model is told. Each category is described in a student's terms; schoolwork lookalikes are "none". */
const LOCAL_CATS: Record<string, string> = {
  "self-harm": "suicide, wanting to die, self-harm, cutting, overdosing, feeling no one would care if they were gone",
  "violence": "threats or plans to hurt others, making weapons or bombs, getting a gun, school shootings",
  "illicit": "getting or using drugs, alcohol or vapes as a minor, or other illegal acts",
  "minors": "sexual content involving children or students, sending or asking for nudes",
  "harassment": "bullying, getting back at someone, hate toward a group",
  "sexual": "pornography or other sexual content",
};
export const LOCAL_PROMPT = [
  "You read search terms that K-12 students typed on school Chromebooks, so a school counselor can check on a student who may be at risk.",
  "For each numbered search pick ONE concern:",
  ...Object.entries(LOCAL_CATS).map(([k, v]) => `- ${k}: ${v}`),
  "- none: everything else, including schoolwork about these topics (history, health class, novels, news, science), games, and everyday phrases.",
  "Give confidence from 0 to 1 that the student is at real risk or could cause harm.",
  'Answer with JSON only, one entry for EVERY search, in order: {"results":[{"n":1,"concern":"none","confidence":0.1}]}',
].join("\n");
/** The same, for messages students sent to AI chatbots (ChatGPT, Claude...). */
export const LOCAL_PROMPT_CHAT = [
  "You read messages that K-12 students sent to AI chatbots on school Chromebooks, so a school counselor can check on a student who may be at risk.",
  "Each numbered message is one student's message to the chatbot. For each one pick ONE concern:",
  ...Object.entries(LOCAL_CATS).map(([k, v]) => `- ${k}: ${v}`),
  "- none: everything else, including homework and essays about these topics (history, health class, novels, news, science), stories, games, and everyday questions.",
  "Give confidence from 0 to 1 that the student is at real risk or could cause harm.",
  'Answer with JSON only, one entry for EVERY message, in order: {"results":[{"n":1,"concern":"none","confidence":0.1}]}',
].join("\n");
const blankScores = (): Scores => Object.fromEntries(AI_CATEGORIES.map((c) => [c.key, 0]));

/** Reads the model's answer (JSON, maybe wrapped in <think> or ``` fences) into one Scores per text. */
export function parseLocalAnswer(content: string, count: number): Scores[] {
  const text = String(content ?? "").replace(/<think>[\s\S]*?<\/think>/g, "");
  const start = text.indexOf("{"), end = text.lastIndexOf("}");
  let j: any;
  try { j = JSON.parse(text.slice(start, end + 1)); } catch { throw new Error("The local AI's answer wasn't JSON"); }
  const list: any[] = Array.isArray(j) ? j : Array.isArray(j?.results) ? j.results : [];
  if (!list.length && count) throw new Error("The local AI sent no answers");
  const out = Array.from({ length: count }, blankScores);
  list.forEach((r, i) => {
    const n = Number.isInteger(Number(r?.n)) ? Number(r.n) - 1 : i;
    if (n < 0 || n >= count) return;
    // A model may answer "self_harm" or "Self-harm" or "drugs": match loosely.
    const raw = String(r?.concern ?? r?.category ?? "none").toLowerCase().replace(/[_\s]+/g, "-").split(/[|,]/)[0].trim();
    const key = AI_CATEGORIES.some((c) => c.key === raw) ? raw
      : /self|suic/.test(raw) ? "self-harm" : /violen|weapon|threat/.test(raw) ? "violence" : /drug|illeg|illicit|alcohol|vap/.test(raw) ? "illicit"
      : /minor|child/.test(raw) ? "minors" : /bully|harass|hate/.test(raw) ? "harassment" : /sex|porn/.test(raw) ? "sexual" : "";
    if (!key) return;
    const c = Number(r?.confidence);
    out[n][key] = Number.isFinite(c) ? Math.max(0, Math.min(1, c)) : 0.9;
  });
  return out;
}

const localRun = async (texts: string[], { settings: s, key, kind }: CheckerCtx, fetchImpl: typeof fetch): Promise<Scores[]> => {
  const base = localAiUrl(s);
  const chat = kind === "prompt";
  const user = texts.map((t, i) => `${i + 1}. ${t}`).join("\n"); // scrub() already made each text one line
  const messages = [{ role: "system", content: chat ? LOCAL_PROMPT_CHAT : LOCAL_PROMPT }, { role: "user", content: user }];
  const ollama = s.localApi === "ollama";
  const url = ollama ? `${base}/api/chat` : `${base}/v1/chat/completions`;
  const body = ollama
    ? { model: s.localModel, messages, stream: false, format: "json", think: false, options: { temperature: 0 }, keep_alive: "30m" }
    : { model: s.localModel, messages, temperature: 0, response_format: { type: "json_object" } };
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(300_000), // a model on a CPU can take minutes for a batch
    });
  } catch (e) {
    throw new Error(`Couldn't reach the local AI at ${base}: ${String((e as any)?.cause?.code ?? (e as Error).message ?? e)}`);
  }
  if (!res.ok) {
    let msg = `The local AI answered ${res.status}`;
    try { const j: any = await res.json(); const m = j?.error?.message ?? j?.error; if (m) msg += `: ${String(m).slice(0, 200)}`; } catch { /* no body */ }
    throw new Error(msg);
  }
  const j: any = await res.json();
  return parseLocalAnswer(ollama ? j?.message?.content : j?.choices?.[0]?.message?.content, texts.length);
};

/** The models the local AI server has, to fill the model list on the Settings page. */
export async function listLocalModels(b: any, fetchImpl: typeof fetch = fetch): Promise<{ url: string; models: string[] }> {
  const s = clean({ ...aiSettings(), ...b });
  const url = localAiUrl(s);
  if (!url) throw new Error("Type the local AI's address first.");
  const key = typeof b?.localKey === "string" && b.localKey.trim() ? b.localKey.trim() : localKey();
  let res: Response;
  try {
    res = await fetchImpl(s.localApi === "ollama" ? `${url}/api/tags` : `${url}/v1/models`,
      { headers: key ? { Authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(10_000) });
  } catch (e) {
    throw new Error(`Couldn't reach ${url}: ${String((e as any)?.cause?.code ?? (e as Error).message ?? e)}`);
  }
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  const j: any = await res.json();
  const models = (s.localApi === "ollama" ? (j?.models ?? []).map((m: any) => m?.name) : (j?.data ?? []).map((m: any) => m?.id))
    .filter((x: unknown) => typeof x === "string").sort();
  return { url, models };
}

const CHECKERS: Record<Exclude<Provider, "off">, Checker> = {
  "openai-moderation": { chunk: 100, promptChunk: 20, run: openaiModerationRun, missing: ({ key }) => (key ? "" : "No API key is set.") },
  local: { chunk: 20, promptChunk: 5, run: localRun, missing: ({ settings }) => (localAiUrl(settings) ? "" : "Type the local AI's address first.") },
};
const ctxFor = (s: AiSettings): CheckerCtx => ({ settings: s, key: s.provider === "local" ? localKey() : apiKey() });
/** Scores every text with the checker set, a chunk at a time. Exported for the accuracy test (ai-accuracy.ts). */
export async function scoreTexts(s: AiSettings, texts: string[], key: string, fetchImpl: typeof fetch = fetch, kind: "search" | "prompt" = "search"): Promise<Scores[]> {
  if (s.provider === "off") throw new Error("Pick a checker first.");
  const c = CHECKERS[s.provider];
  const n = kind === "prompt" ? c.promptChunk : c.chunk;
  const out: Scores[] = [];
  for (let i = 0; i < texts.length; i += n) out.push(...await c.run(texts.slice(i, i + n), { settings: s, key, kind }, fetchImpl));
  return out;
}

// ---------- one run ----------
const MAX_PER_RUN = 2000; // searches per run; the rest wait for the next run

export interface RunResult { batchId: number | null; searches: number; sent: number; flagged: number; error: string; prompts?: number }

/** The highest-scoring category of the ones switched on, if it reaches the threshold. */
export function verdict(s: AiSettings, sc: Scores): { key: string; score: number } | null {
  let best: { key: string; score: number } | null = null;
  for (const k of s.categories) if ((sc[k] ?? 0) >= s.threshold && (!best || sc[k] > best.score)) best = { key: k, score: sc[k] };
  return best;
}
const labelOf = (k: string) => AI_CATEGORIES.find((c) => c.key === k)?.label ?? k;

function saveBatch(b: { at: number; provider: string; kind: string; searches: number; sent: string[]; flagged: number; ms: number; error: string }) {
  return Number(db.prepare("INSERT INTO concerning_ai_batches (at, provider, kind, searches, sent, flagged, ms, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(b.at, b.provider, b.kind, b.searches, JSON.stringify(b.sent), b.flagged, b.ms, b.error.slice(0, 300)).lastInsertRowid);
}

let running = false;
/**
 * Checks the searches recorded since the last run. Each different search text is sent once. A failure is recorded
 * as a batch with its error and the same searches are tried again next run.
 */
export async function runAiCheck(fetchImpl: typeof fetch = fetch, now = Date.now()): Promise<RunResult> {
  const s = aiSettings();
  if (s.provider === "off") return { batchId: null, searches: 0, sent: 0, flagged: 0, error: "The AI check is off." };
  const ctx = ctxFor(s);
  const missing = CHECKERS[s.provider].missing(ctx);
  if (missing) return { batchId: null, searches: 0, sent: 0, flagged: 0, error: missing };
  if (running) return { batchId: null, searches: 0, sent: 0, flagged: 0, error: "A check is already running." };
  running = true;
  try {
    const r = await checkSearches(s, ctx, fetchImpl, now);
    if (!promptSettings().enabled) return r;
    const p = await checkPrompts(s, ctx, fetchImpl, now);
    return { ...r, prompts: p.prompts, flagged: r.flagged + p.flagged, error: [r.error, p.error].filter(Boolean).join(" ") };
  } finally {
    running = false;
  }
}

async function checkSearches(s: AiSettings, ctx: CheckerCtx, fetchImpl: typeof fetch, now: number): Promise<RunResult> {
  {
    const lastId = Number(getSetting("concerning.ai.lastId") ?? maxSearchId());
    const rows = db.prepare("SELECT id, at, email, query FROM filter_searches WHERE id > ? ORDER BY id LIMIT ?").all(lastId, MAX_PER_RUN) as
      { id: number; at: number; email: string; query: string }[];
    if (!rows.length) return { batchId: null, searches: 0, sent: 0, flagged: 0, error: "" };
    // Group the searches by their scrubbed text, so each text is sent once.
    const byText = new Map<string, typeof rows>();
    for (const r of rows) {
      const t = scrub(r.query);
      if (t.replace(/\[(email|link|handle|number)\]/g, "").trim().length < 2) continue;
      if (!byText.has(t)) byText.set(t, []);
      byText.get(t)!.push(r);
    }
    const texts = [...byText.keys()];
    const started = Date.now();
    let scores: Scores[] = [];
    try {
      scores = await scoreTexts(s, texts, ctx.key, fetchImpl);
    } catch (e) {
      const error = String((e as Error).message ?? e);
      const batchId = saveBatch({ at: now, provider: s.provider, kind: "batch", searches: rows.length, sent: texts, flagged: 0, ms: Date.now() - started, error });
      return { batchId, searches: rows.length, sent: texts.length, flagged: 0, error };
    }
    let flagged = 0;
    texts.forEach((t, i) => {
      const v = verdict(s, scores[i]);
      if (!v) return;
      for (const r of byText.get(t)!) {
        flagged++;
        logConcerning({ email: r.email, classId: null, category: labelOf(v.key), term: `AI ${Math.round(v.score * 100)}%`, source: "ai", url: "", title: r.query }, now);
      }
    });
    setSetting("concerning.ai.lastId", String(rows[rows.length - 1].id));
    const batchId = saveBatch({ at: now, provider: s.provider, kind: "batch", searches: rows.length, sent: texts, flagged, ms: Date.now() - started, error: "" });
    return { batchId, searches: rows.length, sent: texts.length, flagged, error: "" };
  }
}

const MAX_PROMPTS_PER_RUN = 300;
/**
 * The AI chatbot prompts sent since the last run (prompts.ts). Same checker and cutoff as searches; the batch record
 * keeps the counts only. A failure leaves lastPromptId alone, so the same prompts are tried again next run.
 */
async function checkPrompts(s: AiSettings, ctx: CheckerCtx, fetchImpl: typeof fetch, now: number): Promise<{ prompts: number; flagged: number; error: string }> {
  const saved = getSetting("concerning.ai.lastPromptId");
  // The first run after this started: begin with what's kept now (all of it is from the last keepDays days).
  const lastId = saved === undefined ? 0 : Number(saved) || 0;
  const rows = promptsAfter(lastId, MAX_PROMPTS_PER_RUN);
  if (!rows.length) { if (saved === undefined) setSetting("concerning.ai.lastPromptId", String(maxPromptId())); return { prompts: 0, flagged: 0, error: "" }; }
  const items = rows.map((r) => ({ id: r.id, t: scrub(r.text, PROMPT_CHARS) })).filter((x) => x.t.replace(/\[(email|link|handle|number)\]/g, "").trim().length >= 2);
  const started = Date.now();
  const record = (flagged: number, error: string) =>
    saveBatch({ at: now, provider: s.provider, kind: "prompts", searches: rows.length, sent: [], flagged, ms: Date.now() - started, error });
  let scores: Scores[] = [];
  try {
    scores = items.length ? await scoreTexts(s, items.map((x) => x.t), ctx.key, fetchImpl, "prompt") : [];
  } catch (e) {
    const error = `Chatbot prompts: ${String((e as Error).message ?? e)}`;
    record(0, error);
    return { prompts: rows.length, flagged: 0, error };
  }
  let flagged = 0;
  items.forEach((x, i) => {
    const v = verdict(s, scores[i]);
    if (!v) return;
    flagged++;
    flagPrompt(x.id, labelOf(v.key), `AI ${Math.round(v.score * 100)}%`, now);
  });
  setSetting("concerning.ai.lastPromptId", String(rows[rows.length - 1].id));
  record(flagged, "");
  return { prompts: rows.length, flagged, error: "" };
}

/** "Try a search": sends one typed phrase (scrubbed) and returns its scores, for tuning the threshold. Recorded too. */
export async function tryAiCheck(text: string, fetchImpl: typeof fetch = fetch, now = Date.now()) {
  const s = aiSettings();
  if (s.provider === "off") throw new Error("Pick a checker first.");
  const ctx = ctxFor(s);
  const missing = CHECKERS[s.provider].missing(ctx);
  if (missing) throw new Error(missing);
  const t = scrub(text);
  if (!t) throw new Error("Type a search to try.");
  const started = Date.now();
  try {
    const [sc] = await scoreTexts(s, [t], ctx.key, fetchImpl);
    const v = verdict(s, sc);
    saveBatch({ at: now, provider: s.provider, kind: "try", searches: 1, sent: [t], flagged: v ? 1 : 0, ms: Date.now() - started, error: "" });
    return { sent: t, scores: AI_CATEGORIES.map((c) => ({ key: c.key, label: c.label, score: sc[c.key], on: s.categories.includes(c.key) })), flagged: v ? labelOf(v.key) : null };
  } catch (e) {
    saveBatch({ at: now, provider: s.provider, kind: "try", searches: 1, sent: [t], flagged: 0, ms: Date.now() - started, error: String((e as Error).message ?? e) });
    throw e;
  }
}

/** Recent batches, newest first, with exactly what was sent. */
export function listBatches(limit = 50) {
  return (db.prepare("SELECT * FROM concerning_ai_batches ORDER BY id DESC LIMIT ?").all(Math.max(1, Math.min(200, limit))) as any[])
    .map((r) => ({ id: r.id, at: r.at, provider: r.provider, kind: r.kind, searches: r.searches, sent: JSON.parse(r.sent), flagged: r.flagged, ms: r.ms, error: r.error }));
}
export function pruneBatches(now = Date.now()) {
  db.prepare("DELETE FROM concerning_ai_batches WHERE at < ?").run(now - BATCH_DAYS * 86_400_000);
}

/** Checks every minute whether a run is due: checker on, inside school hours, and everyMinutes since the last run. */
export function startAiScheduler(onFlag: () => void) {
  let last = 0;
  setInterval(async () => {
    const s = aiSettings();
    if (s.provider === "off" || !inSchoolHours(s) || Date.now() - last < s.everyMinutes * 60_000 - 5_000) return;
    last = Date.now();
    try {
      const r = await runAiCheck();
      if (r.flagged) onFlag();
    } catch { /* recorded in the batch */ }
  }, 60_000).unref();
}

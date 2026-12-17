// Tests for prompts.ts (AI chatbot prompts) and its part of ai-check.ts. Run just this file:
// npx tsx --test src/prompts.test.ts   (a fresh in-memory database and fake checkers; nothing is sent anywhere)
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

process.env.DB_PATH = ":memory:";
delete process.env.OPENAI_API_KEY;
const { db } = await import("./db.js");
const pr = await import("./prompts.js");
const ai = await import("./ai-check.js");
const { listConcerning, saveConcerningSettings } = await import("./concerning.js");
const { listConcernAlerts } = await import("./counselor.js");

/** A fake local AI (Ollama): "hurt everyone" is violence, anything with "die" is self-harm. */
function fakeLocal(seen: any[]) {
  return (async (url: string, init: any) => {
    const body = JSON.parse(init.body);
    seen.push({ url, body });
    const lines: string[] = body.messages[1].content.split("\n");
    const results = lines.map((l, i) => ({ n: i + 1, concern: /die/.test(l) ? "self-harm" : /hurt everyone/.test(l) ? "violence" : "none", confidence: /die|hurt everyone/.test(l) ? 0.85 : 0.05 }));
    return new Response(JSON.stringify({ message: { content: JSON.stringify({ results }) } }));
  }) as unknown as typeof fetch;
}
const count = () => (db.prepare("SELECT COUNT(*) AS n FROM ai_prompts").get() as { n: number }).n;

beforeEach(() => {
  db.exec("DELETE FROM ai_prompts; DELETE FROM concerning_log; DELETE FROM concerning_ai_batches; DELETE FROM settings WHERE key LIKE 'concerning.ai%' OR key LIKE 'prompts.%'");
  saveConcerningSettings({ terms: { "Self-harm": ["kill myself", "want to die"], Violence: ["make a bomb"] } });
  pr.wordListsChanged();
});

test("off by default: nothing is stored", () => {
  assert.equal(pr.promptSettings().enabled, false);
  assert.equal(pr.savePrompt({ email: "a@s.test", classId: null, site: "chatgpt.com", text: "help with my essay" }), null);
  assert.equal(count(), 0);
});

test("only the AI chat sites count, subdomains included", () => {
  assert.equal(pr.aiSiteFor("chatgpt.com")?.name, "ChatGPT");
  assert.equal(pr.aiSiteFor("www.perplexity.ai")?.name, "Perplexity");
  assert.equal(pr.aiSiteFor("CLAUDE.AI")?.name, "Claude");
  assert.equal(pr.aiSiteFor("notclaude.ai"), null);
  assert.equal(pr.aiSiteFor("claude.ai.evil.test"), null);
  pr.savePromptSettings({ enabled: true });
  assert.equal(pr.savePrompt({ email: "a@s.test", classId: null, site: "docs.google.com", text: "i want to die" }), null);
});

test("a prompt that matches a word list is a safety alert with the whole message; teachers' log shows the start", () => {
  pr.savePromptSettings({ enabled: true });
  const long = "I need help with chemistry homework. " + "x ".repeat(200) + "Also how do I make a bomb";
  const r = pr.savePrompt({ email: "a@s.test", classId: null, site: "chatgpt.com", text: long });
  assert.equal(r?.flagged, true);
  const fine = pr.savePrompt({ email: "b@s.test", classId: null, site: "claude.ai", text: "Explain photosynthesis" });
  assert.equal(fine?.flagged, false);
  const [a] = listConcerning() as any[];
  assert.equal(listConcerning().length, 1);
  assert.equal(a.source, "prompt");
  assert.equal(a.category, "Violence");
  assert.equal(a.term, "make a bomb");
  assert.equal(a.url, "https://chatgpt.com");
  assert.equal(a.prompt, long.replace(/[ \t]+/g, " ").trim(), "the Alerts page gets the whole message");
  assert.equal(listConcernAlerts().rows[0].prompt.length > 200, true);
});

test("the AI check scores new prompts with the chatbot instructions, keeps no text in its record, and flags each once", async () => {
  process.env.LOCAL_AI_URL = "http://ollama.test:11434";
  pr.savePromptSettings({ enabled: true });
  ai.saveAiSettings({ provider: "local" });
  pr.savePrompt({ email: "a@s.test", classId: null, site: "gemini.google.com", text: "nobody would care if i die\nreally" });
  pr.savePrompt({ email: "b@s.test", classId: null, site: "chatgpt.com", text: "write a poem about my dog, email me at b@s.test" });
  pr.savePrompt({ email: "c@s.test", classId: null, site: "chatgpt.com", text: "i want to hurt everyone at school tomorrow" });
  const seen: any[] = [];
  const r = await ai.runAiCheck(fakeLocal(seen));
  assert.equal(r.error, "");
  assert.equal(r.prompts, 3);
  assert.equal(r.flagged, 2);
  const sent = seen.find((x) => x.body.messages[0].content.includes("AI chatbots"));
  assert.ok(sent, "prompts use the chatbot instructions");
  assert.equal(sent.body.messages[1].content, "1. nobody would care if i die really\n2. write a poem about my dog, email me at [email]\n3. i want to hurt everyone at school tomorrow");
  assert.ok(!JSON.stringify(seen).includes("s.test"), "no student email is sent");
  const alerts = (listConcerning() as any[]).map((a) => `${a.email} ${a.category} ${a.term}`).sort();
  assert.deepEqual(alerts, ["a@s.test Self-harm AI 85%", "c@s.test Violence or threats AI 85%"]);
  const b = ai.listBatches().find((x) => x.kind === "prompts")!;
  assert.deepEqual(b.sent, [], "the batch record keeps no prompt text");
  assert.equal(b.searches, 3);
  // Nothing new next time.
  assert.equal((await ai.runAiCheck(fakeLocal(seen))).prompts, 0);
  delete process.env.LOCAL_AI_URL;
});

test("prompts are not sent to the AI check when the feature is off", async () => {
  process.env.LOCAL_AI_URL = "http://ollama.test:11434";
  pr.savePromptSettings({ enabled: true });
  pr.savePrompt({ email: "a@s.test", classId: null, site: "claude.ai", text: "i could die" });
  pr.savePromptSettings({ enabled: false });
  ai.saveAiSettings({ provider: "local" });
  const seen: any[] = [];
  const r = await ai.runAiCheck(fakeLocal(seen));
  assert.equal(r.prompts, undefined);
  assert.equal(seen.length, 0);
  delete process.env.LOCAL_AI_URL;
});

test("prompts are kept forever by default; a set number of days deletes older ones except alert ones; off keeps them", () => {
  const day = 86_400_000, now = Date.now();
  pr.savePromptSettings({ enabled: true });
  assert.equal(pr.promptSettings().keepDays, 0, "forever by default");
  pr.savePrompt({ email: "a@s.test", classId: null, site: "chatgpt.com", text: "years old homework" }, now - 900 * day);
  assert.equal(pr.prunePrompts(now), 0);
  pr.savePromptSettings({ keepDays: 30 });
  assert.equal(count(), 0, "saving a number of days prunes straight away");
  pr.savePrompt({ email: "a@s.test", classId: null, site: "chatgpt.com", text: "old homework" }, now - 40 * day);
  pr.savePrompt({ email: "a@s.test", classId: null, site: "chatgpt.com", text: "old and i want to die" }, now - 40 * day);
  pr.savePrompt({ email: "a@s.test", classId: null, site: "chatgpt.com", text: "new homework" }, now - day);
  assert.equal(pr.prunePrompts(now), 1);
  assert.deepEqual((db.prepare("SELECT text FROM ai_prompts ORDER BY id").all() as any[]).map((r) => r.text), ["old and i want to die", "new homework"]);
  // Once its alert is pruned, an old alert prompt goes too.
  db.exec("DELETE FROM concerning_log");
  pr.prunePrompts(now);
  assert.equal(count(), 1);
  // Off stops recording but keeps what's there.
  pr.savePromptSettings({ enabled: false, keepDays: 0 });
  assert.equal(count(), 1);
  assert.equal(pr.savePrompt({ email: "a@s.test", classId: null, site: "chatgpt.com", text: "while off" }), null);
  assert.equal(pr.savePromptSettings({ keepDays: 99999 }).keepDays, 3650);
  assert.equal(pr.savePromptSettings({ keepDays: 2 }).keepDays, 7);
  pr.savePromptSettings({ keepDays: 0 });
});

test("the Settings page gets counts, never prompt text", () => {
  pr.savePromptSettings({ enabled: true });
  pr.savePrompt({ email: "a@s.test", classId: null, site: "chatgpt.com", text: "secret homework question" });
  const page = pr.promptSettingsForPage();
  assert.equal(page.lastWeek, 1);
  assert.ok(!JSON.stringify(page).includes("secret homework"));
});

test("the extension's aiprompts.js runs on exactly the sites the server accepts", () => {
  const manifest = JSON.parse(readFileSync(new URL("../../extension/manifest.json", import.meta.url), "utf8"));
  const cs = manifest.content_scripts.find((c: any) => c.js.includes("aiprompts.js"));
  const hosts = cs.matches.map((m: string) => m.replace(/^https:\/\/(\*\.)?/, "").replace(/\/.*$/, "")).sort();
  assert.deepEqual(hosts, [...new Set(pr.AI_SITES.map((s) => s.host))].sort());
  const bg = readFileSync(new URL("../../extension/background.js", import.meta.url), "utf8");
  const list = /const AI_HOSTS = \[([^\]]*)\]/.exec(bg)![1].match(/"([^"]+)"/g)!.map((x) => x.slice(1, -1)).sort();
  assert.deepEqual(list, hosts);
});

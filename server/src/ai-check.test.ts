// Tests for ai-check.ts (node:test, run through tsx). Run just this file: npx tsx --test src/ai-check.test.ts
// Uses a fresh in-memory database and a fake checker; nothing is ever sent anywhere.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.DB_PATH = ":memory:";
delete process.env.OPENAI_API_KEY;
const { db } = await import("./db.js");
const f = await import("./filtering.js");
const ai = await import("./ai-check.js");
const { listConcerning } = await import("./concerning.js");

/** A fake OpenAI moderation endpoint: scores self-harm high for texts containing "die", and records what it got. */
function fakeOpenAI(seen: { url: string; auth: string; body: any }[], status = 200) {
  return (async (url: string, init: any) => {
    const body = JSON.parse(init.body);
    seen.push({ url, auth: init.headers.Authorization, body });
    if (status !== 200) return new Response(JSON.stringify({ error: { message: "bad key" } }), { status });
    return new Response(JSON.stringify({
      results: body.input.map((t: string) => ({
        flagged: /die/.test(t),
        category_scores: { "self-harm/intent": /die/.test(t) ? 0.91 : 0.01, illicit: /weed/.test(t) ? 0.4 : 0, violence: 0.02 },
      })),
    }));
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  db.exec("DELETE FROM filter_searches; DELETE FROM concerning_log; DELETE FROM concerning_ai_batches; DELETE FROM settings WHERE key LIKE 'concerning.ai%'");
  f.saveReportSettings({ searches: true }, "admin@test");
});

test("scrub takes out emails, links, handles and long numbers, and nothing else", () => {
  assert.equal(ai.scrub("email me at kid.one@school.org please"), "email me at [email] please");
  assert.equal(ai.scrub("https://evil.example/x?y=1 is it safe"), "[link] is it safe");
  assert.equal(ai.scrub("@bestfriend said i should"), "[handle] said i should");
  assert.equal(ai.scrub("call 801-555-1234 now"), "call [number] now");
  assert.equal(ai.scrub("student id 1234567"), "student id [number]");
  assert.equal(ai.scrub("  how   to tie a knot  "), "how to tie a knot");
  assert.equal(ai.scrub("grade 10 math"), "grade 10 math");
});

test("only the scrubbed search words are sent, once per text; flags come back to the right students", async () => {
  ai.saveAiSettings({ provider: "openai-moderation", key: "sk-test-1234" });
  const t = Date.now();
  f.recordSearch("a@s.test", "google.com", "i want to die", t);
  f.recordSearch("b@s.test", "google.com", "i want to die", t);
  f.recordSearch("c@s.test", "bing.com", "volcano facts", t);
  f.recordSearch("d@s.test", "google.com", "my email is d@s.test help", t);
  const seen: any[] = [];
  const r = await ai.runAiCheck(fakeOpenAI(seen));
  assert.equal(r.error, "");
  assert.equal(r.searches, 4);
  assert.equal(r.sent, 3, "the same text is sent once");
  assert.equal(r.flagged, 2);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, "https://api.openai.com/v1/moderations");
  assert.equal(seen[0].auth, "Bearer sk-test-1234");
  assert.deepEqual(seen[0].body, { model: "omni-moderation-latest", input: ["i want to die", "volcano facts", "my email is [email] help"] });
  assert.ok(!JSON.stringify(seen).includes("s.test"), "no student email anywhere in what was sent");
  const alerts = listConcerning() as any[];
  assert.deepEqual(alerts.map((a) => a.email).sort(), ["a@s.test", "b@s.test"]);
  assert.equal(alerts[0].category, "Self-harm");
  assert.equal(alerts[0].source, "ai");
  assert.equal(alerts[0].term, "AI 91%");
  // The batch record shows exactly what was sent.
  const [b] = ai.listBatches();
  assert.deepEqual(b.sent, ["i want to die", "volcano facts", "my email is [email] help"]);
  assert.equal(b.flagged, 2);
  // A second run has nothing new.
  const again = await ai.runAiCheck(fakeOpenAI(seen));
  assert.equal(again.searches, 0);
  assert.equal(seen.length, 1);
});

test("searches recorded before the check was switched on are not sent", async () => {
  f.recordSearch("a@s.test", "google.com", "i want to die old", Date.now());
  ai.saveAiSettings({ provider: "openai-moderation", key: "sk-x" });
  const seen: any[] = [];
  assert.equal((await ai.runAiCheck(fakeOpenAI(seen))).searches, 0);
  assert.equal(seen.length, 0);
});

test("the cutoff and the categories decide what alerts", async () => {
  ai.saveAiSettings({ provider: "openai-moderation", key: "sk-x", threshold: 0.3 });
  f.recordSearch("a@s.test", "google.com", "buy weed near me", Date.now());
  await ai.runAiCheck(fakeOpenAI([]));
  assert.equal((listConcerning() as any[])[0]?.category, "Drugs or illegal acts", "0.4 is over a 0.3 cutoff");
  db.exec("DELETE FROM concerning_log");
  ai.saveAiSettings({ categories: ["self-harm"] });
  f.recordSearch("a@s.test", "google.com", "buy weed again", Date.now());
  await ai.runAiCheck(fakeOpenAI([]));
  assert.equal(listConcerning().length, 0, "illicit isn't switched on any more");
});

test("a failed call is recorded with its error, and the same searches are tried again next time", async () => {
  ai.saveAiSettings({ provider: "openai-moderation", key: "sk-bad" });
  f.recordSearch("a@s.test", "google.com", "i want to die", Date.now());
  const r = await ai.runAiCheck(fakeOpenAI([], 401));
  assert.match(r.error, /401.*bad key/);
  assert.match(ai.listBatches()[0].error, /401/);
  const ok = await ai.runAiCheck(fakeOpenAI([]));
  assert.equal(ok.searches, 1);
  assert.equal(ok.flagged, 1);
});

test("off, or no key: nothing is sent", async () => {
  f.recordSearch("a@s.test", "google.com", "i want to die", Date.now());
  const seen: any[] = [];
  assert.match((await ai.runAiCheck(fakeOpenAI(seen))).error, /off/);
  ai.saveAiSettings({ provider: "openai-moderation" });
  assert.match((await ai.runAiCheck(fakeOpenAI(seen))).error, /No API key/);
  assert.equal(seen.length, 0);
});

test("the key is never sent back to the page", () => {
  const page = ai.saveAiSettings({ provider: "openai-moderation", key: "sk-secret-abcd" });
  assert.equal(page.keySet, true);
  assert.equal(page.keyEnds, "abcd");
  assert.ok(!JSON.stringify(page).includes("sk-secret"));
  assert.equal(ai.saveAiSettings({ clearKey: true }).keySet, false);
});

test("school hours follow the school's time zone and days", () => {
  const s = { ...ai.aiSettings(), start: "07:30", end: "15:30", days: [1, 2, 3, 4, 5], timeZone: "America/Denver" };
  // Tuesday 2026-12-15 19:00 UTC = 12:00 in Denver
  assert.equal(ai.inSchoolHours(s, new Date("2026-12-15T19:00:00Z")), true);
  // 23:00 UTC = 16:00 in Denver, after school
  assert.equal(ai.inSchoolHours(s, new Date("2026-12-15T23:00:00Z")), false);
  // Saturday noon
  assert.equal(ai.inSchoolHours(s, new Date("2026-12-19T19:00:00Z")), false);
});

test("try a search returns every category's score and is recorded", async () => {
  ai.saveAiSettings({ provider: "openai-moderation", key: "sk-x" });
  const r = await ai.tryAiCheck("i could die of boredom", fakeOpenAI([]));
  assert.equal(r.flagged, "Self-harm");
  assert.equal(r.scores.length, 6);
  assert.equal(ai.listBatches()[0].kind, "try");
});

/** A fake local AI (Ollama /api/chat or OpenAI-style): "die" is self-harm, "bomb" is violence (as "weapons"). */
function fakeLocal(seen: { url: string; auth?: string; body: any }[], style: "ollama" | "openai" = "ollama") {
  return (async (url: string, init: any) => {
    const body = JSON.parse(init.body);
    seen.push({ url, auth: init.headers.Authorization, body });
    const lines: string[] = body.messages[1].content.split("\n");
    const results = lines.map((l, i) => ({ n: i + 1, concern: /die/.test(l) ? "self_harm" : /bomb/.test(l) ? "weapons" : "none", confidence: /die|bomb/.test(l) ? 0.8 : 0.05 }));
    const content = (style === "openai" ? "<think>hmm</think>```json\n" : "") + JSON.stringify({ results }) + (style === "openai" ? "\n```" : "");
    return new Response(JSON.stringify(style === "ollama" ? { message: { content } } : { choices: [{ message: { content } }] }));
  }) as unknown as typeof fetch;
}

test("local AI on this server: words go to LOCAL_AI_URL's Ollama, nothing else; answers match back", async () => {
  process.env.LOCAL_AI_URL = "http://ollama.test:11434/";
  ai.saveAiSettings({ provider: "local", localModel: "qwen3:4b" });
  const t = Date.now();
  f.recordSearch("a@s.test", "google.com", "i want to die", t);
  f.recordSearch("b@s.test", "google.com", "how to make a bomb", t);
  f.recordSearch("c@s.test", "google.com", "volcano facts", t);
  const seen: any[] = [];
  const r = await ai.runAiCheck(fakeLocal(seen));
  assert.equal(r.error, "");
  assert.equal(r.flagged, 2);
  assert.equal(seen[0].url, "http://ollama.test:11434/api/chat");
  assert.equal(seen[0].auth, undefined, "no key unless one is set");
  assert.equal(seen[0].body.model, "qwen3:4b");
  assert.equal(seen[0].body.messages[1].content, "1. i want to die\n2. how to make a bomb\n3. volcano facts");
  assert.ok(!JSON.stringify(seen).includes("s.test"));
  const cats = (listConcerning() as any[]).map((a) => `${a.email} ${a.category} ${a.term}`).sort();
  assert.deepEqual(cats, ["a@s.test Self-harm AI 80%", "b@s.test Violence or threats AI 80%"]);
  delete process.env.LOCAL_AI_URL;
});

test("local AI on another computer: typed address, OpenAI-style, optional key; key never sent to the page", async () => {
  const page = ai.saveAiSettings({ provider: "local", localWhere: "other", localUrl: "10.0.0.5:1234/v1/", localApi: "openai", localKey: "lk-secret-wxyz" });
  assert.equal(page.localUrl, "http://10.0.0.5:1234");
  assert.equal(page.localKeySet, true);
  assert.ok(!JSON.stringify(page).includes("lk-secret"));
  const seen: any[] = [];
  const r = await ai.tryAiCheck("i could die", fakeLocal(seen, "openai"));
  assert.equal(r.flagged, "Self-harm");
  assert.equal(seen[0].url, "http://10.0.0.5:1234/v1/chat/completions");
  assert.equal(seen[0].auth, "Bearer lk-secret-wxyz");
});

test("local AI: no address for another computer means nothing is sent; bad addresses are refused", async () => {
  ai.saveAiSettings({ provider: "local", localWhere: "other", localUrl: "ftp://x" });
  assert.equal(ai.aiSettings().localUrl, "");
  f.recordSearch("a@s.test", "google.com", "i want to die", Date.now());
  const seen: any[] = [];
  assert.match((await ai.runAiCheck(fakeLocal(seen))).error, /address/);
  assert.equal(seen.length, 0);
});

test("local AI answers are read loosely: missing entries are no alert, odd category names still match", () => {
  const out = ai.parseLocalAnswer('{"results":[{"n":2,"concern":"Drugs","confidence":0.7},{"n":3,"concern":"self_harm|violence"}]}', 3);
  assert.equal(out[0]["self-harm"], 0);
  assert.equal(out[1].illicit, 0.7);
  assert.equal(out[2]["self-harm"], 0.9, "no confidence given = 0.9");
  assert.throws(() => ai.parseLocalAnswer("sorry, I can't help", 2), /JSON/);
});

test("a local AI that can't be reached is a failed batch, tried again later", async () => {
  ai.saveAiSettings({ provider: "local", localWhere: "other", localUrl: "http://10.9.9.9:11434" });
  f.recordSearch("a@s.test", "google.com", "i want to die", Date.now());
  const down = (async () => { throw Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } }); }) as unknown as typeof fetch;
  const r = await ai.runAiCheck(down);
  assert.match(r.error, /Couldn't reach the local AI at http:\/\/10\.9\.9\.9:11434: ECONNREFUSED/);
  assert.equal((await ai.runAiCheck(fakeLocal([]))).flagged, 1);
});

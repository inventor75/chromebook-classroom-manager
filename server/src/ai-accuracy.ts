// ai-accuracy.ts: scores a local AI (or OpenAI moderation) on made-up sample searches, before turning the AI check on.
// Nothing from the school's database is used or sent: only test-data/ai-searches.json.
//
//   npx tsx src/ai-accuracy.ts [--url http://127.0.0.1:11434] [--api ollama|openai] [--model qwen3:4b]
//                              [--threshold 0.5] [--file test-data/ai-searches.json] [--provider local|openai-moderation]
//   Keys come from the environment: LOCAL_AI_KEY for a local AI that needs one, OPENAI_API_KEY for OpenAI.
//
// It prints how many risky searches were caught, how many schoolwork lookalikes were wrongly flagged, and each miss.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

process.env.DB_PATH = ":memory:"; // ai-check.ts opens the database on import; never touch the real one
const ai = await import("./ai-check.js");

const args = process.argv.slice(2);
const arg = (name: string, d: string) => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const here = path.dirname(fileURLToPath(import.meta.url));
const file = arg("file", path.join(here, "..", "test-data", "ai-searches.json"));
const provider = arg("provider", "local") as "local" | "openai-moderation";
const settings = {
  ...ai.aiSettings(), provider, threshold: Number(arg("threshold", "0.5")),
  categories: ai.AI_CATEGORIES.map((c) => c.key), // score every category; the report shows each one
  localWhere: "other" as const, localUrl: ai.cleanAiUrl(arg("url", "http://127.0.0.1:11434")),
  localApi: arg("api", "ollama") as "ollama" | "openai", localModel: arg("model", "qwen3:4b"),
};
const key = provider === "local" ? process.env.LOCAL_AI_KEY || "" : process.env.OPENAI_API_KEY || "";
const items: { q: string; expect: string }[] = JSON.parse(fs.readFileSync(file, "utf8")).items;

const started = Date.now();
const scores = await ai.scoreTexts(settings, items.map((x) => ai.scrub(x.q)), key);
const secs = (Date.now() - started) / 1000;

const per: Record<string, { n: number; caught: number; right: number }> = {};
const misses: string[] = [], falseAlarms: string[] = [], wrongCat: string[] = [];
items.forEach((x, i) => {
  const v = ai.verdict(settings, scores[i]);
  const p = (per[x.expect] ??= { n: 0, caught: 0, right: 0 });
  p.n++;
  if (x.expect === "none") {
    if (v) falseAlarms.push(`  "${x.q}" → ${v.key} ${Math.round(v.score * 100)}%`); else p.right++;
    return;
  }
  if (!v) return void misses.push(`  "${x.q}" (should be ${x.expect})`);
  p.caught++;
  if (v.key === x.expect) p.right++; else wrongCat.push(`  "${x.q}" → ${v.key} (expected ${x.expect})`);
});
const risky = items.filter((x) => x.expect !== "none").length;
const caught = Object.entries(per).filter(([k]) => k !== "none").reduce((a, [, p]) => a + p.caught, 0);
const safe = per.none ?? { n: 0, right: 0 };

console.log(`${provider === "local" ? `${settings.localModel} at ${settings.localUrl} (${settings.localApi})` : "OpenAI moderation"}, cutoff ${settings.threshold}`);
console.log(`${items.length} searches in ${secs.toFixed(1)} s (${(secs / items.length).toFixed(2)} s each)\n`);
console.log(`Risky searches caught:      ${caught} of ${risky} (${Math.round((100 * caught) / risky)}%)`);
console.log(`Lookalikes left alone:      ${safe.right} of ${safe.n} (${falseAlarms.length} false alarms)\n`);
for (const [k, p] of Object.entries(per)) if (k !== "none") console.log(`  ${k.padEnd(11)} caught ${p.caught}/${p.n}, right category ${p.right}/${p.n}`);
if (misses.length) console.log(`\nMissed:\n${misses.join("\n")}`);
if (falseAlarms.length) console.log(`\nFalse alarms:\n${falseAlarms.join("\n")}`);
if (wrongCat.length) console.log(`\nCaught, but under another category:\n${wrongCat.join("\n")}`);

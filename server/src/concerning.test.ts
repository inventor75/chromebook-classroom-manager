// Tests for concerning.ts (node:test, run through tsx). Run all: cd server && npm test.
// Run just this file: npx tsx --test src/concerning.test.ts   (uses a fresh in-memory database, never classroom.db)
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.DB_PATH = ":memory:";
const c = await import("./concerning.js");

const fakeFetch = (body: string, status = 200) => (async () => new Response(body, { status })) as unknown as typeof fetch;

test("reads plain and CSV word lists, skipping comments, short words and numbers", () => {
  assert.deepEqual(c.parseTermList("# header\nUnalive\n  kms \nab\n123\nend it all\nunalive\n"), ["unalive", "kms", "end it all"]);
  assert.deepEqual(c.parseTermList('term,category\n"sewer slide",self-harm\nctb,self-harm\n'), ["term", "sewer slide", "ctb"]);
});

test("imported lists are added under their heading, refreshed from the web, and keep the old words on failure", async () => {
  c.saveConcerningSettings({ enabled: true, terms: { "Self-harm": ["suicide"] } });
  const pasted = await c.addSource({ name: "Coded words", category: "Self-harm", text: "unalive\nsewerslide" }, "admin@test");
  assert.equal(pasted.count, 2);
  const web = await c.addSource({ name: "Slang", category: "Drugs", url: "https://lists.example/drugs.txt" }, "admin@test", fakeFetch("percs\nxans\n"));
  assert.equal(web.status, "ok");
  let rules = c.rulesForExtension();
  assert.deepEqual(rules.lists.find((l) => l.cat === "Self-harm")!.words.sort(), ["sewerslide", "suicide", "unalive"]);
  assert.deepEqual(rules.lists.find((l) => l.cat === "Drugs")!.words, ["percs", "xans"]);
  await c.refreshSource(web.id, fakeFetch("gone", 404));
  const after = c.listSources().find((x) => x.id === web.id)!;
  assert.equal(after.status, "error");
  assert.deepEqual(c.sourceWords(web.id), ["percs", "xans"]);
  await assert.rejects(c.addSource({ name: "x", category: "y", url: "ftp://nope" }, "a"), /web address/);
  await assert.rejects(c.addSource({ name: "x", category: "y", text: "" }, "a"), /Paste the words/);
  assert.ok(c.deleteSource(pasted.id));
  rules = c.rulesForExtension();
  assert.deepEqual(rules.lists.find((l) => l.cat === "Self-harm")!.words, ["suicide"]);
  c.saveConcerningSettings({ enabled: false });
  assert.deepEqual(c.rulesForExtension().lists, []);
});

// Tests for counselor.ts (node:test, run through tsx). Run all: cd server && npm test.
// Run just this file: npx tsx --test src/counselor.test.ts   (uses a fresh in-memory database, never classroom.db)
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.DB_PATH = ":memory:";
const { db } = await import("./db.js");
const c = await import("./counselor.js");
const { logConcerning, saveConcerningSettings } = await import("./concerning.js");
const { logFilterEvent } = await import("./filtering.js");
const { cleanRole } = await import("./accounts.js");

test("the users table takes the counselor role", () => {
  db.prepare("INSERT INTO users (email, role, created_at) VALUES (?, 'counselor', ?)").run("c@test", Date.now());
  assert.equal((db.prepare("SELECT role FROM users WHERE email = 'c@test'").get() as any).role, "counselor");
  assert.throws(() => db.prepare("INSERT INTO users (email, role, created_at) VALUES ('x@test', 'boss', 1)").run());
  assert.equal(cleanRole("counselor"), "counselor");
  assert.equal(cleanRole("boss"), "teacher");
});

test("concerning alerts can be marked handled, and 'open' hides those", () => {
  const t = Date.now();
  logConcerning({ email: "kid1@test", classId: null, category: "Self-harm", term: "want to die", source: "search", url: "https://google.com/search?q=x", title: "" }, t - 2000);
  logConcerning({ email: "kid2@test", classId: null, category: "Violence", term: "AI 91%", source: "ai", url: "", title: "how to hurt someone" }, t - 1000);
  let all = c.listConcernAlerts({ open: true });
  assert.equal(all.rows.length, 2);
  assert.equal(c.openConcernCount(), 2);
  const first = all.rows.find((r) => r.email === "kid1@test");
  assert.ok(c.setHandled("concern", first.id, true, "c@test", "  talked   to them "));
  all = c.listConcernAlerts({ open: true });
  assert.deepEqual(all.rows.map((r) => r.email), ["kid2@test"]);
  const withHandled = c.listConcernAlerts({ open: false });
  assert.equal(withHandled.rows.find((r) => r.id === first.id).review.note, "talked to them");
  assert.equal(c.openConcernCount(), 1);
  assert.ok(c.setHandled("concern", first.id, false, "c@test"));
  assert.equal(c.openConcernCount(), 2);
  assert.equal(c.setHandled("concern", 99999, true, "c@test"), false);
  assert.equal(c.listConcernAlerts({ email: "kid2@test" }).rows.length, 1);
});

test("only blocked tries on sensitive lists or with a concerning word are flagged", () => {
  saveConcerningSettings({ terms: { "Self-harm": ["how to die"] } });
  const drugs = Number(db.prepare("INSERT INTO online_lists (key, enabled, count, status, gen) VALUES ('ut1:drogue', 1, 1, 'ok', 1)").run().lastInsertRowid);
  const games = Number(db.prepare("INSERT INTO online_lists (key, enabled, count, status, gen) VALUES ('ut1:games', 1, 1, 'ok', 1)").run().lastInsertRowid);
  db.prepare("INSERT INTO online_list_domains (domain, list_id, gen) VALUES ('buy-weed.example', ?, 1), ('fun-games.example', ?, 1)").run(drugs, games);
  logFilterEvent("kid1@test", "blocked", "https://shop.buy-weed.example/cart");
  logFilterEvent("kid1@test", "blocked", "https://fun-games.example/");
  logFilterEvent("kid2@test", "blocked", "https://videos.example/watch/How-To_Die%20fast");
  logFilterEvent("kid2@test", "proxy", "", "another extension changed the proxy setting");
  const res = c.listBlockedAlerts({ open: true });
  assert.equal(res.rows.length, 2);
  const [word, list] = res.rows; // newest first
  assert.deepEqual([word.why, word.category, word.match], ["word", "Self-harm", "how to die"]);
  assert.deepEqual([list.why, list.category, list.match, list.email], ["list", "Drugs", "buy-weed.example", "kid1@test"]);
  assert.ok(c.setHandled("blocked", list.id, true, "c@test"));
  assert.equal(c.listBlockedAlerts({ open: true }).rows.length, 1);
  assert.equal(c.listBlockedAlerts({ open: false }).rows.length, 2);
  // A list the school switched off doesn't flag anything.
  db.prepare("UPDATE online_lists SET enabled = 0 WHERE id = ?").run(drugs);
  assert.equal(c.listBlockedAlerts({ open: false }).rows.length, 1);
  // Not a blocked try: can't be marked.
  const proxyId = (db.prepare("SELECT id FROM filter_events WHERE kind = 'proxy'").get() as any).id;
  assert.equal(c.setHandled("blocked", proxyId, true, "c@test"), false);
});

test("address words and pruning of reviews whose alert is gone", () => {
  assert.equal(c.addressWords("https://x.com/how-to_die?q=a+b"), "x com how to die q a b");
  db.exec("DELETE FROM filter_events");
  c.pruneReviews();
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM alert_reviews WHERE kind = 'blocked'").get() as any).n, 0);
});

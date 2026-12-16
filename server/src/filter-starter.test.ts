// Tests for filter-starter.ts and the Overview summary (node:test, run through tsx).
// Run just this file: npx tsx --test src/filter-starter.test.ts   (fresh in-memory database; nothing is downloaded)
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.DB_PATH = ":memory:";
const { db } = await import("./db.js");
const f = await import("./filtering.js");
const o = await import("./online-lists.js");
const st = await import("./filter-starter.js");
const A = "admin@test";

beforeEach(() => {
  o.setRoomForTests(() => ({ diskFree: 100 * 1024 ** 3, memoryFree: 16 * 1024 ** 3 }));
  db.exec("DELETE FROM online_lists; DELETE FROM filter_policies; DELETE FROM filter_events;");
  f.saveAlwaysBlocked({ sites: [], categories: [] }, A);
});

const def = () => f.listPolicies().find((p) => p.scope === "default")!.settings;

test("the starting setup switches on the lists, adds blocks and protections, and never loosens anything", () => {
  f.savePolicy("default", "", { mode: "block", block: ["mygame.test"], categories: ["games"], youtube: "strict", extensions: "all", safeSearch: false }, A);
  f.saveAlwaysBlocked({ sites: ["evil.test"], categories: [] }, A);
  const plan = st.planStarter();
  assert.equal(plan.lists.length, 7);
  assert.ok(plan.defaultChanges.includes("SafeSearch on"));
  assert.ok(!plan.defaultChanges.some((c) => /YouTube|extensions/.test(c)), "Strict YouTube and 'all extensions' are already stronger");
  const { switchedOn } = st.applyStarter(A);
  assert.equal(switchedOn.length, 7);
  const d = def();
  assert.deepEqual(d.block, ["mygame.test"], "the school's own blocks stay");
  assert.ok(d.categories!.includes("games"), "the school's own categories stay");
  assert.equal(d.categories!.filter((k) => k.startsWith("online:")).length, 4);
  assert.equal(d.youtube, "strict");
  assert.equal(d.extensions, "all");
  assert.equal(d.safeSearch, true);
  assert.equal(d.blockIpUrls, true);
  const always = f.alwaysBlocked();
  assert.deepEqual(always.sites, ["evil.test"]);
  assert.ok(always.categories.includes("bypass"));
  assert.equal(always.categories.filter((k) => k.startsWith("online:")).length, 3);
  assert.equal(f.filteringEnabled(), false, "it doesn't switch filtering on");
  assert.equal(st.planStarter().nothingToDo, true, "running it again changes nothing");
});

test("a list without room is skipped, and the rest still applies", () => {
  o.setRoomForTests(() => ({ diskFree: 1.2 * 1024 ** 3, memoryFree: 16 * 1024 ** 3 })); // ~200 MB above the reserve
  const plan = st.planStarter();
  const adult = plan.lists.find((l) => l.key === "ut1:adult")!;
  assert.match(adult.noRoom ?? "", /Not enough disk space/);
  const { switchedOn } = st.applyStarter(A);
  assert.equal(switchedOn.length, 6);
  assert.equal(o.listOnline().find((l) => l.key === "ut1:adult")!.enabled, false);
});

test("the Overview summary counts the last 24 hours, without student names", () => {
  const now = Date.now();
  const ev = (email: string, kind: string, host: string, at: number) =>
    db.prepare("INSERT INTO filter_events (at, email, kind, host, url, detail) VALUES (?, ?, ?, ?, '', '')").run(at, email, kind, host);
  ev("a@s.test", "blocked", "games.test", now - 1000);
  ev("b@s.test", "blocked", "games.test", now - 2000);
  ev("a@s.test", "blocked", "chat.test", now - 3000);
  ev("a@s.test", "incognito", "", now - 4000);
  ev("c@s.test", "blocked", "old.test", now - 30 * 3600_000);
  const m = f.dailySummary(now);
  assert.equal(m.blocked, 3);
  assert.equal(m.blockedStudents, 2);
  assert.equal(m.blockedBefore, 1);
  assert.deepEqual({ ...(m.topSites as any[])[0] }, { host: "games.test", tries: 2, students: 2 });
  assert.deepEqual((m.bypass as any[]).map((x) => ({ ...x })), [{ kind: "incognito", n: 1, students: 1 }]);
  assert.ok(!JSON.stringify(m).includes("@"), "no student emails");
});

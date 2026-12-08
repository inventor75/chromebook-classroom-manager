// Tests for filtering.ts (node:test, run through tsx). Run all: cd server && npm test.
// Run just this file: npx tsx --test src/filtering.test.ts   (uses a fresh in-memory database, never classroom.db)
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

process.env.DB_PATH = ":memory:";
const { db } = await import("./db.js");
const f = await import("./filtering.js");
const { migrate } = await import("./migrate.js");
const { migrations } = await import("./migrations.js");

const A = "admin@test";
const dir = (email: string, ou: string) =>
  db.prepare("INSERT INTO directory_students (email, name, ou_path, active, synced_at) VALUES (?, ?, ?, 1, 1)").run(email, email, ou);
const allowed = (email: string, url: string) => f.decide(f.explain(email).policy, url).allowed;

beforeEach(() => {
  db.exec(`DELETE FROM filter_policies WHERE scope != 'default'; DELETE FROM filter_group_members; DELETE FROM filter_groups;
           DELETE FROM filter_students; DELETE FROM filter_lists; DELETE FROM directory_students; DELETE FROM seen_students;`);
  f.savePolicy("default", "", { mode: "block", allow: [], block: [], categories: [], safeSearch: true, youtube: "moderate", blockIpUrls: true, extensions: "vpn" }, A);
});

test("the upgrade adds the filter-admin role and keeps accounts and their sessions", () => {
  const d = new DatabaseSync(":memory:");
  migrate(d, migrations.filter((m) => m.version < 10));
  d.prepare("INSERT INTO users (email, role, created_at) VALUES ('t', 'teacher', 1)").run();
  d.prepare("INSERT INTO sessions (token, email, expires_at) VALUES ('tok', 't', 9)").run();
  d.exec("PRAGMA foreign_keys = OFF");
  migrate(d, migrations);
  d.exec("PRAGMA foreign_keys = ON");
  assert.equal((d.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }).n, 1);
  d.prepare("INSERT INTO users (email, role, created_at) VALUES ('f', 'filter', 1)").run();
  assert.throws(() => d.prepare("INSERT INTO users (email, role, created_at) VALUES ('x', 'boss', 1)").run());
  assert.deepEqual(d.prepare("PRAGMA foreign_key_check").all(), []);
  // a fresh install starts with filtering off and a school default that blocks bypass tools
  const always = JSON.parse((d.prepare("SELECT value FROM settings WHERE key = 'filter.always'").get() as { value: string }).value);
  assert.deepEqual(always.categories, ["bypass"]);
});

test("the school default applies to everyone; an OU inherits from its parent and can override it", () => {
  dir("kid@s.test", "/Students/Grade 7");
  dir("other@s.test", "/Staff");
  f.savePolicy("ou", "/Students", { block: ["games.example"] }, A);
  f.savePolicy("ou", "/Students/Grade 7/", { block: ["chat.example"], allow: ["games.example"] }, A);
  assert.equal(allowed("kid@s.test", "https://games.example/play"), true); // Grade 7 allows what /Students blocks
  assert.equal(allowed("kid@s.test", "chat.example"), false);
  assert.equal(allowed("other@s.test", "games.example"), true);
  f.savePolicy("ou", "/Students", { block: ["games.example", "x.example"] }, A);
  assert.equal(allowed("kid@s.test", "https://www.x.example/"), false); // inherited, subdomain covered
});

test("a policy label from the extension counts like an OU", () => {
  db.prepare("INSERT INTO seen_students (email, grp, first_seen, last_seen) VALUES ('kid@s.test', 'Grade 5', 1, 1)").run();
  f.savePolicy("label", "Grade 5", { mode: "allowOnly", allow: ["khanacademy.org"] }, A);
  assert.equal(allowed("kid@s.test", "https://www.khanacademy.org/math"), true);
  assert.equal(allowed("kid@s.test", "https://example.com"), false);
  assert.equal(allowed("kid@s.test", "https://accounts.google.com/signin"), true); // always allowed
});

test("looser groups open sites; stricter groups and exceptions always win", () => {
  const robotics = f.saveGroup(null, { name: "Robotics", kind: "looser", settings: { allow: ["onshape.com", "games.example/cad"] } }, A);
  const misuse = f.saveGroup(null, { name: "Restricted", kind: "stricter", reason: "misuse", settings: { block: ["onshape.com"], youtube: "strict" } }, A);
  f.savePolicy("default", "", { mode: "block", block: ["onshape.com", "games.example"], youtube: "moderate" }, A);
  f.addMembers(robotics, { emails: "a@s.test b@s.test" }, A);
  assert.equal(allowed("a@s.test", "onshape.com"), true);
  assert.equal(allowed("a@s.test", "https://games.example/cad/part"), true); // the allowed path inside a blocked site
  assert.equal(allowed("a@s.test", "https://games.example/other"), false);
  assert.equal(allowed("c@s.test", "onshape.com"), false);
  f.addMembers(misuse, { emails: ["a@s.test"] }, A);
  const ex = f.explain("a@s.test");
  assert.equal(f.decide(ex.policy, "onshape.com").allowed, false);
  assert.equal(ex.policy.youtube, "strict");
  assert.ok(ex.policy.hard.includes("onshape.com"));
  assert.ok(!ex.policy.allow.includes("onshape.com"));
  // a looser layer can't make a setting weaker than a stricter one made it
  f.saveException("a@s.test", { kind: "looser", reason: "project", settings: { youtube: "off", allow: ["onshape.com"] } }, A);
  assert.equal(f.explain("a@s.test").policy.youtube, "strict");
  assert.equal(allowed("a@s.test", "onshape.com"), false);
});

test("a stricter 'only these sites' replaces every allowed list", () => {
  const g = f.saveGroup(null, { name: "Lockdown", kind: "stricter", settings: { mode: "allowOnly", allow: ["classroom.google.com"] } }, A);
  f.savePolicy("default", "", { mode: "block", allow: ["wikipedia.org"] }, A);
  f.addMembers(g, { emails: ["z@s.test"] }, A);
  assert.equal(allowed("z@s.test", "classroom.google.com"), true);
  assert.equal(allowed("z@s.test", "wikipedia.org"), false);
  assert.equal(allowed("y@s.test", "wikipedia.org"), true);
});

test("memberships and exceptions end on their end date", () => {
  const g = f.saveGroup(null, { name: "Short", kind: "stricter", settings: { block: ["a.example"] } }, A);
  f.addMembers(g, { emails: ["k@s.test"], expiresAt: Date.now() + 1000 }, A);
  assert.equal(allowed("k@s.test", "a.example"), false);
  assert.equal(f.decide(f.explain("k@s.test", Date.now() + 2000).policy, "a.example").allowed, true);
  assert.throws(() => f.saveException("k@s.test", { kind: "stricter", reason: "" }, A), /why/);
});

test("categories and the school's own lists expand into sites; an OU can lift one", () => {
  dir("kid@s.test", "/Students/HS");
  const list = f.saveList(null, { name: "Ours", sites: "one.example\ntwo.example, https://three.example/x" }, A);
  f.savePolicy("default", "", { mode: "block", categories: ["games", `list:${list}`] }, A);
  assert.equal(allowed("kid@s.test", "https://poki.com"), false);
  assert.equal(allowed("kid@s.test", "https://two.example"), false);
  assert.equal(allowed("kid@s.test", "https://three.example/x/y"), false);
  f.savePolicy("ou", "/Students/HS", { unblockCategories: ["games"] }, A);
  assert.equal(allowed("kid@s.test", "https://poki.com"), true);
  assert.equal(f.cleanLayer({ categories: ["nope", "games"] }).categories!.join(), "games");
});

test("bypass tricks: IP addresses, data: pages and translate proxies", () => {
  f.saveAlwaysBlocked({ categories: ["bypass"] }, A);
  f.savePolicy("default", "", { mode: "block", blockIpUrls: true, blockDataUrls: true }, A);
  const p = f.explain("s@s.test").policy;
  assert.equal(f.decide(p, "http://142.250.1.1/").allowed, false);
  assert.equal(f.decide(p, "http://[2001:db8::1]/").allowed, false);
  assert.equal(f.decide(p, "data:text/html,<h1>hi").allowed, false);
  assert.equal(f.decide(p, "https://www-coolsite-com.translate.goog/").allowed, false);
  assert.equal(f.decide(p, "https://classroom.example/", "classroom.example").allowed, true);
});

test("compileFor is null while filtering is off; the version changes with the rules", () => {
  f.setFilteringEnabled(false, A);
  assert.equal(f.compileFor("s@s.test"), null);
  f.setFilteringEnabled(true, A);
  const v1 = f.compileFor("s@s.test")!.v;
  f.savePolicy("default", "", { mode: "block", block: ["new.example"] }, A);
  assert.notEqual(f.compileFor("s@s.test")!.v, v1);
  assert.ok((f.listFilterLog() as any[]).some((r) => r.action === "filter-on"));
});

test("test-a-site names the layer that decided", () => {
  const g = f.saveGroup(null, { name: "Restricted", kind: "stricter", settings: { block: ["tiktok.com"] } }, A);
  f.addMembers(g, { emails: ["r@s.test"] }, A);
  const t = f.testSite("r@s.test", "https://www.tiktok.com/@x");
  assert.equal(t.allowed, false);
  assert.match(t.from!, /Stricter group Restricted/);
});

test("the most specific entry wins between allowed and blocked", () => {
  f.savePolicy("default", "", { mode: "block", allow: ["google.com", "youtube.com"], block: ["mail.google.com", "youtube.com/shorts"] }, A);
  const p = f.explain("s@s.test").policy;
  assert.equal(f.decide(p, "https://www.google.com/search?q=x").allowed, true);
  assert.equal(f.decide(p, "https://mail.google.com/").allowed, false);
  assert.equal(f.decide(p, "https://www.youtube.com/watch?v=1").allowed, true);
  assert.equal(f.decide(p, "https://www.youtube.com/shorts/abc").allowed, false);
  assert.equal(f.decide(p, "localhost:3000").allowed, true);
});

test("the Always blocked list beats every allow, and only it stops a teacher", () => {
  f.saveAlwaysBlocked({ sites: "bad.example", categories: [] }, A);
  const g = f.saveGroup(null, { name: "Open", kind: "looser", settings: { allow: ["bad.example", "health.example"] } }, A);
  f.savePolicy("default", "", { mode: "block", block: ["health.example"] }, A);
  f.addMembers(g, { emails: ["o@s.test"] }, A);
  const p = f.explain("o@s.test").policy;
  assert.deepEqual(p.always, ["bad.example"]);
  assert.ok(!p.allow.includes("bad.example"));
  assert.equal(f.decide(p, "https://bad.example").allowed, false);
  assert.equal(f.testSite("o@s.test", "https://bad.example").teacherCanOpen, false);
  assert.equal(f.testSite("x@s.test", "https://health.example").teacherCanOpen, true);
  f.saveAlwaysBlocked({ sites: [], categories: [] }, A);
});

test("teachers' Check a site: org units, groups (stricter ones unnamed) and their class, without private reasons", () => {
  f.setFilteringEnabled(true, A);
  f.saveAlwaysBlocked({ sites: [], categories: [] }, A);
  dir("a@s.test", "/Students/Grade 7");
  dir("b@s.test", "/Students/Grade 8");
  dir("c@s.test", "/Students/Grade 8");
  f.savePolicy("ou", "/Students/Grade 8", { block: ["health.test"] }, A);
  const g = f.saveGroup(null, { name: "October misuse", kind: "stricter", reason: "private reason", settings: { block: ["health.test"] } }, A);
  f.addMembers(g, { emails: "a@s.test" }, A);
  const r = f.checkForTeacher("https://health.test/", ["a@s.test", "b@s.test"]);
  assert.equal(r.school.allowed, true);
  assert.deepEqual(r.ous.filter((o) => !o.allowed).map((o) => o.ou), ["/Students/Grade 8"]);
  assert.deepEqual(r.groups.map((x) => [x.name, x.allowed]), [["A stricter group", false]]);
  assert.deepEqual(r.students.map((s) => [s.email, s.allowed]), [["a@s.test", false], ["b@s.test", false]]);
  const text = JSON.stringify(r);
  assert.ok(!text.includes("October misuse") && !text.includes("private reason"));
  assert.equal(r.students[0].from, "a stricter rule for this student");
  assert.equal(r.students[1].from, "Org unit /Students/Grade 8");
  f.setFilteringEnabled(false, A);
});

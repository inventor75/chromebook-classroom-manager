// Tests for online-lists.ts (node:test, run through tsx). Run all: cd server && npm test.
// Run just this file: npx tsx --test src/online-lists.test.ts   (uses a fresh in-memory database, never classroom.db)
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";

process.env.DB_PATH = ":memory:";
const { db } = await import("./db.js");
const f = await import("./filtering.js");
const o = await import("./online-lists.js");

const A = "admin@test";
const KID = "kid@s.test";

/** A minimal tar archive (the UT1 shape: <category>/domains and <category>/urls). */
function tar(files: Record<string, string>): Buffer {
  const parts: Buffer[] = [];
  for (const [name, text] of Object.entries(files)) {
    const body = Buffer.from(text);
    const h = Buffer.alloc(512);
    h.write(name, 0);
    h.write(body.length.toString(8).padStart(11, "0") + "\0", 124);
    h.write("0", 156);
    parts.push(h, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}
const fakeFetch = (body: Buffer | string, status = 200) =>
  (async () => new Response(typeof body === "string" ? body : new Uint8Array(body), { status })) as unknown as typeof fetch;

async function useList(key: string, sites: string[]) {
  const id = o.setOnlineEnabled(key, true);
  await o.refreshList(id, fakeFetch(sites.join("\n")));
  return id;
}

beforeEach(() => {
  o.setRoomForTests(() => ({ diskFree: 100 * 1024 ** 3, memoryFree: 16 * 1024 ** 3 })); // plenty, unless a test says otherwise
  db.exec(`DELETE FROM online_hits; DELETE FROM online_list_domains; DELETE FROM online_lists; DELETE FROM filter_policies WHERE scope != 'default';
           DELETE FROM filter_group_members; DELETE FROM filter_groups; DELETE FROM filter_students;`);
  f.savePolicy("default", "", { mode: "block", allow: [], block: [], categories: [] }, A);
  f.saveAlwaysBlocked({ sites: [], categories: [] }, A);
});

test("reads every common list format", () => {
  assert.equal(o.parseLine("0.0.0.0 ads.example.com # tracker"), "ads.example.com");
  assert.equal(o.parseLine("127.0.0.1 localhost"), null);
  assert.equal(o.parseLine("||bad.example.org^"), "bad.example.org");
  assert.equal(o.parseLine("*.casino.test"), "casino.test");
  assert.equal(o.parseLine("www.Example.NET."), "example.net");
  assert.equal(o.parseLine("# just a comment"), null);
  assert.equal(o.parseLine("10.1.2.3"), null);
  assert.equal(o.parseLine("not a domain"), null);
  assert.deepEqual(o.parseText("a.test\nb.test\r\na.test\n"), ["a.test", "b.test"]);
});

test("reads the domains file out of a UT1 .tar.gz and skips its urls file", () => {
  const body = gzipSync(tar({ "adult/domains": "one.test\ntwo.test\n", "adult/urls": "three.test/page\n", "adult/usage": "black\n" }));
  assert.deepEqual(o.parseDownload({ format: "ut1-tar" }, body).sort(), ["one.test", "two.test"]);
});

test("a refresh swaps in the new copy, and a failed one keeps the old copy", async () => {
  const id = await useList("hagezi:nsfw", ["one.test", "two.test", "three.test", "four.test", "five.test"]);
  assert.deepEqual(o.listsContaining("www.sub.two.test", [id]).map((h) => h.domain), ["two.test"]);
  await o.refreshList(id, fakeFetch(["six.test", "seven.test", "eight.test", "nine.test", "ten.test"].join("\n")));
  assert.equal(o.listsContaining("two.test", [id]).length, 0);
  assert.equal(o.listsContaining("six.test", [id]).length, 1);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM online_list_domains WHERE list_id = ?").get(id) as { n: number }).n, 5);
  await o.refreshList(id, fakeFetch("gone", 404));
  const l = o.listOnline().find((x) => x.key === "hagezi:nsfw")!;
  assert.equal(l.status, "error");
  assert.match(l.error, /404/);
  assert.equal(o.listsContaining("six.test", [id]).length, 1);
  // switching it off frees the space and takes it out of the category pickers
  o.setOnlineEnabled("hagezi:nsfw", false);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM online_list_domains").get() as { n: number }).n, 0);
  assert.ok(!f.listCategories().some((c) => c.key === `online:${id}`));
});

test("online lists work at the strength of the layer that picks them, and the allowed list lifts an ordinary one", async () => {
  const id = await useList("hagezi:gambling.medium", ["casino.test", "bets.test", "poker.test", "dice.test", "slots.test"]);
  const key = `online:${id}`;
  assert.ok(f.listCategories().some((c) => c.key === key));
  f.savePolicy("default", "", { mode: "block", allow: ["poker.test"], block: [], categories: [key] }, A);
  let p = f.explain(KID).policy;
  assert.deepEqual(p.online.block, [id]);
  assert.equal(f.checkHost(p, "www.casino.test")?.tier, "block");
  assert.equal(f.checkHost(p, "poker.test"), null); // on the allowed list
  assert.equal(f.checkHost(p, "fine.test"), null);
  assert.equal(f.testSite(KID, "https://casino.test/").allowed, false);
  assert.equal(f.testSite(KID, "https://casino.test/").teacherCanOpen, true);

  // a stricter group makes it a hard block: the allowed list no longer opens it
  const g = f.saveGroup(null, { name: "Restricted", kind: "stricter", settings: { categories: [key] } }, A);
  f.addMembers(g, { emails: KID }, A);
  p = f.explain(KID).policy;
  assert.deepEqual(p.online, { block: [], hard: [id], always: [], gen: p.online.gen });
  assert.equal(f.checkHost(p, "poker.test")?.tier, "hard");

  // in Always blocked, not even a teacher opens it
  f.saveAlwaysBlocked({ sites: [], categories: [key] }, A);
  p = f.explain(KID).policy;
  assert.deepEqual([p.online.hard, p.online.always], [[], [id]]);
  const t = f.testSite(KID, "poker.test");
  assert.equal(t.allowed, false);
  assert.equal(t.teacherCanOpen, false);
  assert.match(t.from ?? "", /Always blocked/);
});

test("a list refresh changes the student's filter version, so Chromebooks ask again", async () => {
  const id = await useList("hagezi:nsfw", ["one.test", "two.test", "three.test", "four.test", "five.test"]);
  f.savePolicy("default", "", { mode: "block", categories: [`online:${id}`] }, A);
  const v1 = f.explain(KID).policy.v;
  await o.refreshList(id, fakeFetch(["one.test", "two.test", "three.test", "four.test", "six.test"].join("\n")));
  assert.notEqual(f.explain(KID).policy.v, v1);
});

test("a list that would fill the disk or the memory is refused, with the reason, and the old copy stays", async () => {
  const id = await useList("hagezi:nsfw", ["one.test", "two.test", "three.test", "four.test", "five.test"]);
  // 1.01 GB free: the 1 GB reserve leaves about 10 MB, less than the ~18 MB the 125,000-site estimate needs.
  o.setRoomForTests(() => ({ diskFree: 1.01 * 1024 ** 3, memoryFree: 16 * 1024 ** 3 }));
  assert.match(o.roomFor(125_000) ?? "", /Not enough disk space/);
  await o.refreshList(id, fakeFetch(["six.test", "seven.test", "eight.test", "nine.test", "ten.test"].join("\n")));
  let row = o.listOnline().find((l) => l.key === "hagezi:nsfw")!;
  assert.equal(row.status, "error");
  assert.match(row.error, /Not enough disk space/);
  assert.equal(o.listsContaining("one.test", [id]).length, 1, "the old copy is still used");
  // Memory: plenty of disk, almost no memory.
  o.setRoomForTests(() => ({ diskFree: 100 * 1024 ** 3, memoryFree: 100 * 1024 ** 2 }));
  assert.match(o.roomFor(2_500_000, true) ?? "", /Not enough memory/);
  assert.equal(o.roomFor(2_500_000, false), null, "after the download only the disk counts");
  // Unknown numbers (can't read them) never block.
  o.setRoomForTests(() => ({ diskFree: null, memoryFree: null }));
  assert.equal(o.roomFor(10_000_000), null);
  row = o.listOnline().find((l) => l.key === "hagezi:nsfw")!;
  assert.equal(row.estSites, 125_000);
});

test("the real file size is checked again after the download, before anything is written", async () => {
  const id = o.setOnlineEnabled("hagezi:doh-vpn-proxy-bypass", true);
  // Room for the 19,000-site estimate, not for the 2 million sites the download turns out to have.
  o.setRoomForTests(() => ({ diskFree: 1024 ** 3 + 50 * 1024 ** 2, memoryFree: 16 * 1024 ** 3 }));
  const big = Array.from({ length: 400_000 }, (_, i) => `s${i}.test`).join("\n");
  await o.refreshList(id, fakeFetch(big));
  const row = o.listOnline().find((l) => l.key === "hagezi:doh-vpn-proxy-bypass")!;
  assert.equal(row.status, "error");
  assert.match(row.error, /Not enough disk space/);
  assert.equal(row.count, 0);
});

test("HaGeZi falls back to GitHub when the CDN fails", async () => {
  const id = o.setOnlineEnabled("hagezi:nsfw", true);
  const asked: string[] = [];
  const f = (async (url: string) => {
    asked.push(url);
    return url.includes("jsdelivr") ? new Response("down", { status: 503 }) : new Response(["a.test", "b.test", "c.test", "d.test", "e.test"].join("\n"));
  }) as unknown as typeof fetch;
  await o.refreshList(id, f);
  assert.equal(asked.length, 2);
  assert.match(asked[1], /raw\.githubusercontent\.com\/hagezi/);
  assert.equal(o.listOnline().find((l) => l.key === "hagezi:nsfw")!.count, 5);
});

test("shared answers: the most-hit sites on lists that are on, without students; dropped when a list goes off", async () => {
  const id = await useList("hagezi:nsfw", ["one.test", "two.test", "three.test", "four.test", "five.test"]);
  const id2 = await useList("hagezi:gambling.medium", ["casino.test", "bets.test", "poker.test", "dice.test", "slots.test"]);
  const t = Date.now();
  for (let i = 0; i < 3; i++) o.recordHit("two.test", id, t);
  o.recordHit("one.test", id, t);
  o.recordHit("casino.test", id2, t);
  assert.deepEqual(o.topHits(2), ["two.test", "one.test"]);
  assert.equal(o.topHits().length, 3);
  const cols = (db.prepare("PRAGMA table_info(online_hits)").all() as { name: string }[]).map((c) => c.name);
  assert.ok(!cols.includes("email"), "no student is stored with a hit");
  o.setOnlineEnabled("hagezi:gambling.medium", false);
  assert.deepEqual(o.topHits(), ["two.test", "one.test"], "a list switched off no longer shares its sites");
  o.pruneHits(t);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM online_hits").get() as { n: number }).n, 2);
  o.pruneHits(t + 91 * 86_400_000);
  assert.equal(o.topHits().length, 0, "old hits are forgotten after 90 days");
});

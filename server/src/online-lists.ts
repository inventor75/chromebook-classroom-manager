// online-lists.ts: online block lists (download, storage, lookup).
// Used by filtering.ts (names, enabled check, lookups for decide/checkHost), filter-routes.ts (Filters -> Online
// lists) and index.ts (starts the nightly scheduler and re-sends policies after a refresh).
//
// Online block lists: big, maintained category lists the server downloads by itself and refreshes every night, so a
// school isn't limited to the short hand-made lists in filter-categories.ts.
//
// A school picks which lists to use (Filters → Online lists); only those are downloaded. Each list then works like any
// other category in a policy, group, exception or the Always blocked list, with key "online:<id>".
//
// Lists can hold millions of sites, far too many to send to every Chromebook. So they stay on the server, in the
// database, and a Chromebook asks the server about a site the first time a student opens it ("check", answered by
// checkHost). The extension remembers each blocked answer as a persistent Chrome rule, so a site it has seen once stays
// blocked even offline. The server never redistributes the lists; it only answers yes/no.
//
// Sources and licenses (each school's server downloads them straight from the source):
//   - UT1 blacklists, Université Toulouse Capitole: CC BY-SA 4.0. https://dsi.ut-capitole.fr/blacklists/
//   - HaGeZi DNS blocklists: GPL-3.0. https://github.com/hagezi/dns-blocklists
//   - StevenBlack unified hosts (category extensions): MIT, built from sources with their own licenses.
//     https://github.com/StevenBlack/hosts
//
// Storage (tables online_lists and online_list_domains):
//   - online_lists has one row per list a school has ever switched on: its id, catalog key, enabled flag, site count,
//     status ("waiting", "downloading", "ok", "error", "off"), last error, and `gen` (which copy is current).
//   - online_list_domains holds (domain, list_id, gen). A refresh writes the new copy under gen+1, switches the list's
//     gen over in one update, then deletes the old copy. Lookups join on l.gen = d.gen, so they always see one
//     complete copy, never a half-written one.
//   - onlineGens() puts "id.gen" into each student's policy, so the policy version changes after a refresh and every
//     Chromebook forgets the answers it learned from the old copy.
//
// Debugging:
//   - A list stuck on "error": the message is in online_lists.error (and on the Filters page). The scheduler retries
//     an hour later; "Refresh" on the page retries now. Check the server can reach the list's URL (CATALOG below).
//   - "Is this site on a list?": Filters -> Online lists -> lookup (GET /api/filter/online/lookup) uses
//     listsContaining() below, the same lookup the Chromebooks' checks use.
//   - Memory: a UT1 .tar.gz is unpacked in memory (up to 512 MB allowed by gunzipSync below).
import fs from "node:fs";
import os from "node:os";
import { gunzipSync } from "node:zlib";
import { db } from "./db.js";
import { dataDir } from "./paths.js";

export interface CatalogEntry {
  key: string; // stable id in the catalog, e.g. "ut1:adult"
  source: "UT1" | "HaGeZi" | "StevenBlack";
  name: string;
  description: string;
  url: string;
  /** A second address to try when the first one fails (HaGeZi: GitHub itself, behind the jsDelivr CDN). */
  mirror?: string;
  format: "ut1-tar" | "domains" | "hosts";
  /** About how many sites the list has, for the space check before the first download (rounded up on purpose). */
  estSites: number;
}
export const SOURCES: Record<CatalogEntry["source"], { license: string; licenseUrl: string; home: string; credit: string }> = {
  UT1: { license: "CC BY-SA 4.0", licenseUrl: "https://creativecommons.org/licenses/by-sa/4.0/", home: "https://dsi.ut-capitole.fr/blacklists/",
    credit: "Blacklists UT1, Université Toulouse Capitole (Fabrice Prigent)" },
  HaGeZi: { license: "GPL-3.0", licenseUrl: "https://github.com/hagezi/dns-blocklists/blob/main/LICENSE", home: "https://github.com/hagezi/dns-blocklists",
    credit: "HaGeZi DNS blocklists" },
  StevenBlack: { license: "MIT (built from sources with their own licenses)", licenseUrl: "https://github.com/StevenBlack/hosts/blob/master/license.txt",
    home: "https://github.com/StevenBlack/hosts", credit: "StevenBlack unified hosts" },
};

// Helpers that build a catalog entry (its download URL and file format) for each source.
// `file` is UT1's own name for the category when it differs from our key (keys never change: schools store them).
const ut1 = (cat: string, name: string, description: string, estSites: number, file = cat): CatalogEntry => ({
  key: `ut1:${cat}`, source: "UT1", name, description, url: `https://dsi.ut-capitole.fr/blacklists/download/${file}.tar.gz`, format: "ut1-tar", estSites,
});
const hagezi = (file: string, name: string, description: string, estSites: number): CatalogEntry => ({
  key: `hagezi:${file}`, source: "HaGeZi", name, description, url: `https://cdn.jsdelivr.net/gh/hagezi/dns-blocklists@latest/wildcard/${file}-onlydomains.txt`,
  mirror: `https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/${file}-onlydomains.txt`, format: "domains", estSites,
});
const steven = (alt: string, name: string, description: string, estSites: number): CatalogEntry => ({
  key: `stevenblack:${alt}`, source: "StevenBlack", name, description, url: `https://raw.githubusercontent.com/StevenBlack/hosts/master/alternates/${alt}/hosts`, format: "hosts", estSites,
});

/** Every list a school can switch on. Add new ones at the end; keys must never change. */
export const CATALOG: CatalogEntry[] = [
  ut1("adult", "Adult (UT1)", "Pornography and other adult sites. Very large (about 4.6 million sites).", 5_500_000),
  ut1("mixed_adult", "Mixed adult content (UT1)", "General sites with some adult content.", 200),
  ut1("dating", "Dating (UT1)", "Dating and meeting sites.", 13_000),
  ut1("gambling", "Gambling (UT1)", "Online betting and casinos.", 115_000),
  ut1("games", "Games (UT1)", "Online game sites.", 41_000),
  ut1("social_networks", "Social networks (UT1)", "Social media sites.", 1_000),
  ut1("chat", "Chat (UT1)", "Chat sites.", 250),
  ut1("audio-video", "Audio and video (UT1)", "Streaming video and music sites.", 4_500),
  ut1("drogue", "Drugs (UT1)", "Sites about buying or using drugs.", 550),
  ut1("agressif", "Hate and violence (UT1)", "Aggressive, racist or violent sites.", 350),
  ut1("hacking", "Hacking (UT1)", "Hacking tools and guides.", 250),
  ut1("warez", "Piracy (UT1)", "Pirated software, films and music.", 2_000),
  ut1("redirector", "Proxies and redirectors (UT1)", "Web proxies, anonymizers and translation tricks used to get around filters.", 135_000),
  ut1("vpn", "VPN services (UT1)", "VPN providers.", 7_500),
  ut1("cheater", "Exam cheating (UT1)", "Sites for cheating on tests and homework. Small (about 50 sites).", 100, "tricheur"),
  ut1("malware", "Malware (UT1)", "Sites that spread malicious software, and phishing sites.", 300_000),
  ut1("phishing", "Phishing (UT1)", "Sites that steal passwords and personal details. UT1 now ships phishing inside the Malware list, so this holds the same sites: one of the two is enough.", 300_000),
  ut1("cryptojacking", "Cryptomining (UT1)", "Sites that mine cryptocurrency in the browser.", 14_000),
  hagezi("nsfw", "Adult (HaGeZi NSFW)", "Adult and NSFW sites (about 100,000 sites).", 125_000),
  hagezi("gambling.medium", "Gambling (HaGeZi, medium)", "Gambling sites (about 120,000 sites).", 145_000),
  hagezi("tif.medium", "Threats (HaGeZi, medium)", "Malware, phishing and scam sites (about 290,000 sites).", 350_000),
  hagezi("doh-vpn-proxy-bypass", "Bypass tools (HaGeZi)", "DNS-over-HTTPS, VPN, Tor and proxy services (about 15,000 sites).", 19_000),
  steven("porn-only", "Adult (StevenBlack)", "Adult sites.", 80_000),
  steven("gambling-only", "Gambling (StevenBlack)", "Gambling sites.", 6_500),
  steven("social-only", "Social media (StevenBlack)", "Social media sites.", 4_500),
];

// estSites: the real counts measured on 2026-12-15, plus about 20% headroom. They size the room check before a list's
// first download (after that the last real count is used).

// ---------- parsing ----------
// Turns a downloaded file into a clean list of unique domains. Tested in online-lists.test.ts.
const DOMAIN = /^(?=.{3,253}$)([a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/;
const IGNORE = new Set(["localhost", "localhost.localdomain", "local", "broadcasthost", "ip6-localhost", "ip6-loopback", "0.0.0.0"]);

/** Reads one line of any common list format: a bare domain, a hosts-file line, "*.domain" or "||domain^". */
export function parseLine(raw: string): string | null {
  let s = raw.replace(/[#!].*$/, "").trim().toLowerCase();
  if (!s) return null;
  const parts = s.split(/\s+/);
  if (parts.length > 1) s = /^(0\.0\.0\.0|127\.0\.0\.1|::1?|::)$/.test(parts[0]) ? parts[1] : parts[0];
  s = s.replace(/^\|\|/, "").replace(/\^.*$/, "").replace(/^\*\./, "").replace(/^www\./, "").replace(/\.$/, "");
  if (IGNORE.has(s) || /^\d+(\.\d+){3}$/.test(s)) return null;
  return DOMAIN.test(s) ? s : null;
}
/** Every domain in a text file (one entry per line), without duplicates. */
export function parseText(text: string): string[] {
  const out = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const d = parseLine(line);
    if (d) out.add(d);
  }
  return [...out];
}

/**
 * The "domains" files inside a .tar archive (UT1 ships <category>/domains and <category>/urls).
 * A minimal tar reader (512-byte headers; name at 0, size in octal at 124, type flag at 156, ustar prefix at 345),
 * so no extra dependency is needed.
 */
export function domainsFilesInTar(tar: Buffer): string[] {
  const out: string[] = [];
  let off = 0;
  while (off + 512 <= tar.length) {
    const header = tar.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break;
    const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/s, "");
    const prefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/s, "");
    const size = parseInt(header.subarray(124, 136).toString("utf8").replace(/\0.*$/s, "").trim() || "0", 8);
    const type = String.fromCharCode(header[156] || 48);
    const full = prefix ? `${prefix}/${name}` : name;
    if ((type === "0" || type === "\0") && /(^|\/)domains$/.test(full)) out.push(tar.subarray(off + 512, off + 512 + size).toString("utf8"));
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

/** Parses a downloaded body by the catalog entry's format (gzip is detected by its magic bytes 1f 8b). */
export function parseDownload(entry: Pick<CatalogEntry, "format">, body: Buffer): string[] {
  if (entry.format === "ut1-tar") {
    const tar = body[0] === 0x1f && body[1] === 0x8b ? gunzipSync(body, { maxOutputLength: 512 * 1024 * 1024 }) : body;
    return parseText(domainsFilesInTar(tar).join("\n"));
  }
  return parseText(body.toString("utf8"));
}

// ---------- room on the server ----------
// A big list can fill the disk or the memory, and that would stop the whole server, not just the filter. So before a
// list is switched on, before it is downloaded, and again once its real size is known, the server checks it has room.
// Sizes measured on the database (see deploy/FILTER.md): about 150 bytes of disk per site, and a refresh briefly keeps
// the old copy too. Parsing a download needs memory for the file, the unpacked archive and the list of sites.
export const DISK_PER_SITE = 150;
export const MEMORY_PER_SITE = 300;
export const DISK_RESERVE = 1024 ** 3; // always leave 1 GB free for backups, screenshots and the database growing
export const MEMORY_RESERVE = 256 * 1024 ** 2;

export interface Room { diskFree: number | null; memoryFree: number | null }
/** Free disk space in the data folder and memory the server can still use (null when it can't be read). */
export function serverRoom(): Room {
  let diskFree: number | null = null;
  try {
    const st = fs.statfsSync(dataDir());
    diskFree = Number(st.bavail) * Number(st.bsize);
  } catch { /* unknown */ }
  let memoryFree: number | null = os.freemem();
  // In Docker with a memory limit, the limit counts, not the host's free memory.
  const limit = typeof process.constrainedMemory === "function" ? process.constrainedMemory() : 0;
  if (limit && limit < 2 ** 50) memoryFree = Math.min(memoryFree, Math.max(0, limit - process.memoryUsage().rss));
  return { diskFree, memoryFree };
}
let roomOverride: (() => Room) | null = null;
/** For tests: pretend the server has this much room (null goes back to the real numbers). */
export function setRoomForTests(f: (() => Room) | null) { roomOverride = f; }

const size = (b: number) => (b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(1)} GB` : `${Math.max(1, Math.round(b / 1024 ** 2))} MB`);
/** Disk and memory a list of this many sites needs, as shown on the Online lists page. */
export const needs = (sites: number) => ({ disk: sites * DISK_PER_SITE, memory: sites * MEMORY_PER_SITE });

/**
 * Is there room for a list of `sites` sites? Returns null if so, otherwise the reason, in words for the Filters page.
 * `download` adds the memory check (the file is parsed in memory); the disk check always runs.
 */
export function roomFor(sites: number, download = true): string | null {
  const room = (roomOverride ?? serverRoom)();
  const n = needs(sites);
  if (room.diskFree !== null && room.diskFree - n.disk < DISK_RESERVE)
    return `Not enough disk space: this list needs about ${size(n.disk)} and the server has ${size(room.diskFree)} free ` +
      `(1 GB is always kept free). Free up space or pick a smaller list.`;
  if (download && room.memoryFree !== null && room.memoryFree - n.memory < MEMORY_RESERVE)
    return `Not enough memory: downloading this list needs about ${size(n.memory)} and the server has ${size(room.memoryFree)} free. ` +
      `Pick a smaller list, or give the server more memory.`;
  return null;
}
/** How many sites to plan for: the last downloaded copy if there is one, else the catalog's estimate. */
export function expectedSites(id: number | null, entry: CatalogEntry): number {
  const r = id === null ? undefined : (db.prepare("SELECT count FROM online_lists WHERE id = ?").get(id) as { count: number } | undefined);
  return Math.max(r?.count ?? 0, entry.estSites);
}

// ---------- the school's lists ----------
export interface OnlineList {
  id: number; key: string; name: string; description: string; estSites: number; source: string; license: string; licenseUrl: string; home: string;
  enabled: boolean; count: number; updatedAt: number | null; status: string; error: string;
}
interface Row { id: number; key: string; enabled: number; count: number; updated_at: number | null; status: string; error: string; gen: number }

function rows(): Row[] {
  return db.prepare("SELECT * FROM online_lists").all() as unknown as Row[];
}
/** The whole catalog with this school's state for each list (a list gets an id the first time it is switched on). */
export function listOnline(): (OnlineList | (Omit<OnlineList, "id"> & { id: null }))[] {
  const have = new Map(rows().map((r) => [r.key, r]));
  return CATALOG.map((c) => {
    const r = have.get(c.key);
    const s = SOURCES[c.source];
    return {
      id: r?.id ?? null, key: c.key, name: c.name, description: c.description, estSites: c.estSites, source: s.credit, license: s.license, licenseUrl: s.licenseUrl, home: s.home,
      enabled: r?.enabled === 1, count: r?.count ?? 0, updatedAt: r?.updated_at ?? null, status: r?.status ?? "off", error: r?.error ?? "",
    };
  });
}
/** Lists that are switched on, for the category pickers. */
export function enabledOnline() {
  return listOnline().filter((l): l is OnlineList => l.enabled && l.id !== null);
}
/** A list's display name by id (falls back to "Online list N" if its catalog entry is gone). */
export const onlineName = (id: number) => {
  const r = db.prepare("SELECT key FROM online_lists WHERE id = ?").get(id) as { key: string } | undefined;
  return CATALOG.find((c) => c.key === r?.key)?.name ?? `Online list ${id}`;
};
export const onlineEnabled = (id: number) => !!db.prepare("SELECT 1 FROM online_lists WHERE id = ? AND enabled = 1").get(id);

/** Switches a catalog list on or off for this school and returns its id (made on first use). Doesn't download. */
export function setOnlineEnabled(key: string, on: boolean): number {
  if (!CATALOG.some((c) => c.key === key)) throw new Error("No such list.");
  db.prepare(
    `INSERT INTO online_lists (key, enabled, status) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET enabled = excluded.enabled, status = CASE WHEN excluded.enabled = 1 THEN online_lists.status ELSE 'off' END`,
  ).run(key, on ? 1 : 0, on ? "waiting" : "off");
  const id = (db.prepare("SELECT id FROM online_lists WHERE key = ?").get(key) as { id: number }).id;
  if (!on) {
    // Free the space; switching it on again downloads it again.
    db.prepare("DELETE FROM online_list_domains WHERE list_id = ?").run(id);
    db.prepare("UPDATE online_lists SET count = 0 WHERE id = ?").run(id);
  }
  return id;
}

const yieldNow = () => new Promise<void>((r) => setImmediate(r));

/**
 * Stores a fresh copy of a list's sites. Written in chunks with pauses so the server keeps answering Chromebooks
 * while a big list (millions of sites) goes in; lookups keep using the old copy until the new one is complete.
 */
export async function storeDomains(id: number, domains: string[], now = Date.now()) {
  const cur = (db.prepare("SELECT gen FROM online_lists WHERE id = ?").get(id) as { gen: number }).gen;
  const gen = cur + 1;
  db.prepare("DELETE FROM online_list_domains WHERE list_id = ? AND gen = ?").run(id, gen);
  const ins = db.prepare("INSERT OR IGNORE INTO online_list_domains (domain, list_id, gen) VALUES (?, ?, ?)");
  for (let i = 0; i < domains.length; i += 20_000) {
    db.exec("BEGIN");
    try {
      for (const d of domains.slice(i, i + 20_000)) ins.run(d, id, gen);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
    await yieldNow();
  }
  db.prepare("UPDATE online_lists SET gen = ?, count = ?, updated_at = ?, status = 'ok', error = '' WHERE id = ?").run(gen, domains.length, now, id);
  // Old copy out, in chunks too.
  const del = db.prepare(
    `DELETE FROM online_list_domains WHERE list_id = ? AND gen = ? AND domain IN
       (SELECT domain FROM online_list_domains WHERE list_id = ? AND gen = ? LIMIT 50000)`,
  );
  for (const { g } of db.prepare("SELECT DISTINCT gen AS g FROM online_list_domains WHERE list_id = ? AND gen != ?").all(id, gen) as { g: number }[])
    while (del.run(id, g, id, g).changes) await yieldNow();
}

/** Downloads one list and stores it. Errors are kept on the list (shown on the Filters page); the old copy stays. */
const busy = new Set<number>(); // lists being downloaded right now (a second refresh of the same list is skipped)
export async function refreshList(id: number, fetchImpl: typeof fetch = fetch): Promise<void> {
  if (busy.has(id)) return;
  busy.add(id);
  try {
    await refreshOne(id, fetchImpl);
  } finally {
    busy.delete(id);
  }
}
async function refreshOne(id: number, fetchImpl: typeof fetch): Promise<void> {
  const r = db.prepare("SELECT key FROM online_lists WHERE id = ? AND enabled = 1").get(id) as { key: string } | undefined;
  const entry = CATALOG.find((c) => c.key === r?.key);
  if (!entry) return;
  db.prepare("UPDATE online_lists SET status = 'downloading' WHERE id = ?").run(id);
  try {
    // Before downloading: is there room for it (the last copy's size, or the catalog's estimate)?
    const before = roomFor(expectedSites(id, entry), true);
    if (before) throw new Error(before);
    const get = async (url: string) => {
      const res = await fetchImpl(url, { headers: { "User-Agent": "classroom-manager-filter" }, signal: AbortSignal.timeout(10 * 60_000) });
      if (!res.ok) throw new Error(`the list's site answered ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    };
    let body: Buffer;
    try {
      body = await get(entry.url);
    } catch (e) {
      if (!entry.mirror) throw e;
      body = await get(entry.mirror); // e.g. the CDN is down or blocked: GitHub has the same file
    }
    const domains = parseDownload(entry, body);
    if (domains.length < 5) throw new Error("the download had (almost) no sites in it");
    // Now the real size is known: check the disk again before writing it (a refresh briefly holds two copies).
    const after = roomFor(domains.length, false);
    if (after) throw new Error(after);
    await storeDomains(id, domains);
  } catch (e) {
    db.prepare("UPDATE online_lists SET status = 'error', error = ? WHERE id = ?").run(String((e as Error).message ?? e).slice(0, 300), id);
  }
}

let refreshing = false;
export const isRefreshing = () => refreshing || busy.size > 0;
/** Refreshes every switched-on list, one after the other. */
export async function refreshAll(): Promise<void> {
  if (refreshing) return;
  refreshing = true;
  try {
    for (const r of rows()) if (r.enabled) await refreshList(r.id);
  } finally {
    refreshing = false;
  }
}

/**
 * Nightly at about 2 AM server time, plus a first download of lists that were switched on but never fetched.
 * Checks every 10 minutes (first check 30 s after startup). "Server time" is the container's time zone: in Docker
 * that is UTC unless TZ is set, so 2 AM may not be 2 AM at the school.
 */
const tried = new Map<number, number>(); // list id -> when the scheduler last tried it (in memory)
export function startOnlineListScheduler(onChange: () => void) {
  const tick = async () => {
    const now = new Date();
    const t = Date.now();
    const ago = (x: number | null | undefined) => t - (x ?? 0);
    const due = rows().filter((r) => r.enabled && ago(tried.get(r.id)) > 3600_000 &&
      (!r.updated_at || (now.getHours() === 2 && ago(r.updated_at) > 20 * 3600_000)));
    if (!due.length || refreshing) return;
    refreshing = true;
    try {
      for (const r of due) {
        tried.set(r.id, Date.now()); // a list that failed is tried again an hour later, not every 10 minutes
        await refreshList(r.id);
      }
    } finally {
      refreshing = false;
    }
    onChange();
  };
  setInterval(() => void tick(), 10 * 60_000).unref();
  setTimeout(() => void tick(), 30_000).unref();
}

/** Every suffix of a host name: "a.b.example.com" -> ["a.b.example.com", "b.example.com", "example.com"]. */
export function hostSuffixes(host: string): string[] {
  const parts = host.toLowerCase().replace(/^www\./, "").replace(/\.$/, "").split(".");
  const out: string[] = [];
  for (let i = 0; i < parts.length - 1 && out.length < 8; i++) out.push(parts.slice(i).join("."));
  return out;
}
/** Which of the given lists contain this host (or a parent domain of it), and the list entry that matched. */
export function listsContaining(host: string, ids: number[]): { id: number; domain: string }[] {
  if (!ids.length) return [];
  const sfx = hostSuffixes(host);
  if (!sfx.length) return [];
  const rs = db.prepare(
    `SELECT d.list_id AS id, d.domain AS domain FROM online_list_domains d JOIN online_lists l ON l.id = d.list_id AND l.gen = d.gen
     WHERE l.enabled = 1 AND d.domain IN (${sfx.map(() => "?").join(",")})`,
  ).all(...sfx) as { id: number; domain: string }[];
  const want = new Set(ids);
  // The widest match first (a parent domain covers more of the site).
  return rs.filter((r) => want.has(r.id)).sort((a, b) => a.domain.length - b.domain.length);
}

/** A short marker of the copies in use, so a student's filter version changes after a list is refreshed. */
export function onlineGens(ids: number[]): string {
  if (!ids.length) return "";
  const rs = db.prepare(`SELECT id, gen FROM online_lists WHERE id IN (${ids.map(() => "?").join(",")}) ORDER BY id`).all(...ids) as { id: number; gen: number }[];
  return rs.map((r) => `${r.id}.${r.gen}`).join(",");
}

// ---------- shared answers (closing the "first visit" gap) ----------
// A Chromebook only learns that a site is on a list when it asks, so the very first visit can show the page for a
// moment. To close that gap for everyone else, every "yes, it's on a list" answer is remembered here (the domain and
// list only, never the student), and the most-hit ones are sent to every Chromebook ahead of time (index.ts,
// sendPreload), as answers of the right strength for that student's policy. One student's first visit then
// protects the whole school. Kept 90 days after the last hit, and dropped when the list is switched off.
export const PRELOAD_MAX = 1000;
export function recordHit(domain: string, listId: number, now = Date.now()) {
  db.prepare(
    `INSERT INTO online_hits (domain, list_id, hits, last_at) VALUES (?, ?, 1, ?)
     ON CONFLICT(domain) DO UPDATE SET hits = hits + 1, last_at = excluded.last_at, list_id = excluded.list_id`,
  ).run(domain, listId, now);
}
/** The most-hit domains on lists that are still switched on. */
export function topHits(limit = PRELOAD_MAX): string[] {
  return (db.prepare(
    `SELECT h.domain FROM online_hits h JOIN online_lists l ON l.id = h.list_id AND l.enabled = 1
     ORDER BY h.hits DESC, h.last_at DESC LIMIT ?`,
  ).all(limit) as { domain: string }[]).map((r) => r.domain);
}
export function pruneHits(now = Date.now()) {
  db.prepare("DELETE FROM online_hits WHERE last_at < ? OR list_id NOT IN (SELECT id FROM online_lists WHERE enabled = 1)").run(now - 90 * 86_400_000);
}

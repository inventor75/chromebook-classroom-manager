// School web filter (loaded into the background worker by importScripts in background.js, so it shares its globals:
// ws, BLOCKED_PAGE, rulesState, getConfig, noteError...).
//
// Unlike a teacher's class mode, the school filter applies all the time, class or no class, and survives everything a
// student can do to the browser:
//   - its rules are DYNAMIC network rules, which Chrome keeps across browser restarts, extension updates and the
//     background worker being stopped or crashing (a teacher's rules are session rules on purpose, so they can't
//     outlive a class);
//   - the last policy is kept on the Chromebook, so the filter keeps working when the school server can't be reached;
//   - a teacher is in charge of their class: while a class mode with an allowed-sites list runs, the teacher's sites
//     open even if this filter blocks them (background.js adds those exceptions as class rules). The only thing a
//     teacher can't open is the school's "Always blocked" list, which has the highest priority of all.
// The server builds the policy (server/src/filtering.ts); the order of the checks in filterBlocks() matches the
// server's decide() and the rule priorities below, so "Test a site" on the Filters page matches what happens here.
//
// Bypass tricks it closes: proxy and VPN sites, Google Translate's website view and page caches (the "bypass" list),
// sites opened by IP address, pages typed in as data: addresses, incognito windows, other extensions that take over
// the proxy or act as a VPN, and SafeSearch / YouTube restricted mode being turned off. What an extension cannot
// close on its own (developer tools, guest mode, removing the extension) is set in Google Admin: see the checklist on
// the Filters page.
//
// Online block lists (UT1, HaGeZi...) hold millions of sites, far more than Chrome's rule limits, so they stay on the
// server. When the policy uses any, the extension asks the server about each site the first time it is opened
// ("check") and remembers the blocked answers ("learned" blocks) as rules of the right strength. Those stay on the
// Chromebook, offline too, until the policy or the lists change. The first visit to a listed site can show for a
// moment before the answer comes back and the tab is moved to the block page.
//
// MAP OF THIS FILE
//   cleanFilter()                    checks every field of the {type:"filter"} policy message from the server
//   learned / maybeCheck / onChecked online block lists: ask the server ({type:"check"}), remember blocked answers
//   alwaysBlocks / filterBlocks      the same decision as decide() in server/src/filtering.ts, in JavaScript
//   teacherBlocks / teacherOpens /   how the filter and a teacher's class mode (background.js) give way to each other
//   teacherOverrideRules
//   buildFilterRules()               the policy as Chrome dynamic network rules, layered by priority (FP below)
//   installFilter / setFilter        put the rules in, move open tabs off blocked sites, tell the server ("filterApplied")
//   filterReport / flushFilterOutbox blocked tries and bypass attempts sent to the server ({type:"filterEvent"})
//   bypass tricks                    data: addresses, incognito, other extensions, proxy takeover
//   school-wide records              {type:"visit"} reports, only when switched on in the Filters page
//   restart                          last block of the file: reinstalls the stored policy after a browser/worker restart
//
// RULE PRIORITIES (FP below; higher wins). Reading from the top: Always blocked (200) > teacher's allowed sites
// during a class (150) > the classroom server itself (120) > stricter blocks and bypass list (110) > blocked parts of
// sites (105) > allowed parts of sites (104) > blocked sites inside allowed ones (101) > ordinary blocks (100) >
// SafeSearch / YouTube restricted mode (1). Class mode session rules use 2 and 3, so the filter wins over them
// except where background.js adds TEACHER-priority exceptions.
//
// DEBUGGING (in the background worker's DevTools console; see the header of background.js)
//   - filterState                     the policy in force; filterState.v is the version the dashboard shows per device
//   - learned, checked                online-list answers remembered on this Chromebook
//   - chrome.declarativeNetRequest.getDynamicRules().then(console.log)   the rules Chrome actually has
//   - filterBlocks("https://example.com/")   what this Chromebook would do with an address
//   - chrome.storage.local.get(["filter","filterInstalled","learned"]).then(console.log)   what survives restarts
//   - If a device reports "error" as its applied filter version ({type:"filterApplied"}), Chrome refused a rule:
//     recentErrors holds the message ("filter rules: ..."), and the fallback in installFilter() installed only the
//     plain site lists.
//   - If a site is blocked on the Chromebook but the Filters page's site test (or a teacher's "Check a site") says
//     allowed (or the reverse),
//     filterBlocks() and decide() in server/src/filtering.ts have drifted apart: keep their steps in the same order.

let filterState = null; // the compiled policy from the server, or null when filtering is off
const FILTER_PAGE = BLOCKED_PAGE + "?by=filter";
// Rule priorities. Higher wins in Chrome. A teacher's class rules use 2 and 3, and TEACHER for the teacher's
// allowed sites that this filter would otherwise block (see buildRules in background.js).
const FP = { SAFE: 1, BLOCK: 100, NESTED: 101, PATH_ALLOW: 104, PATH_BLOCK: 105, HARD: 110, SERVER: 120, TEACHER: 150, ALWAYS: 200 };
const FILTER_ESSENTIAL = ["accounts.google.com"];
const IP_HOST = /^(\d{1,3}\.){3}\d{1,3}$|^\[[0-9a-f:.]+\]$/i;
const isPathEntry = (e) => e.includes("/");
const strictlyUnder = (inner, outer) => inner.endsWith("." + outer);
const chunks = (list, n) => { const out = []; for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n)); return out; };

// Checks and copies every field of a {type:"filter"} policy message, so nothing unexpected from the network reaches
// Chrome's rules. The fields match CompiledFilter in server/src/filtering.ts.
function cleanFilter(msg) {
  const list = (x, max) => cleanEntries(Array.isArray(x) ? x : []).slice(0, max);
  return {
    v: String(msg.v ?? "").slice(0, 20),
    mode: msg.mode === "allowOnly" ? "allowOnly" : "block",
    // cleanEntries (background.js) caps lists at 200 for class modes; the school filter's lists can be much longer.
    allow: list(msg.allow, 20000), block: list(msg.block, 30000), hard: list(msg.hard, 20000), always: list(msg.always, 20000),
    safeSearch: msg.safeSearch === true,
    youtube: ["moderate", "strict"].includes(msg.youtube) ? msg.youtube : "off",
    blockIpUrls: msg.blockIpUrls === true, blockDataUrls: msg.blockDataUrls === true, closeIncognito: msg.closeIncognito === true,
    extensions: ["report", "vpn", "all"].includes(msg.extensions) ? msg.extensions : "off",
    report: { visits: msg.report?.visits === true, searches: msg.report?.searches === true },
    online: {
      block: ids(msg.online?.block), hard: ids(msg.online?.hard), always: ids(msg.online?.always), gen: String(msg.online?.gen ?? "").slice(0, 200),
    },
  };
}
const ids = (x) => (Array.isArray(x) ? x : []).filter((n) => Number.isInteger(n) && n > 0).slice(0, 100);
const usesOnline = (f) => !!f?.online && f.online.block.length + f.online.hard.length + f.online.always.length > 0;

// ---------- online block lists: learned blocks ----------
// learned = { v: the policy version they belong to, sites: { "domain": "block" | "hard" | "always" } }
let learned = { v: "", sites: {} };
const LEARNED_MAX = 5000;
const TIERS = ["block", "hard", "always"];
/** How a learned block covers this host, if one does ("always" beats "hard" beats "block"). */
function learnedTier(host) {
  if (!filterState || learned.v !== filterState.v) return null;
  let best = null;
  for (const [d, t] of Object.entries(learned.sites)) if (hostMatches(host, d) && TIERS.indexOf(t) > TIERS.indexOf(best)) best = t;
  return best;
}
const learnedOf = (tier) => (filterState && learned.v === filterState.v ? Object.keys(learned.sites).filter((d) => learned.sites[d] === tier) : []);

// Sites asked about: host -> when (allowed answers are trusted for a while; blocked ones become learned blocks).
const checked = new Map();
const CHECK_TTL = 30 * 60_000;
let pendingChecks = new Set();
let checkTimer = null;
/** Ask the server about this address's site, unless it was asked recently or the filter already decides it. */
function maybeCheck(url) {
  if (!usesOnline(filterState)) return;
  let u;
  try { u = new URL(url); } catch { return; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return;
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (!host.includes(".") || IP_HOST.test(host) || FILTER_ESSENTIAL.some((e) => hostMatches(host, e))) return;
  if (learnedTier(host) === "always" || Date.now() - (checked.get(host) ?? 0) < CHECK_TTL) return;
  pendingChecks.add(host);
  if (pendingChecks.size > 50) pendingChecks = new Set([...pendingChecks].slice(-50));
  if (!checkTimer) checkTimer = setTimeout(flushChecks, 40);
}
// Sends the queued "is this site on an online list?" questions, 20 hosts per message, as {type:"check", hosts}.
function flushChecks() {
  checkTimer = null;
  if (!pendingChecks.size || !ws || ws.readyState !== WebSocket.OPEN) return;
  const hosts = [...pendingChecks].slice(0, 20);
  for (const h of hosts) pendingChecks.delete(h);
  ws.send(JSON.stringify({ type: "check", hosts }));
  if (pendingChecks.size) checkTimer = setTimeout(flushChecks, 40);
}
let learnTimer = null;
/** {type:"checked", v, results:[{host, tier, domain}]} from the server. */
async function onChecked(msg) {
  if (!filterState || msg.v !== filterState.v || !Array.isArray(msg.results)) return;
  if (learned.v !== filterState.v) learned = { v: filterState.v, sites: {} };
  let changed = false;
  for (const r of msg.results.slice(0, 20)) {
    const host = String(r?.host ?? "").toLowerCase();
    if (!host) continue;
    if (r.error) continue; // ask again next time
    checked.set(host, Date.now());
    const domain = String(r.domain ?? "").toLowerCase();
    if (TIERS.includes(r.tier) && /^[a-z0-9.-]+$/.test(domain) && hostMatches(host, domain) && learned.sites[domain] !== r.tier) {
      delete learned.sites[domain]; // re-added at the end, so the oldest are the first dropped when full
      learned.sites[domain] = r.tier;
      changed = true;
    }
  }
  if (checked.size > 3000) for (const k of [...checked.keys()].slice(0, 1000)) checked.delete(k);
  if (!changed) return;
  const keys = Object.keys(learned.sites);
  for (const k of keys.slice(0, Math.max(0, keys.length - LEARNED_MAX))) delete learned.sites[k];
  await chrome.storage.local.set({ learned });
  // Put the new blocks in, and move tabs off them (a few at once, if several answers come in together).
  clearTimeout(learnTimer);
  learnTimer = setTimeout(() => installFilter(), 150);
}
chrome.webNavigation.onBeforeNavigate.addListener((d) => {
  if (d.frameId === 0) maybeCheck(d.url);
});


// The classroom server's host name, which the filter must never block (or the extension would cut itself off).
async function serverHostName() {
  try { return new URL((await getConfig()).serverUrl.replace(/^ws/, "http")).hostname; } catch { return ""; }
}

/** Is this address on the school's Always blocked list (which not even a teacher can open)? */
function alwaysBlocks(url) {
  if (!filterState) return false;
  if (filterState.always?.length && matchesEntries(url, filterState.always)) return true;
  try { return learnedTier(new URL(url).hostname.toLowerCase()) === "always"; } catch { return false; }
}

/** Does the school filter block this address? Same steps as decide() in server/src/filtering.ts. */
function filterBlocks(url, serverHost = "") {
  const f = filterState;
  if (!f) return false;
  let u;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol === "data:") return f.blockDataUrls;
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  const host = u.hostname.toLowerCase();
  if ((serverHost && host === serverHost) || FILTER_ESSENTIAL.some((e) => hostMatches(host, e))) return false;
  const covers = (e) => matchesEntries(url, [e]);
  const lt = learnedTier(host);
  if ((f.always || []).some(covers) || lt === "always") return true;
  if (f.hard.some(covers) || lt === "hard") return true;
  if (f.blockIpUrls && IP_HOST.test(host)) return true;
  if (f.block.filter(isPathEntry).some(covers)) return true;
  if (f.allow.filter(isPathEntry).some(covers)) return false;
  const allowWhole = f.allow.filter((e) => !isPathEntry(e));
  if (f.block.some((b) => !isPathEntry(b) && allowWhole.some((a) => strictlyUnder(b, a)) && covers(b) && !allowWhole.some((a) => strictlyUnder(a, b) && covers(a)))) return true;
  if (allowWhole.some(covers)) return false;
  if (f.mode === "allowOnly") return true;
  return f.block.some(covers) || lt === "block";
}

/** Would the teacher's class rules block this address? (Used so the filter's own exceptions never open what a class mode closes.) */
async function teacherBlocks(url) {
  if (!rulesState || rulesState.mode === "open") return false;
  if (rulesState.mode === "allow") return !matchesEntries(url, cleanEntries(await allowedEntries()));
  return matchesEntries(url, cleanEntries(rulesState.sites));
}

/** Does a running class mode open this address despite the filter? (Its allowed-sites list, but never Always blocked.) */
async function teacherOpens(url) {
  if (approvedOpens(url)) return true; // a teacher said yes to the student's request (unblock.js)
  if (rulesState?.mode !== "allow" || alwaysBlocks(url)) return false;
  return matchesEntries(url, cleanEntries(rulesState.sites));
}

/**
 * The teacher's allowed sites that this filter would block, as Chrome rules that let them through during the class.
 * They are SESSION rules, like the rest of a class mode, so they can never outlive it. Entries on the Always blocked
 * list are left to the higher-priority Always rules, which still win.
 */
function teacherOverrideRules(startId) {
  if (!filterState || rulesState?.mode !== "allow") return [];
  const sites = cleanEntries(rulesState.sites).filter((e) => {
    const url = "https://" + e;
    if (alwaysBlocks(url)) return false;
    // needed when the filter blocks the entry itself, or something inside it
    return filterBlocks(url) || [...filterState.block, ...filterState.hard].some((b) => matchesEntries("https://" + b, [e]));
  });
  const whole = sites.filter((e) => !isPathEntry(e));
  const rules = [];
  let id = startId;
  if (whole.length) rules.push({ id: id++, priority: FP.TEACHER, action: { type: "allow" }, condition: { requestDomains: whole, resourceTypes: ["main_frame", "sub_frame"] } });
  for (const e of sites.filter(isPathEntry).slice(0, 100))
    rules.push({ id: id++, priority: FP.TEACHER, action: { type: "allow" }, condition: { urlFilter: `||${e}^`, resourceTypes: ["main_frame", "sub_frame"] } });
  return rules;
}

/** Turns the policy into Chrome network rules (dynamic rules: they stay in force across restarts). */
async function buildFilterRules() {
  const f = filterState;
  if (!f) return [];
  const rules = [];
  let id = 1;
  const add = (priority, action, condition) => rules.push({ id: id++, priority, action, condition });
  const toPage = { type: "redirect", redirect: { regexSubstitution: FILTER_PAGE + "#\\0" } };
  const ANY = "^https?://.*";
  const serverHost = await serverHostName();
  const allowWhole = f.allow.filter((e) => !isPathEntry(e));
  const blockWhole = f.block.filter((e) => !isPathEntry(e));
  const hardWhole = f.hard.filter((e) => !isPathEntry(e));
  const essentials = [...FILTER_ESSENTIAL, ...(serverHost && !IP_HOST.test(serverHost) ? [serverHost] : [])];
  // Lists can hold thousands of sites; Chrome takes them in one rule, but smaller rules are easier on it.
  const domainRules = (priority, domains, excluded) => {
    for (const part of chunks(domains, 1000)) {
      add(priority, toPage, { regexFilter: ANY, requestDomains: part, ...(excluded.length ? { excludedRequestDomains: excluded } : {}), resourceTypes: ["main_frame"] });
      add(priority, { type: "block" }, { requestDomains: part, ...(excluded.length ? { excludedRequestDomains: excluded } : {}), resourceTypes: ["sub_frame"] });
    }
  };
  // Chrome allows about 1000 pattern rules in total, shared with class modes; keep the filter well below that.
  let patterns = 0;
  const pathRules = (priority, entries, action) => {
    for (const e of entries) {
      if (patterns >= 600) break;
      patterns++;
      if (action === "allow") add(priority, { type: "allow" }, { urlFilter: `||${e}^`, resourceTypes: ["main_frame", "sub_frame"] });
      else {
        add(priority, { type: "redirect", redirect: { regexSubstitution: FILTER_PAGE + "#\\1" } }, { regexFilter: pageRegex(e), resourceTypes: ["main_frame"] });
        add(priority, { type: "block" }, { urlFilter: `||${e}^`, resourceTypes: ["sub_frame"] });
      }
    }
  };

  // 1. The base: "everything except the blocked list", or "only the allowed list".
  if (f.mode === "allowOnly") {
    const excluded = [...new Set([...allowWhole, ...essentials])];
    add(FP.BLOCK, toPage, { regexFilter: ANY, excludedRequestDomains: excluded, resourceTypes: ["main_frame"] });
    add(FP.BLOCK, { type: "block" }, { urlFilter: "|http", excludedRequestDomains: excluded, resourceTypes: ["sub_frame"] });
  } else {
    const plain = blockWhole.filter((b) => !allowWhole.some((a) => strictlyUnder(b, a)));
    if (plain.length) domainRules(FP.BLOCK, plain, allowWhole);
  }
  // 2. Blocked sites inside allowed ones ("mail.google.com" when "google.com" is allowed).
  for (const b of blockWhole.filter((b) => allowWhole.some((a) => strictlyUnder(b, a))))
    domainRules(FP.NESTED, [b], allowWhole.filter((a) => strictlyUnder(a, b)));
  // 3. Allowed and blocked parts of sites. An allowed part that the teacher's class mode closes is left out, so the
  //    filter never opens what a class mode blocks.
  const pathAllows = [];
  for (const e of f.allow.filter(isPathEntry)) if (!(await teacherBlocks("https://" + e))) pathAllows.push(e);
  pathRules(FP.PATH_ALLOW, pathAllows, "allow");
  pathRules(FP.PATH_BLOCK, f.block.filter(isPathEntry), "block");
  // 4. Stricter blocks and bypass tricks beat everything.
  if (hardWhole.length) domainRules(FP.HARD, hardWhole, []);
  // Sites the server said are on online block lists, each at its strength (an ordinary one gives way to allowed sites).
  const learnedSoft = f.mode === "allowOnly" ? [] : learnedOf("block").filter((d) => !allowWhole.some((a) => hostMatches(d, a)));
  if (learnedSoft.length) domainRules(FP.BLOCK, learnedSoft, allowWhole.filter((a) => learnedSoft.some((d) => strictlyUnder(a, d))));
  const learnedHard = learnedOf("hard");
  if (learnedHard.length) domainRules(FP.HARD, learnedHard, []);
  pathRules(FP.HARD, f.hard.filter(isPathEntry), "block");
  if (f.blockIpUrls) {
    add(FP.HARD, toPage, { regexFilter: "^https?://(\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}|\\[[0-9a-fA-F:.]+\\])(:\\d+)?([/?#].*)?$", resourceTypes: ["main_frame"] });
    add(FP.HARD, { type: "block" }, { regexFilter: "^https?://(\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}|\\[[0-9a-fA-F:.]+\\])(:\\d+)?([/?#].*)?$", resourceTypes: ["sub_frame"] });
  }
  // The classroom server always opens, even when it is reached by IP address.
  // The Always blocked list beats everything, a teacher's allowed sites included.
  const alwaysWhole = (f.always || []).filter((e) => !isPathEntry(e));
  if (alwaysWhole.length) domainRules(FP.ALWAYS, alwaysWhole, []);
  const learnedAlways = learnedOf("always");
  if (learnedAlways.length) domainRules(FP.ALWAYS, learnedAlways, []);
  patterns = Math.min(patterns, 500); // always leave room for the Always blocked parts of sites
  pathRules(FP.ALWAYS, (f.always || []).filter(isPathEntry), "block");
  if (serverHost) add(FP.SERVER, { type: "allow" }, { urlFilter: `||${serverHost}^`, resourceTypes: ["main_frame", "sub_frame"] });
  // 5. SafeSearch and YouTube restricted mode (lowest priority, so any block still wins).
  if (f.safeSearch) {
    const safe = (regexFilter, key, value) =>
      add(FP.SAFE, { type: "redirect", redirect: { transform: { queryTransform: { addOrReplaceParams: [{ key, value }] } } } }, { regexFilter, resourceTypes: ["main_frame"] });
    safe("^https?://(www\\.)?google\\.[a-z]{2,3}(\\.[a-z]{2})?/(search|images|webhp)", "safe", "active");
    safe("^https?://(www\\.)?bing\\.com/(search|images|videos)", "adlt", "strict");
    safe("^https?://(html\\.|www\\.)?duckduckgo\\.com/", "kp", "1");
    safe("^https?://search\\.yahoo\\.com/search", "vm", "r");
  }
  if (f.youtube !== "off") {
    add(FP.SAFE, { type: "modifyHeaders", requestHeaders: [{ header: "YouTube-Restrict", operation: "set", value: f.youtube === "strict" ? "Strict" : "Moderate" }] },
      { requestDomains: ["youtube.com", "youtubei.googleapis.com", "youtube.googleapis.com", "youtube-nocookie.com"],
        resourceTypes: ["main_frame", "sub_frame", "xmlhttprequest", "other"] });
  }
  return rules;
}

let filterBusy = Promise.resolve();
/** Puts the current policy into Chrome (one at a time), then moves tabs off sites it now blocks. */
function installFilter() {
  filterBusy = filterBusy.then(async () => {
    const old = await chrome.declarativeNetRequest.getDynamicRules();
    let ok = true;
    try {
      await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: old.map((r) => r.id), addRules: await buildFilterRules() });
    } catch (e) {
      ok = false;
      noteError("filter rules: " + (e?.message ?? e));
      // Never leave the Chromebook unfiltered because one rule was refused: fall back to the plain site lists.
      try {
        const keep = filterState;
        await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: (await chrome.declarativeNetRequest.getDynamicRules()).map((r) => r.id),
          addRules: (await buildFilterRules()).filter((r) => !r.condition.regexFilter || r.condition.regexFilter === "^https?://.*") });
        filterState = keep;
      } catch (e2) { noteError("filter fallback: " + (e2?.message ?? e2)); }
    }
    await chrome.storage.local.set({ filterInstalled: filterState?.v ?? "" });
    await installRules(); // the class rules carry the teacher's exceptions to the filter, which may have changed
    reportFilterApplied(ok);
    if (filterState) await sweepForFilter();
  }).catch((e) => noteError("filter: " + (e?.message ?? e)));
  return filterBusy;
}

// Moves open tabs that the current policy blocks to the block page (rules only catch new navigations).
async function sweepForFilter() {
  const sh = await serverHostName();
  for (const tab of await chrome.tabs.query({})) {
    const url = tab.url || tab.pendingUrl || "";
    if (filterBlocks(url, sh) && !(await teacherOpens(url))) chrome.tabs.update(tab.id, { url: FILTER_PAGE + "#" + url.slice(0, 1000) }).catch(() => {});
  }
}

// Tells the server which policy version is now in force ({type:"filterApplied", v}), or "error" if Chrome refused the
// rules. The Filters page Overview compares this with the current version.
async function reportFilterApplied(ok = true) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const incognitoAccess = await chrome.extension.isAllowedIncognitoAccess().catch(() => null);
  ws.send(JSON.stringify({ type: "filterApplied", v: ok ? filterState?.v ?? "" : "error", incognitoAccess }));
}

/** {type:"filter", ...policy} or {type:"filter", off:true} from the server. */
async function setFilter(msg) {
  filterState = msg.off === true ? null : cleanFilter(msg);
  if (!filterState || learned.v !== filterState.v) {
    // A new policy (or a list refresh): learned blocks and answers start over, and open tabs are checked again.
    learned = { v: filterState?.v ?? "", sites: {} };
    checked.clear();
    await chrome.storage.local.set({ learned });
    if (usesOnline(filterState)) for (const t of await chrome.tabs.query({})) if (t.url) maybeCheck(t.url);
  }
  await chrome.storage.local.set({ filter: filterState });
  await installFilter();
  if (filterState) checkOtherExtensions();
}

// Blocked tries and bypass attempts go to the server for the Filters page. Kept briefly while offline.
const filterOutbox = [];
// One {type:"filterEvent"} for the Filters page records: kind "blocked", or a bypass kind (incognito, proxy,
// extension, data-url...). Up to 30 are kept while offline and sent after the next hello.
function filterReport(kind, url = "", detail = "") {
  const msg = { type: "filterEvent", kind, url: String(url).slice(0, 400), detail: String(detail).slice(0, 200) };
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  else if (filterOutbox.push(msg) > 30) filterOutbox.shift();
}
function flushFilterOutbox() {
  while (filterOutbox.length && ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(filterOutbox.shift()));
}

// ---------- bypass tricks the network rules can't see ----------
// Pages typed in as data: addresses never touch the network, so the rules above never see them.
chrome.webNavigation.onBeforeNavigate.addListener((d) => {
  if (d.frameId !== 0 || !filterState?.blockDataUrls || !d.url.startsWith("data:")) return;
  chrome.tabs.update(d.tabId, { url: FILTER_PAGE + "#data:" }).catch(() => {});
  filterReport("data-url", "data:", d.url.slice(0, 80));
});
// Pages that change address without loading (YouTube, Google Docs...) are checked here too.
chrome.webNavigation.onHistoryStateUpdated.addListener(async (d) => {
  if (d.frameId !== 0 || !filterState) return;
  if (filterBlocks(d.url, await serverHostName()) && !(await teacherOpens(d.url))) chrome.tabs.update(d.tabId, { url: FILTER_PAGE + "#" + d.url }).catch(() => {});
});

// Incognito windows. Google Admin should switch incognito off for students; if it is still possible and this extension
// can see the window, close it.
function onMaybeIncognito(tab) {
  if (!filterState?.closeIncognito || !tab.incognito) return;
  chrome.tabs.remove(tab.id).catch(() => {});
  filterReport("incognito", tab.pendingUrl || tab.url || "", "closed an incognito tab");
}
chrome.tabs.onCreated.addListener(onMaybeIncognito);

// Other extensions: a VPN or proxy extension sends pages around the filter. Depending on the policy we report them,
// switch off VPN/proxy ones, or switch off every extension the school didn't install. Extensions installed by
// Google Admin are never touched.
const reportedExtensions = new Set();
// Applies the policy's "Other extensions" setting (off / report / vpn / all). Extensions installed by Google Admin and
// themes are always left alone.
async function checkOtherExtensions() {
  const how = filterState?.extensions;
  if (!how || how === "off" || !chrome.management) return;
  let all = [];
  try { all = await chrome.management.getAll(); } catch { return; }
  for (const e of all) {
    if (e.id === chrome.runtime.id || !e.enabled || e.installType === "admin" || e.type === "theme") continue;
    const vpn = (e.permissions || []).some((p) => p === "proxy" || p === "vpnProvider");
    const off = how === "all" || (how === "vpn" && vpn);
    if (off) {
      try {
        await chrome.management.setEnabled(e.id, false);
        filterReport("extension", "", `switched off ${vpn ? "VPN/proxy " : ""}extension "${e.name}"`);
      } catch (err) {
        filterReport("extension", "", `could not switch off "${e.name}": ${err?.message ?? err}`);
      }
    } else if (!reportedExtensions.has(e.id)) {
      reportedExtensions.add(e.id);
      filterReport("extension", "", `${vpn ? "VPN/proxy " : ""}extension "${e.name}" is installed`);
    }
  }
  checkProxy();
}
if (chrome.management) {
  chrome.management.onInstalled.addListener(() => checkOtherExtensions());
  chrome.management.onEnabled.addListener(() => checkOtherExtensions());
}
// Another extension that took over the browser's proxy setting. Not reported when an extension the school installed
// can set the proxy (another school filter running alongside this one, for example), and only once until it changes.
let proxyReported = false;
async function schoolProxyExtension() {
  try {
    return (await chrome.management.getAll()).some((e) => e.enabled && e.installType === "admin" && e.id !== chrome.runtime.id && (e.permissions || []).includes("proxy"));
  } catch { return false; }
}
// Reports another extension controlling Chrome's proxy setting (a common way around a filter), once until it changes.
async function checkProxy(changed = false) {
  if (!filterState || !chrome.proxy) return;
  try {
    const s = await chrome.proxy.settings.get({ incognito: false });
    const other = s.levelOfControl === "controlled_by_other_extensions";
    if (!other) { proxyReported = false; return; }
    if ((proxyReported && !changed) || (await schoolProxyExtension())) return;
    proxyReported = true;
    filterReport("proxy", "", changed ? "another extension changed the proxy setting" : "another extension controls the proxy setting");
  } catch { /* not available */ }
}
chrome.proxy?.settings.onChange.addListener((d) => {
  if (d.levelOfControl === "controlled_by_other_extensions") { checkProxy(true); checkOtherExtensions(); }
});

// ---------- school-wide records (only when switched on in the Filters page) ----------
// The site (host name only) of each page opened, so the filter admin sees what the school uses; and, if allowed,
// what a student searched for on the main search engines and YouTube. Never the page's contents.
const SEARCH_PARAMS = [[/(^|\.)google\./, "q"], [/(^|\.)bing\.com$/, "q"], [/(^|\.)duckduckgo\.com$/, "q"], [/(^|\.)search\.yahoo\.com$/, "p"],
  [/(^|\.)youtube\.com$/, "search_query"], [/(^|\.)ecosia\.org$/, "q"], [/(^|\.)search\.brave\.com$/, "q"]];
let lastVisit = "";
chrome.tabs.onUpdated.addListener((id, change, tab) => {
  const rep = filterState?.report;
  if (!change.url || !rep || (!rep.visits && !rep.searches) || tab.incognito || !/^https?:/.test(change.url)) return;
  if (change.url === lastVisit) return;
  lastVisit = change.url;
  let u;
  try { u = new URL(change.url); } catch { return; }
  const host = u.hostname.toLowerCase();
  let search = "";
  if (rep.searches) {
    const hit = SEARCH_PARAMS.find(([re]) => re.test(host));
    if (hit) search = (u.searchParams.get(hit[1]) || "").slice(0, 200);
  }
  if (!rep.visits && !search) return;
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "visit", host, search }));
});

// After a restart (of the browser, or of this background worker): put the last policy back if Chrome lost the rules.
chrome.storage.local.get(["filter", "filterInstalled", "learned"]).then(async ({ filter, filterInstalled, learned: l }) => {
  if (!filter) return;
  filterState = filter;
  if (l && l.v === filter.v && l.sites && typeof l.sites === "object") learned = l;
  const have = await chrome.declarativeNetRequest.getDynamicRules();
  if (!have.length || filterInstalled !== filter.v) installFilter();
});

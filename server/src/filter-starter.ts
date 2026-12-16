// filter-starter.ts: "Recommended starting setup" on the Filters page (Overview), so a school doesn't start from a
// blank filter. It only ever ADDS blocks and turns protections ON; it never removes anything a school set, never
// loosens a setting and never switches filtering itself on. planStarter() lists what it would change (shown before
// the admin confirms); applyStarter() does it. Used by filter-routes.ts (GET/POST /api/filter/starter).
//
// What it sets up:
//   - Online lists switched on (and downloaded): adult (UT1 + HaGeZi NSFW), gambling (UT1), malware and phishing
//     (UT1), and the bypass lists (UT1 proxies/redirectors, UT1 VPN, HaGeZi bypass tools).
//   - School default: blocks adult, gambling and malware; SafeSearch on; YouTube at least Moderate; sites opened by IP
//     address and typed-in data: pages blocked; incognito tabs closed; VPN and proxy extensions switched off.
//   - Always blocked (nothing opens them, not even a teacher): the built-in bypass tools list plus the three online
//     bypass lists. Students use proxies and VPNs to get around everything else, so they go here.
// Games, social media, video and the rest are left alone: that is each school's (and each OU's) choice.
import { alwaysBlocked, listPolicies, saveAlwaysBlocked, savePolicy, type FilterLayer } from "./filtering.js";
import { CATALOG, expectedSites, listOnline, roomFor, setOnlineEnabled } from "./online-lists.js";

const DEFAULT_LISTS = ["ut1:adult", "hagezi:nsfw", "ut1:gambling", "ut1:malware"];
const ALWAYS_LISTS = ["ut1:redirector", "ut1:vpn", "hagezi:doh-vpn-proxy-bypass"];

export interface StarterPlan {
  lists: { key: string; name: string; on: boolean; noRoom: string | null }[]; // on = already switched on
  defaultChanges: string[];
  alwaysChanges: string[];
  nothingToDo: boolean;
}

const nameOf = (key: string) => CATALOG.find((c) => c.key === key)?.name ?? key;
const YT_ORDER = ["off", "moderate", "strict"];
const EXT_ORDER = ["off", "report", "vpn", "all"];

/** The school default's settings after the starter setup (never weaker than now), and what changed, in words. */
function defaultAfter(cur: FilterLayer, onlineKeys: string[]): { next: FilterLayer; changes: string[] } {
  const next: FilterLayer = { ...cur };
  const changes: string[] = [];
  const cats = new Set(cur.categories ?? []);
  for (const k of onlineKeys) if (!cats.has(k)) cats.add(k);
  next.categories = [...cats];
  for (const [field, label] of [["safeSearch", "SafeSearch on"], ["blockIpUrls", "Block sites opened by IP address"],
    ["blockDataUrls", "Block typed-in data: pages"], ["closeIncognito", "Close incognito tabs"]] as const) {
    if (cur[field] !== true) { next[field] = true; changes.push(label); }
  }
  if (YT_ORDER.indexOf(cur.youtube ?? "off") < 1) { next.youtube = "moderate"; changes.push("YouTube restricted mode: Moderate"); }
  if (EXT_ORDER.indexOf(cur.extensions ?? "off") < 2) { next.extensions = "vpn"; changes.push("Switch off VPN and proxy extensions"); }
  return { next, changes };
}

export function planStarter(): StarterPlan {
  const online = new Map(listOnline().map((l) => [l.key, l]));
  const lists = [...DEFAULT_LISTS, ...ALWAYS_LISTS].map((key) => {
    const l = online.get(key)!;
    const entry = CATALOG.find((c) => c.key === key)!;
    return { key, name: l.name, on: l.enabled, noRoom: l.enabled ? null : roomFor(expectedSites(l.id, entry), true) };
  });
  const usable = new Set(lists.filter((l) => !l.noRoom).map((l) => l.key));
  const def = listPolicies().find((p) => p.scope === "default")?.settings ?? {};
  const have = new Set(def.categories ?? []);
  const idOf = (key: string) => online.get(key)?.id;
  const defaultChanges = DEFAULT_LISTS.filter((k) => usable.has(k) && !(idOf(k) && have.has(`online:${idOf(k)}`))).map((k) => `Block ${nameOf(k)}`);
  defaultChanges.push(...defaultAfter(def, []).changes);
  const always = alwaysBlocked();
  const alwaysHave = new Set(always.categories);
  const alwaysChanges: string[] = [];
  if (!alwaysHave.has("bypass")) alwaysChanges.push("Bypass tools (built-in list)");
  for (const k of ALWAYS_LISTS) if (usable.has(k) && !(idOf(k) && alwaysHave.has(`online:${idOf(k)}`))) alwaysChanges.push(nameOf(k));
  return { lists, defaultChanges, alwaysChanges, nothingToDo: !defaultChanges.length && !alwaysChanges.length && lists.every((l) => l.on || l.noRoom) };
}

/** Applies the plan. Returns the ids of lists it switched on (the caller downloads them) and the plan it applied. */
export function applyStarter(actor: string): { plan: StarterPlan; switchedOn: number[] } {
  const plan = planStarter();
  const switchedOn: number[] = [];
  const ids = new Map<string, number>();
  for (const l of plan.lists) {
    if (l.noRoom) continue; // not enough disk or memory for it: skipped, and the page says why
    const id = setOnlineEnabled(l.key, true);
    ids.set(l.key, id);
    if (!l.on) switchedOn.push(id);
  }
  const keys = (list: string[]) => list.filter((k) => ids.has(k)).map((k) => `online:${ids.get(k)}`);
  const def = listPolicies().find((p) => p.scope === "default")?.settings ?? {};
  const { next } = defaultAfter(def, keys(DEFAULT_LISTS));
  savePolicy("default", "", next, `${actor} (recommended starting setup)`);
  const always = alwaysBlocked();
  saveAlwaysBlocked({ sites: always.sites, categories: [...new Set([...always.categories, "bypass", ...keys(ALWAYS_LISTS)])] }, `${actor} (recommended starting setup)`);
  return { plan, switchedOn };
}

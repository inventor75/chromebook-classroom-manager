// filter-routes.ts: the Filters page API. Admins and filter admins only (requireFilterAdmin), except the teachers'
// "Check a site" route. Every change is written to the filter change log (filtering.ts), and `changed()` tells the
// server to send connected Chromebooks their new rules.
//
// Registered once from index.ts (registerFilterRoutes), which passes the FilterHooks below. The page that calls these
// routes is server/public/filters.js (search there for the path).
//
// Route map:
//   GET  /api/filter                       everything the page needs on first load
//   PUT  /api/filter/enabled | report | always
//   GET  /api/filter/top-blocked | top-visits | searches | log | events | status     (Records and Overview)
//   PUT|DELETE /api/filter/policies[/:id]  school default, org unit or label policies
//   POST|PUT|DELETE /api/filter/groups[/:id], GET|POST|DELETE .../members[/:email]
//   PUT|DELETE /api/filter/students/:email a student's exception
//   GET  /api/filter/explain, /api/filter/test, /api/filter/student-search            (Students part of the page)
//   GET  /api/filter/categories/:key, POST|PUT|DELETE /api/filter/lists[/:id]         (site lists)
//   GET|PUT /api/filter/online, POST /api/filter/online/:id/refresh, GET .../lookup   (online block lists)
//   GET  /api/filter/requests, POST /api/filter/requests/:id[/end]                         (unblock requests queue)
//   GET  /api/check-site                   teachers (requireUser): "Check a site" before class
//
// Debugging: a change that saved but didn't reach Chromebooks -> it must go through `change()` (or call
// hooks.changed() itself), which runs recomputeFilters in index.ts. Errors thrown as FilterError come back as
// { error } with their status; anything else is a real bug and shows up in the server log as a 500.
import type { FastifyInstance, FastifyReply } from "fastify";
import { requireFilterAdmin, requireUser } from "./auth.js";
import { watchableStudents } from "./db.js";
import { getConfig } from "./config.js";
import { searchStudents } from "./students.js";
import {
  FilterError,
  addMembers,
  alwaysBlocked,
  listSearches,
  checkForTeacher,
  logFilterChange,
  reportSettings,
  saveReportSettings,
  topBlocked,
  topVisits,
  saveAlwaysBlocked,
  deleteException,
  deleteGroup,
  deleteList,
  deletePolicy,
  explain,
  dailySummary,
  filteringEnabled,
  getListSites,
  groupMembers,
  knownPlaces,
  listCategories,
  listExceptions,
  listFilterEvents,
  listFilterLog,
  listGroups,
  listLists,
  listPolicies,
  removeMember,
  saveException,
  saveGroup,
  saveList,
  savePolicy,
  setFilteringEnabled,
  testSite,
} from "./filtering.js";
import { FILTER_CATEGORIES } from "./filter-categories.js";
import { adminCount, adminDecide, adminList, endTempUnblock, requestsBy, type UnblockRequest } from "./unblock.js";
import { applyStarter, planStarter } from "./filter-starter.js";
import { CATALOG, enabledOnline, expectedSites, isRefreshing, listOnline, listsContaining, needs, onlineName, refreshList, roomFor, serverRoom, setOnlineEnabled } from "./online-lists.js";

export interface FilterHooks {
  /** Something changed: send every connected Chromebook its (possibly new) rules. */
  changed: () => void;
  /** Connected Chromebooks and whether each runs the current rules. */
  status: () => { email: string; version: string; filterV: string; expectedV: string; incognitoAccess: boolean | null }[];
  /** An admin decided an unblock request: tell the student. */
  decided: (r: UnblockRequest) => void;
}

/** The numeric :id from the route path. */
const id = (req: any) => Number(req.params.id);
/** FilterError -> clean HTTP error for the page; anything else is rethrown (Fastify logs it and answers 500). */
const fail =(e: unknown, reply: FastifyReply) => {
  if (e instanceof FilterError) return reply.code(e.status).send({ error: e.message });
  throw e;
};
/** The classroom server's own host name: always allowed, so "Test a site" says so too. */
const serverHost = () => {
  try {
    return new URL(getConfig("PUBLIC_URL")).hostname;
  } catch {
    return "";
  }
};

export function registerFilterRoutes(app: FastifyInstance, hooks: FilterHooks) {
  const pre = { preHandler: requireFilterAdmin };
  const by = (req: any) => req.user!.email as string;
  // Run a change, then push the new rules out.
  const change = <T>(reply: FastifyReply, fn: () => T) => {
    try {
      const out = fn();
      hooks.changed();
      return out ?? { ok: true };
    } catch (e) {
      return fail(e, reply);
    }
  };

  // Everything the page needs on first load.
  app.get("/api/filter", pre, async () => ({
    enabled: filteringEnabled(),
    policies: listPolicies(),
    groups: listGroups(),
    exceptions: listExceptions(),
    categories: listCategories(),
    places: knownPlaces(),
    always: alwaysBlocked(),
    report: reportSettings(),
    requests: adminCount(),
  }));
  app.put("/api/filter/report", pre, async (req, reply) => change(reply, () => saveReportSettings(req.body, by(req))));
  // School-wide records: most-blocked sites, most-visited sites, and searches.
  const days = (req: any) => Math.min(90, Math.max(1, Number((req.query as any).days) || 7));
  app.get("/api/filter/top-blocked", pre, async (req) => topBlocked(days(req)));
  app.get("/api/filter/top-visits", pre, async (req) => topVisits(days(req), String((req.query as any).q ?? "")));
  app.get("/api/filter/searches", pre, async (req) => {
    const q = req.query as any;
    return listSearches({ q: q.q, email: q.email, before: Number(q.before) || undefined });
  });
  // The school's Always blocked list: nothing opens these, not even a teacher's class mode.
  app.put("/api/filter/always", { ...pre, bodyLimit: 4 * 1024 * 1024 }, async (req, reply) => change(reply, () => saveAlwaysBlocked(req.body, by(req))));
  app.put("/api/filter/enabled", pre, async (req, reply) =>
    change(reply, () => setFilteringEnabled((req.body as any)?.enabled === true, by(req))));

  // Policies: the school default, an org unit, or a policy label.
  app.put("/api/filter/policies", pre, async (req, reply) => {
    const b = (req.body ?? {}) as any;
    return change(reply, () => ({ id: savePolicy(b.scope, b.target, b.settings, by(req)) }));
  });
  app.delete("/api/filter/policies/:id", pre, async (req, reply) => change(reply, () => deletePolicy(id(req), by(req))));

  // Groups and their members.
  app.post("/api/filter/groups", pre, async (req, reply) => change(reply, () => ({ id: saveGroup(null, req.body, by(req)) })));
  app.put("/api/filter/groups/:id", pre, async (req, reply) => change(reply, () => ({ id: saveGroup(id(req), req.body, by(req)) })));
  app.delete("/api/filter/groups/:id", pre, async (req, reply) => change(reply, () => deleteGroup(id(req), by(req))));
  app.get("/api/filter/groups/:id/members", pre, async (req) => groupMembers(id(req)));
  app.post("/api/filter/groups/:id/members", pre, async (req, reply) => change(reply, () => ({ added: addMembers(id(req), req.body, by(req)) })));
  app.delete("/api/filter/groups/:id/members/:email", pre, async (req, reply) =>
    change(reply, () => removeMember(id(req), decodeURIComponent((req.params as any).email), by(req))));

  // One student's exception.
  app.put("/api/filter/students/:email", pre, async (req, reply) =>
    change(reply, () => saveException(decodeURIComponent((req.params as any).email), req.body, by(req))));
  app.delete("/api/filter/students/:email", pre, async (req, reply) =>
    change(reply, () => deleteException(decodeURIComponent((req.params as any).email), by(req))));

  // Look up a student: their effective policy and where each part came from.
  app.get("/api/filter/explain", pre, async (req, reply) => {
    const email = String((req.query as any).email ?? "").trim();
    if (!email) return reply.code(400).send({ error: "Enter a student's email." });
    return explain(email);
  });
  // Test a site for a student.
  app.get("/api/filter/test", pre, async (req, reply) => {
    const q = req.query as any;
    const email = String(q.email ?? "").trim();
    const url = String(q.url ?? "").trim().slice(0, 2000);
    if (!email || !url) return reply.code(400).send({ error: "Enter a student's email and a web address." });
    return testSite(email, url, serverHost());
  });
  // Student search, for adding students to groups (filter admins can't use the teachers' student search).
  app.get("/api/filter/student-search", pre, async (req) => {
    const q = req.query as any;
    return searchStudents({ q: String(q.q ?? "").slice(0, 100), group: String(q.group ?? "").slice(0, 300), limit: 200 });
  });

  // Site lists: the built-in ones (read only) and the school's own.
  app.get("/api/filter/categories/:key", pre, async (req, reply) => {
    const key = String((req.params as any).key);
    const b = FILTER_CATEGORIES.find((c) => c.key === key);
    if (b) return { key, name: b.name, description: b.description, sites: b.sites, builtIn: true };
    const m = /^list:(\d+)$/.exec(key);
    const l = m ? listLists().find((x) => x.id === Number(m[1])) : undefined;
    if (!l) return reply.code(404).send({ error: "No such list." });
    return { key, id: l.id, name: l.name, description: l.description, sites: getListSites(l.id), builtIn: false };
  });
  app.post("/api/filter/lists", { ...pre, bodyLimit: 4 * 1024 * 1024 }, async (req, reply) => change(reply, () => ({ id: saveList(null, req.body, by(req)) })));
  app.put("/api/filter/lists/:id", { ...pre, bodyLimit: 4 * 1024 * 1024 }, async (req, reply) => change(reply, () => ({ id: saveList(id(req), req.body, by(req)) })));
  app.delete("/api/filter/lists/:id", pre, async (req, reply) => change(reply, () => deleteList(id(req), by(req))));

  // Online block lists (UT1, HaGeZi, StevenBlack): the catalog, switching one on or off, refreshing, looking a site up.
  app.get("/api/filter/online", pre, async () => {
    const room = serverRoom();
    // For each list: what it needs, and the reason it can't be switched on right now (null if it can).
    const lists = listOnline().map((l) => {
      const entry = CATALOG.find((c) => c.key === l.key)!;
      const sites = expectedSites(l.id, entry);
      return { ...l, needs: needs(sites), noRoom: l.enabled ? null : roomFor(sites, true) };
    });
    return { lists, refreshing: isRefreshing(), room };
  });
  app.put("/api/filter/online", pre, async (req, reply) => {
    const b = req.body as any;
    const key = String(b?.key ?? "");
    const entry = CATALOG.find((c) => c.key === key);
    if (!entry) return reply.code(404).send({ error: "No such list." });
    const on = b?.enabled === true;
    if (on) {
      // A big list could fill the disk or the memory and stop the whole server: refuse it here, with the reason.
      const known = listOnline().find((l) => l.key === key);
      const noRoom = roomFor(expectedSites(known?.id ?? null, entry), true);
      if (noRoom) return reply.code(507).send({ error: noRoom });
    }
    // Switching a list on answers at once; the download runs in the background and pushes new rules when done.
    const listId = setOnlineEnabled(key, on);
    logFilterChange(by(req), on ? "online-on" : "online-off", entry.name, on ? "will download it now and refresh it every night" : "stopped using it");
    hooks.changed();
    if (on) void refreshList(listId).then(hooks.changed);
    return { id: listId };
  });
  app.post("/api/filter/online/:id/refresh", pre, async (req, reply) => {
    const listId = id(req);
    if (!enabledOnline().some((l) => l.id === listId)) return reply.code(404).send({ error: "That list isn't switched on." });
    if (isRefreshing()) return reply.code(409).send({ error: "Lists are being refreshed right now. Try again in a few minutes." });
    void refreshList(listId).then(hooks.changed);
    return { ok: true };
  });
  app.get("/api/filter/online/lookup", pre, async (req) => {
    const host = String((req.query as any).host ?? "").trim().toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/[/:?#].*$/, "").slice(0, 253);
    const ids = enabledOnline().map((l) => l.id);
    return { host, lists: listsContaining(host, ids).map((h) => ({ id: h.id, name: onlineName(h.id), domain: h.domain })) };
  });

  // "Check a site" for teachers, before class: where the school filter blocks it, and for which of their students.
  app.get("/api/check-site", { preHandler: requireUser }, async (req, reply) => {
    const q = req.query as any;
    const raw = String(q.url ?? "").trim().slice(0, 1000);
    if (!raw) return reply.code(400).send({ error: "Type a web address." });
    let emails: string[] = [];
    if (q.classId) {
      const list = watchableStudents(req.user!, Number(q.classId));
      if (!list) return reply.code(404).send({ error: "class not found" });
      emails = list;
    }
    const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : "https://" + raw;
    try {
      new URL(url);
    } catch {
      return reply.code(400).send({ error: "That isn't a web address." });
    }
    return { url, ...checkForTeacher(url, emails, serverHost()) };
  });

  // Unblock requests waiting on the admins (out of class, or passed on by a teacher), and the decided ones.
  app.get("/api/filter/requests", pre, async (req) => {
    const q = req.query as any;
    if (q.email) return requestsBy(String(q.email));
    return adminList(q.which === "done" ? "done" : "open", Number(q.before) || undefined);
  });
  app.post("/api/filter/requests/:id", pre, async (req, reply) => {
    const b = req.body as any;
    const decision = b?.decision === "school" || b?.decision === "student" || b?.decision === "denied" ? b.decision : null;
    if (!decision) return reply.code(400).send({ error: "Choose allow for the school, allow for this student, or deny." });
    return change(reply, () => {
      const out = adminDecide(id(req), by(req), decision, b?.entry, b?.note, Date.now(), b?.minutes);
      hooks.decided(out.request);
      return out;
    });
  });
  // End a time-limited "allow for this student" early.
  app.post("/api/filter/requests/:id/end", pre, async (req, reply) => change(reply, () => endTempUnblock(id(req), by(req))));

  // Records: the change log, and students' blocked tries and bypass attempts.
  app.get("/api/filter/log", pre, async (req) => listFilterLog(Number((req.query as any).before) || undefined));
  app.get("/api/filter/events", pre, async (req) => {
    const q = req.query as any;
    return listFilterEvents({ kind: q.kind, email: q.email, host: q.host, before: Number(q.before) || undefined });
  });
  // Which connected Chromebooks run the current rules (a Chromebook that doesn't may have its extension tampered with).
  app.get("/api/filter/status", pre, async () => {
    const all = hooks.status();
    return {
      enabled: filteringEnabled(),
      connected: all.length,
      current: all.filter((s) => s.filterV === s.expectedV).length,
      behind: all.filter((s) => s.filterV !== s.expectedV).slice(0, 200),
      noIncognitoAccess: all.filter((s) => s.incognitoAccess === false).length,
      summary: dailySummary(),
      requests: adminCount(),
    };
  });
  // "Recommended starting setup" (filter-starter.ts): what it would change, then doing it. Only adds blocks.
  app.get("/api/filter/starter", pre, async () => planStarter());
  app.post("/api/filter/starter", pre, async (req, reply) => {
    try {
      const { plan, switchedOn } = applyStarter(by(req));
      hooks.changed();
      for (const id of switchedOn) void refreshList(id).then(hooks.changed); // downloads run in the background
      return { ok: true, plan, downloading: switchedOn.length };
    } catch (e) {
      return fail(e, reply);
    }
  });
}

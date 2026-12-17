// The Filters page: the school web filter (server/src/filtering.ts). Admins and filter admins only. Uses the helpers
// from app.js ($, el, api, showErr, plural, byText), which is loaded first.
// Sections: Overview, Always blocked, School and org units, Groups, Students, Site lists, Online lists, and the records.
//
// HOW IT CONNECTS
//   - HTML: the "Filters" section of index.html (#filterspanel); each sub-page is one id in FSECTIONS below, and
//     showFSection() picks the loader for it. Opened by showView("filters") in app.js.
//   - Server: every call goes to /api/filter/... (server/src/filter-routes.ts, which has a full route map), backed by
//     server/src/filtering.ts (policies and the decide() rules), online-lists.ts (Online lists), unblock.ts (Unblock
//     requests) and filter-categories.ts (the category names in catName()).
//   - Chromebooks: saving any policy makes the server send a new {type:"filter"} to each student's Chromebook
//     (extension/filter.js), usually within seconds.
//   - User guide for admins: deploy/FILTER.md.
//
// DEBUGGING
//   - F (in the DevTools console) holds everything GET /api/filter returned: policies, groups, exceptions, lists,
//     categories, request count.
//   - On a student's page, "Test" (GET /api/filter/test) runs the server's decide() for that student, and the rule
//     list above it (GET /api/filter/explain) shows which layer each rule came from. The Chromebook copies decide() in
//     filterBlocks() (extension/filter.js), so this explains what the student sees.
//   - After changing this file, raise filters.js?v= in index.html so browsers load the new copy.
let F = null; // everything from GET /api/filter
let fsection = "f-overview";
let fpolicy = { scope: "default", target: "" }; // which policy is open in "School and org units"
let fgroup = null; // the group being edited (null = none, {} = new)
let flist = null; // the list being edited or viewed

const FSECTIONS = ["f-overview", "f-requests", "f-always", "f-policies", "f-groups", "f-students", "f-lists", "f-online", "f-blocked", "f-bypass", "f-visits", "f-searches", "f-log"];
const when = (t) => new Date(t).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const dayText = (t) => new Date(t).toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
const lines = (t) => String(t || "").split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
const untilValue = (input) => (input.value ? new Date(input.value + "T23:59:59").getTime() : null);
const catName = (key) => F?.categories.find((c) => c.key === key)?.name ?? key;
const fmsg = (node, text, isErr) => { node.textContent = text; node.className = isErr ? "err" : "muted"; if (!isErr) setTimeout(() => { if (node.textContent === text) node.textContent = ""; }, 4000); };

// Loads everything the Filters page needs in one call (GET /api/filter) into F, then shows the open sub-page.
// Most save buttons below call this endpoint again afterwards, so F is always what the server has.
async function loadFilters() {
  F = await api("GET", "/api/filter");
  $("fenabled").checked = F.enabled;
  $("fstate").textContent = F.enabled ? "On" : "Off";
  $("fstate").className = "tag" + (F.enabled ? " ok" : "");
  $("freqcount").textContent = F.requests ? String(F.requests) : "";
  showFSection(fsection);
}

$("fenabled").onchange = async () => {
  const on = $("fenabled").checked;
  if (on && !confirm("Turn the school web filter on for every student now? Chromebooks get the rules within seconds.")) { $("fenabled").checked = false; return; }
  try { await api("PUT", "/api/filter/enabled", { enabled: on }); await loadFilters(); } catch (e) { showErr(e); $("fenabled").checked = !on; }
};

// Shows one sub-page of the Filters page and runs its loader (the table below maps section id -> function).
function showFSection(id) {
  fsection = id;
  for (const s of FSECTIONS) $(s).classList.toggle("hidden", s !== id);
  for (const b of document.querySelectorAll("#fnav button")) b.classList.toggle("on", b.dataset.fsec === id);
  const load = {
    "f-overview": loadFStatus, "f-requests": loadRequests, "f-always": renderAlways, "f-policies": renderPolicies, "f-groups": renderGroups, "f-students": renderExceptions,
    "f-lists": renderLists, "f-online": loadOnline, "f-blocked": loadBlocked, "f-bypass": loadBypass, "f-visits": loadVisits, "f-searches": loadSearches, "f-log": loadFLog,
  }[id];
  if (load) Promise.resolve(load()).catch(showErr);
  remember(); // app.js: a Back/Forward history entry for this sub-page
}
for (const b of document.querySelectorAll("#fnav button")) b.onclick = () => showFSection(b.dataset.fsec);

// ---------- overview ----------
// Overview: how many connected Chromebooks run the current policy version. "Not running the current rules" lists
// devices whose reported version (the extension's {type:"filterApplied"}) differs from the server's; "error" there
// means Chrome refused the rules on that device (see the DEBUGGING notes in extension/filter.js).
async function loadFStatus() {
  const s = await api("GET", "/api/filter/status");
  const box = $("fstatus");
  if (!s.enabled) return box.replaceChildren("Filtering is off. Chromebooks get no school filter until you switch it on (top right).");
  const parts = [el("p", { style: "margin:0" }, `${plural(s.connected, "Chromebook")} connected; ${s.current} running the current rules.`)];
  if (s.noIncognitoAccess) parts.push(el("p", { className: "err", style: "margin:.3rem 0 0" },
    `${plural(s.noIncognitoAccess, "Chromebook")} can open incognito windows the filter can't see. Turn incognito off in Google Admin (checklist below).`));
  if (s.behind.length) parts.push(el("details", {}, el("summary", {}, `Not running the current rules (${s.behind.length})`),
    el("p", { className: "muted" }, "Usually an older extension that hasn't updated yet, or a Chromebook that just connected. One that stays here may have had its extension tampered with."),
    el("ul", {}, ...s.behind.map((b) => el("li", {}, `${b.email} (extension ${b.version}${b.filterV === "error" ? ", rules failed to load" : ""})`)))));
  box.replaceChildren(...parts);
  renderSummary(s.summary, s.requests);
}
// The "Last 24 hours" card: blocked tries (with the day before), the most blocked sites and bypass attempts.
function renderSummary(m, requests) {
  if (!m) return $("fsummary").replaceChildren();
  const trend = m.blockedBefore ? ` (the 24 hours before: ${m.blockedBefore.toLocaleString()})` : "";
  const parts = [el("p", { style: "margin:0" }, `${m.blocked.toLocaleString()} blocked ${m.blocked === 1 ? "try" : "tries"} by ${plural(m.blockedStudents, "student")}${trend}.`)];
  if (requests) parts.push(el("p", { style: "margin:.3rem 0 0" }, `${plural(requests, "unblock request")} waiting for an admin (Unblock requests).`));
  if (m.topSites.length) parts.push(el("table", { className: "list", style: "margin-top:.5rem" },
    el("thead", {}, el("tr", {}, ...["Most blocked", "Tries", "Students"].map((h) => el("th", {}, h)))),
    el("tbody", {}, ...m.topSites.map((t) => el("tr", {}, el("td", {}, t.host), el("td", {}, String(t.tries)), el("td", {}, String(t.students)))))));
  parts.push(el("p", { style: "margin:.5rem 0 0" }, m.bypass.length
    ? "Bypass attempts: " + m.bypass.map((b) => `${EVENT_TEXT[b.kind] || b.kind} ${b.n} (${plural(b.students, "student")})`).join(" · ")
    : "No bypass attempts."));
  $("fsummary").replaceChildren(...parts);
}
// "Recommended starting setup" (server/src/filter-starter.ts): show the plan first, then apply it on confirm.
$("fstarterplan").onclick = async () => {
  try {
    const p = await api("GET", "/api/filter/starter");
    if (p.nothingToDo) return $("fstarter").replaceChildren(el("p", { className: "muted" }, "Everything in the starting setup is already in place."));
    const li = (t) => el("li", {}, t);
    const apply = el("button", { className: "primary", textContent: "Apply the starting setup" });
    apply.onclick = async () => {
      apply.disabled = true;
      try {
        const r = await api("POST", "/api/filter/starter");
        F = await api("GET", "/api/filter");
        $("fstarter").replaceChildren(el("p", {}, `Done. ${r.downloading ? `${plural(r.downloading, "list")} downloading now (see Online lists). ` : ""}` +
          "Check the school default and Always blocked, then use Test a site before switching filtering on."));
        await loadFStatus();
      } catch (e) { showErr(e); apply.disabled = false; }
    };
    $("fstarter").replaceChildren(
      el("p", { style: "margin:.5rem 0 .2rem" }, el("b", {}, "Online lists")),
      el("ul", {}, ...p.lists.map((l) => li(l.on ? `${l.name}: already on` : l.noRoom ? el("span", { className: "err" }, `${l.name}: skipped. ${l.noRoom}`) : `${l.name}: switch on and download`))),
      el("p", { style: "margin:.5rem 0 .2rem" }, el("b", {}, "School default")),
      el("ul", {}, ...(p.defaultChanges.length ? p.defaultChanges.map(li) : [li("No change")])),
      el("p", { style: "margin:.5rem 0 .2rem" }, el("b", {}, "Always blocked (not even a teacher can open these)")),
      el("ul", {}, ...(p.alwaysChanges.length ? p.alwaysChanges.map(li) : [li("No change")])),
      el("div", { className: "savebar" }, apply));
  } catch (e) { showErr(e); }
};

// ---------- one layer's settings (school default, an org unit, a group, a student) ----------
// kind: "default" | "ou" | "looser" | "stricter". Every field can be left at "no change" except on the school default.
// Used for all four kinds of layer, so the settings object is the same shape everywhere (the server's FilterLayer in
// server/src/filtering.ts). Returns { node, read }: read() gives only the fields that were set, so an empty field
// means "inherit from the layer above". A stricter layer can only tighten, so its On/Off menus have no "Off".
function layerEditor(s, kind) {
  s = s || {};
  const isDef = kind === "default", strict = kind === "stricter";
  const keep = isDef ? [] : [["", strict ? "No change" : "Same as above"]];
  const sel = (value, options) => {
    const node = el("select", {}, ...[...keep, ...options].map(([v, t]) => el("option", { value: v, textContent: t })));
    node.value = value === undefined ? "" : String(value);
    return node;
  };
  const mode = sel(s.mode, strict ? [["allowOnly", "Only these sites (replaces every allowed list)"]] : [["block", "Open web, except what is blocked"], ["allowOnly", "Only the allowed sites"]]);
  const allow = el("textarea", { value: (s.allow || []).join("\n"), placeholder: "khanacademy.org\ndocs.google.com/forms" });
  const block = el("textarea", { value: (s.block || []).join("\n"), placeholder: "example.com\nyoutube.com/shorts" });
  const cats = (key) => {
    const set = new Set(s[key] || []);
    const boxes = F.categories.map((c) => el("label", { title: c.description }, el("input", { type: "checkbox", value: c.key, checked: set.has(c.key) }), `${c.name} (${c.count.toLocaleString()})`));
    return { node: el("div", { className: "catpick" }, ...boxes), read: () => boxes.map((b) => b.querySelector("input")).filter((i) => i.checked).map((i) => i.value) };
  };
  const blockCats = cats("categories");
  const liftCats = isDef || strict ? null : cats("unblockCategories");
  const onOff = (v) => sel(v, [["true", "On"], ["false", "Off"]]);
  const safe = onOff(s.safeSearch), ip = onOff(s.blockIpUrls), data = onOff(s.blockDataUrls), incog = onOff(s.closeIncognito);
  const yt = sel(s.youtube, [["off", "Off"], ["moderate", "Moderate"], ["strict", "Strict"]]);
  const ext = sel(s.extensions, [["off", "Leave them alone"], ["report", "Report them"], ["vpn", "Switch off VPN and proxy extensions"], ["all", "Switch off every extension the school didn't install"]]);
  if (strict) for (const x of [safe, ip, data, incog]) x.querySelector('option[value="false"]').remove(); // stricter can only tighten
  const field = (label, hint, input) => el("label", { className: "field" }, label, hint ? el("span", { className: "muted" }, hint) : null, input);
  const node = el("div", { className: "layer" },
    field("What students can open", strict ? "A stricter group can limit students to a short list of sites." : null, mode),
    field(strict ? "Sites they can open (when limited to a list)" : "Allowed sites", strict ? "Only used with \"Only these sites\"." : "One per line. Opens these even where a broader rule blocks them.", allow),
    field("Blocked sites", strict ? "Blocked for these students whatever a Looser rule says (a teacher's class mode can still open them)." : "One per line. A whole site covers its subdomains; example.com/games covers that part only.", block),
    el("div", {}, el("b", {}, strict ? "Block these lists" : "Block these lists"), blockCats.node),
    liftCats ? el("div", {}, el("b", {}, "Lift lists blocked above"), el("span", { className: "muted" }, " (for example games for an esports OU)"), liftCats.node) : null,
    el("div", { className: "grid2" },
      field("SafeSearch", "Google, Bing, DuckDuckGo, Yahoo", safe), field("YouTube restricted mode", null, yt),
      field("Block sites opened by IP address", null, ip), field("Block typed-in data: pages", null, data),
      field("Close incognito tabs", "Only if the extension can see them", incog), field("Other extensions", "VPN and proxy extensions are the usual bypass", ext)));
  const read = () => {
    const out = {};
    if (mode.value) out.mode = mode.value;
    const a = lines(allow.value), b = lines(block.value);
    if (a.length || isDef) out.allow = a;
    if (b.length || isDef) out.block = b;
    out.categories = blockCats.read();
    if (liftCats) out.unblockCategories = liftCats.read();
    for (const [k, x] of [["safeSearch", safe], ["blockIpUrls", ip], ["blockDataUrls", data], ["closeIncognito", incog]]) if (x.value) out[k] = x.value === "true";
    if (yt.value) out.youtube = yt.value;
    if (ext.value) out.extensions = ext.value;
    return out;
  };
  return { node, read };
}

// ---------- always blocked ----------
// Always blocked: sites and lists blocked for every student, which not even a teacher's class mode can open
// (the highest-priority rules on the Chromebook, FP.ALWAYS in extension/filter.js). Saved with PUT /api/filter/always.
function renderAlways() {
  const set = new Set(F.always.categories);
  $("falwayscats").replaceChildren(el("b", { style: "width:100%" }, "Lists"),
    ...F.categories.map((c) => el("label", { title: c.description }, el("input", { type: "checkbox", value: c.key, checked: set.has(c.key) }), `${c.name} (${c.count.toLocaleString()})`)));
  $("falwayssites").value = F.always.sites.join("\n");
}
$("falwayssave").onclick = async () => {
  try {
    const categories = [...$("falwayscats").querySelectorAll("input:checked")].map((i) => i.value);
    F.always = await api("PUT", "/api/filter/always", { sites: $("falwayssites").value, categories });
    renderAlways();
    fmsg($("falwaysmsg"), "Saved. Chromebooks get it within seconds.");
  } catch (e) { fmsg($("falwaysmsg"), e.message, true); }
};

// ---------- school default and org units ----------
// School default and org units: a tree on the left (the default, then every Google OU known from directory sync or
// that has a policy) and the layer editor for the chosen one on the right. An OU's rules also apply to the OUs
// inside it; the most specific OU is applied last (layersFor in server/src/filtering.ts).
function renderPolicies() {
  const has = new Map(F.policies.map((p) => [`${p.scope}|${p.target}`, p]));
  const btn = (scope, target, label, depth, n) => {
    const b = el("button", { type: "button", className: fpolicy.scope === scope && fpolicy.target === target ? "on" : "", style: `padding-left:${0.45 + depth * 0.9}rem` },
      el("span", { className: has.has(`${scope}|${target}`) ? "has" : "none", title: has.has(`${scope}|${target}`) ? "Has its own rules" : "" }), label,
      n !== undefined ? el("span", { className: "n", textContent: n }) : null);
    b.onclick = () => { fpolicy = { scope, target }; renderPolicies(); };
    return b;
  };
  // OUs from directory sync, plus any OU that has a policy but no students right now.
  const ous = new Map(F.places.ous.map((o) => [o.path, o.n]));
  for (const p of F.policies) if (p.scope === "ou" && !ous.has(p.target)) ous.set(p.target, 0);
  const tree = [btn("default", "", el("b", {}, "School default"), 0)];
  for (const path of [...ous.keys()].sort()) {
    const depth = path === "/" ? 0 : path.split("/").length - 1;
    tree.push(btn("ou", path, path === "/" ? "/" : path.split("/").pop(), depth, ous.get(path)));
  }
  const add = el("input", { placeholder: "/Students/Grade 7", size: 16 });
  const addBtn = el("button", { type: "button", className: "small", textContent: "Add" });
  addBtn.onclick = () => { if (add.value.trim()) { fpolicy = { scope: "ou", target: "/" + add.value.trim().replace(/^\/+|\/+$/g, "") }; renderPolicies(); } };
  if (!F.places.ous.length) tree.push(el("p", { className: "muted", style: "font-size:.85rem;margin:.4rem" }, "No org units yet. Connect Google directory sync under Settings, or type an OU path:"));
  tree.push(el("div", { className: "row", style: "margin:.3rem" }, add, addBtn));
  $("foutree").replaceChildren(...tree);

  const cur = has.get(`${fpolicy.scope}|${fpolicy.target}`);
  const ed = layerEditor(cur?.settings, fpolicy.scope === "default" ? "default" : "ou");
  const msg = el("span", { className: "muted" });
  const save = el("button", { className: "primary", textContent: "Save" });
  save.onclick = async () => {
    try {
      await api("PUT", "/api/filter/policies", { scope: fpolicy.scope, target: fpolicy.target, settings: ed.read() });
      F = await api("GET", "/api/filter");
      renderPolicies();
    } catch (e) { fmsg(msg, e.message, true); }
  };
  const del = cur && fpolicy.scope !== "default" ? el("button", { className: "quiet", textContent: "Remove this org unit's rules" }) : null;
  if (del) del.onclick = async () => {
    if (!confirm(`Remove the rules for ${fpolicy.target}? It then follows the units above it.`)) return;
    try { await api("DELETE", `/api/filter/policies/${cur.id}`); F = await api("GET", "/api/filter"); renderPolicies(); } catch (e) { fmsg(msg, e.message, true); }
  };
  $("fpolicyedit").replaceChildren(
    el("h3", { style: "margin-top:0" }, fpolicy.scope === "default" ? "School default" : `Org unit ${fpolicy.target}`),
    el("p", { className: "muted" }, fpolicy.scope === "default" ? "Applies to every student. Org units, groups and students change it from here."
      : `Also applies to the org units inside it. ${cur ? `Last changed ${when(cur.updatedAt)} by ${cur.updatedBy}.` : "No rules of its own yet: it follows the units above it."}`),
    ed.node, el("div", { className: "savebar" }, save, del, msg));
}

// ---------- groups ----------
// Groups: named sets of students with their own looser or stricter rules (e.g. a club that needs extra sites).
function renderGroups() {
  const list = $("fgrouplist");
  if (!F.groups.length) list.replaceChildren(el("p", { className: "muted" }, "No groups yet."));
  else list.replaceChildren(...F.groups.map((g) => {
    const edit = el("button", { className: "small", textContent: "Open" });
    edit.onclick = () => { fgroup = g; renderGroupEditor(); };
    return el("div", { className: "fgroup" }, el("span", { className: "tag" + (g.kind === "stricter" ? " strong" : "") }, g.kind === "stricter" ? "Stricter" : "Looser"),
      el("b", {}, g.name), el("span", { className: "muted" }, plural(g.members, "student")), el("span", { className: "muted" }, g.reason), el("span", { className: "sp" }), edit);
  }));
  renderGroupEditor();
}
$("fgroupnew").onclick = () => { fgroup = { kind: "looser", settings: {} }; renderGroupEditor(); };

// The editor for the group in fgroup (a new one has no id). Changing Looser/Stricter rebuilds the layer editor, keeping
// what was filled in. Members can only be added once the group is saved.
async function renderGroupEditor() {
  const box = $("fgroupedit");
  if (!fgroup) return box.replaceChildren();
  const g = fgroup;
  const name = el("input", { value: g.name || "", placeholder: "Name, e.g. Robotics: CAD sites", maxLength: 80, style: "max-width:24rem" });
  const kind = el("select", {}, el("option", { value: "looser", textContent: "Looser: opens extra sites" }), el("option", { value: "stricter", textContent: "Stricter: adds blocks, beats Looser rules" }));
  kind.value = g.kind;
  const reason = el("input", { value: g.reason || "", placeholder: "Why this group exists (only filter admins see it)", maxLength: 300, style: "width:100%;max-width:40rem" });
  let ed = layerEditor(g.settings, g.kind);
  const edBox = el("div", {}, ed.node);
  kind.onchange = () => { ed = layerEditor(ed.read(), kind.value); edBox.replaceChildren(ed.node); };
  const msg = el("span", { className: "muted" });
  const save = el("button", { className: "primary", textContent: g.id ? "Save group" : "Create group" });
  save.onclick = async () => {
    try {
      const body = { name: name.value, kind: kind.value, reason: reason.value, settings: ed.read() };
      const r = g.id ? await api("PUT", `/api/filter/groups/${g.id}`, body) : await api("POST", "/api/filter/groups", body);
      F = await api("GET", "/api/filter");
      fgroup = F.groups.find((x) => x.id === r.id) ?? null;
      renderGroups();
    } catch (e) { fmsg(msg, e.message, true); }
  };
  const del = g.id ? el("button", { className: "quiet", textContent: "Delete group" }) : null;
  if (del) del.onclick = async () => {
    if (!confirm(`Delete the group ${g.name}? Its students lose its rules.`)) return;
    try { await api("DELETE", `/api/filter/groups/${g.id}`); F = await api("GET", "/api/filter"); fgroup = null; renderGroups(); } catch (e) { fmsg(msg, e.message, true); }
  };
  const close = el("button", { className: "quiet", textContent: "Close" });
  close.onclick = () => { fgroup = null; renderGroupEditor(); };
  const parts = [el("h3", {}, g.id ? g.name : "New group"),
    el("div", { className: "row", style: "margin:0" }, name, kind), reason, edBox, el("div", { className: "savebar" }, save, del, close, msg)];
  if (g.id) parts.push(await membersPanel(g));
  box.replaceChildren(el("div", { className: "part" }, ...parts));
}

// A group's members: add by email list or a whole org unit (a one-time copy of who is in it now), with an optional end
// date after which a student leaves the group automatically.
async function membersPanel(g) {
  const members = await api("GET", `/api/filter/groups/${g.id}/members`);
  const emails = el("textarea", { placeholder: "Student emails, one per line or separated by commas", style: "min-height:3.5rem" });
  const ou = el("select", {}, el("option", { value: "", textContent: "…or everyone in an org unit" }), ...F.places.ous.map((o) => el("option", { value: o.path, textContent: `${o.path} (${o.n})` })));
  const until = el("input", { type: "date", title: "Optional end date: they leave the group after this day" });
  const msg = el("span", { className: "muted" });
  const add = el("button", { className: "solid small", textContent: "Add students" });
  add.onclick = async () => {
    try {
      const r = await api("POST", `/api/filter/groups/${g.id}/members`, { emails: emails.value, ou: ou.value || undefined, expiresAt: untilValue(until) });
      F = await api("GET", "/api/filter");
      fgroup = F.groups.find((x) => x.id === g.id);
      renderGroups();
      showErr(); fmsg($("msg"), `Added ${plural(r.added, "student")}.`);
    } catch (e) { fmsg(msg, e.message, true); }
  };
  const rows = members.map((m) => {
    const rm = el("button", { className: "ghost small", textContent: "Remove" });
    rm.onclick = async () => {
      try { await api("DELETE", `/api/filter/groups/${g.id}/members/${encodeURIComponent(m.email)}`); F = await api("GET", "/api/filter"); fgroup = F.groups.find((x) => x.id === g.id); renderGroups(); }
      catch (e) { showErr(e); }
    };
    return el("tr", {}, el("td", {}, m.name || ""), el("td", {}, m.email), el("td", {}, m.ou || ""), el("td", {}, m.expiresAt ? `until ${dayText(m.expiresAt)}` : ""), el("td", { className: "actions" }, rm));
  });
  return el("div", { style: "margin-top:1rem" }, el("h3", {}, `Students (${members.length})`),
    el("div", { className: "stack" }, emails, el("div", { className: "row", style: "margin:0" }, ou, el("label", { className: "muted" }, "Until ", until), add, msg)),
    members.length ? el("div", { className: "scrollbox", style: "margin-top:.6rem" }, el("table", { className: "list" },
      el("thead", {}, el("tr", {}, ...["Name", "Email", "Org unit", "Ends", ""].map((h) => el("th", {}, h)))), el("tbody", {}, ...rows))) : null);
}

// ---------- students ----------
// Students: the list of students with their own exception, and a lookup (lookupStudent) that explains a student's
// rules and lets you add or change their exception.
function renderExceptions() {
  const box = $("fexceptions");
  if (!F.exceptions.length) return box.replaceChildren("None yet. Look up a student above to add one.");
  box.replaceChildren(el("table", { className: "list" }, el("tbody", {}, ...F.exceptions.map((x) => {
    const open = el("button", { className: "small", textContent: "Open" });
    open.onclick = () => { $("fstuemail").value = x.email; lookupStudent(); };
    return el("tr", {}, el("td", {}, x.email), el("td", {}, el("span", { className: "tag" + (x.kind === "stricter" ? " strong" : "") }, x.kind)),
      el("td", {}, x.reason), el("td", {}, x.expiresAt ? `until ${dayText(x.expiresAt)}` : ""), el("td", { className: "actions" }, open));
  }))));
}
let suggestTimer = null;
$("fstuemail").oninput = () => {
  clearTimeout(suggestTimer);
  const q = $("fstuemail").value.trim();
  if (q.length < 2) return;
  suggestTimer = setTimeout(async () => {
    try {
      const list = await api("GET", `/api/filter/student-search?q=${encodeURIComponent(q)}`);
      $("fstusuggest").replaceChildren(...list.slice(0, 20).map((s) => el("option", { value: s.email, textContent: s.name || "" })));
    } catch { /* suggestions only */ }
  }, 250);
};
$("fstuemail").onkeydown = (e) => { if (e.key === "Enter") lookupStudent(); };
$("fstulook").onclick = () => lookupStudent();

// The heart of debugging "why is this blocked for this student?": GET /api/filter/explain shows the layers that
// apply to the student (broad to specific) and, for each allowed/blocked entry and setting, which layer it came from.
// The Test box runs the real decision for one address (GET /api/filter/test).
async function lookupStudent() {
  const email = $("fstuemail").value.trim().toLowerCase();
  if (!email) return;
  const out = $("fstuout");
  try {
    const x = await api("GET", `/api/filter/explain?email=${encodeURIComponent(email)}`);
    const p = x.policy;
    const src = (m) => Object.entries(m);
    const list = (title, entries, empty) => el("details", { open: entries.length > 0 && entries.length <= 12 }, el("summary", {}, `${title} (${entries.length})`),
      entries.length ? el("ul", { className: "srclist" }, ...entries.slice(0, 500).map(([e, from]) => el("li", {}, el("code", {}, e), el("span", { className: "muted" }, ` · ${from}`)))) : el("p", { className: "muted" }, empty));
    const setting = (k, label, v) => el("li", {}, `${label}: `, el("b", {}, v), x.sources.settings[k] ? el("span", { className: "muted" }, ` · ${x.sources.settings[k]}`) : null);
    // Test a site
    const url = el("input", { placeholder: "A web address, e.g. youtube.com/watch?v=…", style: "flex:1;min-width:16rem" });
    const verdict = el("div");
    const test = el("button", { className: "solid", textContent: "Test" });
    const runTest = async () => {
      if (!url.value.trim()) return;
      try {
        const t = await api("GET", `/api/filter/test?email=${encodeURIComponent(email)}&url=${encodeURIComponent(url.value.trim())}`);
        verdict.replaceChildren(el("div", { className: "verdict " + (t.allowed ? "ok" : "no") },
          el("b", {}, t.allowed ? "Allowed. " : "Blocked. "), t.why, t.entry ? el("span", {}, " Rule: ", el("code", {}, t.entry)) : null, t.from ? el("span", { className: "muted" }, ` (from ${t.from})`) : null,
          !t.allowed ? el("div", { className: "muted" }, t.teacherCanOpen ? "A teacher's class mode can still open it during class." : "Not even a teacher's class mode can open it.") : null,
          !t.enabled ? el("div", { className: "err" }, "Filtering is switched off right now, so nothing is blocked yet.") : null));
      } catch (e) { verdict.replaceChildren(el("p", { className: "err" }, e.message)); }
    };
    test.onclick = runTest;
    url.onkeydown = (e) => { if (e.key === "Enter") runTest(); };

    out.replaceChildren(el("div", { className: "part" },
      el("h3", { style: "margin-top:0" }, x.email),
      el("p", { className: "muted" }, x.ou ? `Org unit ${x.ou}.` : "Not in Google directory sync: gets the school default plus any groups."),
      el("p", {}, "Rules, broad to specific: ", ...x.layers.flatMap((l, i) => [i ? " → " : "", el("span", { className: "tag" + (/Stricter/.test(l.name) ? " strong" : "") }, l.name)])),
      el("div", { className: "row", style: "margin:.4rem 0 0" }, url, test), verdict,
      el("h4", {}, p.mode === "allowOnly" ? "Can only open the allowed sites" : "Open web, except what is blocked"), el("p", { className: "muted", style: "margin-top:-.6rem" }, `Set by ${x.sources.mode}.`),
      list("Allowed", src(x.sources.allow), "Nothing extra allowed."),
      list("Blocked", src(x.sources.block), "Nothing blocked."),
      list("Blocked by a stricter rule", src(x.sources.hard), "None."),
      list("Always blocked (school-wide)", src(x.sources.always), "None."),
      el("ul", {}, setting("safeSearch", "SafeSearch", p.safeSearch ? "on" : "off"), setting("youtube", "YouTube restricted mode", p.youtube),
        setting("blockIpUrls", "Sites by IP address", p.blockIpUrls ? "blocked" : "allowed"), setting("blockDataUrls", "Typed-in data: pages", p.blockDataUrls ? "blocked" : "allowed"),
        setting("closeIncognito", "Incognito tabs", p.closeIncognito ? "closed" : "left open"), setting("extensions", "Other extensions", p.extensions))),
      await exceptionEditor(email));
  } catch (e) { out.replaceChildren(el("p", { className: "err" }, e.message)); }
}

// One student's own exception: looser or stricter, a required reason (only filter admins see it), an optional end
// date, and the same layer settings as a group. PUT/DELETE /api/filter/students/:email.
async function exceptionEditor(email) {
  const cur = F.exceptions.find((x) => x.email === email);
  const kind = el("select", {}, el("option", { value: "looser", textContent: "Looser: open extra sites for this student" }), el("option", { value: "stricter", textContent: "Stricter: restrict this student further" }));
  kind.value = cur?.kind || "stricter";
  const reason = el("input", { value: cur?.reason || "", placeholder: "Why (required; only filter admins see it)", maxLength: 300, style: "flex:1;min-width:16rem" });
  const until = el("input", { type: "date", value: cur?.expiresAt ? new Date(cur.expiresAt).toISOString().slice(0, 10) : "" });
  let ed = layerEditor(cur?.settings, kind.value);
  const edBox = el("div", {}, ed.node);
  kind.onchange = () => { ed = layerEditor(ed.read(), kind.value); edBox.replaceChildren(ed.node); };
  const msg = el("span", { className: "muted" });
  const save = el("button", { className: "primary", textContent: cur ? "Save exception" : "Add exception" });
  save.onclick = async () => {
    try {
      await api("PUT", `/api/filter/students/${encodeURIComponent(email)}`, { kind: kind.value, reason: reason.value, expiresAt: untilValue(until), settings: ed.read() });
      F = await api("GET", "/api/filter"); renderExceptions(); lookupStudent();
    } catch (e) { fmsg(msg, e.message, true); }
  };
  const del = cur ? el("button", { className: "quiet", textContent: "Remove exception" }) : null;
  if (del) del.onclick = async () => {
    try { await api("DELETE", `/api/filter/students/${encodeURIComponent(email)}`); F = await api("GET", "/api/filter"); renderExceptions(); lookupStudent(); } catch (e) { fmsg(msg, e.message, true); }
  };
  return el("details", { className: "part", open: !!cur }, el("summary", {}, el("b", {}, cur ? "This student's own exception" : "Add an exception for this student")),
    el("div", { className: "row" }, kind, reason, el("label", { className: "muted" }, "Until ", until)), edBox, el("div", { className: "savebar" }, save, del, msg));
}

// ---------- site lists ----------
// Site lists: the built-in category lists (read-only, server/src/filter-categories.ts) and the school's own lists,
// which policies and groups can block by ticking them. Online lists are on their own sub-page.
function renderLists() {
  const rows = F.categories.filter((c) => !c.online).map((c) => {
    const open = el("button", { className: "small", textContent: c.builtIn ? "View" : "Edit" });
    open.onclick = async () => { flist = await api("GET", `/api/filter/categories/${encodeURIComponent(c.key)}`); renderListEditor(); };
    return el("tr", {}, el("td", {}, el("b", {}, c.name)), el("td", {}, c.builtIn ? "Built in" : "Yours"), el("td", {}, String(c.count)), el("td", { className: "muted" }, c.description), el("td", { className: "actions" }, open));
  });
  $("flistall").replaceChildren(el("table", { className: "list" }, el("thead", {}, el("tr", {}, ...["List", "", "Sites", "", ""].map((h) => el("th", {}, h)))), el("tbody", {}, ...rows)));
  renderListEditor();
}
$("flistnew").onclick = () => { flist = { builtIn: false, name: "", description: "", sites: [] }; renderListEditor(); };
// View a built-in list, or edit/create one of the school's own (saved through /api/filter/lists).
function renderListEditor() {
  const box = $("flistedit");
  if (!flist) return box.replaceChildren();
  const l = flist;
  const close = el("button", { className: "quiet", textContent: "Close" });
  close.onclick = () => { flist = null; renderListEditor(); };
  if (l.builtIn) return box.replaceChildren(el("div", { className: "part" }, el("h3", { style: "margin-top:0" }, l.name), el("p", { className: "muted" }, l.description),
    el("textarea", { readOnly: true, value: l.sites.join("\n"), rows: 12 }), el("div", { className: "savebar" }, close)));
  const name = el("input", { value: l.name, placeholder: "Name, e.g. Health sites", maxLength: 80 });
  const desc = el("input", { value: l.description, placeholder: "What's on it (optional)", maxLength: 300, style: "flex:1" });
  const sites = el("textarea", { value: l.sites.join("\n"), rows: 12, placeholder: "One site per line (or paste a list)" });
  const msg = el("span", { className: "muted" });
  const save = el("button", { className: "primary", textContent: "Save list" });
  save.onclick = async () => {
    try {
      const body = { name: name.value, description: desc.value, sites: sites.value };
      const r = l.id ? await api("PUT", `/api/filter/lists/${l.id}`, body) : await api("POST", "/api/filter/lists", body);
      F = await api("GET", "/api/filter");
      flist = await api("GET", `/api/filter/categories/list:${r.id}`);
      renderLists();
      fmsg(msg, `Saved ${plural(flist.sites.length, "site")}.`);
    } catch (e) { fmsg(msg, e.message, true); }
  };
  const del = l.id ? el("button", { className: "quiet", textContent: "Delete list" }) : null;
  if (del) del.onclick = async () => {
    if (!confirm(`Delete the list ${l.name}? Policies and groups that use it stop blocking its sites.`)) return;
    try { await api("DELETE", `/api/filter/lists/${l.id}`); F = await api("GET", "/api/filter"); flist = null; renderLists(); } catch (e) { fmsg(msg, e.message, true); }
  };
  box.replaceChildren(el("div", { className: "part" }, el("h3", { style: "margin-top:0" }, l.id ? l.name : "New list"),
    el("div", { className: "row", style: "margin:0" }, name, desc), sites, el("div", { className: "savebar" }, save, del, close, msg)));
}

// ---------- unblock requests ----------
let freqWhich = "open";
const REQ_DECISION = { school: "Allowed for the whole school", student: "Allowed for this student", denied: "Denied" };
// How long "Allow for <student> only" lasts (the server's DURATIONS in unblock.ts). 1 hour is the default.
const REQ_FOR = [[30, "30 minutes"], [60, "1 hour"], [120, "2 hours"], [480, "8 hours"], [1440, "1 day"], [10080, "1 week"]];
const untilWhen = (t) => new Date(t).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" });
// The Answer cell of a decided request; a time-limited approval that is still open gets an "End now" button.
function requestAnswer(r) {
  if (!r.decision) return r.status === "expired" ? "Lapsed when the class ended" : r.teacherAnswer === "no" ? `${r.teacher} said no` : `${r.teacher} opened it for the lesson`;
  const text = `${REQ_DECISION[r.decision]} by ${r.decidedBy}${r.entry && r.entry !== r.host ? ` (${r.entry})` : ""}`;
  if (r.decision !== "student" || !r.expiresAt) return text;
  if (r.expiresAt <= Date.now()) return `${text}, ended ${untilWhen(r.expiresAt)}`;
  const end = el("button", { className: "quiet small", textContent: "End now", title: "Close the site for this student now" });
  end.onclick = async () => {
    end.disabled = true;
    try { await api("POST", `/api/filter/requests/${r.id}/end`); await loadRequests(); } catch (e) { end.disabled = false; alert(e.message); }
  };
  return el("span", {}, `${text}, open until ${untilWhen(r.expiresAt)} `, end);
}
// One sentence on what happened to a request before it reached the admins (in class or not, what the teacher said).
function requestStory(r) {
  const parts = [];
  if (r.className) parts.push(`In ${r.className}.`);
  else parts.push("Out of class.");
  if (r.teacherAnswer && r.teacherAnswer !== "no") parts.push(`${r.teacher} opened it for ${r.teacherAnswer === "class" ? "the class" : "the student"} during the lesson${r.forwarded ? " and asked for it to be unblocked for the school" : ""}.`);
  else if (r.teacherAnswer === "no") parts.push(`${r.teacher} said no.`);
  else if (r.forwarded && r.teacher) parts.push(`${r.teacher} sent it to the admins without opening it.`);
  if (r.teacherNote) parts.push(`Note: "${r.teacherNote}"`);
  return parts.join(" ");
}
// Unblock requests waiting on the admins ("open") or already decided ("done"). Approving writes to the school default
// or opens it for that student for a chosen time, 1 hour by default (adminDecide in server/src/unblock.ts); if another rule still blocks the site for
// that student, the server says so (stillBlocked) and it is shown in an alert.
async function loadRequests() {
  $("freqopen").className = "small" + (freqWhich === "open" ? " solid" : "");
  $("freqdone").className = "small" + (freqWhich === "done" ? " solid" : "");
  const list = await api("GET", `/api/filter/requests?which=${freqWhich}`);
  if (freqWhich === "open") { F.requests = list.length; $("freqcount").textContent = list.length ? String(list.length) : ""; }
  if (!list.length) return $("freqlist").replaceChildren(el("p", { className: "muted" }, freqWhich === "open" ? "No requests waiting." : "No decided requests yet."));
  if (freqWhich === "done") {
    return $("freqlist").replaceChildren(el("div", { className: "scrollbox" }, el("table", { className: "list" },
      el("thead", {}, el("tr", {}, ...["Asked", "Student", "Site", "Reason", "Answer"].map((h) => el("th", {}, h)))),
      el("tbody", {}, ...list.map((r) => el("tr", {}, el("td", {}, when(r.at)), el("td", {}, r.email), el("td", { title: r.url }, r.host), el("td", {}, r.reason),
        el("td", {}, requestAnswer(r))))))));
  }
  $("freqlist").replaceChildren(...list.map((r) => {
    const entry = el("input", { value: r.host, size: 28, title: "What to allow. Shorten it to the main site, or add a path to open only part of it." });
    const note = el("input", { placeholder: "Note to the student (optional)", maxLength: 300, style: "flex:1;min-width:12rem" });
    const forHow = el("select", { title: `How long ${r.email.split("@")[0]} can use it. It closes by itself afterwards.` },
      ...REQ_FOR.map(([m, t]) => el("option", { value: String(m), textContent: `for ${t}`, selected: m === 60 })));
    const msg = el("div", { className: "muted" });
    const decide = (decision) => async () => {
      if (decision === "school" && !confirm(`Allow ${entry.value} for every student in the school?`)) return;
      try {
        const out = await api("POST", `/api/filter/requests/${r.id}`, { decision, entry: entry.value, note: note.value, minutes: Number(forHow.value) });
        if (out.stillBlocked) {
          alert(`Saved. But ${r.email} still can't open it: ${out.stillBlocked.why}${out.stillBlocked.from ? ` (${out.stillBlocked.from})` : ""}. Change that rule to open it for them.`);
        }
        await loadRequests();
      } catch (e) { fmsg(msg, e.message, true); }
    };
    const btn = (text, cls, d) => { const b = el("button", { className: cls, textContent: text }); b.onclick = decide(d); return b; };
    const test = el("button", { className: "quiet small", textContent: "Test for this student" });
    test.onclick = async () => {
      try {
        const t = await api("GET", `/api/filter/test?email=${encodeURIComponent(r.email)}&url=${encodeURIComponent(r.url)}`);
        fmsg(msg, `${t.allowed ? "Opens" : "Blocked"}: ${t.why}${t.from ? ` (${t.from})` : ""}`);
      } catch (e) { fmsg(msg, e.message, true); }
    };
    return el("div", { className: "part" },
      el("div", {}, el("b", {}, r.email), " asked for ", el("b", { title: r.url }, r.host), el("span", { className: "muted" }, ` · ${when(r.at)}`)),
      el("div", { className: "muted", style: "margin:.2rem 0" }, requestStory(r)),
      r.reason ? el("p", { style: "margin:.3rem 0;font-style:italic" }, `"${r.reason}"`) : el("p", { className: "muted", style: "margin:.3rem 0" }, "No reason given."),
      el("div", { className: "row", style: "margin:.3rem 0" }, el("span", { className: "muted" }, "Allow:"), entry, note),
      el("div", { className: "row", style: "margin:0" }, btn("Allow for the whole school", "primary", "school"), btn(`Allow for ${r.email.split("@")[0]} only`, "solid", "student"), forHow,
        btn("Deny", "quiet", "denied"), test), msg);
  }));
}
$("freqopen").onclick = () => { freqWhich = "open"; loadRequests().catch(showErr); };
$("freqdone").onclick = () => { freqWhich = "done"; loadRequests().catch(showErr); };

// ---------- online block lists ----------
let onlineTimer = null;
// Online block lists (server/src/online-lists.ts): big lists downloaded by the server from their makers. Each can be
// switched on, then ticked like any other list in a policy. The status refreshes every 5 seconds while one is
// downloading. The lookup box tells which switched-on lists contain a site.
const mb = (b) => (b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(1)} GB` : `${Math.max(1, Math.round(b / 1024 ** 2))} MB`);
async function loadOnline() {
  clearTimeout(onlineTimer);
  const r = await api("GET", "/api/filter/online");
  const status = (l) => {
    if (!l.enabled) return "Off";
    if (l.status === "downloading") return "Downloading…";
    if (l.status === "waiting") return "Waiting to download…";
    const got = l.updatedAt ? `${l.count.toLocaleString()} sites, updated ${when(l.updatedAt)}` : "";
    if (l.status === "error") return el("span", {}, got ? got + ". " : "", el("span", { className: "err" }, `Last download failed: ${l.error}`));
    return got;
  };
  const rows = r.lists.map((l) => {
    const sw = el("input", { type: "checkbox", checked: l.enabled, title: l.enabled ? "Stop using this list" : "Use this list" });
    sw.onchange = async () => {
      if (!sw.checked && !confirm(`Stop using ${l.name}? Policies and groups that use it stop blocking its sites, and its downloaded copy is deleted.`)) { sw.checked = true; return; }
      try { await api("PUT", "/api/filter/online", { key: l.key, enabled: sw.checked }); F = await api("GET", "/api/filter"); await loadOnline(); }
      catch (e) { showErr(e); sw.checked = !sw.checked; }
    };
    const refresh = l.enabled && l.status !== "downloading" ? el("button", { className: "small", textContent: "Refresh now" }) : null;
    if (refresh) refresh.onclick = async () => { try { await api("POST", `/api/filter/online/${l.id}/refresh`); await loadOnline(); } catch (e) { showErr(e); } };
    if (l.noRoom) { sw.disabled = true; sw.title = l.noRoom; }
    const need = el("div", { className: "muted small" }, `Needs about ${mb(l.needs.disk)} of disk space` + (l.noRoom ? "" : "."),
      l.noRoom ? el("span", { className: "err" }, ` · ${l.noRoom}`) : null);
    return el("tr", {}, el("td", {}, el("label", { className: "switch" }, sw)), el("td", {}, el("b", {}, l.name), el("div", { className: "muted" }, l.description), need),
      el("td", {}, status(l)), el("td", { className: "actions" }, refresh));
  });
  const room = r.room || {};
  $("fonroom").textContent = room.diskFree == null ? "" :
    `This server has ${mb(room.diskFree)} of disk space free` + (room.memoryFree == null ? "." : ` and ${mb(room.memoryFree)} of memory free.`) +
    " A list can only be switched on if it leaves at least 1 GB of disk free.";
  $("fonlists").replaceChildren(el("table", { className: "list" }, el("thead", {}, el("tr", {}, ...["On", "List", "Status", ""].map((h) => el("th", {}, h)))), el("tbody", {}, ...rows)));
  const sources = new Map(r.lists.map((l) => [l.source, l]));
  $("foncredits").replaceChildren(el("p", { style: "margin:0 0 .4rem" }, "Each list is downloaded straight from its makers by this server and is only used to answer \"is this site blocked?\". Thanks to:"),
    el("ul", {}, ...[...sources.values()].map((l) => el("li", {}, el("a", { href: l.home, target: "_blank", rel: "noopener", textContent: l.source }), ", license ",
      el("a", { href: l.licenseUrl, target: "_blank", rel: "noopener", textContent: l.license })))));
  // Keep the status fresh while something downloads.
  if (fsection === "f-online" && r.lists.some((l) => l.enabled && ["downloading", "waiting"].includes(l.status))) onlineTimer = setTimeout(() => loadOnline().catch(() => {}), 5000);
}
$("fonlook").onclick = async () => {
  const host = $("fonhost").value.trim();
  if (!host) return;
  try {
    const r = await api("GET", `/api/filter/online/lookup?host=${encodeURIComponent(host)}`);
    $("fonlookout").textContent = r.lists.length ? `${r.host} is on: ${r.lists.map((x) => x.domain === r.host ? x.name : `${x.name} (as ${x.domain})`).join(", ")}` : `${r.host} isn't on any list that is switched on.`;
  } catch (e) { showErr(e); }
};
$("fonhost").onkeydown = (e) => { if (e.key === "Enter") $("fonlook").click(); };

// ---------- records ----------
// Quick fixes from the records: allow a site for everyone (blocked by mistake) or block one (seen in use).
// Puts one site into the school default's allowed or blocked sites (and out of the other list).
async function changeDefault(host, how) {
  const def = F.policies.find((p) => p.scope === "default");
  const s = { ...(def?.settings || {}) };
  s.allow = (s.allow || []).filter((x) => x !== host);
  s.block = (s.block || []).filter((x) => x !== host);
  (how === "allow" ? s.allow : s.block).push(host);
  await api("PUT", "/api/filter/policies", { scope: "default", target: "", settings: s });
  F = await api("GET", "/api/filter");
}
// A small "Allow/Block for everyone" button for the records tables, using changeDefault.
const quick = (host, how) => {
  const b = el("button", { className: "ghost small", textContent: how === "allow" ? "Allow for everyone" : "Block for everyone",
    title: how === "allow" ? "Adds it to the school default's allowed sites" : "Adds it to the school default's blocked sites" });
  b.onclick = async () => {
    if (!confirm(`${how === "allow" ? "Allow" : "Block"} ${host} for every student (school default)?`)) return;
    try { await changeDefault(host, how); b.replaceWith(el("span", { className: "muted" }, how === "allow" ? "allowed" : "blocked")); } catch (e) { showErr(e); }
  };
  return b;
};
// Records: the most-blocked sites in the chosen days and the latest blocked tries ({type:"filterEvent"} kind "blocked"
// from the Chromebooks, stored by the server).
async function loadBlocked() {
  const days = $("fbdays").value, student = $("fbstudent").value.trim();
  const [top, latest] = await Promise.all([api("GET", `/api/filter/top-blocked?days=${days}`),
    api("GET", `/api/filter/events?kind=blocked${student ? `&email=${encodeURIComponent(student)}` : ""}`)]);
  $("fbtop").replaceChildren(...(top.length ? top.map((t) => el("tr", {}, el("td", {}, t.host), el("td", {}, String(t.tries)), el("td", {}, String(t.students)), el("td", { className: "actions" }, quick(t.host, "allow"))))
    : [el("tr", {}, el("td", { colSpan: 4, className: "muted" }, "Nothing blocked in this time."))]));
  $("fblatest").replaceChildren(...(latest.length ? latest.map((e) => el("tr", {}, el("td", {}, when(e.at)), el("td", {}, e.email), el("td", { title: e.url }, e.url.replace(/^https?:\/\//, "").slice(0, 70))))
    : [el("tr", {}, el("td", { colSpan: 3, className: "muted" }, "Nothing yet."))]));
}
$("fbreload").onclick = () => loadBlocked().catch(showErr);
$("fbdays").onchange = () => loadBlocked().catch(showErr);
const EVENT_TEXT = { incognito: "Incognito tab", proxy: "Proxy setting", extension: "Extension", "data-url": "Typed-in data: page", "no-incognito-access": "Incognito not covered", tamper: "Tampering" };
// Records: bypass attempts the extension noticed (incognito, another extension or proxy, data: pages...).
// EVENT_TEXT above turns the kind into words; these are the filterReport() calls in extension/filter.js.
async function loadBypass() {
  const student = $("fbystudent").value.trim();
  const list = await api("GET", `/api/filter/events?kind=bypass${student ? `&email=${encodeURIComponent(student)}` : ""}`);
  $("fbylist").replaceChildren(...(list.length ? list.map((e) => el("tr", {}, el("td", {}, when(e.at)), el("td", {}, e.email), el("td", {}, EVENT_TEXT[e.kind] || e.kind), el("td", {}, e.detail || e.url)))
    : [el("tr", {}, el("td", { colSpan: 4, className: "muted" }, "No bypass attempts recorded."))]));
}
$("fbyreload").onclick = () => loadBypass().catch(showErr);
// Switches the school-wide records on or off: site visits and searches ({type:"visit"} from extension/filter.js).
// Changing them sends a new policy to every Chromebook, since the policy says what to report.
async function saveReport() {
  try { F.report = await api("PUT", "/api/filter/report", { visits: $("freportvisits").checked, searches: $("freportsearches").checked, searchKeepDays: Number($("fskeep").value) || 0 }); }
  catch (e) { showErr(e); }
}
$("freportvisits").onchange = saveReport;
$("freportsearches").onchange = () => {
  if ($("freportsearches").checked && !confirm("Record what students search for? Filter admins and admins can read it, and admins can export it. Students and parents should be told first.")) { $("freportsearches").checked = false; return; }
  saveReport();
};
// How long searches are kept (0 = forever). Same choices as the AI chatbot history (server/src/keep.ts).
const KEEP_CHOICES = [0, 3650, 1825, 1095, 730, 365, 180, 90, 30];
function fillKeep() {
  const sel = $("fskeep"), now = F.report.searchKeepDays ?? 0;
  const all = KEEP_CHOICES.includes(now) ? KEEP_CHOICES : [...KEEP_CHOICES, now];
  sel.replaceChildren(...all.map((d) => el("option", { value: String(d), textContent: !d ? "Forever" : d % 365 === 0 ? `${d / 365} year${d === 365 ? "" : "s"}` : `${d} days` })));
  sel.value = String(now);
}
$("fskeep").onchange = () => {
  const d = Number($("fskeep").value) || 0;
  if (d && !confirm(`Delete searches older than ${d} days? This can't be undone.`)) { fillKeep(); return; }
  saveReport();
};
// Records: most-visited sites (host names only), if counting visits is on.
async function loadVisits() {
  $("freportvisits").checked = F.report.visits;
  const list = await api("GET", `/api/filter/top-visits?days=${$("fvdays").value}&q=${encodeURIComponent($("fvq").value.trim())}`);
  $("fvlist").replaceChildren(...(list.length ? list.map((v) => el("tr", {}, el("td", {}, v.host), el("td", {}, String(v.visits)), el("td", {}, String(v.days)), el("td", { className: "actions" }, quick(v.host, "block"))))
    : [el("tr", {}, el("td", { colSpan: 4, className: "muted" }, F.report.visits ? "Nothing counted in this time yet." : "Counting is off. Switch it on above."))]));
}
$("fvreload").onclick = () => loadVisits().catch(showErr);
$("fvdays").onchange = () => loadVisits().catch(showErr);
$("fvq").onkeydown = (e) => { if (e.key === "Enter") loadVisits().catch(showErr); };
// Records: what students searched for on the main search engines and YouTube, if recording searches is on.
async function loadSearches() {
  $("freportsearches").checked = F.report.searches;
  fillKeep();
  const student = $("fsstudent").value.trim();
  const list = await api("GET", `/api/filter/searches?q=${encodeURIComponent($("fsq").value.trim())}${student ? `&email=${encodeURIComponent(student)}` : ""}`);
  $("fslist").replaceChildren(...(list.length ? list.map((s) => el("tr", {}, el("td", {}, when(s.at)), el("td", {}, s.email), el("td", {}, s.engine.replace(/^www\./, "")), el("td", {}, s.query)))
    : [el("tr", {}, el("td", { colSpan: 4, className: "muted" }, F.report.searches ? "No searches recorded yet." : "Recording is off. Switch it on above."))]));
}
$("fsreload").onclick = () => loadSearches().catch(showErr);
$("fsq").onkeydown = (e) => { if (e.key === "Enter") loadSearches().catch(showErr); };
const LOG_TEXT = {
  "filter-on": "Turned filtering on", "filter-off": "Turned filtering off", "always-save": "Changed Always blocked", "policy-save": "Changed a policy",
  "policy-delete": "Removed a policy", "group-save": "Changed a group", "group-delete": "Deleted a group", "group-add": "Added students to a group",
  "group-remove": "Removed a student from a group", "student-save": "Set a student exception", "student-delete": "Removed a student exception",
  "list-save": "Changed a site list", "list-delete": "Deleted a site list", "report-save": "Changed records settings",
  "online-on": "Switched on an online list", "request-approve": "Approved an unblock request", "request-deny": "Denied an unblock request", "request-end": "Ended a time-limited unblock early", "online-off": "Switched off an online list",
};
// The filter's change log: who changed which rule and when (logFilterChange in server/src/filtering.ts). LOG_TEXT
// turns action names into words; an unknown one shows as its raw name.
async function loadFLog() {
  const list = await api("GET", "/api/filter/log");
  $("floglist").replaceChildren(...(list.length ? list.map((r) => el("tr", {}, el("td", {}, when(r.at)), el("td", {}, r.actor), el("td", {}, LOG_TEXT[r.action] || r.action), el("td", {}, r.target), el("td", { className: "muted" }, r.detail)))
    : [el("tr", {}, el("td", { colSpan: 5, className: "muted" }, "No changes yet."))]));
}

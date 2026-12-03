// Dashboard logic. Kept in its own file (not inline in index.html) so the content security policy can forbid
// inline scripts: any script injected into the page is then refused by the browser.
const $ = (id) => document.getElementById(id);
let me = null, classes = [], online = new Set(), ws = null;
let hwOnline = new Map(); // Chromebook (Google Admin device ID) -> email of whoever is signed in on it now

async function api(method, url, body) {
  const r = await fetch(url, {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(data.error || r.statusText), { status: r.status });
  return data;
}
const showErr = (e) => { $("msg").textContent = e ? e.message : ""; };
const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...kids);
  return n;
};

// ---------- login ----------
async function showLogin() {
  $("app").classList.add("hidden");
  $("login").classList.remove("hidden");
  const cfg = await api("GET", "/api/config");
  if (cfg.devLogin) $("devform").classList.remove("hidden");
  if (cfg.googleClientId) {
    $("gwrap").classList.remove("hidden");
    // Google's script is only loaded when Google sign-in has been connected.
    if (!document.getElementById("gsi")) document.head.append(el("script", { id: "gsi", src: "https://accounts.google.com/gsi/client", async: true, defer: true }));
    const init = () => {
      if (!window.google) return setTimeout(init, 200);
      google.accounts.id.initialize({
        client_id: cfg.googleClientId,
        hd: cfg.allowedDomain || undefined,
        callback: async (resp) => {
          try { await api("POST", "/api/auth/google", { credential: resp.credential }); start(); }
          catch (e) { $("loginerr").textContent = e.message; }
        },
      });
      google.accounts.id.renderButton($("gbtn"), { theme: "outline", size: "large" });
    };
    init();
  }
}
$("localform").onsubmit = async (e) => {
  e.preventDefault();
  try { await api("POST", "/api/auth/login", { username: $("luser").value, password: $("lpass").value }); $("lpass").value = ""; $("loginerr").textContent = ""; start(); }
  catch (err) { $("loginerr").textContent = err.message; }
};

// ---------- change password (voluntary, or forced after an admin set a temporary one) ----------
function showPasswordBox(forced) {
  $("app").classList.add("hidden");
  $("login").classList.add("hidden");
  $("pwbox").classList.remove("hidden");
  $("pwwhy").textContent = forced ? "An administrator set a temporary password. Choose your own to continue." : "";
  $("pwcancel").classList.toggle("hidden", forced);
  $("pwerr").textContent = "";
}
$("chpw").onclick = () => showPasswordBox(false);
$("pwcancel").onclick = () => { $("pwbox").classList.add("hidden"); $("app").classList.remove("hidden"); };
$("pwform").onsubmit = async (e) => {
  e.preventDefault();
  if ($("pwnew").value !== $("pwnew2").value) { $("pwerr").textContent = "The new passwords don't match."; return; }
  try {
    await api("POST", "/api/account/password", { current: $("pwcur").value, next: $("pwnew").value });
    $("pwcur").value = $("pwnew").value = $("pwnew2").value = "";
    $("pwbox").classList.add("hidden");
    start();
  } catch (err) { $("pwerr").textContent = err.message; }
};

$("devform").onsubmit = async (e) => {
  e.preventDefault();
  try { await api("POST", "/api/auth/dev", { email: $("devemail").value }); start(); }
  catch (err) { $("loginerr").textContent = err.message; }
};
$("logout").onclick = async () => { await api("POST", "/api/logout", {}); if (ws) ws.close(); location.reload(); };

// ---------- live presence ----------
function connectWs() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  ws = new WebSocket(`${proto}://${location.host}/ws/teacher`);
  ws.onopen = () => { if (watching && screensOn && view === "classes") ws.send(JSON.stringify({ type: "watch", classId: watching.id })); };
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.type === "presence") {
      online = new Set(m.students.map((s) => s.email));
      idleBy = new Map(m.students.filter((s) => s.idle && s.idle !== "active").map((s) => [s.email, s.idle]));
      lowBattery = new Set(m.students.filter((s) => s.low).map((s) => s.email));
      hwOnline = new Map(m.students.filter((s) => s.hw).map((s) => [s.hw, s.email]));
      renderClasses();
      // On a class with Chromebooks, who sits at which one changes the tiles; otherwise just the online dots.
      if (watching && watching.devices.length && deviceKey() !== gridKey) buildGrid(); else updateTiles();
    }
    else if (m.type === "joined") onJoined(m);
    else if (m.type === "frame") onFrame(m);
    else if (m.type === "locks") { lockedIds = new Set(m.classIds); lockedStudents = m.students || {}; updateLockUi(); }
    else if (m.type === "rulesState") { rulesById = m.rules; updateRulesUi(true); }
    else if (m.type === "sent") showSent(m);
    else if (m.type === "historyData") showHistory(m);
    else if (m.type === "flag") { flagged.set(m.email, m.at); addFlag(m); updateTiles(); }
    else if (m.type === "blocked") addAlert(m, true);
    else if (m.type === "ended") { if (watching && watching.id === m.classId) stopWatching(); }
    else if (m.type === "error") { $("livestatus").textContent = ""; showErr(new Error(m.error)); }
  };
  ws.onclose = async (e) => {
    if (!me) return;
    // 4401: signed out / account removed / password changed. 4403: role changed. Reload so the page shows the
    // sign-in box (or the right controls) instead of quietly retrying.
    if (e.code === 4403) return location.reload();
    if (e.code === 4401) {
      try {
        const r = await fetch("/api/me");
        if (!r.ok || (await r.json()).mustChange) return location.reload();
      } catch { /* server unreachable: retry below */ }
    }
    setTimeout(() => me && connectWs(), 3000);
  };
}

// ---------- live view ----------
let watching = null; // { id, name, students: [emails], devices: [{ id, label, ... }] }
let zoomEmail = null, zoomTabsKey = "";
const frames = new Map();
const wsSend = (o) => ws && ws.readyState === 1 && ws.send(JSON.stringify(o));
const shortName = (email) => email.split("@")[0];
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const clock = (t) => new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

let screensOn = true, lockedIds = new Set(), lockedStudents = {}; // lockedStudents: { classId: [emails locked one by one] }
const selected = new Set(); // ticked tiles; empty = act on the whole class
let alerts = [], alertsClearedAt = 0; // students who tried a blocked site

const scopeText = () => (selected.size ? plural(selected.size, "selected student") : "the whole class");
// Every classroom command names the class and, when tiles are ticked, just those students.
const cmd = (type, extra = {}) => {
  showErr();
  $("livestatus").textContent = "";
  wsSend({ type, classId: watching.id, ...(selected.size ? { students: [...selected] } : {}), ...extra });
};
const isLocked = (email) => lockedIds.has(watching.id) || (lockedStudents[watching.id] || []).includes(email);

function updateScopeUi() {
  if (!watching) return;
  const who = selected.size ? `${selected.size} selected` : "class";
  $("scopelabel").textContent = scopeText();
  $("selnone").classList.toggle("hidden", !selected.size);
  $("lockbtn").textContent = `🔒 Lock ${who}`;
  $("annbtn").textContent = `📣 Send to ${who}`;
  $("pushbtn").textContent = `Open for ${who}`;
  $("closetabsbtn").textContent = `✖ Close all web tabs (${who})`;
  for (const t of document.querySelectorAll("#grid .tile")) {
    const on = selected.has(t.dataset.email);
    t.classList.toggle("selected", on);
    t.querySelector(".pick").checked = on;
  }
  updateLockUi();
}

function updateLockUi() {
  if (!watching) return;
  const classLocked = lockedIds.has(watching.id);
  const single = lockedStudents[watching.id] || [];
  $("lockstatus").textContent = classLocked ? "🔒 The whole class is LOCKED"
    : single.length ? `🔒 ${plural(single.length, "student")} locked` : "";
  $("lockbtn").disabled = classLocked;
  $("unlockbtn").disabled = !classLocked && !single.length;
  // While the whole class is locked, Unlock frees everyone (unlocking a few wouldn't free them).
  $("unlockbtn").textContent = classLocked || !selected.size ? "🔓 Unlock class" : `🔓 Unlock ${selected.size} selected`;
  for (const t of document.querySelectorAll("#grid .tile")) t.querySelector(".b-lock").hidden = !t.dataset.email || !isLocked(t.dataset.email);
  if (zoomEmail) {
    $("zlock").textContent = isLocked(zoomEmail) ? "🔓 Unlock" : "🔒 Lock";
    $("zlock").disabled = classLocked;
  }
}
let rulesById = {};
let idleBy = new Map(); // email -> "idle" | "locked" for students whose Chromebook is not in use
// fill = true copies the active rules into the form (when the panel opens or rules change elsewhere)
function updateRulesUi(fill) {
  if (!watching) return;
  const r = rulesById[watching.id];
  const opts = r ? [r.oneTab && "one tab only", r.mute && "muted"].filter(Boolean).join(", ") : "";
  $("rulestatus").textContent = r
    ? "ACTIVE: " + (r.mode === "allow" ? `only ${r.sites.length} allowed site(s)` : r.mode === "block" ? `${r.sites.length} blocked site(s)` : "no site limits") + (opts ? ` (${opts})` : "")
    : "";
}
function showSent(m) {
  const verb = { openUrl: "Opened on", announce: "Message shown on", closeTabs: "Closed tabs on", mute: "Muted", unmute: "Unmuted" }[m.what] || "Sent to";
  let text = `${verb} ${plural(m.count, "online Chromebook")}.`;
  if (m.old) text += ` ${plural(m.old, "Chromebook")} skipped: the extension there needs to update first (this needs extension 0.9.0).`;
  $("livestatus").textContent = text;
}

// ---- modes (saved rule sets): picking one for a class ----
let ruleSets = [];
const plural1 = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
function modeSummary(r) {
  const base = r.mode === "allow" ? `Only allows ${plural1(r.sites.length, "site")}` : r.mode === "block" ? `Blocks ${plural1(r.sites.length, "site")}` : "No website limits";
  return [base, r.options.oneTab && "one tab only", r.options.mute && "audio muted"].filter(Boolean).join(" · ");
}
async function loadRuleSets(keepId) {
  try { ruleSets = await api("GET", "/api/rule-sets"); } catch (e) { ruleSets = []; }
  const sel = $("rulesetsel");
  const prev = keepId || sel.value;
  sel.textContent = "";
  if (!ruleSets.length) sel.append(el("option", { value: "" }, "(no modes yet: make one)"));
  for (const r of ruleSets) sel.append(el("option", { value: String(r.id) }, `${r.name}${r.shared ? " (shared)" : ""} — ${modeSummary(r)}`));
  if (prev) sel.value = String(prev);
  $("rsapply").disabled = !ruleSets.length;
}
const currentRuleSet = () => ruleSets.find((r) => String(r.id) === $("rulesetsel").value) || null;
$("rsapply").onclick = () => {
  const r = currentRuleSet();
  if (!r) return;
  showErr();
  wsSend({ type: "rules", classId: watching.id, mode: r.mode, sites: r.sites, oneTab: !!r.options.oneTab, mute: !!r.options.mute });
};
$("rsstop").onclick = () => { showErr(); wsSend({ type: "rules", classId: watching.id, mode: "off" }); };
$("editmodes").onclick = () => showView("modes");
$("mutebtn").onclick = () => cmd("mute", { muted: true });
$("unmutebtn").onclick = () => cmd("mute", { muted: false });

// ---- the Modes page: make, edit, copy and delete ----
let editingMode = null; // id of the mode being edited, or null for a new one
function clearModeForm() {
  editingMode = null;
  $("modeformtitle").textContent = "New mode";
  $("modename").value = ""; $("modekind").value = "allow"; $("modesites").value = "";
  $("modeonetab").checked = false; $("modemute").checked = false; $("modeshare").checked = false; $("modeshare").disabled = false;
  $("modemsg").textContent = ""; $("modekind").onchange();
}
function fillModeForm(r, copy) {
  editingMode = copy ? null : r.id;
  $("modeformtitle").textContent = copy ? "New mode (copy)" : `Editing: ${r.name}`;
  $("modename").value = copy ? `Copy of ${r.name}`.slice(0, 60) : r.name;
  $("modekind").value = r.mode; $("modesites").value = r.sites.join("\n");
  $("modeonetab").checked = !!r.options.oneTab; $("modemute").checked = !!r.options.mute;
  $("modeshare").checked = !copy && r.shared;
  $("modeshare").disabled = editingMode !== null; // whether a mode is shared is chosen when it is made
  $("modemsg").textContent = ""; $("modekind").onchange();
  $("modename").focus();
}
function renderModes() {
  const list = $("modelist");
  if (!ruleSets.length) return void (list.textContent = "No modes yet. Make your first one below.");
  list.replaceChildren(...ruleSets.map((r) => {
    const mine = me.role === "admin" || !r.shared;
    const card = el("div", { className: "modecard" },
      el("strong", {}, r.name), el("span", { className: "tag" }, r.shared ? "shared with all teachers" : "yours"),
      el("div", { className: "muted" }, modeSummary(r)));
    if (r.sites.length) card.append(el("div", { className: "muted", style: "font-size:.8rem" }, r.sites.slice(0, 12).join(", ") + (r.sites.length > 12 ? ` … +${r.sites.length - 12} more` : "")));
    const row = el("div", { className: "row" });
    if (mine) row.append(el("button", { type: "button", onclick: () => fillModeForm(r, false) }, "Edit"));
    row.append(el("button", { type: "button", onclick: () => fillModeForm(r, true), title: "Start a new mode of your own from this one" }, "Make my own copy"));
    if (mine) row.append(el("button", { type: "button", onclick: async () => {
      if (!confirm(`Delete the mode "${r.name}"?`)) return;
      try { await api("DELETE", `/api/rule-sets/${r.id}`); if (editingMode === r.id) clearModeForm(); await loadModes(); } catch (e) { showErr(e); }
    } }, "Delete"));
    card.append(row);
    return card;
  }));
}
async function loadModes() { await loadRuleSets(); renderModes(); }
$("modecancel").onclick = clearModeForm;
$("modeform").onsubmit = async (e) => {
  e.preventDefault();
  const body = { name: $("modename").value, mode: $("modekind").value, sites: $("modesites").value,
    options: { oneTab: $("modeonetab").checked, mute: $("modemute").checked } };
  try {
    if (editingMode) await api("PUT", `/api/rule-sets/${editingMode}`, body);
    else await api("POST", "/api/rule-sets", { ...body, shared: me.role === "admin" && $("modeshare").checked });
    clearModeForm();
    await loadModes();
    $("modemsg").className = "muted";
    $("modemsg").textContent = "Saved.";
    setTimeout(() => ($("modemsg").textContent = ""), 2500);
  } catch (err) { $("modemsg").className = "err"; $("modemsg").textContent = err.message; }
};
$("modekind").onchange = () => { $("modesites").disabled = $("modekind").value === "open"; };
$("modesback").onclick = () => showView("classes");
$("modesbtn").onclick = () => showView("modes");

$("lockbtn").onclick = () => cmd("lock", { locked: true, message: $("lockmsg").value });
$("unlockbtn").onclick = () => {
  if (lockedIds.has(watching.id) || !selected.size) wsSend({ type: "lock", classId: watching.id, locked: false });
  else cmd("lock", { locked: false });
};
$("annbtn").onclick = () => {
  const message = $("annmsg").value.trim();
  if (!message) return showErr(new Error("Type the message first."));
  cmd("announce", { message });
};
$("annmsg").addEventListener("keydown", (e) => { if (e.key === "Enter") $("annbtn").click(); });
$("pushbtn").onclick = () => {
  const url = $("pushurl").value.trim();
  if (url) cmd("openUrl", { url });
};
$("pushurl").addEventListener("keydown", (e) => { if (e.key === "Enter") $("pushbtn").click(); });
$("closetabsbtn").onclick = () => {
  if (confirm(`Close every web tab for ${scopeText()}? Unsaved work in those tabs may be lost.`)) cmd("closeTabs");
};
$("endclass").onclick = () => {
  if (confirm("End class? This unlocks every screen and removes the website rules for this class.")) wsSend({ type: "endClass", classId: watching.id });
};
$("selall").onclick = () => { for (const e of members()) if (online.has(e)) selected.add(e); updateScopeUi(); };
$("selnone").onclick = () => { selected.clear(); updateScopeUi(); };
$("screens").onclick = () => {
  screensOn = !screensOn;
  $("screens").textContent = screensOn ? "Hide screens" : "Show screens";
  $("grid").classList.toggle("noshots", !screensOn);
  if (!screensOn) closeZoom(false);
  wsSend({ type: "watch", classId: screensOn ? watching.id : null });
};

// ---- students who tried a blocked site ----
function addAlert(a, fresh) {
  if (!watching || a.at <= alertsClearedAt) return;
  if (a.classId ? a.classId !== watching.id : !watching.students.includes(a.email)) return;
  if (alerts.some((x) => x.email === a.email && x.host === a.host && Math.abs(x.at - a.at) < 60_000)) return;
  alerts.unshift(a);
  alerts = alerts.slice(0, 50);
  renderAlerts();
  const t = fresh && tileFor(a.email);
  if (t) { t.classList.add("alert"); setTimeout(() => t.classList.remove("alert"), 30_000); }
}
function addFlag(m) {
  if (!watching) return;
  alerts.unshift({ email: m.email, host: "", url: "", at: m.at, classId: watching.id, kind: "flag" });
  alerts = alerts.slice(0, 50);
  renderAlerts();
}
function renderAlerts() {
  $("alerts").classList.toggle("hidden", !alerts.length);
  $("alertlist").replaceChildren(...alerts.map((a) =>
    a.kind === "flag"
      ? el("li", { textContent: `${clock(a.at)} — ${shortName(a.email)}: concerning content`, title: a.email, style: "color:#b3261e;font-weight:600" })
      : el("li", { textContent: `${clock(a.at)} — ${shortName(a.email)} tried ${a.host}`, title: `${a.email}\n${a.url}` })));
}
$("alertsclear").onclick = () => { alertsClearedAt = Date.now(); alerts = []; renderAlerts(); };
// Alerts from the last 3 hours, so they survive a page reload.
async function loadRecentAlerts(classId) {
  try {
    const qs = new URLSearchParams({ classId, action: "blocked-site", since: Date.now() - 3 * 3600_000, limit: 50 });
    const r = await api("GET", "/api/activity?" + qs);
    if (!watching || watching.id !== classId) return;
    for (const e of r.entries.reverse()) addAlert({ email: e.actor, host: e.target, url: e.detail, at: e.at, classId }, false);
  } catch { /* not important enough to show an error */ }
}

function watchClass(c) {
  watching = { id: c.id, name: c.name, students: c.students, devices: c.devices || [] };
  frames.clear(); selected.clear(); alerts = []; alertsClearedAt = 0; renderAlerts();
  screensOn = true; $("screens").textContent = "Hide screens"; $("grid").classList.remove("noshots");
  $("livestatus").textContent = ""; $("lockmsg").value = ""; $("annmsg").value = "";
  wsSend({ type: "watch", classId: c.id });
  loadRuleSets();
  updateRulesUi(true);
  buildGrid();
  loadRecentAlerts(c.id);
  $("live").classList.remove("hidden");
  $("live").scrollIntoView({ behavior: "smooth" });
}
function stopWatching() {
  watching = null; closeZoom(false); selected.clear();
  wsSend({ type: "watch", classId: null });
  $("live").classList.add("hidden");
}
$("stopwatch").onclick = stopWatching;

// Everyone in the watched class right now: its students, plus whoever is signed in on its Chromebooks.
function members() {
  const out = new Set(watching.students);
  for (const dv of watching.devices) { const e = hwOnline.get(dv.id); if (e) out.add(e); }
  return [...out];
}
let gridKey = "";
const deviceKey = () => watching.devices.map((dv) => dv.id + "=" + (hwOnline.get(dv.id) || "")).join("|");

function makeTile(email, title, sub) {
  const img = el("img", { alt: "" }); img.hidden = true;
  const shot = el("div", { className: "shot" }, el("span", { textContent: "waiting…" }), img);
  const pick = el("input", { type: "checkbox", className: "pick", title: "Select this student" });
  pick.onclick = (e) => {
    e.stopPropagation();
    pick.checked ? selected.add(email) : selected.delete(email);
    updateScopeUi();
  };
  const badges = el("div", { className: "badges" },
    el("span", { className: "b-lock", textContent: "🔒", hidden: true, title: "Locked" }),
    el("span", { className: "b-tabs", hidden: true }));
  const tile = el("div", { className: "tile" }, pick, badges, shot,
    el("div", { className: "cap" }, el("b", { textContent: title, title: sub }), el("span", { textContent: "" })));
  tile.dataset.email = email;
  if (!email) { pick.hidden = true; pick.disabled = true; tile.classList.add("empty"); }
  // Click a screen to zoom in; with screens hidden, clicking a name selects it instead.
  tile.onclick = () => { if (!email) return; screensOn && online.has(email) ? openZoom(email) : pick.click(); };
  return tile;
}

function buildGrid() {
  $("livetitle").textContent = watching.name;
  gridKey = deviceKey();
  const grid = $("grid");
  grid.replaceChildren();
  const all = new Set(members());
  for (const e of selected) if (!all.has(e)) selected.delete(e); // removed from the class, or left its Chromebook
  // The room's Chromebooks first (named by seat), showing whoever is on each; then students not on one of them.
  const shown = new Set();
  for (const dv of watching.devices) {
    const email = hwOnline.get(dv.id);
    if (email && !shown.has(email)) {
      shown.add(email);
      grid.append(makeTile(email, `💻 ${dv.label} · ${shortName(email)}`, `${dv.label}\n${email}`));
    } else if (!email) {
      grid.append(makeTile("", `💻 ${dv.label}`, dv.lastEmail ? `Last used by ${dv.lastEmail}` : dv.label));
    }
  }
  for (const email of watching.students) if (!shown.has(email)) grid.append(makeTile(email, shortName(email), email));
  updateTiles();
  for (const [, f] of frames) if (all.has(f.email)) paintTile(f);
  updateScopeUi();
}
function tileFor(email) { return [...document.querySelectorAll("#grid .tile")].find((t) => t.dataset.email === email); }
function updateTiles() {
  if (!watching) return;
  for (const t of document.querySelectorAll("#grid .tile")) {
    const isOn = online.has(t.dataset.email);
    t.classList.toggle("offline", !isOn);
    t.classList.toggle("flagged", isOn && Date.now() - (flagged.get(t.dataset.email) || 0) < 30 * 60_000);
    t.classList.toggle("low", isOn && lowBattery.has(t.dataset.email));
    const away = isOn ? idleBy.get(t.dataset.email) : null;
    t.classList.toggle("away", !!away);
    if (away) t.dataset.away = away === "locked" ? "screen locked" : "away";
    if (!isOn) t.querySelector(".shot span").textContent = t.dataset.email ? "offline" : "off, or nobody signed in";
  }
}
function onFrame(m) {
  if (!watching) return;
  frames.set(m.email, m);
  paintTile(m);
  if (zoomEmail === m.email) {
    if (m.image) $("zimg").src = m.image;
    $("zurl").textContent = m.url;
    renderZoomTabs();
  }
}
function paintTile(m) {
  const t = tileFor(m.email);
  if (t) {
    const img = t.querySelector("img"), ph = t.querySelector(".shot span");
    if (m.image) { img.src = m.image; img.hidden = false; ph.hidden = true; }
    else { img.hidden = true; ph.hidden = false; ph.textContent = "(page can't be captured)"; }
    t.querySelector(".cap span").textContent = m.title || m.url;
    const b = t.querySelector(".b-tabs");
    b.hidden = !m.tabs;
    if (m.tabs) { b.textContent = plural(m.tabs.length, "tab"); b.title = m.tabs.map((x) => x.title || x.url).join("\n"); }
  }
}
// The zoomed student's open tabs, each with a close button. Redrawn only when the list changes, so a button
// doesn't move under the mouse.
function renderZoomTabs() {
  const f = frames.get(zoomEmail);
  const key = f ? JSON.stringify(f.tabs ?? null) : "";
  if (key === zoomTabsKey) return;
  zoomTabsKey = key;
  const box = $("ztabs");
  if (!f || !f.tabs) {
    box.replaceChildren(el("p", { className: "muted", textContent: f
      ? "This Chromebook's extension can't list its tabs yet (it needs to update to 0.7.0)."
      : "Waiting for the screen…" }));
    return;
  }
  box.replaceChildren(el("b", { textContent: plural(f.tabs.length, "open tab") }), ...f.tabs.map((tab) => {
    let host = tab.url;
    try { host = new URL(tab.url).hostname; } catch {}
    const close = /^https?:/.test(tab.url)
      ? el("button", { textContent: "✖", title: "Close this tab", onclick: () => {
          showErr();
          wsSend({ type: "closeTabs", classId: watching.id, students: [zoomEmail], tabIds: [tab.id], titles: [tab.title || host] });
        } })
      : "";
    return el("div", { className: "tabrow" + (tab.active ? " active" : "") },
      el("div", {}, el("b", { textContent: tab.title || host, title: tab.title }), el("span", { textContent: tab.url, title: tab.url })),
      close);
  }));
}
function openZoom(email) {
  zoomEmail = email; zoomTabsKey = "-";
  $("zname").textContent = email;
  const f = frames.get(email);
  $("zimg").src = f && f.image ? f.image : "";
  $("zurl").textContent = f ? f.url : "";
  renderZoomTabs();
  updateLockUi();
  $("zoom").classList.remove("hidden");
  wsSend({ type: "focus", email });
}
function closeZoom(notify = true) {
  zoomEmail = null;
  $("zoom").classList.add("hidden");
  if (notify) wsSend({ type: "focus", email: null });
}
$("zclose").onclick = () => closeZoom();
$("zlock").onclick = () => wsSend({ type: "lock", classId: watching.id, students: [zoomEmail], locked: !isLocked(zoomEmail), message: $("lockmsg").value });
$("zclosetabs").onclick = () => {
  if (confirm(`Close every web tab on ${zoomEmail}'s Chromebook? Unsaved work in those tabs may be lost.`))
    wsSend({ type: "closeTabs", classId: watching.id, students: [zoomEmail] });
};
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (codeView) closeCodeView();
  else if (zoomEmail) closeZoom();
});

// ---------- classes ----------
async function loadClasses() {
  classes = await api("GET", "/api/classes");
  renderClasses();
  if (watching) {
    const c = classes.find((x) => x.id === watching.id);
    if (!c) stopWatching(); else { watching.students = c.students; watching.devices = c.devices || []; watching.name = c.name; buildGrid(); }
  }
}

function renderClasses() {
  const openIds = new Set([...document.querySelectorAll("#classes details[open]")].map((d) => d.dataset.id));
  const editing = document.activeElement && document.activeElement.closest && document.activeElement.closest("#classes");
  if (editing && /TEXTAREA|INPUT|SELECT/.test(document.activeElement.tagName)) return; // don't clobber typing
  const root = $("classes");
  root.replaceChildren();
  if (!classes.length) root.append(el("p", { className: "muted", textContent: "No classes yet. Add one above." }));
  for (const c of classes) {
    const onlineCount = c.students.filter((s) => online.has(s)).length;
    const devices = c.devices || [], devOn = devices.filter((dv) => hwOnline.has(dv.id)).length;
    const d = el("details", { className: "class" });
    d.dataset.id = c.id;
    if (openIds.has(String(c.id))) d.open = true;
    d.append(el("summary", {
      textContent: `${c.period ? "Period " + c.period + " — " : ""}${c.name}  (${onlineCount}/${c.students.length} online` +
        (devices.length ? ` · 💻 ${devOn}/${devices.length} Chromebooks on)` : ")") +
        (me.role === "admin" ? `  · ${c.owner_email}` : ""),
    }));
    const chips = el("div", { className: "chips" });
    for (const s of c.students) {
      chips.append(el("span", { className: "chip" }, el("span", { className: "dot" + (online.has(s) ? " on" : "") }), s));
    }
    const ta = el("textarea", { value: c.students.join("\n"), placeholder: "Student emails, one per line" });
    const name = el("input", { value: c.name });
    const period = el("input", { value: c.period || "", size: 6 });
    const owner = el("input", { value: c.owner_email, type: "email" });
    const save = el("button", { textContent: "Save", onclick: async () => {
      try {
        await api("PATCH", `/api/classes/${c.id}`, {
          name: name.value, period: period.value, students: ta.value, studentsBefore: c.students,
          ...(me.role === "admin" ? { ownerEmail: owner.value } : {}),
        });
        showErr(); await loadClasses();
      } catch (e) { showErr(e); }
    }});
    const watch = el("button", { textContent: "👁 Watch class", onclick: () => watchClass(c) });
    const del = el("button", { textContent: "Delete class", onclick: async () => {
      if (!confirm(`Delete "${c.name}"?`)) return;
      try { await api("DELETE", `/api/classes/${c.id}`); await loadClasses(); } catch (e) { showErr(e); }
    }});
    d.append(el("div", { className: "members" },
        el("h4", { textContent: `Students (${c.students.length})` }), chips,
        el("h4", { textContent: `Chromebooks in this room (${devices.length})` }), deviceChips(c),
        el("h4", { textContent: "Join codes" }), codeRow(c)),
      el("div", { className: "row" }, name, period, ...(me.role === "admin" ? [owner] : [])),
      buildPicker(ta), ta, el("div", { className: "row" }, watch, save, del));
    root.append(d);
  }
}

// Chromebooks tied to a class: whoever is signed in on them shows up in the class.
function deviceChips(c) {
  const devices = c.devices || [];
  if (!devices.length) {
    return el("p", { className: "muted", textContent:
      "None yet. To tie this room's Chromebooks to the class, put up a Chromebook code and type it once on each Chromebook." });
  }
  const box = el("div", { className: "chips" });
  for (const dv of devices) {
    const who = hwOnline.get(dv.id);
    const info = [dv.assetId && `Asset ID ${dv.assetId}`, dv.serial && `Serial ${dv.serial}`, dv.location && `Location ${dv.location}`,
      who ? `In use by ${who}` : dv.lastEmail && `Last used by ${dv.lastEmail}`].filter(Boolean).join("\n");
    const rename = el("button", { textContent: "✎", title: "Rename (for example the seat or cart number)", onclick: async () => {
      const name = prompt("Name for this Chromebook (for example \"Seat 12\" or \"Cart A-07\"). Leave empty to use what Google Admin knows.", dv.name || "");
      if (name === null) return;
      try { await api("PATCH", `/api/devices/${encodeURIComponent(dv.id)}`, { name }); await loadClasses(); } catch (e) { showErr(e); }
    }});
    const remove = el("button", { textContent: "✖", title: "Remove from this class", onclick: async () => {
      if (!confirm(`Remove ${dv.label} from "${c.name}"? Whoever uses it will no longer show up in this class.`)) return;
      try { await api("DELETE", `/api/classes/${c.id}/devices/${encodeURIComponent(dv.id)}`); await loadClasses(); } catch (e) { showErr(e); }
    }});
    box.append(el("span", { className: "chip", title: info },
      el("span", { className: "dot" + (who ? " on" : "") }), `💻 ${dv.label}${who ? " · " + shortName(who) : ""}`, rename, remove));
  }
  return box;
}

// ---------- join codes ----------
// A student code adds the student who types it; a Chromebook code adds the Chromebook it's typed on.
const KIND_WORDS = {
  students: { button: "Student code", title: "Student join code", note: "Each student types this once, signed in with their own account. They're then in this class on any Chromebook." },
  devices: { button: "Chromebook code", title: "Chromebook join code", note: "Type this once on each Chromebook in the room (anyone signed in can do it). From then on, whoever uses that Chromebook shows up in this class." },
};
function codeRow(c) {
  const row = el("div", { className: "codes" });
  for (const kind of ["students", "devices"]) {
    const code = (c.codes || []).find((x) => x.kind === kind);
    if (code) {
      row.append(el("span", { className: "codebox" }, `${KIND_WORDS[kind].button}: `, el("b", { textContent: code.code }),
        el("span", { className: "muted", textContent: ` until ${clock(code.expiresAt)} ` }),
        el("button", { textContent: "Show big", onclick: () => showCodeView(c, code) }),
        el("button", { textContent: "Stop", onclick: () => stopCode(c.id, kind) })));
    } else {
      row.append(el("button", { textContent: (kind === "devices" ? "💻 " : "🎓 ") + "New " + KIND_WORDS[kind].button.toLowerCase(),
        title: KIND_WORDS[kind].note, onclick: () => newCode(c, kind) }));
    }
  }
  return row;
}
async function newCode(c, kind) {
  try {
    const code = await api("POST", `/api/classes/${c.id}/join-code`, { kind });
    showErr();
    await loadClasses();
    showCodeView(c, code);
  } catch (e) { showErr(e); }
}
async function stopCode(classId, kind) {
  try { await api("DELETE", `/api/classes/${classId}/join-code/${kind}`); } catch (e) { showErr(e); }
  if (codeView && codeView.classId === classId && codeView.kind === kind) closeCodeView();
  await loadClasses();
}
let codeView = null; // { classId, kind, code, expiresAt, joined: [] }
function showCodeView(c, code) {
  codeView = { classId: c.id, kind: code.kind, code: code.code, expiresAt: code.expiresAt, joined: [] };
  $("cvclass").textContent = (c.period ? `Period ${c.period} — ` : "") + c.name;
  $("cvkind").textContent = KIND_WORDS[code.kind].title;
  $("cvcode").textContent = code.code;
  $("cvnote").textContent = KIND_WORDS[code.kind].note;
  renderCodeView();
  $("codeview").classList.remove("hidden");
}
function renderCodeView() {
  if (!codeView) return;
  const expired = Date.now() >= codeView.expiresAt;
  $("cvcode").classList.toggle("expired", expired);
  $("cvuntil").textContent = expired ? "This code has expired. Close this and make a new one." : `This code works until ${clock(codeView.expiresAt)}.`;
  $("cvjoined").textContent = codeView.joined.length
    ? `Joined just now (${codeView.joined.length}): ${codeView.joined.join(", ")}`
    : "Waiting for the first one to join…";
}
function closeCodeView() { codeView = null; $("codeview").classList.add("hidden"); }
$("cvclose").onclick = closeCodeView;
$("cvstop").onclick = () => codeView && stopCode(codeView.classId, codeView.kind);
setInterval(renderCodeView, 15_000);
// A student or Chromebook joined one of this teacher's classes with a code.
function onJoined(m) {
  if (codeView && codeView.classId === m.classId && codeView.kind === m.kind) {
    codeView.joined.push(m.kind === "devices" ? `💻 ${m.device}` : shortName(m.email));
    renderCodeView();
  }
  loadClasses().catch(() => {});
}

$("newclass").onsubmit = async (e) => {
  e.preventDefault();
  try {
    await api("POST", "/api/classes", { name: $("cname").value, period: $("cperiod").value, ownerEmail: $("cowner").value });
    $("cname").value = ""; $("cperiod").value = ""; showErr(); await loadClasses();
  } catch (err) { showErr(err); }
};

// ---------- users (admin) ----------
let allUsers = [];
async function loadUsers() {
  allUsers = await api("GET", "/api/users");
  allUsers.sort((a, b) => (a.name || a.email).localeCompare(b.name || b.email, undefined, { numeric: true, sensitivity: "base" }));
  renderUsers();
}
function renderUsers() {
  const q = $("usearch").value.trim().toLowerCase(), f = $("urole").value;
  const admins = allUsers.filter((u) => u.role === "admin").length;
  $("usercount").textContent = `${plural(allUsers.length, "account")}: ${plural(admins, "admin")}, ${plural(allUsers.length - admins, "teacher")}.`;
  const list = allUsers.filter((u) =>
    (!f || (f === "mustChange" ? u.mustChange : u.role === f)) &&
    (!q || `${u.name || ""} ${u.email} ${u.username || ""} ${u.googleEmail || ""}`.toLowerCase().includes(q)));
  $("ushown").textContent = list.length === allUsers.length ? "" : `showing ${list.length}`;
  $("users").replaceChildren(...list.map(userRow));
  if (!list.length) $("users").append(el("tr", {}, el("td", { colSpan: 5, className: "muted", textContent: "No accounts match." })));
}
$("usearch").oninput = renderUsers;
$("urole").onchange = renderUsers;
function userRow(u) {
  const act = (fn) => async () => { try { await fn(); showErr(); loadUsers(); } catch (e) { showErr(e); } };
  const enc = encodeURIComponent(u.email);
  const how = [u.hasPassword ? "password" : "", u.googleEmail ? `Google (${u.googleEmail})` : ""].filter(Boolean).join(" + ");

  // Inline "set password" form: the admin types the password, and chooses whether they must change it.
  const pw = el("input", { placeholder: "New password (8+)", size: 14, autocomplete: "off" });
  const force = el("input", { type: "checkbox", checked: true });
  const save = el("button", { textContent: "Save", onclick: act(() =>
    api("POST", `/api/users/${enc}/password`, { password: pw.value, mustChange: force.checked })) });
  const form = el("div", { className: "row hidden", style: "margin:.3rem 0 0" }, pw, el("label", {}, force, " must change"), save);

  const mine = u.email === me.email;
  return el("tr", {},
    el("td", { textContent: u.name || "" }),
    el("td", { textContent: u.username || u.email }),
    el("td", { textContent: u.role + (mine ? " (you)" : "") }),
    el("td", {}, how || "—", u.mustChange ? el("div", { className: "muted", textContent: "must change password" }) : ""),
    el("td", { className: "actions" },
      el("button", { textContent: "Set password", onclick: () => form.classList.toggle("hidden") }), " ",
      el("button", { textContent: u.googleEmail ? "Google link" : "Link Google", onclick: act(async () => {
        const g = prompt("Google email for this account (leave empty to unlink):", u.googleEmail || "");
        if (g !== null) await api("PATCH", `/api/users/${enc}`, { googleEmail: g });
      }) }), " ",
      mine ? "" : el("button", { textContent: u.role === "admin" ? "Make teacher" : "Make admin",
        onclick: act(() => api("PATCH", `/api/users/${enc}`, { role: u.role === "admin" ? "teacher" : "admin" })) }), " ",
      mine ? "" : el("button", { textContent: "Remove", onclick: act(async () => {
        if (confirm(`Remove the account ${u.username || u.email}?`)) await api("DELETE", `/api/users/${enc}`);
      }) }),
      form));
}
$("newlocal").onsubmit = async (e) => {
  e.preventDefault();
  try {
    await api("POST", "/api/users/local", {
      email: $("nuser").value, name: $("nname").value, password: $("npass").value,
      role: $("nrole").value, mustChange: $("nforce").checked,
    });
    $("nuser").value = $("nname").value = $("npass").value = ""; showErr(); loadUsers();
  } catch (err) { showErr(err); }
};
async function loadGoogleSettings() {
  const g = await api("GET", "/api/settings/google");
  $("gclient").value = g.clientId; $("gdomain").value = g.domain;
  const locked = g.lockedByEnvironment.clientId || g.lockedByEnvironment.domain;
  $("gclient").disabled = $("gdomain").disabled = locked;
  $("gmsg").textContent = locked ? "Set in the server's environment (.env / Docker); change it there." : (g.clientId ? "Google sign-in is on." : "Google sign-in is off.");
}
$("googleform").onsubmit = async (e) => {
  e.preventDefault();
  try { await api("PUT", "/api/settings/google", { clientId: $("gclient").value, domain: $("gdomain").value }); showErr(); loadGoogleSettings(); }
  catch (err) { showErr(err); }
};
$("newteacher").onsubmit = async (e) => {
  e.preventDefault();
  try { await api("POST", "/api/users", { emails: $("temails").value }); $("temails").value = ""; showErr(); loadUsers(); }
  catch (err) { showErr(err); }
};

// ---------- directory sync (admin) ----------
let dirOus = [], dirSel = { studentOus: new Set(), teacherOus: new Set() };
const fmtTime = (t) => new Date(t).toLocaleString();

function renderOuList(root, key) {
  root.replaceChildren();
  if (!dirOus.length) { root.append(el("span", { className: "muted", textContent: "Click “Load OUs from Google”." })); return; }
  const sel = dirSel[key];
  for (const o of dirOus) {
    const depth = o.path.split("/").length - 2;
    const cb = el("input", { type: "checkbox", checked: sel.has(o.path) });
    cb.onchange = () => {
      // a parent includes its children, so keep the boxes visually in step with that
      for (const x of dirOus) if (x.path === o.path || x.path.startsWith(o.path + "/")) cb.checked ? sel.add(x.path) : sel.delete(x.path);
      renderOuList(root, key);
    };
    const lab = el("label", { style: `padding-left:${depth * 1.2}rem` }, cb, " " + o.name);
    lab.title = o.path;
    root.append(lab);
  }
}
function renderDirState(d) {
  const st = d.status, k = d.key;
  // ---- setup: key + admin email ----
  const locked = k.lockedByEnvironment;
  $("dirkeystate").textContent = k.error ? k.error
    : k.present ? `Key uploaded for ${k.clientEmail}.` + (locked ? " (Set by the server's environment; change it there.)" : "")
    : "No key uploaded yet.";
  $("dirclientid").textContent = k.clientId || "";
  $("dirclientrow").classList.toggle("hidden", !k.clientId);
  $("dirkeyup").disabled = $("dirkeyfile").disabled = locked;
  $("dirkeyrm").disabled = locked || !k.present;
  $("diradmin").value = d.adminEmail || "";
  $("diradmin").disabled = d.adminEmailLockedByEnvironment;
  $("dirsetupstate").textContent = d.configured ? "(connected)" : "(not set up yet)";
  if (!d.configured) $("dirsetup").open = true;
  // ---- sync state ----
  $("dirstate").textContent = !d.configured
    ? "Not set up yet: open “Connect to Google” above."
    : st ? `Last sync ${fmtTime(st.at)}: ${st.ok ? `${st.students} students, ${st.teachers} teachers` : "FAILED — " + st.message}` : "Never synced.";
  $("dirload").disabled = !d.configured;
}
$("dirkeyup").onclick = async () => {
  const f = $("dirkeyfile").files[0];
  if (!f) return showErr(new Error("Choose the key file (.json) first."));
  if (f.size > 60 * 1024) return showErr(new Error("That file is too big to be a Google key."));
  try {
    renderDirState(await api("PUT", "/api/directory/key", { key: await f.text() }));
    $("dirkeyfile").value = ""; showErr(); $("dirmsg").textContent = "Key saved.";
  } catch (e) { showErr(e); }
};
$("dirkeyrm").onclick = async () => {
  if (!confirm("Remove the Google key from this server? Directory sync stops until you upload a key again. Already imported students and teachers stay.")) return;
  try { renderDirState(await api("DELETE", "/api/directory/key")); showErr(); $("dirmsg").textContent = "Key removed."; } catch (e) { showErr(e); }
};
$("diradminform").onsubmit = async (e) => {
  e.preventDefault();
  try { renderDirState(await api("PUT", "/api/directory/admin-email", { email: $("diradmin").value })); showErr(); $("dirmsg").textContent = "Saved."; }
  catch (err) { showErr(err); }
};
async function loadDirSettings() {
  const d = await api("GET", "/api/directory/settings");
  dirSel = { studentOus: new Set(d.settings.studentOus), teacherOus: new Set(d.settings.teacherOus) };
  renderDirState(d);
  renderOuList($("stuous"), "studentOus"); renderOuList($("teaous"), "teacherOus");
}
$("dirload").onclick = async () => {
  $("dirmsg").textContent = "Loading…";
  try {
    dirOus = await api("GET", "/api/directory/ous");
    $("dirmsg").textContent = `${dirOus.length} org units found.`;
    $("dirsave").disabled = $("dirsync").disabled = false;
    renderOuList($("stuous"), "studentOus"); renderOuList($("teaous"), "teacherOus");
  } catch (e) { $("dirmsg").textContent = ""; showErr(e); }
};
const saveDir = () => api("PUT", "/api/directory/settings", {
  studentOus: [...dirSel.studentOus], teacherOus: [...dirSel.teacherOus],
});
$("dirsave").onclick = async () => {
  try { await saveDir(); showErr(); $("dirmsg").textContent = "Selection saved."; } catch (e) { showErr(e); }
};
$("dirsync").onclick = async () => {
  $("dirmsg").textContent = "Syncing…"; $("dirsync").disabled = true;
  try {
    await saveDir();
    const r = await api("POST", "/api/directory/sync", {});
    showErr(); $("dirmsg").textContent = `Done: ${r.students} students, ${r.teachers} teachers.`;
    loadUsers(); loadDirSettings();
  } catch (e) { $("dirmsg").textContent = ""; showErr(e); }
  $("dirsync").disabled = false;
};

// ---------- student picker (inside each class) ----------
function buildPicker(ta) {
  const box = el("div", { className: "picker" });
  const search = el("input", { placeholder: "Search students by name or email", size: 32 });
  const ouSel = el("select", {}, el("option", { value: "", textContent: "All groups" }));
  const results = el("div", { className: "results muted", textContent: "Click the search box to list students, or pick a group." });
  const addSel = el("button", { type: "button", textContent: "Add checked", disabled: true });
  const addAll = el("button", { type: "button", textContent: "Add all shown", disabled: true });
  // Import a class list: any CSV or text file; every email address in it is added (names and other columns are ignored).
  const file = el("input", { type: "file", accept: ".csv,.txt,text/csv,text/plain", hidden: true });
  const importBtn = el("button", { type: "button", textContent: "Import CSV…", title: "Add every email address found in a CSV or text file", onclick: () => file.click() });
  file.onchange = async () => {
    const f = file.files[0];
    file.value = "";
    if (!f) return;
    if (f.size > 2_000_000) return showErr(new Error("That file is too big for a class list."));
    const found = [...new Set(((await f.text()).match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || []).map((x) => x.toLowerCase()))];
    if (!found.length) return showErr(new Error(`No email addresses found in ${f.name}.`));
    showErr();
    addEmails(found);
    results.className = "results muted";
    results.textContent = `Added ${found.length} email address(es) from ${f.name} to the box below. Click Save to keep them.`;
  };
  let shown = [];
  // Groups are the labels set in the extension policy plus any Google org units that were imported.
  api("GET", "/api/students/groups").then((rows) => {
    for (const r of rows) ouSel.append(el("option", { value: r.group, textContent: `${r.group} (${r.count})` }));
  }).catch(() => {});
  const addEmails = (emails) => {
    const cur = new Set(ta.value.split(/[\s,;]+/).filter(Boolean).map((s) => s.toLowerCase()));
    for (const e of emails) cur.add(e);
    ta.value = [...cur].sort().join("\n");
  };
  let timer = null;
  const run = async () => {
    const qs = new URLSearchParams({ q: search.value, group: ouSel.value });
    try { shown = await api("GET", "/api/students?" + qs); } catch (e) { return showErr(e); }
    results.className = "results";
    results.replaceChildren(...(shown.length ? shown.map((s) => {
      const cb = el("input", { type: "checkbox", value: s.email });
      return el("label", {}, cb, ` ${s.name || s.email}  `,
        el("span", { className: "muted", textContent: [s.name ? s.email : "", ...s.groups].filter(Boolean).join(" · ") }));
    }) : [el("span", { className: "muted", textContent: "No students found yet. Students appear here after they sign in to a Chromebook with the extension (or after a Google directory sync)." })]));
    addSel.disabled = addAll.disabled = !shown.length;
  };
  search.oninput = () => { clearTimeout(timer); timer = setTimeout(run, 250); };
  ouSel.onchange = run;
  addSel.onclick = () => addEmails([...results.querySelectorAll("input:checked")].map((c) => c.value));
  addAll.onclick = () => addEmails(shown.map((s) => s.email));
  search.addEventListener("focus", run, { once: true }); // list everyone (up to 500) on first use; narrow with search or a group
  box.append(el("div", { className: "row" }, search, ouSel, addSel, addAll, importBtn, file), results,
    el("div", { className: "muted", textContent: "Added students show in the box below — click Save to keep them." }));
  return box;
}

// ---------- first-run setup wizard ----------
let setupStep = 1;
const teacherRows = [];
function addTeacherRow() {
  const email = el("input", { type: "email", placeholder: "Email", size: 22 });
  const name = el("input", { placeholder: "Full name", size: 18 });
  const pass = el("input", { placeholder: "Password (8+)", size: 14, autocomplete: "off" });
  const force = el("input", { type: "checkbox", checked: true });
  const row = el("div", { className: "row" }, email, name, pass, el("label", {}, force, " must change"));
  teacherRows.push({ email, name, pass, force });
  $("trows").append(row);
}
function gotoStep(n) {
  setupStep = n;
  for (let i = 1; i <= 5; i++) $("s" + i).classList.toggle("hidden", i !== n);
  $("setupstep").textContent = n;
  $("sback").classList.toggle("hidden", n === 1);
  $("snext").textContent = n === 5 ? "Finish setup" : "Next";
  $("seterr").textContent = "";
}
function showSetup() {
  for (const id of ["app", "login", "pwbox"]) $(id).classList.add("hidden");
  $("setup").classList.remove("hidden");
  if (!teacherRows.length) addTeacherRow();
  gotoStep(1);
}
$("taddrow").onclick = addTeacherRow;
$("wverify").onchange = () => $("wclient").classList.toggle("hidden", $("wverify").value === "off");
$("sback").onclick = () => gotoStep(setupStep - 1);
$("snext").onclick = async () => {
  const err = (m) => { $("seterr").textContent = m; };
  if (setupStep === 1) {
    if (!$("scode").value.trim()) return err("Enter the setup code from the server's log.");
    try { await api("POST", "/api/setup/code", { code: $("scode").value }); gotoStep(2); }
    catch (e) { err(e.message); }
    return;
  }
  if (setupStep === 2) {
    if (!$("aemail").value.trim() || !$("aname").value.trim()) return err("Enter your email address and your name.");
    if ($("apass").value.length < 8) return err("The password must be at least 8 characters.");
    if ($("apass").value !== $("apass2").value) return err("The two passwords don't match.");
    return gotoStep(3);
  }
  if (setupStep === 3) return gotoStep(4);
  if (setupStep === 4) {
    if ($("wverify").value !== "off" && !/^[\w-]+\.apps\.googleusercontent\.com$/.test($("wclient").value.trim()))
      return err("Enter the Google client ID (it ends in .apps.googleusercontent.com), or choose Skip for now.");
    return gotoStep(5);
  }
  const teachers = teacherRows.filter((r) => r.email.value || r.name.value || r.pass.value)
    .map((r) => ({ email: r.email.value, name: r.name.value, password: r.pass.value, mustChange: r.force.checked }));
  try {
    await api("POST", "/api/setup", {
      code: $("scode").value,
      admin: { email: $("aemail").value, name: $("aname").value, password: $("apass").value },
      publicUrl: $("wurl").value, schoolName: $("wschool").value, teachers,
      security: { verifyMode: $("wverify").value, verifyClientId: $("wclient").value.trim(), deviceKeys: $("wdevkeys").checked, concerning: $("wconcern").checked },
    });
    $("setup").classList.add("hidden");
    start();
  } catch (e) {
    if (/setup code/i.test(e.message)) { gotoStep(1); err(e.message); }
    else if (/^Admin:/.test(e.message)) { gotoStep(2); err(e.message); }
    else if (/^Security:/.test(e.message)) { gotoStep(4); err(e.message); }
    else if (/address|https/i.test(e.message)) { gotoStep(3); err(e.message); }
    else err(e.message);
  }
};

// ---------- switching between Classes, Users and Settings ----------
let view = "classes", curKey = "", keyShown = false;
function showView(v) {
  view = v;
  const admin = !!me && me.role === "admin";
  $("classessec").classList.toggle("hidden", v !== "classes");
  $("modespanel").classList.toggle("hidden", v !== "modes");
  $("modesbtn").classList.toggle("hidden", v === "modes");
  $("userspanel").classList.toggle("hidden", v !== "users");
  $("adminpanel").classList.toggle("hidden", v !== "settings");
  $("live").classList.toggle("hidden", v !== "classes" || !watching);
  $("usersbtn").classList.toggle("hidden", !admin || v === "users");
  $("settingsbtn").classList.toggle("hidden", !admin || v === "settings");
  // Screens are only captured while the live view is actually on screen.
  if (watching && screensOn) {
    if (v !== "classes") closeZoom(false);
    wsSend({ type: "watch", classId: v === "classes" ? watching.id : null });
  }
  if (v === "modes") { clearModeForm(); loadModes().catch(showErr); }
  if (v === "classes" && watching) loadRuleSets().catch(showErr);
  if (v === "users") loadUsers().catch(showErr);
  if (v === "settings") {
    loadServerSettings().catch(showErr);
    loadExtensionSettings().catch(showErr);
    loadBackups().catch(showErr);
    loadGoogleSettings().catch(showErr);
    loadDirSettings().catch(showErr);
    loadSecurity().catch(showErr);
    loadConcerningSettings().catch(showErr);
    loadActivity(false).catch(showErr);
  }
  window.scrollTo(0, 0);
}
$("usersbtn").onclick = () => showView("users");
$("settingsbtn").onclick = () => showView("settings");
$("usersback").onclick = () => showView("classes");
$("settingsback").onclick = () => showView("classes");

// ---- activity log ----
const ACT_KINDS = {
  class: "lock,unlock,mute,unmute,rules,rules-off,ruleset-save,ruleset-delete,open-url,announce,close-tabs,end-class",
  blocked: "blocked-site",
  admin: "class-create,class-edit,class-delete,join-code,joined,device-remove,device-rename,user-create,user-remove,user-role,user-password,user-google,settings",
};
const ACT_WORDS = {
  lock: "Locked screens", unlock: "Unlocked screens", rules: "Set website rules", "rules-off": "Removed website rules", mute: "Muted audio", unmute: "Unmuted audio", "ruleset-save": "Saved a rule set", "ruleset-delete": "Deleted a rule set",
  "open-url": "Opened a page", announce: "Sent a message", "close-tabs": "Closed tabs", "end-class": "Ended class",
  "blocked-site": "Tried a blocked site", "class-create": "Created a class", "class-edit": "Changed a class",
  "class-delete": "Deleted a class", "join-code": "Put up a join code", joined: "Joined with a code",
  "device-remove": "Removed a Chromebook", "device-rename": "Renamed a Chromebook", "user-create": "Added an account", "user-remove": "Removed an account",
  "user-role": "Changed a role", "user-password": "Set a password", "user-google": "Changed a Google link",
  settings: "Changed settings",
};
let actOldest = null;
async function loadActivity(more) {
  const qs = new URLSearchParams({ limit: 100 });
  const kind = ACT_KINDS[$("actkind").value];
  if (kind) qs.set("action", kind);
  if (more && actOldest) qs.set("before", actOldest);
  const r = await api("GET", "/api/activity?" + qs);
  $("actdays").textContent = r.keepDays;
  const rows = r.entries.map((e) => el("tr", {},
    el("td", { textContent: new Date(e.at).toLocaleString(), style: "white-space:nowrap" }),
    el("td", { textContent: e.actor }),
    el("td", { textContent: ACT_WORDS[e.action] || e.action }),
    el("td", { textContent: e.className || "" }),
    el("td", { textContent: [e.target, e.detail].filter(Boolean).join(" — ") })));
  if (more) $("actlist").append(...rows);
  else {
    $("actlist").replaceChildren(...rows);
    if (!rows.length) $("actlist").append(el("tr", {}, el("td", { colSpan: 5, className: "muted", textContent: "Nothing logged yet." })));
  }
  if (r.entries.length) actOldest = r.entries[r.entries.length - 1].id;
  $("actmore").classList.toggle("hidden", r.entries.length < 100);
}
$("actkind").onchange = () => loadActivity(false).catch(showErr);
$("actreload").onclick = () => loadActivity(false).catch(showErr);
$("actmore").onclick = () => loadActivity(true).catch(showErr);

const renderKey = () => { $("skey").textContent = keyShown ? curKey : "••••••••"; $("skeyshow").textContent = keyShown ? "Hide" : "Show"; };
async function loadServerSettings() {
  const s = await api("GET", "/api/settings/server");
  $("sschool").value = s.schoolName; $("surl").value = s.publicUrl; curKey = s.studentKey; renderKey();
  $("sschool").disabled = s.lockedByEnvironment.schoolName;
  $("surl").disabled = s.lockedByEnvironment.publicUrl;
  $("skeyrotate").disabled = s.lockedByEnvironment.studentKey;
  $("skeyrotate").title = s.lockedByEnvironment.studentKey ? "The key is set in the server's .env / Docker settings; change it there." : "";
}
// ---- Chromebook extension install help ----
async function loadExtensionSettings(forBanner) {
  const x = await api("GET", "/api/settings/extension");
  if (forBanner) { $("extbanner").classList.toggle("hidden", x.studentsSeen > 0); return; }
  $("extdetails").classList.add("hidden");
  if (!x.configured) {
    $("extstate").textContent = "This server doesn't know where the extension is published yet. Set EXTENSION_ID and EXTENSION_UPDATE_URL in the server's .env, or see deploy/EXTENSION.md to host your own copy.";
  } else if (!x.policy) {
    $("extstate").textContent = "Enter your server's https address above and save it; then the exact policy to paste appears here.";
  } else {
    $("extstate").textContent = "Follow these steps in Google Admin.";
    $("extid").textContent = x.id; $("exturl").textContent = x.updateUrl;
    $("extpolicy").value = JSON.stringify(x.policy, null, 2);
    $("extdetails").classList.remove("hidden");
  }
  $("extconnected").textContent = x.connected.length
    ? "Connected Chromebooks right now: " + x.connected.map((c) => `${c.count} on version ${c.version}`).join(", ") + "."
    : "No Chromebooks are connected right now.";
}
document.querySelectorAll(".copy").forEach((b) => b.onclick = async () => {
  const src = $(b.dataset.from);
  await navigator.clipboard.writeText(src.value ?? src.textContent);
  b.textContent = "Copied"; setTimeout(() => (b.textContent = "Copy"), 1500);
});
$("extbannerbtn").onclick = () => { showView("settings"); $("extsection").scrollIntoView(); };

// ---- Backups ----
function renderBackups(b) {
  $("bknow").disabled = !b.enabled;
  $("bkstate").textContent = b.enabled
    ? `The server saves a copy of its database once a day in ${b.folder} and keeps two weeks of copies. Download one now and then to keep it somewhere else too.`
    : "Automatic backups are turned off on this server (BACKUPS=off).";
  const list = $("bklist"); list.replaceChildren();
  for (const f of b.backups.slice(0, 15)) {
    const li = document.createElement("li");
    const a = document.createElement("a");
    a.href = "/api/settings/backups/" + encodeURIComponent(f.name); a.textContent = f.name;
    li.append(a, ` (${Math.max(1, Math.round(f.size / 1024))} KB, ${new Date(f.at).toLocaleString()})`);
    list.append(li);
  }
  if (b.enabled && !b.backups.length) list.innerHTML = "<li>No backups yet. The first one is made about a minute after the server starts.</li>";
}
async function loadBackups() { renderBackups(await api("GET", "/api/settings/backups")); }
$("bknow").onclick = async () => {
  $("bknow").disabled = true; $("bkmsg").textContent = "Backing up…";
  try { renderBackups(await api("POST", "/api/settings/backups", {})); $("bkmsg").textContent = "Done."; showErr(); }
  catch (e) { $("bkmsg").textContent = ""; showErr(e); $("bknow").disabled = false; }
};

$("skeyshow").onclick = () => { keyShown = !keyShown; renderKey(); };
$("skeyrotate").onclick = async () => {
  if (!confirm("Make a new student key?\n\nEvery Chromebook will stop connecting until you put the new key into the extension's policy in Google Admin. Only do this if the key may have leaked, or when you are ready to update the policy.")) return;
  try {
    const s = await api("POST", "/api/settings/student-key/rotate", {});
    curKey = s.studentKey; keyShown = true; renderKey(); $("smsg").textContent = "New key created. Update the Google Admin policy with it."; showErr();
  } catch (e) { showErr(e); }
};
$("serverform").onsubmit = async (e) => {
  e.preventDefault();
  try { await api("PUT", "/api/settings/server", { publicUrl: $("surl").value, schoolName: $("sschool").value }); $("smsg").textContent = "Saved."; showErr(); }
  catch (err) { $("smsg").textContent = ""; showErr(err); }
};

// ---------- boot ----------
async function start() {
  try { if ((await api("GET", "/api/setup/status")).needsSetup) return showSetup(); } catch {}
  try { me = await api("GET", "/api/me"); } catch { return showLogin(); }
  $("login").classList.add("hidden");
  if (me.mustChange) return showPasswordBox(true); // nothing else works until they choose a password
  $("pwbox").classList.add("hidden");
  $("app").classList.remove("hidden");
  $("who").textContent = `${me.name || me.email} (${me.role})`;
  showView("classes"); // also shows the Users and Settings buttons to admins
  if (me.role === "admin") {
    loadExtensionSettings(true).catch(() => {}); // "install the extension" reminder until a student connects
    document.querySelectorAll(".admin-only").forEach((n) => n.classList.remove("hidden"));
  }
  await loadClasses();
  connectWs();
}
start();
  

// ---- Chromebook health (Settings, admins) ----
const gb = (n) => (n >= 1e9 ? Math.round(n / 1e8) / 10 + " GB" : Math.round(n / 1e6) + " MB");
$("hlthbtn").onclick = async () => {
  const box = $("hlthbox");
  box.textContent = "Loading…";
  try {
    const rows = await api("GET", "/api/settings/chromebooks");
    if (!rows.length) return void (box.textContent = "No Chromebooks are connected right now.");
    const mins = (s) => (s >= 3600 ? Math.round(s / 360) / 10 + " h" : Math.max(1, Math.round(s / 60)) + " min");
    const t = el("table", { className: "hlth" },
      el("tr", {}, ...["Student", "Extension", "Sign-in", "Connected", "Status", "Battery", "Hardware", "Recent errors"].map((h) => el("th", {}, h))));
    for (const r of rows) {
      const h = r.health;
      const bits = !h ? ["(no report yet)"] : [r.idle === "active" ? "active" : r.idle, h.locked && "locked", h.rules && "rules: " + h.rules, h.oneTab && "one tab", h.muted && "muted"].filter(Boolean);
      const errs = h && h.errors.length ? h.errors.map((e) => `${clock(e.at)} ${e.what}`).join(" • ") : "";
      const b = h && h.battery ? `${Math.round(h.battery.level * 100)}%${h.battery.charging ? " ⚡" : ""}` : "";
      const hardware = h ? [h.model, h.cpu && `${h.cpu.cores} cores`, h.mem && `${gb(h.mem.free)} / ${gb(h.mem.total)} memory free`, h.storage && `${gb(h.storage.free)} / ${gb(h.storage.total)} storage free`].filter(Boolean).join(", ") : "";
      t.append(el("tr", {}, el("td", {}, r.email), el("td", {}, r.version), el("td", {}, r.verified ? "verified" : "—"), el("td", {}, mins((Date.now() - r.connectedAt) / 1000)),
        el("td", {}, bits.join(", ")), el("td", { className: h && h.battery && !h.battery.charging && h.battery.level <= 0.2 ? "bad" : "" }, b), el("td", {}, hardware),
        el("td", { className: errs ? "bad" : "" }, errs || "none")));
    }
    box.replaceChildren(t);
  } catch (e) { box.textContent = e.message; }
};

// ---- Chromebook security (Settings) ----
async function loadSecurity() {
  const s = await api("GET", "/api/settings/security");
  $("secredirect").textContent = s.extensionId ? `https://${s.extensionId}.chromiumapp.org/` : "(set the server address first, then reload this page)";
  $("secmode").value = s.verifyMode; $("secclient").value = s.verifyClientId;
  $("devkeys").checked = s.deviceKeys; $("devenroll").checked = s.enrollmentOpen;
  await loadDeviceKeys();
}
$("secform").onsubmit = async (e) => {
  e.preventDefault();
  $("secmsg").className = "muted"; $("secmsg").textContent = "";
  try { await api("PUT", "/api/settings/security", { verifyMode: $("secmode").value, verifyClientId: $("secclient").value });
    $("secmsg").textContent = "Saved."; }
  catch (err) { $("secmsg").className = "err"; $("secmsg").textContent = err.message; }
};
$("devsave").onclick = async () => {
  $("devmsg").className = "muted"; $("devmsg").textContent = "";
  try { await api("PUT", "/api/settings/security", { deviceKeys: $("devkeys").checked, enrollmentOpen: $("devenroll").checked }); $("devmsg").textContent = "Saved."; await loadDeviceKeys(); }
  catch (err) { $("devmsg").className = "err"; $("devmsg").textContent = err.message; }
};
async function loadDeviceKeys() {
  const rows = await api("GET", "/api/settings/device-keys");
  const when = (t) => new Date(t).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  $("devlist").replaceChildren(...rows.map((r) => el("tr", {},
    el("td", {}, r.email + (r.revoked ? "  (blocked)" : "")), el("td", {}, (r.hw || r.deviceId).slice(0, 16)), el("td", {}, when(r.createdAt)), el("td", {}, when(r.lastSeen)),
    el("td", {},
      ...(r.revoked ? [] : [el("button", { type: "button", onclick: async () => { try { await api("POST", `/api/settings/device-keys/${r.id}/revoke`); await loadDeviceKeys(); } catch (e) { showErr(e); } } }, "Block")]),
      el("button", { type: "button", title: "Forget this registration; that Chromebook registers again next time (if registration is open)",
        onclick: async () => { try { await api("DELETE", `/api/settings/device-keys/${r.id}`); await loadDeviceKeys(); } catch (e) { showErr(e); } } }, "Remove")))));
}

// ---- Concerning content (Settings) ----
const termsToText = (t) => Object.entries(t).map(([cat, words]) => `[${cat}]\n${words.join("\n")}`).join("\n\n");
function textToTerms(text) {
  const out = {}; let cat = null;
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*\[(.+)\]\s*$/);
    if (m) { cat = m[1].trim(); out[cat] = out[cat] || []; }
    else if (cat && line.trim()) out[cat].push(line.trim());
  }
  return out;
}
async function loadConcerningSettings() {
  const c = await api("GET", "/api/settings/concerning");
  $("conon").checked = c.enabled; $("contitles").checked = c.includeTitles; $("condays").value = c.retentionDays;
  $("conterms").value = termsToText(c.terms);
}
$("consave").onclick = async () => {
  $("conmsg").className = "muted"; $("conmsg").textContent = "";
  try {
    await api("PUT", "/api/settings/concerning", { enabled: $("conon").checked, includeTitles: $("contitles").checked,
      retentionDays: Number($("condays").value) || 90, terms: textToTerms($("conterms").value) });
    $("conmsg").textContent = "Saved. Chromebooks pick up the new lists within moments.";
  } catch (err) { $("conmsg").className = "err"; $("conmsg").textContent = err.message; }
};
$("conlog").onclick = async () => {
  try {
    const rows = await api("GET", "/api/concerning?limit=200");
    $("conlist").replaceChildren(...(rows.length ? rows.map((r) => el("tr", {},
      el("td", {}, new Date(r.at).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })),
      el("td", {}, r.email), el("td", {}, r.className || ""), el("td", {}, r.category), el("td", {}, `${r.term} (${r.source})`),
      el("td", { title: r.url }, (r.title || r.url).slice(0, 70)))) : [el("tr", {}, el("td", { colSpan: 6 }, "Nothing has been flagged."))]));
  } catch (e) { showErr(e); }
};

// ---- page history, red flags and low battery in the class view ----
let flagged = new Map(); // email -> time of the last concerning-content mark (shown 30 minutes)
let lowBattery = new Set();
$("historybtn").onclick = () => {
  showErr();
  wsSend({ type: "history", classId: watching.id, ...(selected.size ? { students: [...selected] } : {}) });
};
$("historyclose").onclick = () => $("historybox").classList.add("hidden");
function showHistory(m) {
  if (!watching || watching.id !== m.classId) return;
  const box = $("historylist");
  const emails = Object.keys(m.students).sort();
  if (m.startedAt === null) box.textContent = "No pages recorded: the class isn't in session.";
  else if (!emails.length) box.textContent = "Nothing recorded yet.";
  else box.replaceChildren(...emails.map((e) => el("div", { className: "hist" }, el("h4", {}, shortName(e) + ` — ${m.students[e].length} page(s)`),
    el("ul", {}, ...m.students[e].slice(0, 100).map((x) => el("li", {}, el("span", {}, clock(x.at) + " "), x.title || x.url,
      el("span", {}, "  " + x.url.replace(/^https?:\/\//, "").slice(0, 70))))))));
  $("historybox").classList.remove("hidden");
}

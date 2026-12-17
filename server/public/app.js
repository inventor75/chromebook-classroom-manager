// Dashboard logic. Kept in its own file (not inline in index.html) so the content security policy can forbid
// inline scripts: any script injected into the page is then refused by the browser.
// The screens follow docs/UI-REDESIGN.md (1 sign-in, 2 class list, 3 live class, 4 zoomed student, 5 modes,
// 6 users, 7 settings).
//
// HOW IT CONNECTS TO THE REST
//   - The page itself is index.html (all screens are in it, shown and hidden with the "hidden" class); styles are in
//     app.css; theme.js picks light/dark before anything draws; filters.js (loaded AFTER this file and sharing its
//     globals: $, el, api, showErr, plural, byText, wsSend...) runs the Filters page.
//   - Everything comes from the server in two ways:
//       1. api(method, url, body): JSON calls to the HTTP routes (server/src/routes.ts, filter-routes.ts and friends).
//          The session cookie set at sign-in (server/src/auth.ts) is sent automatically.
//       2. One WebSocket to /ws/teacher (connectWs below): live presence, screen pictures, locks, class mode state,
//          chat, alerts and unblock requests arrive here; classroom commands go out through cmd() / wsSend().
//          The server side of both directions is the "teacher sockets" part of server/src/index.ts.
//   - The server, in turn, passes classroom commands on to the Chromebooks (extension/background.js).
//
// MAP OF THIS FILE (search for the "----------" markers)
//   helpers (api, el, showErr...)   look (light/dark)   screen 1 sign-in   change password   live presence (connectWs)
//   unblock requests   "Check a site"   screen 3 live class (controls, timer, modes, alerts, tiles, screen pictures)
//   chat with one student   screen 4 zoomed student   screen 2 class list   join codes   student picker
//   screen 5 modes   screen 6 users   screen 7 settings (one "----" block per settings section)
//   first-run setup wizard   switching views (showView)   history, flags and low battery   boot (start)
//
// DEBUGGING
//   - Open the browser's DevTools. The Network tab shows every api() call and its JSON answer; the WebSocket
//     /ws/teacher entry has a Messages tab with every live message in both directions.
//   - Useful globals in the console: me (who is signed in), classes, watching (the class open in the live view),
//     online (emails connected now), frames, selected, view.
//   - An error message at the top of the page comes from showErr(): the text is the server's "error" field.
//   - The page is cached with ?v= numbers in index.html (app.js?v=..., filters.js?v=...). After changing this file,
//     raise its number there, or browsers may keep running the old copy.
//   - The content security policy (helmet settings in server/src/index.ts) forbids inline scripts and onclick=""
//     attributes, so every handler is attached here in JavaScript.
const $ = (id) => document.getElementById(id);
let me = null, classes = [], online = new Set(), ws = null;
let hwOnline = new Map(); // Chromebook (Google Admin device ID) -> email of whoever is signed in on it now

// Every HTTP call to the server goes through here. Sends JSON, returns the parsed JSON answer, and on a non-2xx status
// throws an Error whose message is the server's {error: "..."} text (pass it to showErr to show it) and whose .status
// is the HTTP code (401 = signed out, 403 = not allowed, 404, 409 = conflict...).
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
let msgTimer = null;
// Shows an error in the red line at the top of the page for 6 seconds; showErr() with nothing clears it.
const showErr = (e) => {
  $("msg").textContent = e ? e.message : "";
  clearTimeout(msgTimer);
  if (e) msgTimer = setTimeout(() => ($("msg").textContent = ""), 6000);
};
// Tiny element builder used everywhere instead of innerHTML (so text from the server can never become HTML):
// el("div", { className: "x" }, "text", otherNode). null/undefined/false children are skipped, which allows
// el("p", {}, cond ? node : null).
const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...kids.filter((k) => k !== null && k !== undefined && k !== false));
  return n;
};
const shortName = (email) => email.split("@")[0];
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const clock = (t) => new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const byText = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
const initials = (email) => {
  const parts = shortName(email).split(/[._-]+/).filter(Boolean);
  return ((parts[0] || "?")[0] + (parts.length > 1 ? parts[parts.length - 1][0] : "")).toUpperCase();
};

// ---------- look: light / dark / match the computer (per browser; theme.js applies it before the page draws) ----------
function applyLook() {
  const pick = localStorage.getItem("look") || localStorage.getItem("schoolLook") || "light";
  const dark = pick === "dark" || (pick === "auto" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  for (const b of document.querySelectorAll("#look button")) b.classList.toggle("on", b.dataset.look === pick);
}
for (const b of document.querySelectorAll("#look button")) b.onclick = () => { localStorage.setItem("look", b.dataset.look); applyLook(); };
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", applyLook);
applyLook();

// ---------- the school's logo (Settings > School, server/src/branding.ts) ----------
// Every .logo box (header, sign-in card, settings preview) shows the school's logo when there is one, otherwise
// the plain red box. The browser tab icon follows.
function applyLogo(v) {
  for (const s of document.querySelectorAll(".logo")) {
    s.style.backgroundImage = v ? `url(/school-logo?v=${v})` : "";
    s.classList.toggle("haslogo", !!v);
  }
  $("favicon").href = v ? `/school-logo?v=${v}` : "/favicon.svg";
  $("favicon").type = v ? "" : "image/svg+xml";
  if ($("logoremove")) $("logoremove").classList.toggle("hidden", !v);
}

// ---------- screen 1: sign-in ----------
async function showLogin() {
  $("app").classList.add("hidden");
  $("login").classList.remove("hidden");
  const cfg = await api("GET", "/api/config");
  if (cfg.defaultLook) { localStorage.setItem("schoolLook", cfg.defaultLook); applyLook(); }
  $("lschool").textContent = cfg.schoolName || "";
  applyLogo(cfg.logoVersion);
  $("lnotice").textContent = cfg.signinNotice || "";
  $("lnotice").classList.toggle("hidden", !cfg.signinNotice);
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
      google.accounts.id.renderButton($("gbtn"), { theme: "outline", size: "large", width: 300, text: "signin_with" });
    };
    init();
  }
}
$("localform").onsubmit = async (e) => {
  e.preventDefault();
  try { await api("POST", "/api/auth/login", { username: $("luser").value, password: $("lpass").value }); $("lpass").value = ""; $("loginerr").textContent = ""; start(); }
  catch (err) { $("loginerr").textContent = err.message; }
};
$("devform").onsubmit = async (e) => {
  e.preventDefault();
  try { await api("POST", "/api/auth/dev", { email: $("devemail").value }); start(); }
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
$("chpw").onclick = () => { $("usermenu").classList.add("hidden"); showPasswordBox(false); };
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
$("logout").onclick = async () => { await api("POST", "/api/logout", {}); if (ws) ws.close(); location.reload(); };
$("whobtn").onclick = (e) => { e.stopPropagation(); $("usermenu").classList.toggle("hidden"); };
document.addEventListener("click", (e) => { if (!e.target.closest(".menuwrap")) $("usermenu").classList.add("hidden"); });

// ---------- live presence ----------
// The teacher's live connection. Opened once after sign-in (start) and reopened 3 seconds after any drop. Each
// message type is handed to its own function below; the server sends them from server/src/index.ts. Close codes:
// 4401 = no longer signed in, 4403 = role changed (the page reloads in both cases, see ws.onclose).
function connectWs() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  ws = new WebSocket(`${proto}://${location.host}/ws/teacher`);
  ws.onopen = () => { if (watching && screensOn && view === "classes") ws.send(JSON.stringify({ type: "watch", classId: watching.id })); };
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.type === "presence") {
      const now = Date.now();
      const next = new Set(m.students.map((s) => s.email));
      for (const em of next) { if (!online.has(em)) onlineSince.set(em, now); lastSeen.set(em, now); }
      for (const em of online) if (!next.has(em)) lastSeen.set(em, now); // just dropped: the grace period starts now
      online = next;
      idleBy = new Map(m.students.filter((s) => s.idle && s.idle !== "active").map((s) => [s.email, s.idle]));
      lowBattery = new Set(m.students.filter((s) => s.low).map((s) => s.email));
      hwOnline = new Map(m.students.filter((s) => s.hw).map((s) => [s.hw, s.email]));
      for (const [hw, em] of hwOnline) hwRecent.set(hw, { email: em, at: now });
      onAnyHw = new Set(hwOnline.values());
      schedulePresenceRedraw();
    }
    else if (m.type === "joined") onJoined(m);
    else if (m.type === "frame") onFrame(m);
    else if (m.type === "lastFrames") onLastFrames(m);
    else if (m.type === "locks") { lockedIds = new Set(m.classIds); lockedStudents = m.students || {}; unlockAsks = m.asks || {}; updateLockUi(); }
    else if (m.type === "rulesState") { rulesById = m.rules; studentModes = m.students || {}; updateRulesUi(); }
    else if (m.type === "sent") showSent(m);
    else if (m.type === "historyData") showHistory(m);
    else if (m.type === "flag") { flagged.set(m.email, m.at); addFlag(m); updateTiles(); }
    else if (m.type === "timerState") { timerEnds = m.endsAt || 0; timerLabel = m.label || ""; timerThen = m.then || null; studentTimers = m.students || {}; showTimer(); }
    else if (m.type === "chat") onChat(m);
    else if (m.type === "screenshot") onScreenshot(m);
    else if (m.type === "chatHistory") { chats.set(m.email, m.msgs); if (m.email === zoomEmail) renderChat(); }
    else if (m.type === "chatOff") { chatOffClasses = new Set(m.classes); chatOffStudents = new Set(m.students); updateChatButtons(); }
    else if (m.type === "chatAwaiting") { chatUnread = new Set(m.emails); updateTiles(); }
    else if (m.type === "blocked") addAlert(m, true);
    else if (m.type === "pasteTry") flashPasteTry(m.email);
    else if (m.type === "unblockRequests") setRequests(m.requests);
    else if (m.type === "unblockAnswered") onAnswered(m);
    else if (m.type === "unblockForwarded") { forwardAsks.delete(m.id); renderRequests(); }
    else if (m.type === "claims") onClaims(m);
    else if (m.type === "watchOnly") { watchOnly = m.on; canWatchOnly = m.can; updateWatchOnlyUi(); }
    else if (m.type === "lockedIn") onLockedIn(m);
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

// ---------- unblock requests (students asking for a blocked site during class) ----------
// The server sends the requests waiting on this teacher's classes. Yes opens the site for that student, or the
// whole class, until the class ends. After a yes for a site the SCHOOL filter blocks, we ask whether to pass it on to
// the admins to unblock it for the whole school.
let requests = [], reqFolded = false, reqSeen = new Set();
const forwardAsks = new Map(); // request id -> { host, email } waiting for "ask an admin?"
// {type:"unblockRequests", requests} from the server: the full current list. A request not seen before unfolds the dock.
function setRequests(list) {
  const fresh = list.some((r) => !reqSeen.has(r.id));
  requests = list;
  for (const r of list) reqSeen.add(r.id);
  if (fresh) reqFolded = false;
  renderRequests();
}
// {type:"unblockAnswered"}: the server confirms an answer. canForward = the school filter blocks that site, so offer
// to pass it on to the admins (the "Ask an admin" card in renderRequests).
function onAnswered(m) {
  if (m.canForward) forwardAsks.set(m.id, { host: m.host, email: m.email });
  renderRequests();
}
// Draws the request dock in the corner (#reqdock in index.html): first the "ask an admin?" cards, then each waiting
// request with Yes for this student / Yes whole class / No, sent as {type:"unblockAnswer", id, answer}, or Send to
// admin ({type:"unblockForward", id}).
function renderRequests() {
  const dock = $("reqdock");
  const items = [];
  for (const [id, f] of forwardAsks) {
    const note = el("input", { placeholder: "Note for the admins (optional)", maxLength: 300, value: f.note || "" });
    note.oninput = () => { f.note = note.value; }; // kept if the list redraws while typing
    const yes = el("button", { className: "solid small", textContent: "Ask an admin" });
    const no = el("button", { className: "quiet small", textContent: "No thanks" });
    yes.onclick = () => { wsSend({ type: "unblockForward", id, note: note.value }); forwardAsks.delete(id); renderRequests(); };
    no.onclick = () => { forwardAsks.delete(id); renderRequests(); };
    items.push(el("div", { className: "req ask" }, el("div", {}, "Opened ", el("span", { className: "site" }, f.host), ` for ${shortName(f.email)} until class ends.`),
      el("div", {}, "Ask an admin to unblock it for the whole school too?"), note, el("div", { className: "btns" }, yes, no)));
  }
  // "Send to admin": pass a request on without answering it (only an admin can open a site for the whole school).
  const toAdmin = (r) => {
    const x = el("button", { className: "quiet small", textContent: "Send to admin", title: "An admin can unblock it for the whole school. Nothing opens for the class meanwhile." });
    x.onclick = () => { x.disabled = true; wsSend({ type: "unblockForward", id: r.id, note: "" }); };
    return x;
  };
  for (const r of requests) {
    const act = (answer) => () => wsSend({ type: "unblockAnswer", id: r.id, answer });
    const b = (text, cls, answer) => { const x = el("button", { className: cls, textContent: text }); x.onclick = act(answer); return x; };
    items.push(el("div", { className: "req" },
      el("div", {}, el("span", { className: "who", title: r.email }, shortName(r.email)), " asks for ", el("span", { className: "site", title: r.url }, r.host)),
      el("div", { className: "muted" }, `${r.className ? r.className + " · " : ""}${clock(r.at)}${r.blockedBy === "filter" ? " · blocked by the school filter" : r.modeBlocks ? " · blocked by your class mode" : " · not blocked by your class mode right now"}`),
      r.reason ? el("div", { className: "why" }, `"${r.reason}"`) : null,
      el("div", { className: "btns" }, b(`Yes, for ${shortName(r.email)}`, "solid small", "student"), b("Yes, whole class", "small", "class"), b("No", "quiet small", "no"), toAdmin(r))));
  }
  dock.classList.toggle("hidden", !items.length);
  dock.classList.toggle("folded", reqFolded);
  $("reqcount").textContent = requests.length ? String(requests.length) : "";
  $("reqcount").hidden = !requests.length;
  $("reqfold").textContent = reqFolded ? "Show" : "Hide";
  $("reqbody").replaceChildren(...items);
}
$("reqfold").onclick = () => { reqFolded = !reqFolded; renderRequests(); };

// ---------- "Check a site" (before class: is it blocked, and for whom?) ----------
// On the classes page with a class picker, and in the live view for the class being watched. Uses the school
// filter's own logic on the server (/api/check-site), so the answer matches what Chromebooks do.
// Builds the "Check a site" form into box. fixedClassId = the live view's class; without it, a class picker is shown
// (an admin only sees their own classes there). The answer is drawn by renderCheck.
function checkSiteBox(box, fixedClassId) {
  const input = el("input", { type: "search", placeholder: "Web address, e.g. kidshealth.org", maxLength: 300 });
  const pick = fixedClassId ? null : el("select", {}, el("option", { value: "" }, "Whole school only"),
    ...classes.filter((c) => me.role !== "admin" || c.owner_email === me.email).map((c) => el("option", { value: c.id }, classTitle(c))));
  const go = el("button", { className: "solid small", textContent: "Check" });
  const out = el("div");
  const run = async () => {
    const url = input.value.trim();
    if (!url) return;
    go.disabled = true;
    try {
      const classId = fixedClassId || pick?.value || "";
      out.replaceChildren(renderCheck(await api("GET", `/api/check-site?url=${encodeURIComponent(url)}${classId ? `&classId=${classId}` : ""}`), !!classId));
    } catch (e) { out.replaceChildren(el("p", { className: "err" }, e.message)); }
    go.disabled = false;
  };
  go.onclick = run;
  input.onkeydown = (e) => { if (e.key === "Enter") run(); };
  box.replaceChildren(el("strong", {}, "Check a site"),
    el("div", { className: "muted" }, "Before class, see whether the school filter blocks a site, and for which students or groups."),
    el("div", { className: "row" }, input, pick, go), out);
}
// Turns the /api/check-site answer into text: one verdict line, then where it is blocked (school default, org units,
// groups, students of the class) and what the teacher can do about it. Field meanings: allowed, why, from (which
// layer decided), teacherCanOpen (false = on the Always blocked list).
function renderCheck(r, withClass) {
  const host = (() => { try { return new URL(r.url).hostname.replace(/^www\./, ""); } catch { return r.url; } })();
  if (!r.enabled) return el("p", { className: "verdict ok" }, `The school filter is switched off, so ${host} isn't blocked by it.`);
  const parts = [];
  const blockedOus = r.ous.filter((o) => !o.allowed), openOus = r.ous.filter((o) => o.allowed);
  const blockedKids = r.students.filter((s) => !s.allowed);
  const anyBlock = !r.school.allowed || blockedOus.length || r.groups.some((g) => !g.allowed) || blockedKids.length;
  parts.push(el("p", { className: "verdict " + (anyBlock ? "no" : "ok") },
    !anyBlock ? `${host} is open for everyone${withClass ? " in this class" : ""}.`
      : !r.school.allowed && !openOus.length ? `${host} is blocked for the whole school.` : `${host} is blocked for some students.`));
  if (!r.school.allowed) parts.push(el("div", { className: "muted" }, `School default: ${r.school.why}${r.school.from ? ` (${r.school.from})` : ""}`));
  if (r.ous.length && (blockedOus.length && openOus.length)) {
    parts.push(el("h4", {}, `Blocked in ${blockedOus.length} of ${r.ous.length} org units`),
      el("ul", {}, ...blockedOus.map((o) => el("li", {}, `${o.ou}${o.from ? ` (${o.from})` : ""}`))));
  }
  const gBlock = r.groups.filter((g) => !g.allowed), gOpen = r.groups.filter((g) => g.allowed);
  if (gBlock.length) parts.push(el("h4", {}, "Blocked by groups"), el("ul", {}, ...gBlock.map((g) => el("li", {}, `${g.name} (${plural(g.members, "student")})`))));
  if (gOpen.length) parts.push(el("h4", {}, "Opened by groups"), el("ul", {}, ...gOpen.map((g) => el("li", {}, `${g.name} (${plural(g.members, "student")})`))));
  if (withClass) {
    parts.push(el("h4", {}, blockedKids.length ? `Blocked for ${blockedKids.length} of ${r.students.length} students in this class` : `Open for all ${r.students.length} students in this class`));
    if (blockedKids.length) parts.push(el("ul", {}, ...blockedKids.map((s) => el("li", {}, `${shortName(s.email)}: ${s.from || s.why}${s.teacherCanOpen ? "" : " (can't be opened, even by a teacher)"}`))));
  }
  if (anyBlock) {
    const always = !r.school.teacherCanOpen && !r.school.allowed || blockedKids.some((s) => !s.teacherCanOpen);
    parts.push(el("p", { className: "muted", style: "margin:.4rem 0 0" }, always
      ? "This site is on the school's Always blocked list, so nobody can open it. Ask the filter admin if you really need it."
      : "To use it in class, add it to your mode's allowed sites, or say yes when a student asks for it. Ask a filter admin to unblock it for good."));
  }
  return el("div", {}, ...parts);
}

// ---------- screen 3: live class view ----------
let watching = null; // { id, name, period, students: [emails], devices: [{ id, label, ... }] }
let zoomEmail = null, zoomTabsKey = "";
const frames = new Map();
const lastFrameAt = new Map(), onlineSince = new Map(), lastSeen = new Map(); // email -> time
const shotAt = new Map(); // email -> when the picture on their tile was taken (shown on not-active tiles in "All students")
const INACTIVE_MS = 2 * 60_000; // no screen for this long while watching: moved to "Not active"
const wsSend = (o) => ws && ws.readyState === 1 && ws.send(JSON.stringify(o));

// "Only active" / "All students" (remembered per browser): All also shows not-active students as full tiles with their
// last picture and when it was taken. The server sends those pictures as {type:"lastFrames"} (server/src/lastframes.ts).
let showAll = (() => { try { return localStorage.getItem("showAllStudents") === "1"; } catch { return false; } })();
function applyShowWho() {
  for (const r of document.querySelectorAll('input[name="showwho"]')) r.checked = r.value === (showAll ? "all" : "active");
  for (const b of document.querySelectorAll("#live .barlist")) b.classList.toggle("allshots", showAll && screensOn);
}
for (const r of document.querySelectorAll('input[name="showwho"]')) r.onchange = () => {
  showAll = r.value === "all";
  try { localStorage.setItem("showAllStudents", showAll ? "1" : "0"); } catch { /* private window: just this visit */ }
  applyShowWho();
  updateTiles();
};
let unlockAsks = {}; // { email: when } students whose lock screen sent "Request to unlock" (the tile glows blue)
let screensOn = true, lockedIds = new Set(), lockedStudents = {}; // lockedStudents: { classId: [emails locked one by one] }
const selected = new Set(); // ticked tiles; empty = act on the whole class
let alerts = [], alertsClearedAt = 0; // students who tried a blocked site, and concerning-content marks

const scopeText = () => {
  if (!selected.size) return "the whole class";
  const gs = pickedGroups();
  if (gs) return gs.length === 1 ? `group “${gs[0].name}” (${plural(selected.size, "student")})` : `${gs.length} groups (${plural(selected.size, "student")})`;
  return plural(selected.size, "selected student");
};
// Every classroom command names the class and, when tiles are ticked, just those students.
// The server checks the teacher may control that class, then answers with {type:"sent"} (showSent) or {type:"error"}.
const cmd = (type, extra = {}) => {
  showErr();
  $("livestatus").textContent = "";
  wsSend({ type, classId: watching.id, ...(selected.size ? { students: [...selected] } : {}), ...extra });
};
const isLocked = (email) => lockedIds.has(watching.id) || (lockedStudents[watching.id] || []).includes(email);

// Redraws everything that depends on which tiles are ticked: the scope bar, the button labels ("Lock 3 selected"),
// the tick boxes and the lock buttons.
function updateScopeUi() {
  if (!watching) return;
  const gs = selected.size ? pickedGroups() : null;
  const who = !selected.size ? "class" : gs ? (gs.length === 1 ? "group" : "groups") : `${selected.size} selected`;
  $("scopelabel").textContent = scopeText();
  $("scopebar").classList.toggle("some", selected.size > 0);
  $("selnone").classList.toggle("hidden", !selected.size);
  $("lockbtn").textContent = `Lock ${who}`;
  $("annbtn").textContent = `Send to ${who}`;
  $("pushbtn").textContent = `Open for ${who}`;
  for (const t of document.querySelectorAll("#live .tile")) {
    const on = selected.has(t.dataset.email);
    t.classList.toggle("selected", on);
    t.querySelector(".pick").checked = on;
  }
  $("scopehint").classList.toggle("hidden", !!(watching.groups || []).length);
  renderGroupChips();
  updateGroupHeads();
  // Redraw the Groups box (its buttons depend on the selection), unless the teacher is typing a group name in it.
  const gb = $("groupbox");
  if (!gb.classList.contains("hidden") && !(gb.contains(document.activeElement) && document.activeElement.tagName === "INPUT")) renderGroupBox();
  updateLockUi();
}

// Lock state from the server's {type:"locks"} (whole classes, and students locked one by one): status text, the
// Lock/Unlock buttons, the "Locked" badge on tiles and the zoomed view's button.
function updateLockUi() {
  if (!watching) return;
  const classLocked = lockedIds.has(watching.id);
  const single = lockedStudents[watching.id] || [];
  $("lockstatus").textContent = classLocked ? "Whole class locked" : single.length ? `${plural(single.length, "student")} locked` : "";
  $("lockbtn").disabled = classLocked;
  $("unlockbtn").disabled = !classLocked && !single.length;
  // While the whole class is locked, Unlock frees everyone (unlocking a few wouldn't free them).
  $("unlockbtn").textContent = classLocked || !selected.size ? "Unlock class" : `Unlock ${pickedGroups() ? "group" : selected.size + " selected"}`;
  for (const t of document.querySelectorAll("#live .tile")) {
    t.querySelector(".b-lock").hidden = !t.dataset.email || !isLocked(t.dataset.email);
    // "Request to unlock" from the student's lock screen: a blue glow and a badge whose × clears it.
    const asking = !!t.dataset.email && !!unlockAsks[t.dataset.email] && isLocked(t.dataset.email);
    t.classList.toggle("asking", asking);
    t.querySelector(".b-ask").hidden = !asking;
    if (asking) t.querySelector(".b-ask").title = `Asked to be unlocked at ${clock(unlockAsks[t.dataset.email])}. Click to clear without unlocking.`;
  }
  const asks = Object.keys(unlockAsks).filter((e) => isLocked(e) && (tiles || []).some((t) => t.dataset.email === e)).length;
  if (asks) $("lockstatus").textContent += ` · ${plural(asks, "student")} asking to be unlocked`;
  if (zoomEmail) {
    $("zlock").textContent = isLocked(zoomEmail) ? "Unlock" : "Lock";
    $("zlock").disabled = classLocked;
  }
}
// A student tried to copy or paste while their mode blocks it: their tile flashes once, briefly. Nothing else.
function flashPasteTry(email) {
  for (const t of document.querySelectorAll("#live .tile")) {
    if (t.dataset.email !== email) continue;
    t.classList.remove("pastetry");
    void t.offsetWidth; // restart the animation if it is already flashing
    t.classList.add("pastetry");
    setTimeout(() => t.classList.remove("pastetry"), 1300);
  }
}
let rulesById = {}, studentModes = {}; // studentModes: { email: { name, mode } } modes on groups / ticked students
let idleBy = new Map(); // email -> "idle" | "locked" for students whose Chromebook is not in use
// Shows which class mode is running for the watched class (from {type:"rulesState"}) and enables "Stop".
function updateRulesUi() {
  if (!watching) return;
  const r = rulesById[watching.id];
  const what = r ? r.name || (r.mode === "allow" ? `only ${plural(r.sites.length, "site")}` : r.mode === "block" ? `${plural(r.sites.length, "site")} blocked` : "no site limits") : "";
  $("rulestatus").textContent = r ? `Active: ${what}` : "";
  $("rulestatus").classList.toggle("hidden", !r);
  // The Mode button says what's running, like the Timer button shows its countdown.
  $("modeopen").textContent = r ? `Mode: ${r.name || what}` : Object.keys(studentModes).length ? "Mode: on some" : "Mode";
  $("modeopen").classList.toggle("on", !!r || Object.keys(studentModes).length > 0);
  const some = Object.keys(studentModes).length > 0;
  $("rsstop").disabled = !r && !some;
  // A mode running on just some students (a group, or ticked tiles) is marked on their tiles and group header.
  for (const t of tiles) {
    const b = t.querySelector(".b-mode"), sm = studentModes[t.dataset.email];
    if (!b) continue;
    b.hidden = !sm;
    b.textContent = sm ? `Mode: ${sm.name || (sm.mode === "allow" ? "only some sites" : sm.mode === "block" ? "some sites blocked" : "limits")}` : "";
  }
  updateGroupHeads();
}
// {type:"sent"}: how many online Chromebooks got the last command, and how many were skipped because their extension
// is too old for it (see server/src/protocol.ts).
function showSent(m) {
  const verb = { openUrl: "Opened on", announce: "Message shown on", closeTabs: "Closed tabs on", focusTab: "Switched tab on", mute: "Muted", unmute: "Unmuted", sound: "Played a sound on", soundStop: "Stopped the sound on", timer: "Timer started on", timerStop: "Timer stopped on" }[m.what] || "Sent to";
  let text = `${verb} ${plural(m.count, "online Chromebook")}.`;
  if (m.old) text += ` ${plural(m.old, "Chromebook")} skipped: the extension there needs to update first.`;
  $("livestatus").textContent = text;
}

// ---- the small boxes under the control groups (lock message, message, open a page) ----
const boxes = ["lockbox", "annbox", "pushbox", "timerbox", "modebox"];
// Opens one of the small pop-out boxes under the controls (closing the others), or closes it if it was open.
function toggleBox(id, focus) {
  const open = $(id).classList.contains("hidden");
  for (const b of boxes) $(b).classList.add("hidden");
  if (open) { $(id).classList.remove("hidden"); $(focus).focus(); }
}
$("lockmsgbtn").onclick = () => toggleBox("lockbox", "lockmsg");
$("annopen").onclick = () => toggleBox("annbox", "annmsg");
$("pushopen").onclick = () => toggleBox("pushbox", "pushurl");
$("timeropen").onclick = () => toggleBox("timerbox", "timermin");
$("modeopen").onclick = () => toggleBox("modebox", "rulesetsel");
// ---- class timer ----
let timerEnds = 0, timerLabel = "", timerThen = null;
let studentTimers = {}; // { email: { endsAt, label, then } } each watched student's own timer (for group headers)
$("timerstart").onclick = () => {
  const minutes = Number($("timermin").value);
  if (!(minutes >= 0.5 && minutes <= 240)) return showErr(new Error("Pick a time between half a minute and 4 hours."));
  const extra = {};
  const pick = $("timerthen").value;
  if (pick === "off") extra.then = { mode: "off" };
  else if (pick === "lock") extra.then = { lock: true, message: $("lockmsg").value.trim() }; // uses the "+ lock message" text, if any
  else if (pick === "mode") {
    const r = ruleSets.find((x) => String(x.id) === $("timermode").value);
    if (!r) return showErr(new Error("Pick which mode to start when the timer ends."));
    extra.then = { name: r.name, mode: r.mode, sites: r.sites, oneTab: !!r.options.oneTab, mute: !!r.options.mute, noCopyPaste: !!r.options.noCopyPaste };
  }
  cmd("timer", { seconds: Math.round(minutes * 60), label: $("timerlabel").value.trim(), ...extra });
};
// The "When it ends" list: nothing, lock the screens, turn the mode off, or start a mode. "Start a mode" shows a
// second list (#timermode) with this teacher's modes, so a long list of modes doesn't crowd the first one.
function fillTimerThen() {
  const sel = $("timermode"), prev = sel.value;
  sel.replaceChildren(...(ruleSets.length ? ruleSets.map((r) => el("option", { value: String(r.id) }, r.name + (r.shared ? " (shared)" : "")))
    : [el("option", { value: "" }, "(no modes yet: make one)")]));
  if ([...sel.options].some((o) => o.value === prev)) sel.value = prev;
  showTimerMode();
}
const showTimerMode = () => $("timermode").classList.toggle("hidden", $("timerthen").value !== "mode");
$("timerthen").onchange = showTimerMode;
$("timerstop").onclick = () => cmd("timer", { stop: true });
$("timermin").addEventListener("keydown", (e) => { if (e.key === "Enter") $("timerstart").click(); });
// Redraws the Timer button as a countdown; called every second and on {type:"timerState"}.
function showTimer() {
  const left = timerEnds - Date.now();
  const on = left > 0;
  $("timeropen").textContent = on ? `Timer ${Math.floor(left / 60000)}:${String(Math.floor((left % 60000) / 1000)).padStart(2, "0")}` : "Timer";
  const then = on && timerThen ? (timerThen.lock ? " · then screens lock" : timerThen.off ? " · then the mode turns off" : ` · then mode “${timerThen.name}” starts`) : "";
  $("timerstat").textContent = on ? `Running${timerLabel ? ": " + timerLabel : ""}${then}` : "";
  updateGroupHeads();
}
setInterval(showTimer, 1000);
for (const b of document.querySelectorAll(".boxclose")) b.onclick = () => b.closest(".popbox").classList.add("hidden");
$("lockmsg").addEventListener("input", () => { $("lockmsgbtn").textContent = $("lockmsg").value.trim() ? "✎ lock message" : "+ lock message"; });

// ---- modes (saved rule sets): picking one for a class ----
let ruleSets = [];
// One line describing a mode, e.g. "Only allows 3 sites · one tab only".
function modeSummary(r) {
  const base = r.mode === "allow" ? `Only allows ${plural(r.sites.length, "site")}` : r.mode === "block" ? `Blocks ${plural(r.sites.length, "site")}` : "No website limits";
  return [base, r.options.oneTab && "one tab only", r.options.mute && "audio muted", r.options.noCopyPaste && "no copy and paste"].filter(Boolean).join(" · ");
}
// Loads the modes this teacher can use (their own and shared ones) into the live view's mode picker, keeping the
// current choice (or keepId) selected.
async function loadRuleSets(keepId) {
  try { ruleSets = await api("GET", "/api/rule-sets"); } catch (e) { ruleSets = []; }
  const sel = $("rulesetsel");
  const prev = keepId || sel.value;
  sel.textContent = "";
  if (!ruleSets.length) sel.append(el("option", { value: "" }, "(no modes yet: make one)"));
  for (const r of ruleSets) sel.append(el("option", { value: String(r.id) }, `${r.name}${r.shared ? " (shared)" : ""} — ${modeSummary(r)}`));
  if (prev) sel.value = String(prev);
  $("rsapply").disabled = !ruleSets.length;
  fillTimerThen();
}
const currentRuleSet = () => ruleSets.find((r) => String(r.id) === $("rulesetsel").value) || null;
$("rsapply").onclick = () => {
  const r = currentRuleSet();
  if (!r) return;
  showErr();
  // With tiles ticked (or a group picked) the mode runs on just them; otherwise on the whole class.
  wsSend({ type: "rules", classId: watching.id, ...(selected.size ? { students: [...selected] } : {}), name: r.name, mode: r.mode, sites: r.sites, oneTab: !!r.options.oneTab, mute: !!r.options.mute, noCopyPaste: !!r.options.noCopyPaste });
  $("livestatus").textContent = `Starting “${r.name}” for ${scopeText()}.`;
  $("modebox").classList.add("hidden");
};
$("rsstop").onclick = () => {
  showErr();
  wsSend({ type: "rules", classId: watching.id, ...(selected.size ? { students: [...selected] } : {}), mode: "off" });
  $("livestatus").textContent = selected.size ? `Mode stopped for ${scopeText()}.` : "Mode stopped for the whole class (and its groups).";
};
$("editmodes").onclick = () => showView("modes");
$("livecheckbtn").onclick = () => {
  const box = $("livecheck");
  if (box.classList.toggle("hidden")) return;
  if (box.dataset.cls !== String(watching.id)) { box.dataset.cls = String(watching.id); checkSiteBox(box, watching.id); }
  box.querySelector("input")?.focus();
};
$("mutebtn").onclick = () => cmd("mute", { muted: true });
$("unmutebtn").onclick = () => cmd("mute", { muted: false });

$("lockbtn").onclick = () => cmd("lock", { locked: true, message: $("lockmsg").value });
$("unlockbtn").onclick = () => {
  if (lockedIds.has(watching.id) || !selected.size) wsSend({ type: "lock", classId: watching.id, locked: false });
  else cmd("lock", { locked: false });
};
$("annbtn").onclick = () => {
  const message = $("annmsg").value.trim();
  if (!message) return showErr(new Error("Type the message first."));
  cmd("announce", { message });
  $("annmsg").value = ""; $("annbox").classList.add("hidden");
};
$("annmsg").addEventListener("keydown", (e) => { if (e.key === "Enter") $("annbtn").click(); });
$("pushbtn").onclick = () => {
  const url = $("pushurl").value.trim();
  if (!url) return showErr(new Error("Type a web address first."));
  cmd("openUrl", { url });
  $("pushurl").value = ""; $("pushbox").classList.add("hidden");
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
  applyShowWho();
  updateTiles();
};

// ---- groups inside the class (server/src/groups.ts) ----
// A teacher splits the class into groups. Active tiles are shown in one colored box per group (then "Not in a
// group"), and a chip in the scope bar or the box's header selects the whole group, so every button (lock, message,
// timer, mode...) acts on just that group. Groups are saved on the server with PUT /api/classes/:id/groups.
const GROUP_COLORS = ["#2f6fdf", "#e0731a", "#1e9e5a", "#b0359f", "#c9a400", "#0f9fb3", "#d63c3c", "#6b4fd8",
  "#7a8a12", "#a15c2f", "#e05f9e", "#4a6378"]; // same list as COLORS in groups.ts
let groupOf = new Map(); // email -> its group in the watched class
let clusterCache = new Map(); // group id ("none" = not in a group) -> its box in #grid
// Members of a group who are in the class right now (on the roster or at one of its Chromebooks).
const groupMembers = (g) => { const all = new Set(members()); return g.students.filter((e) => all.has(e)); };
// The groups the selection is made of, when it is exactly one or more whole groups; otherwise null.
function pickedGroups() {
  if (!watching || !selected.size) return null;
  const out = [];
  let n = 0;
  for (const g of watching.groups || []) {
    const m = groupMembers(g);
    if (!m.length) continue;
    const inSel = m.filter((e) => selected.has(e)).length;
    if (inSel === m.length) { out.push(g); n += m.length; } else if (inSel) return null;
  }
  return out.length && n === selected.size ? out : null;
}
// Picks a whole group (adding it to the selection), or drops it if it was already fully picked.
function toggleGroup(g) {
  const m = groupMembers(g);
  if (!m.length) return showErr(new Error(`Nobody from “${g.name}” is in this class right now.`));
  const all = m.every((e) => selected.has(e));
  for (const e of m) all ? selected.delete(e) : selected.add(e);
  updateScopeUi();
}
function renderGroupChips() {
  const gs = watching.groups || [];
  $("groupchips").replaceChildren(...(gs.length ? [el("span", { textContent: "Pick a group:" })] : []), ...gs.map((g) => {
    const m = groupMembers(g);
    const on = m.length > 0 && m.every((e) => selected.has(e));
    const b = el("button", { type: "button", className: "gchip" + (on ? " on" : ""), textContent: `${g.name} (${m.length})`,
      title: on ? "Click to unselect this group" : "Select everyone in this group" });
    b.style.setProperty("--gc", g.color);
    b.onclick = () => toggleGroup(g);
    return b;
  }));
}
// The box for one group (or "none") in #grid: a header (name, count, mode, timer, Select) and its own tile grid.
function clusterFor(g) {
  const id = g ? String(g.id) : "none";
  let c = clusterCache.get(id);
  if (!c) {
    const sel = el("button", { type: "button", className: "small" });
    c = el("div", { className: "gcluster" + (g ? "" : " nogroup") },
      el("div", { className: "ghead" }, el("span", { className: "gname" }), el("span", { className: "gcount" }),
        el("span", { className: "gstat gmode", hidden: true }), el("span", { className: "gstat gtimer", hidden: true }),
        el("span", { className: "sp" }), sel),
      el("div", { className: "ggrid" }),
      el("div", { className: "gbars barlist" + (showAll && screensOn ? " allshots" : "") }));
    clusterCache.set(id, c);
  }
  c.dataset.gid = id;
  if (g) c.style.setProperty("--gc", g.color);
  c.querySelector(".gname").textContent = g ? g.name : "Not in a group";
  c.querySelector(".ghead button").onclick = g ? () => toggleGroup(g) : () => {
    // Select everyone online who isn't in a group.
    for (const e of members()) if (!groupOf.has(e) && online.has(e)) selected.add(e);
    updateScopeUi();
  };
  return c;
}
// Puts every tile into its group's box, in the teacher's group order, then "Not in a group": active tiles in the
// box's grid, not-active ones as smaller rows under them.
function placeGrouped(active, idle) {
  const grid = $("grid");
  grid.classList.add("grouped");
  const sort = (list) => {
    const by = new Map();
    for (const t of list) { const g = groupOf.get(t.dataset.email); const k = g ? g.id : "none"; if (!by.has(k)) by.set(k, []); by.get(k).push(t); }
    return by;
  };
  const act = sort(active), off = sort(idle);
  const boxes = [];
  const keep = new Map();
  for (const g of watching.groups) {
    const c = clusterFor(g);
    keep.set(String(g.id), c);
    placeInOrder(c.querySelector(".ggrid"), act.get(g.id) || []);
    placeInOrder(c.querySelector(".gbars"), off.get(g.id) || []);
    boxes.push(c);
  }
  if (act.has("none") || off.has("none")) {
    const c = clusterFor(null);
    keep.set("none", c);
    placeInOrder(c.querySelector(".ggrid"), act.get("none") || []);
    placeInOrder(c.querySelector(".gbars"), off.get("none") || []);
    boxes.push(c);
  }
  clusterCache = keep;
  placeInOrder(grid, boxes);
}
const mmss = (ms) => `${Math.floor(ms / 60000)}:${String(Math.floor((ms % 60000) / 1000)).padStart(2, "0")}`;
// Refreshes each group box's header: how many are active, the group's own mode and timer, and Select/Unselect.
function updateGroupHeads() {
  if (!watching || !(watching.groups || []).length) return;
  const now = Date.now();
  for (const c of $("grid").querySelectorAll(".gcluster")) {
    const g = (watching.groups || []).find((x) => String(x.id) === c.dataset.gid);
    const m = g ? groupMembers(g) : members().filter((e) => !groupOf.has(e));
    const act = c.querySelectorAll(".ggrid .tile").length;
    c.querySelector(".gcount").textContent = `${act} active of ${m.length}`;
    const modes = new Set(m.map((e) => studentModes[e]?.name ?? (studentModes[e] ? "a mode" : "")));
    const md = c.querySelector(".gmode");
    const one = modes.size === 1 ? [...modes][0] : "";
    md.hidden = !g || !(one || modes.size > 1);
    md.textContent = one ? `Mode: ${one}` : "Mode on some";
    let end = 0, label = "", then = null;
    for (const e of m) { const x = studentTimers[e]; if (x && x.endsAt > end) ({ endsAt: end, label, then } = { endsAt: x.endsAt, label: x.label, then: x.then || null }); }
    const tm = c.querySelector(".gtimer");
    tm.hidden = !g || end <= now;
    tm.textContent = end > now ? `⏱ ${mmss(end - now)}${label ? " " + label : ""}${then ? (then.lock ? " · then lock" : then.off ? " · then mode off" : ` · then “${then.name}”`) : ""}` : "";
    const picked = m.length > 0 && m.every((e) => selected.has(e));
    c.classList.toggle("picked", !!g && picked);
    c.querySelector(".ghead button").textContent = g ? (picked ? "Unselect group" : "Select group") : "Select these";
  }
}

// The Groups box: make, rename, recolor, fill and delete groups. Every change is saved at once.
async function saveGroups(list) {
  try {
    const c = await api("PUT", `/api/classes/${watching.id}/groups`, { groups: list.map((g) => ({ name: g.name, color: g.color, students: g.students })) });
    const i = classes.findIndex((x) => x.id === c.id);
    if (i >= 0) classes[i] = c;
    if (watching && watching.id === c.id) { watching.groups = c.groups || []; buildGrid(); renderGroupBox(); }
  } catch (e) { showErr(e); }
}
const groupsCopy = () => (watching.groups || []).map((g) => ({ ...g, students: [...g.students] }));
const nextColor = (list) => GROUP_COLORS.find((c) => !list.some((g) => g.color === c)) || GROUP_COLORS[list.length % GROUP_COLORS.length];
function renderGroupBox() {
  const box = $("groupbox");
  const gs = watching.groups || [];
  const sel = [...selected];
  const count = el("input", { type: "number", min: "2", max: "12", value: String(gs.length || 4), "aria-label": "How many groups" });
  const top = el("div", { className: "gtop" },
    el("span", { className: "what" }, "Groups"),
    el("button", { type: "button", className: "solid", disabled: !sel.length, title: sel.length ? "" : "Tick students' tiles first",
      onclick: () => {
        const list = groupsCopy().map((g) => ({ ...g, students: g.students.filter((e) => !selected.has(e)) }));
        if (list.length >= 12) return showErr(new Error("A class can have at most 12 groups."));
        list.push({ name: `Group ${list.length + 1}`, color: nextColor(list), students: sel });
        selected.clear(); updateScopeUi();
        saveGroups(list);
      } }, sel.length ? `+ New group from ${plural(sel.length, "selected student")}` : "+ New group from selected"),
    el("span", { className: "muted" }, "or split everyone at random into"), count,
    el("button", { type: "button", onclick: () => {
      const n = Math.round(Number(count.value));
      if (!(n >= 2 && n <= 12)) return showErr(new Error("Pick between 2 and 12 groups."));
      if (gs.length && !confirm(`Replace the ${plural(gs.length, "group")} you have with ${n} random groups?`)) return;
      const people = members().map((e) => [Math.random(), e]).sort((a, b) => a[0] - b[0]).map((x) => x[1]);
      const list = Array.from({ length: n }, (_, i) => ({ name: `Group ${i + 1}`, color: GROUP_COLORS[i], students: [] }));
      people.forEach((e, i) => list[i % n].students.push(e));
      saveGroups(list);
    } }, "groups"),
    el("span", { className: "sp", style: "flex:1" }),
    gs.length ? el("button", { type: "button", className: "ghost small", onclick: () => { if (confirm("Delete every group in this class? Students stay in the class.")) saveGroups([]); } }, "Delete all") : null,
    el("button", { type: "button", className: "ghost", onclick: () => box.classList.add("hidden") }, "Done"));
  const rows = gs.map((g, i) => {
    const m = groupMembers(g);
    const name = el("input", { value: g.name, maxLength: 40, "aria-label": "Group name" });
    name.onchange = () => { const list = groupsCopy(); list[i].name = name.value.trim() || `Group ${i + 1}`; saveGroups(list); };
    name.onkeydown = (e) => { if (e.key === "Enter") name.blur(); };
    const dot = el("button", { type: "button", className: "gdot", title: "Change color" });
    dot.onclick = () => {
      const list = groupsCopy();
      const at = GROUP_COLORS.indexOf(g.color);
      for (let k = 1; k <= GROUP_COLORS.length; k++) {
        const c = GROUP_COLORS[(at + k) % GROUP_COLORS.length];
        if (!list.some((x, j) => j !== i && x.color === c) || k === GROUP_COLORS.length) { list[i].color = c; break; }
      }
      saveGroups(list);
    };
    const who = m.length ? m.map(shortName).sort(byText).join(", ") : "Nobody yet: tick tiles, then Add selected";
    const row = el("div", { className: "grow" }, dot, name,
      el("span", { className: "gwho", title: m.join("\n") }, `${plural(m.length, "student")}: ${who}`),
      el("button", { type: "button", className: "small", disabled: !sel.length, title: "Move the ticked students into this group",
        onclick: () => {
          const list = groupsCopy().map((x, j) => ({ ...x, students: j === i ? [...new Set([...x.students, ...sel])] : x.students.filter((e) => !selected.has(e)) }));
          selected.clear(); updateScopeUi(); saveGroups(list);
        } }, "Add selected"),
      el("button", { type: "button", className: "small", disabled: !sel.some((e) => g.students.includes(e)), title: "Take the ticked students out of this group",
        onclick: () => {
          const list = groupsCopy(); list[i].students = list[i].students.filter((e) => !selected.has(e));
          selected.clear(); updateScopeUi(); saveGroups(list);
        } }, "Remove selected"),
      el("button", { type: "button", className: "ghost small", title: "Delete this group (its students stay in the class)",
        onclick: () => { const list = groupsCopy(); list.splice(i, 1); saveGroups(list); } }, "Delete"));
    row.style.setProperty("--gc", g.color);
    return row;
  });
  box.replaceChildren(top, ...rows,
    ...gs.length ? [] : [el("p", { className: "muted", style: "margin:0" }, "Tick the students for a group on their tiles, then click “New group from selected”. Each group gets its own colored border, and you can pick a whole group to lock it, message it, give it a timer or start a mode on just that group.")]);
}
$("groupsopen").onclick = () => {
  const box = $("groupbox");
  if (!box.classList.toggle("hidden")) renderGroupBox();
};

// ---- students who tried a blocked site, and concerning-content marks ----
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
// {type:"flag"}: a safety alert (concerning search or title) for a student; listed in red. Only the student and the time
// arrive here (the tile also turns red for 30 minutes, see updateTiles).
function addFlag(m) {
  if (!watching) return;
  alerts.unshift({ email: m.email, host: "", url: "", at: m.at, classId: watching.id, kind: "flag" });
  alerts = alerts.slice(0, 50);
  renderAlerts();
}
// Redraws the alerts list under the controls (blocked tries and safety flags), newest first.
function renderAlerts() {
  $("alerts").classList.toggle("hidden", !alerts.length);
  $("alertlist").replaceChildren(...alerts.map((a) =>
    a.kind === "flag"
      ? el("li", { textContent: `${clock(a.at)} — ${shortName(a.email)}: concerning content`, title: a.email, style: "color:var(--main);font-weight:600" })
      : el("li", { textContent: `${clock(a.at)} — ${shortName(a.email)} tried ${a.host}`, title: `${a.email}\n${a.url}` })));
  if (zoomEmail) renderZoomBlocked();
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

const classTitle = (c) => (c.period ? `${c.name} · Period ${c.period}` : c.name);
// Opens the live view of a class: resets everything from the previous class, tells the server {type:"watch"} (which
// starts screen pictures from its students' Chromebooks), and loads modes, alerts and the stricter-filter marks.
function watchClass(c) {
  restricted = new Set();
  watching = { id: c.id, name: c.name, period: c.period, owner: c.owner_email, students: c.students, devices: c.devices || [], groups: c.groups || [] }; updateChatButtons();
  updateWatchOnlyUi();
  claims = { classId: null, mine: new Set(), free: 0, elsewhere: new Map() };
  frames.clear(); lastFrameAt.clear(); shotAt.clear(); selected.clear(); alerts = []; alertsClearedAt = 0; renderAlerts();
  tileCache = new Map(); clusterCache = new Map(); placed = ""; $("grid").replaceChildren(); $("grid").classList.remove("grouped"); $("bars").replaceChildren();
  screensOn = true; $("screens").textContent = "Hide screens"; $("grid").classList.remove("noshots"); applyShowWho();
  $("livestatus").textContent = ""; $("lockmsg").value = ""; $("annmsg").value = ""; $("lockmsgbtn").textContent = "+ lock message";
  for (const b of boxes) $(b).classList.add("hidden");
  $("groupbox").classList.add("hidden");
  $("historybox").classList.add("hidden");
  $("livecheck").classList.add("hidden");
  wsSend({ type: "watch", classId: c.id });
  loadRuleSets();
  updateRulesUi();
  buildGrid();
  loadRecentAlerts(c.id);
  loadRestricted(c.id);
  $("classessec").classList.add("hidden");
  $("live").classList.remove("hidden");
  window.scrollTo(0, 0);
  remember();
}
// Students under a stricter school web filter (no reasons or group names), marked on their tiles.
let restricted = new Set();
// Asks which students of the class are under a stricter filter, to show the "Stricter filter" badge.
async function loadRestricted(classId) {
  try {
    const list = await api("GET", `/api/classes/${classId}/restricted`);
    if (!watching || watching.id !== classId) return;
    restricted = new Set(list);
    for (const t of tiles) { const b = t.querySelector(".b-strict"); if (b) b.hidden = !restricted.has(t.dataset.email); }
  } catch { /* not important enough to show an error */ }
}
// ---------- Watch only (admins) ----------
// An admin's live view of a class they don't own starts in watch only: screens, tabs and page history can be seen,
// but nothing on the Chromebooks can be changed, and the class's unblock requests and messages stay with its teacher.
// The server enforces it (index.ts, lookingOnly); here we only hide the controls. "Take control" turns it off (kept on
// the account), "Watch only" turns it back on.
let watchOnly = false, canWatchOnly = false;
function updateWatchOnlyUi() {
  const looking = !!watching && watchOnly && watching.owner !== me?.email;
  document.body.classList.toggle("lookonly", looking);
  $("wotag").classList.toggle("hidden", !looking);
  $("wotake").classList.toggle("hidden", !looking);
  $("woback").classList.toggle("hidden", !(watching && canWatchOnly && !watchOnly && watching.owner !== me?.email));
  if (looking) closeZoomControls();
}
// Hides the open pop-up boxes (Mode, Message, Timer...) when watch only comes on.
function closeZoomControls() { for (const b of boxes) $(b).classList.add("hidden"); $("groupbox").classList.add("hidden"); }
$("wotake").onclick = () => {
  if (confirm("Take control of this class? You'll be able to lock screens, start modes and message students in teachers' classes, and you'll get a class's unblock requests when its teacher isn't signed in. Watch only stays off until you turn it back on.")) wsSend({ type: "watchOnly", on: false });
};
$("woback").onclick = () => wsSend({ type: "watchOnly", on: true });

// Leaves the live view: tells the server to stop screen pictures ({type:"watch", classId: null}).
function stopWatching() {
  watching = null; closeZoom(false); selected.clear(); updateWatchOnlyUi();
  wsSend({ type: "watch", classId: null });
  $("live").classList.add("hidden");
  if (view === "classes") $("classessec").classList.remove("hidden");
  remember();
}
$("stopwatch").onclick = stopWatching;

// Everyone in the watched class right now: its students, plus whoever is signed in on its Chromebooks.
function members() {
  const out = new Set(watching.students);
  for (const dv of ownDevices()) { const e = seatEmail(dv.id); if (e) out.add(e); }
  return [...out];
}
// With a big class (or a whole school) on one page, someone's Chromebook is always dropping its connection for a few
// seconds (Wi-Fi blips, the extension's worker waking up, lids closing). A student who drops stays where they are,
// with their last picture, for this long before they move to "Not active", so tiles don't blink in and out.
const GRACE_MS = 45_000;
const inGrace = (email) => !!email && !online.has(email) && Date.now() - (lastSeen.get(email) || 0) < GRACE_MS;
const hwRecent = new Map(); // Chromebook -> { email, at }: who was last signed in on it and when
let onAnyHw = new Set(); // emails signed in on some Chromebook right now
// Who sits at a Chromebook: whoever is on it now, or whoever just dropped off it (still in their grace period and not
// back on another Chromebook).
function seatEmail(hw) {
  const now = hwOnline.get(hw);
  if (now) return now;
  const r = hwRecent.get(hw);
  if (r && inGrace(r.email) && !onAnyHw.has(r.email)) return r.email;
  return "";
}
// Presence can arrive many times a second with a big class (every sign-in, sign-out, idle and battery change, school
// wide). Redraw at most every half second.
let presenceTimer = 0;
function schedulePresenceRedraw() {
  if (presenceTimer) return;
  presenceTimer = setTimeout(() => {
    presenceTimer = 0;
    renderClasses();
    refreshGrid();
  }, 500);
}
// On a class with Chromebooks, who sits at which one changes the tiles; otherwise just their state.
function refreshGrid() {
  if (watching && watching.devices.length && deviceKey() !== gridKey) buildGrid(); else updateTiles();
}

let gridKey = "";
// A string that changes whenever someone signs in or out on one of the class's Chromebooks (after the grace period);
// buildGrid() runs again only when it changes (see refreshGrid).
const deviceKey = () => ownDevices().map((dv) => dv.id + "=" + seatEmail(dv.id)).join("|");

// Builds one student tile: tick box, badges (stricter filter / locked / tab count), the screen picture and a caption.
// email "" = an empty Chromebook seat with nobody signed in.
function makeTile(email, title, sub) {
  const img = el("img", { alt: "" }); img.hidden = true;
  const shot = el("div", { className: "shot" }, el("span", { textContent: "waiting…" }), img, el("em", { className: "stale", hidden: true }));
  const pick = el("input", { type: "checkbox", className: "pick", title: "Select this student" });
  pick.onclick = (e) => {
    e.stopPropagation();
    pick.checked ? selected.add(email) : selected.delete(email);
    updateScopeUi();
  };
  const badges = el("div", { className: "badges" },
    el("span", { className: "b-strict", textContent: "Stricter filter", hidden: !restricted.has(email),
      title: "This student is under a stricter school web filter. If a lesson needs a site they can't open, add it to your class mode's allowed sites." }),
    el("span", { className: "b-lock", textContent: "Locked", hidden: true }),
    askBadge(email),
    mineBadge(),
    el("span", { className: "b-mode", hidden: true }),
    el("span", { className: "b-tabs", hidden: true }));
  const tile = el("div", { className: "tile" }, pick, badges, shot,
    el("div", { className: "cap" }, el("b", { textContent: title, title: sub }), el("span", { className: "meta" }), el("span", { className: "page", textContent: "" })));
  tile.dataset.email = email;
  tile.dataset.title = title;
  if (!email) { pick.hidden = true; pick.disabled = true; tile.classList.add("empty"); }
  // Click a screen to zoom in; with screens hidden or nobody there, clicking selects instead.
  tile.onclick = () => { if (!email) return; screensOn && online.has(email) ? openZoom(email) : pick.click(); };
  return tile;
}

// "🔒 Locked in" on a shared-cart Chromebook this class locked in. Clicking it lets that one Chromebook go
// ("Not in my class"), so it shows up in the other classes that share it again.
function mineBadge() {
  const b = el("span", { className: "b-mine", textContent: "🔒 Locked in ×", hidden: true,
    title: "This Chromebook is locked into your class. Click if it isn't one of yours: it goes back to the shared cart." });
  b.onclick = (e) => {
    e.stopPropagation();
    const hw = b.closest(".tile")?.dataset.hw;
    if (hw && watching) wsSend({ type: "lockInRelease", classId: watching.id, hw });
  };
  return b;
}

// ---------- Lock in (a Chromebook cart shared by classes that run at the same time) ----------
// The server's {type:"claims"} for the watched class: mine = its locked-in Chromebooks, free = how many of its
// Chromebooks are signed in and not locked in anywhere, elsewhere = its Chromebooks locked into another class.
let claims = { classId: null, mine: new Set(), free: 0, elsewhere: new Map() };
// The class's Chromebooks that can count for it right now (not locked into another class).
const ownDevices = () => (watching ? watching.devices.filter((dv) => !(claims.classId === watching.id && claims.elsewhere.has(dv.id))) : []);
function onClaims(m) {
  claims = { classId: m.classId, mine: new Set(m.mine), free: m.free, elsewhere: new Map(m.elsewhere.map((x) => [x.hw, x])), shared: !!m.shared };
  if (!watching || watching.id !== m.classId) return;
  refreshGrid();
  updateClaimUi();
}
function onLockedIn(m) {
  if (!watching || watching.id !== m.classId) return;
  $("livestatus").textContent = m.count ? `Locked in ${plural(m.count, "Chromebook")}.` : "No Chromebooks to lock in: none of this class's free Chromebooks are signed in.";
}
// The Lock in button, the "N locked in · N in Ms. Smith's class" line and the 🔒 badge on each tile.
function updateClaimUi() {
  const has = !!watching && watching.devices.length > 0;
  const now = has && claims.classId === watching.id ? claims : { mine: new Set(), free: 0, elsewhere: new Map(), shared: false };
  const mine = now.mine.size, free = now.free;
  // Shown only for a class whose Chromebooks are also in another class (a shared cart).
  const shared = has && (now.shared || mine > 0 || now.elsewhere.size > 0);
  $("lockin").classList.toggle("hidden", !shared || free === 0);
  $("lockin").textContent = mine ? `Lock in ${free} more` : "Lock in Chromebooks";
  $("unlockin").classList.toggle("hidden", !mine);
  const parts = [];
  if (mine) parts.push(`🔒 ${plural(mine, "Chromebook")} locked in`);
  const byClass = new Map();
  for (const x of now.elsewhere.values()) {
    const k = `${x.className} (${x.by})`;
    byClass.set(k, (byClass.get(k) || 0) + 1);
  }
  for (const [k, n] of byClass) parts.push(`${plural(n, "Chromebook")} in ${k}`);
  $("claimstatus").textContent = parts.join(" · ");
  $("claimstatus").classList.toggle("hidden", !parts.length);
  for (const t of tiles) {
    const b = t.querySelector(".b-mine");
    if (b) b.hidden = !(t.dataset.hw && now.mine.has(t.dataset.hw));
  }
}
$("lockin").onclick = () => { if (watching) wsSend({ type: "lockIn", classId: watching.id }); };
$("unlockin").onclick = () => {
  if (watching && confirm("Unlock your Chromebooks? They'll show up again in the other classes that share them.")) wsSend({ type: "lockInRelease", classId: watching.id });
};

// The "Wants to unlock" badge on a tile. Clicking it clears the request (the student stays locked); unlocking the student
// or the class clears it too.
function askBadge(email) {
  const b = el("span", { className: "b-ask", textContent: "✋ Wants to unlock ×", hidden: true });
  b.onclick = (e) => { e.stopPropagation(); wsSend({ type: "unlockAskClear", email }); };
  return b;
}

let tiles = []; // every tile of the watched class, active or not
// Tiles kept between rebuilds (key: email + caption), so a rebuild reuses the same element and its picture instead of
// blanking every screen back to "waiting…". Cleared when a different class is opened.
let tileCache = new Map();
// Rebuilds every tile of the watched class from scratch: one per class Chromebook (named by its seat label, showing
// who is on it), then one per student not on one of those Chromebooks. updateTiles() then sorts them into the
// "Active" grid and the "Not active" bar.
function buildGrid() {
  $("livetitle").textContent = classTitle(watching);
  gridKey = deviceKey();
  const all = new Set(members());
  for (const e of selected) if (!all.has(e)) selected.delete(e); // removed from the class, or left its Chromebook
  // The room's Chromebooks (named by seat) showing whoever is on each, then students not on one of them.
  const old = tileCache;
  tileCache = new Map();
  const tile = (email, title, sub) => {
    const k = email + "\n" + title;
    const t = old.get(k) || makeTile(email, title, sub);
    t.querySelector(".cap b").title = sub;
    tileCache.set(k, t);
    return t;
  };
  tiles = [];
  const shown = new Set();
  for (const dv of ownDevices()) {
    const email = seatEmail(dv.id);
    if (email && !shown.has(email)) {
      shown.add(email);
      // The student first; the seat only when someone named it (never the serial number).
      const seat = seatName(dv);
      tiles.push(tile(email, seat ? `${shortName(email)} · ${seat}` : shortName(email), seat ? `${email}\n${seat}` : email));
      tiles.at(-1).dataset.hw = dv.id;
    } else if (!email) {
      tiles.push(tile("", dv.label, dv.lastEmail ? `Last used by ${dv.lastEmail}` : dv.label));
      tiles.at(-1).dataset.hw = dv.id;
    }
  }
  for (const email of watching.students) if (!shown.has(email)) tiles.push(tile(email, shortName(email), email));
  // Students by name, then the room's empty Chromebooks.
  tiles.sort((a, b) => (!a.dataset.email - !b.dataset.email) || byText(a.dataset.title, b.dataset.title));
  // Color each tile by its group (border in the grid, left edge in "Not active").
  groupOf = new Map();
  for (const g of watching.groups || []) for (const e of g.students) groupOf.set(e, g);
  for (const t of tiles) {
    const g = groupOf.get(t.dataset.email);
    t.classList.toggle("ingroup", !!g);
    if (g) t.style.setProperty("--gc", g.color); else t.style.removeProperty("--gc");
  }
  placed = "";
  updateTiles();
  updateRulesUi();
  updateClaimUi();
  // Only brand-new tiles need their last picture; reused ones still show it.
  for (const [, f] of frames) if (all.has(f.email)) { const t = tileFor(f.email); if (t && t.querySelector("img").hidden) paintTile(f); }
  updateScopeUi();
}
// A Chromebook's seat name for the live view: a teacher's name, asset ID or location. "" when it has none.
function seatName(dv) { return dv.name || dv.assetId || dv.location || ""; }
function tileFor(email) { return tiles.find((t) => t.dataset.email === email); }

// Why a student is in "Not active", or "" when they are active.
function inactiveReason(email) {
  if (!email) return "nobody signed in";
  if (!online.has(email)) return inGrace(email) ? "" : "offline";
  const idle = idleBy.get(email);
  if (idle === "locked") return "screen locked";
  if (idle) return "away";
  if (screensOn) {
    const since = Math.max(lastFrameAt.get(email) || 0, onlineSince.get(email) || 0);
    if (Date.now() - since > INACTIVE_MS) return "no screen for 2 min";
  }
  return "";
}
let placed = "";
// Puts each tile in "Active" (#grid) or "Not active" (#bars) using inactiveReason(), and sets its marks: offline,
// flagged (red, 30 minutes), low battery, unread message (green). Runs on presence changes and every 15 seconds.
function updateTiles() {
  if (!watching) return;
  const active = [], idle = [];
  for (const t of tiles) {
    const email = t.dataset.email, isOn = online.has(email) || inGrace(email);
    const why = inactiveReason(email);
    (why ? idle : active).push(t);
    t.classList.toggle("offline", !isOn);
    t.classList.toggle("flagged", isOn && Date.now() - (flagged.get(email) || 0) < 30 * 60_000);
    t.classList.toggle("low", isOn && lowBattery.has(email));
    t.classList.toggle("msg", !chatAlertsMuted && chatUnread.has(email));
    const seen = lastSeen.get(email);
    t.querySelector(".meta").textContent = why ? why + (email && !isOn && seen ? ` · last seen ${clock(seen)}` : "") : "";
    t.classList.toggle("reconnecting", inGrace(email));
    if (!isOn) t.querySelector(".shot span").textContent = !email ? "nobody signed in" : showAll ? "offline · no recent picture" : "offline";
  }
  // Only move tiles when who is where changed, so screens don't flicker.
  const key = active.map((t) => t.dataset.title).join("|") + "#" + idle.map((t) => t.dataset.title).join("|");
  if (key !== placed) {
    placed = key;
    // With groups, each group's box holds its own active tiles and, under them, its not-active ones (groups come
    // before the active / not-active split), so the "Not active" section is hidden.
    const grouped = (watching.groups || []).length > 0;
    if (grouped) placeGrouped(active, idle);
    else { $("grid").classList.remove("grouped"); placeInOrder($("grid"), active); }
    placeInOrder($("bars"), grouped ? [] : idle);
    $("bars").classList.toggle("hidden", grouped);
    $("idlehead").classList.toggle("hidden", grouped);
  }
  updateGroupHeads();
  $("activecount").textContent = String(active.length);
  $("idlecount").textContent = String(idle.length);
}
// Puts exactly these nodes in parent, in this order, moving only the ones that are out of place. Taking a screen
// picture out of the page and putting it back can make it blink, so tiles that stay put are never touched.
function placeInOrder(parent, nodes) {
  const want = new Set(nodes);
  for (const c of [...parent.children]) if (!want.has(c)) c.remove();
  nodes.forEach((n, i) => { if (parent.children[i] !== n) parent.insertBefore(n, parent.children[i] || null); });
}
// Students drift into "Not active" when their screen stops arriving or their grace period runs out.
setInterval(() => { if (watching) refreshGrid(); }, 5_000);

// {type:"frame", email, image, url, title, tabs}: a new screen picture from a student's Chromebook, relayed by the
// server only while this teacher is watching. Updates the tile and, if that student is zoomed, the big view.
function onFrame(m) {
  if (!watching) return;
  frames.set(m.email, m);
  shotAt.set(m.email, m.ts || Date.now());
  lastFrameAt.set(m.email, Date.now());
  lastSeen.set(m.email, Date.now());
  paintTile(m);
  if (inactiveReason(m.email) === "" && !$("grid").contains(tileFor(m.email) || null)) updateTiles();
  if (zoomEmail === m.email) {
    if (m.image) showImage($("zimg"), m.image);
    $("zurl").textContent = m.url;
    renderZoomTabs();
  }
}
// {type:"lastFrames", frames:[{email, image, url, title, ts}]}: the last picture of each student of the class, sent
// once when this page starts watching it. Live pictures replace them as they come; offline and idle students keep
// theirs, shown under "Not active" in the "All students" view with the time it was taken.
function onLastFrames(m) {
  if (!watching) return;
  for (const f of m.frames || []) {
    if ((shotAt.get(f.email) || 0) >= f.ts) continue; // already have a newer one
    frames.set(f.email, f);
    shotAt.set(f.email, f.ts);
    paintTile(f);
  }
}
// Swaps in a new picture only once the browser has decoded it, so the old one stays visible meanwhile (no blink).
function showImage(img, src) {
  if (img.dataset.src === src) return;
  img.dataset.src = src;
  const pre = new Image();
  pre.src = src;
  const apply = () => { if (img.dataset.src === src) img.src = src; };
  pre.decode ? pre.decode().then(apply, apply) : (pre.onload = apply);
}
// Reminder on a tile or the zoomed view when no new picture has arrived for a few seconds. The last picture stays.
const STALE_MS = 15_000;
function staleNote(email, cantCapture) {
  const at = lastFrameAt.get(email);
  if (!screensOn || !online.has(email) || !at) return "";
  const age = Date.now() - at;
  if (cantCapture) return "Can't capture this page. Showing the last picture.";
  return age > STALE_MS ? `No new picture for ${Math.round(age / 1000)}s. Showing the last one.` : "";
}
setInterval(() => {
  if (!watching) return;
  for (const t of tiles) {
    const note = t.querySelector(".stale"); if (!note) continue;
    const img = t.querySelector("img");
    // Not-active tiles in "All students" say when their picture was taken instead.
    const old = showAll && screensOn && !img.hidden && !!t.parentNode?.classList?.contains("barlist");
    const at = shotAt.get(t.dataset.email);
    const txt = img.hidden ? "" : old ? (at ? `Last picture ${new Date(at).toDateString() === new Date().toDateString() ? clock(at) : new Date(at).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" })}` : "")
      : staleNote(t.dataset.email, t.dataset.cantCapture === "1");
    note.classList.toggle("old", old);
    if (note.textContent !== txt) note.textContent = txt;
    note.hidden = !txt;
  }
  if (zoomEmail) {
    const f = frames.get(zoomEmail), txt = staleNote(zoomEmail, !!f && !f.image && !!$("zimg").getAttribute("src"));
    $("zstale").textContent = txt; $("zstale").hidden = !txt;
  }
}, 2_000);
// Draws a frame onto its tile (picture, page title, and the "N tabs" badge).
function paintTile(m) {
  const t = tileFor(m.email);
  if (t) {
    const img = t.querySelector("img"), ph = t.querySelector(".shot span");
    if (m.image) {
      ph.hidden = true; img.hidden = false;
      showImage(img, m.image);
      t.dataset.cantCapture = "";
    } else if (!img.hidden && img.src) {
      // Page can't be captured this time: keep the last picture and say so (see staleNote), never a blank tile.
      t.dataset.cantCapture = "1";
    } else { img.hidden = true; ph.hidden = false; ph.textContent = "(page can't be captured)"; }
    t.querySelector(".page").textContent = m.title || m.url;
    t.querySelector(".page").title = m.url || "";
    const b = t.querySelector(".b-tabs");
    b.hidden = !m.tabs;
    if (m.tabs) { b.textContent = plural(m.tabs.length, "tab"); b.title = m.tabs.map((x) => x.title || x.url).join("\n"); }
  }
}

// ---------- chat with one student ----------
const hhmm = (t) => new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
function renderChat() {
  const box = $("zchat"), msgs = chats.get(zoomEmail) || [];
  box.replaceChildren(...(msgs.length ? msgs.map((m) => el("div", { className: "bub " + m.from },
    el("span", { textContent: m.text }), el("small", { textContent: (m.from === "teacher" ? (m.by || "You") + " · " : "") + hhmm(m.at) })))
    : [el("p", { className: "empty", textContent: "No messages yet. Students can write to you from the extension button; you can write to them here." })]));
  box.scrollTop = box.scrollHeight;
}
// Student chat on/off (set by teachers) and this browser's "mute alerts" choice.
let chatOffClasses = new Set(), chatOffStudents = new Set();
let chatAlertsMuted = localStorage.getItem("chatAlertsMuted") === "1";
function updateChatButtons() {
  if (watching) {
    const off = chatOffClasses.has(watching.id);
    $("chatclassbtn").textContent = "Student chat: " + (off ? "off" : "on");
    $("chatclassbtn").classList.toggle("off", off);
  }
  $("chatalertbtn").textContent = chatAlertsMuted ? "Unmute alerts" : "Mute alerts";
  if (zoomEmail) $("zchaton").textContent = "Chat: " + (chatOffStudents.has(zoomEmail) ? "off" : "on");
}
$("chatclassbtn").onclick = () => { if (watching) wsSend({ type: "chatControl", scope: "class", classId: watching.id, off: !chatOffClasses.has(watching.id) }); };
$("zchaton").onclick = () => { if (zoomEmail) wsSend({ type: "chatControl", scope: "student", email: zoomEmail, off: !chatOffStudents.has(zoomEmail) }); };
$("chatalertbtn").onclick = () => {
  chatAlertsMuted = !chatAlertsMuted;
  localStorage.setItem("chatAlertsMuted", chatAlertsMuted ? "1" : "0");
  if (chatAlertsMuted) $("toasts").replaceChildren();
  updateChatButtons(); updateTiles();
};
// A speech bubble in the corner for a student's message, so a teacher sees it wherever they are on the page.
// Clicking it opens that student's chat; the X dismisses it. Opening the student also clears their bubbles.
function chatToast(email, msg) {
  const box = $("toasts");
  const old = box.querySelector(`[data-email="${CSS.escape(email)}"]`); if (old) old.remove();
  const name = (tileFor(email)?.dataset.title || email.split("@")[0]);
  const t = el("div", { className: "toast", role: "status" },
    el("div", { className: "toasttop" }, el("b", { textContent: name }),
      el("button", { className: "ghost small", textContent: "✕", title: "Dismiss", onclick: (e) => { e.stopPropagation(); t.remove(); } })),
    el("div", { className: "toastmsg", textContent: msg.text }),
    el("small", { textContent: "Click to reply" }));
  t.dataset.email = email;
  t.onclick = () => { t.remove(); if (watching && tileFor(email)) openZoom(email); };
  box.append(t);
  while (box.children.length > 4) box.firstChild.remove();
  setTimeout(() => t.isConnected && t.remove(), 60_000);
}
function clearToasts(email) { $("toasts")?.querySelector(`[data-email="${CSS.escape(email)}"]`)?.remove(); }
// {type:"chat", email, msg}: one new chat message (from the student, or from a teacher, possibly in another tab).
// Unanswered student messages give the tile a green mark until the teacher opens that student.
function onChat(m) {
  const list = chats.get(m.email) || [];
  list.push(m.msg);
  chats.set(m.email, list);
  if (m.email === zoomEmail) renderChat();
  else if (m.msg.from === "student") { chatUnread.add(m.email); updateTiles(); $("livestatus").textContent = `New message from ${m.email.split("@")[0]}.`; if (!chatAlertsMuted) chatToast(m.email, m.msg); }
  if (m.msg.from === "teacher") chatUnread.delete(m.email); // answered (maybe from another tab)
  updateTiles();
}

// ---------- screen 4: zoomed student ----------
// The zoomed student's open tabs, each with a "go to this tab" button (brings it to the front on the Chromebook;
// not shown on the tab they are already on) and a close button. Redrawn only when the list changes, so a button
// doesn't move under the mouse.
function renderZoomTabs() {
  const f = frames.get(zoomEmail);
  const key = f ? JSON.stringify(f.tabs ?? null) : "";
  if (key === zoomTabsKey) return;
  zoomTabsKey = key;
  const box = $("ztabs");
  if (!f || !f.tabs) {
    box.replaceChildren(el("p", { className: "muted", textContent: f
      ? "This Chromebook's extension can't list its tabs yet (it needs to update)."
      : "Waiting for the screen…" }));
    return;
  }
  box.replaceChildren(...f.tabs.map((tab) => {
    let host = tab.url;
    try { host = new URL(tab.url).hostname; } catch {}
    const close = /^https?:/.test(tab.url)
      ? el("button", { className: "ghost small", textContent: "✕", title: "Close this tab", onclick: () => {
          showErr();
          wsSend({ type: "closeTabs", classId: watching.id, students: [zoomEmail], tabIds: [tab.id], titles: [tab.title || host] });
        } })
      : "";
    // canFocus === false: the server says this Chromebook's extension is too old for Go here (older servers don't send it).
    const go = /^https?:/.test(tab.url) && !tab.active && f.canFocus === false
      ? el("span", { className: "muted", style: "font-size:.85rem;white-space:nowrap", textContent: "Go here: update needed", title: `This Chromebook runs extension ${f.ext || "(unknown)"}; Go here needs 0.17.0 or newer. Restarting the Chromebook usually updates it.` })
      : /^https?:/.test(tab.url) && !tab.active
      ? el("button", { className: "ghost small", textContent: "Go here", title: "Switch the student to this tab", onclick: () => {
          showErr();
          wsSend({ type: "focusTab", classId: watching.id, students: [zoomEmail], tabId: tab.id, title: tab.title || host });
        } })
      : "";
    return el("div", { className: "tabrow" + (tab.active ? " active" : "") },
      el("div", {}, el("b", { textContent: tab.title || host, title: tab.title }), el("span", { textContent: tab.url, title: tab.url })),
      go, close);
  }));
}
// The zoomed student's blocked tries this class (from the alerts list).
function renderZoomBlocked() {
  const mine = alerts.filter((a) => a.email === zoomEmail && a.kind !== "flag").slice(0, 10);
  $("zblocked").replaceChildren(...(mine.length ? mine.map((a) => el("li", { textContent: `${clock(a.at)} ${a.host}`, title: a.url }))
    : [el("li", { textContent: "None this class." })]));
}
// Opens the big view of one student (#zoom). Sends {type:"focus", email}, which makes the server ask that one
// Chromebook for sharper, more frequent pictures ("full" mode in background.js); closeZoom sends focus: null.
function openZoom(email) {
  zoomEmail = email; zoomTabsKey = "-";
  $("zname").textContent = email;
  // Room and number, only when Google Admin gave them (asset ID or location).
  const dv = watching.devices.find((d) => hwOnline.get(d.id) === email);
  const where = dv && (dv.assetId || dv.location) ? [dv.label, dv.location].filter(Boolean).join(" · ") : "";
  $("zdev").textContent = where; $("zdev").classList.toggle("hidden", !where);
  const f = frames.get(email);
  $("zimg").dataset.src = f && f.image ? f.image : ""; $("zimg").src = $("zimg").dataset.src; $("zstale").hidden = true;
  $("zurl").textContent = f ? f.url : "";
  chatUnread.delete(email); clearToasts(email); updateTiles(); chats.set(email, chats.get(email) || []); renderChat();
  wsSend({ type: "chatHistory", email });
  $("zmsg").value = ""; $("zurlin").value = ""; $("zmute").textContent = "Mute"; updateChatButtons();
  renderZoomTabs();
  renderZoomBlocked();
  updateLockUi();
  $("zoom").classList.remove("hidden");
  wsSend({ type: "focus", email });
  remember();
}
function closeZoom(notify = true) {
  zoomEmail = null;
  $("zoom").classList.add("hidden");
  if (notify) wsSend({ type: "focus", email: null });
  remember();
}
// Like cmd(), but always aimed at just the zoomed student.
const just = (type, extra) => wsSend({ type, classId: watching.id, students: [zoomEmail], ...extra });
$("zclose").onclick = () => closeZoom();
$("zoom").onclick = (e) => { if (e.target === $("zoom")) closeZoom(); };
$("zlock").onclick = () => just("lock", { locked: !isLocked(zoomEmail), message: $("lockmsg").value });
$("zmute").onclick = () => { const m = $("zmute").textContent === "Mute"; just("mute", { muted: m }); $("zmute").textContent = m ? "Unmute" : "Mute"; };
$("zmsgbtn").onclick = () => { const text = $("zmsg").value.trim(); if (!text) return; wsSend({ type: "chat", classId: watching.id, email: zoomEmail, text }); $("zmsg").value = ""; };
// Verified Google sign-in is hidden for now: it didn't work in the Dec 14 test ("Google gave no token"). The server
// code (security.ts, /api/settings/security, the extension's getGoogleToken) is all still there. While this is false
// the dashboard never shows it, and saving Security or the setup wizard sets verifyMode to "off" so it can't stay on
// unseen. To bring it back: set this to true and remove the "hidden" classes marked in index.html.
const SHOW_VERIFIED_SIGNIN = false;
// Play sound is hidden for now until it is fixed. Set this to true to show it again.
const SHOW_PLAY_SOUND = false;
$("zsoundrow").hidden = !SHOW_PLAY_SOUND;
$("zsoundbtn").onclick = () => just("sound", { name: $("zsound").value });
$("zsoundstop").onclick = () => just("sound", { stop: true });
$("zmsg").addEventListener("keydown", (e) => { if (e.key === "Enter") $("zmsgbtn").click(); });
$("zopenbtn").onclick = () => { const url = $("zurlin").value.trim(); if (!url) return; just("openUrl", { url }); $("zurlin").value = ""; };
$("zurlin").addEventListener("keydown", (e) => { if (e.key === "Enter") $("zopenbtn").click(); });
// ---- Screenshot button (server/src/screenshots.ts). The server saves the picture it last got from the Chromebook,
// with who/when/what, and sends it back as {type:"screenshot", id, email, image, takenAt, url}; this page downloads
// that same picture and asks for an optional note on why.
let shotId = null;
$("zshot").onclick = () => {
  if (!zoomEmail) return;
  $("zshot").disabled = true; setTimeout(() => ($("zshot").disabled = false), 2000);
  wsSend({ type: "screenshot", email: zoomEmail });
};
const shotFileName = (email, at, id) => {
  const d = new Date(at), p2 = (n) => String(n).padStart(2, "0");
  return `${shortName(email).replace(/[^\w.-]/g, "_")}_${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}_${p2(d.getHours())}-${p2(d.getMinutes())}_${id}.jpg`;
};
function onScreenshot(m) {
  const a = el("a", { href: m.image, download: shotFileName(m.email, m.takenAt, m.id) });
  document.body.append(a); a.click(); a.remove();
  shotId = m.id;
  $("shotwhat").textContent = `${m.email} at ${new Date(m.takenAt).toLocaleString()}${m.url ? " on " + m.url : ""}. A copy was downloaded to this computer, and one is saved on the server.`;
  $("shotimg").src = m.image;
  $("shotnote").value = ""; $("shoterr").textContent = "";
  $("shotbox").classList.remove("hidden");
  $("shotnote").focus();
}
const closeShotBox = () => { $("shotbox").classList.add("hidden"); $("shotimg").removeAttribute("src"); shotId = null; };
$("shotskip").onclick = closeShotBox;
$("shotsave").onclick = async () => {
  const note = $("shotnote").value.trim();
  if (!note) return closeShotBox();
  try { await api("PUT", `/api/screenshots/${shotId}/note`, { note }); closeShotBox(); }
  catch (err) { $("shoterr").textContent = err.message; }
};
$("shotbox").onclick = (e) => { if (e.target === $("shotbox")) $("shotnote").focus(); }; // a stray click outside doesn't lose the note
$("zclosetabs").onclick = () => {
  if (confirm(`Close every web tab on ${zoomEmail}'s Chromebook? Unsaved work in those tabs may be lost.`)) just("closeTabs", {});
};
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (!$("shotview").classList.contains("hidden")) $("shotvclose").click();
  else if (!$("shotbox").classList.contains("hidden")) $("shotskip").click();
  else if (codeView) closeCodeView();
  else if (zoomEmail) closeZoom();
});

// ---------- screen 2: class list ----------
let editing = null; // { id, node, dirty } the class whose editor is open under its card's row ("new" for a new class)
// Reloads the class list (GET /api/classes: teachers get their own classes, admins get everyone's), redraws the cards,
// refreshes "Check a site"'s class picker if the classes changed, and updates the live view if its class changed.
async function loadClasses() {
  classes = await api("GET", "/api/classes");
  if (editing && !editing.dirty) editing.node = null; // rebuild with the fresh data unless they're mid-edit
  renderClasses();
  const ck = classes.map((c) => c.id + classTitle(c)).join("|");
  if ($("checksite").dataset.key !== ck) { $("checksite").dataset.key = ck; checkSiteBox($("checksite")); }
  if (watching) {
    const c = classes.find((x) => x.id === watching.id);
    if (!c) stopWatching(); else { Object.assign(watching, { students: c.students, devices: c.devices || [], name: c.name, period: c.period, groups: c.groups || [] }); buildGrid(); if (!$("groupbox").classList.contains("hidden")) renderGroupBox(); }
  }
}

// One card on the class list: name, period, "N of M online", initials of the students (online ones first),
// Watch class and Edit.
function classCard(c) {
  const devices = c.devices || [];
  const onl = c.students.filter((s) => online.has(s)).length + devices.filter((dv) => hwOnline.has(dv.id)).length;
  const total = c.students.length + devices.length;
  const people = [...c.students].sort((a, b) => Number(online.has(b)) - Number(online.has(a)) || byText(a, b));
  const shown = people.slice(0, 7);
  const ini = el("div", { className: "initials" },
    ...shown.map((s) => el("span", { className: "ini" + (online.has(s) ? " on" : ""), textContent: initials(s), title: s })),
    people.length > shown.length ? el("span", { className: "muted", textContent: `+${people.length - shown.length} more` }) : null,
    devices.length ? el("span", { className: "muted", textContent: `${people.length ? " · " : ""}${plural(devices.length, "Chromebook")}` }) : null,
    !total ? el("span", { className: "muted", textContent: "Nobody yet" }) : null);
  const isOpen = editing && editing.id === c.id;
  const card = el("div", { className: "ccard" + (isOpen ? " open" : "") },
    el("div", { className: "cname", textContent: c.name, title: c.name }),
    el("div", { className: "muted", textContent: c.period ? `Period ${c.period}` : " " }),
    c.copiedFrom ? el("div", { className: "subcopy", textContent: `Copy from ${c.copiedFrom}. Delete it when you're done.` }) : null,
    el("div", { className: "online" }, el("b", { textContent: String(onl) }), ` of ${total} online`),
    ini,
    el("div", { className: "actions" },
      el("button", { className: "primary small", textContent: "Watch class", onclick: () => watchClass(c) }),
      el("button", { className: "ghost small", textContent: isOpen ? "Close ▴" : "Edit ▾", onclick: () => toggleEditor(c.id) })));
  return card;
}
// Opens or closes a class's editor under its card (asks first if there are unsaved changes). id "new" = new class.
function toggleEditor(id) {
  if (editing && editing.id === id) {
    if (editing.dirty && !confirm("Close without saving your changes?")) return;
    editing = null;
  } else {
    if (editing && editing.dirty && !confirm("Close the other class without saving your changes?")) return;
    editing = { id, node: null, dirty: false };
  }
  renderClasses(true);
}
// The open editor is built once and reused, so redraws (every presence update) don't wipe what is being typed.
function editorNode(c) {
  if (!editing.node) {
    editing.node = c ? buildEditor(c) : buildNewClass();
    editing.node.addEventListener("input", () => (editing.dirty = true));
  }
  return editing.node;
}

// Rebuilt on every presence update to keep the online counts fresh. An open editor is the same element each time
// (editorNode), so what someone is typing there survives.
function renderClasses() {
  const root = $("classes");
  const groups = new Map();
  for (const c of classes) {
    const k = me.role === "admin" ? c.owner_email : "";
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(c);
  }
  if (!groups.has(me.role === "admin" ? me.email : "")) groups.set(me.role === "admin" ? me.email : "", []);
  const order = [...groups.keys()].sort((a, b) => (a === me.email ? -1 : b === me.email ? 1 : byText(a, b)));
  $("classestitle").textContent = me.role === "admin" ? "Classes" : "Your classes";
  const out = [];
  for (const k of order) {
    const grid = el("div", { className: "classgrid" });
    for (const c of groups.get(k).sort((a, b) => byText(String(a.period || "~") + a.name, String(b.period || "~") + b.name))) {
      grid.append(classCard(c));
      if (editing && editing.id === c.id) grid.append(editorNode(c));
    }
    if (k === (me.role === "admin" ? me.email : "")) {
      grid.append(el("button", { className: "newcard", type: "button", textContent: "+ New class", onclick: () => toggleEditor("new") }));
      if (editing && editing.id === "new") grid.append(editorNode(null));
    }
    out.push(me.role === "admin"
      ? el("div", { className: "teachergroup" }, el("h2", { textContent: k === me.email ? `${k} (you)` : k }), grid)
      : grid);
  }
  const focused = document.activeElement;
  root.replaceChildren(...out);
  if (focused && root.contains(focused)) focused.focus();
}

// The "+ New class" form (POST /api/classes). An admin can give the class to another teacher by email.
function buildNewClass() {
  const name = el("input", { placeholder: "Class name, e.g. Algebra 2", required: true, size: 28 });
  const period = el("input", { placeholder: "Period", size: 6 });
  const owner = el("input", { placeholder: "Teacher's email (blank = me)", size: 26, type: "email" });
  const form = el("form", { className: "editor" },
    el("h3", { textContent: "New class", style: "margin-top:0" }),
    el("div", { className: "row" }, name, period, me.role === "admin" ? owner : null),
    el("div", { className: "row" },
      el("button", { className: "primary", textContent: "Add class" }),
      el("button", { type: "button", className: "quiet", textContent: "Cancel", onclick: () => { editing = null; renderClasses(true); } })));
  form.onsubmit = async (e) => {
    e.preventDefault();
    try {
      const c = await api("POST", "/api/classes", { name: name.value, period: period.value, ownerEmail: owner.value });
      showErr(); editing = { id: c.id, node: null, dirty: false }; await loadClasses();
    } catch (err) { showErr(err); }
  };
  setTimeout(() => name.focus(), 0);
  return form;
}

// A class's editor: name, period, teacher (admins), join codes, the room's Chromebooks, students (picker + textarea).
// Save sends the whole student list plus studentsBefore, so the server can tell what this teacher added and removed
// even if someone else changed the class meanwhile (PATCH /api/classes/:id).
function buildEditor(c) {
  const devices = c.devices || [];
  const chips = el("div", { className: "chips" });
  for (const s of c.students) chips.append(el("span", { className: "chip" }, el("span", { className: "dot" + (online.has(s) ? " on" : "") }), s));
  if (!c.students.length) chips.append(el("span", { className: "muted", textContent: "No students yet. Add them below, or put up a student code." }));
  const ta = el("textarea", { value: c.students.join("\n"), placeholder: "Student emails, one per line" });
  const name = el("input", { value: c.name, size: 26 });
  const period = el("input", { value: c.period || "", size: 6, placeholder: "Period" });
  const owner = el("input", { value: c.owner_email, type: "email", size: 26, title: "Teacher" });
  const save = el("button", { className: "primary", textContent: "Save", onclick: async () => {
    try {
      await api("PATCH", `/api/classes/${c.id}`, {
        name: name.value, period: period.value, students: ta.value, studentsBefore: c.students,
        ...(me.role === "admin" ? { ownerEmail: owner.value } : {}),
      });
      showErr(); editing.dirty = false; editing.node = null; await loadClasses();
    } catch (e) { showErr(e); }
  }});
  const del = el("button", { className: "quiet", textContent: "Delete class", onclick: async () => {
    if (!confirm(`Delete "${c.name}"?`)) return;
    try { await api("DELETE", `/api/classes/${c.id}`); editing = null; await loadClasses(); } catch (e) { showErr(e); }
  }});
  const close = el("button", { className: "ghost", textContent: "Close", onclick: () => toggleEditor(c.id) });
  if (c.copiedFrom) del.textContent = "Done subbing: delete this copy";
  return el("div", { className: "editor" },
    c.copiedFrom ? el("p", { className: "subcopy", textContent: `${c.copiedFrom} sent you this copy of their class. Deleting it when you're done doesn't touch their class.` }) : null,
    el("div", { className: "row" }, el("label", { className: "field" }, "Name", name), el("label", { className: "field" }, "Period", period),
      me.role === "admin" ? el("label", { className: "field" }, "Teacher", owner) : null),
    el("h4", { textContent: "Join codes" }), codeRow(c),
    el("h4", { textContent: `Chromebooks in this room (${devices.length})` }), deviceChips(c),
    el("h4", { textContent: `Students (${c.students.length})` }), chips,
    buildPicker(ta), ta,
    c.copiedFrom ? null : subPanel(c),
    el("div", { className: "row", style: "margin-top:.6rem" }, save, close, el("span", { style: "flex:1" }), del));
}

// "Send to a sub": puts a copy of this class (students and the room's Chromebooks) in another teacher's classes,
// the same way a mode is shared. The sub deletes their copy when they're done (POST /api/classes/:id/send).
function subPanel(c) {
  const msg = el("span", { className: "muted" });
  const to = el("input", { type: "email", placeholder: "Sub's email", autocomplete: "off", size: 26 });
  to.setAttribute("list", "modeteachers");
  const send = async () => {
    if (!to.value.trim()) return to.focus();
    msg.className = "muted"; msg.textContent = "Sending…";
    try {
      const x = await api("POST", `/api/classes/${c.id}/send`, { to: to.value.trim() });
      msg.className = "ok"; msg.textContent = `Sent. “${x.name}” is now in ${x.to}'s classes. They can delete it when they're done.`;
      to.value = "";
    } catch (e) { msg.className = "err"; msg.textContent = e.message; }
  };
  to.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); send(); } });
  loadTeacherList();
  return el("div", {},
    el("h4", { textContent: "Send to a sub" }),
    el("div", { className: "muted", textContent: "They get their own copy of this class, with its students and Chromebooks. Your class doesn't change." }),
    el("div", { className: "row" }, to, el("button", { type: "button", className: "small primary", textContent: "Send copy", onclick: send })),
    msg);
}
// Fills the teacher suggestions (<datalist id="modeteachers">) used by the mode and class "send to" boxes.
let teacherListLoaded = false;
function loadTeacherList() {
  if (teacherListLoaded) return;
  teacherListLoaded = true;
  api("GET", "/api/mode-recipients").then((list) =>
    $("modeteachers").replaceChildren(...list.map((t) => el("option", { value: t.email, label: t.name || "" })))).catch(() => { teacherListLoaded = false; });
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
    const info = [dv.assetId && `Asset ID ${dv.assetId}`, dv.location && `Location ${dv.location}`,
      who ? `In use by ${who}` : dv.lastEmail && `Last used by ${dv.lastEmail}`].filter(Boolean).join("\n");
    const rename = el("button", { textContent: "✎", title: "Rename (for example the seat or cart number)", onclick: async () => {
      const name = prompt("Name for this Chromebook (for example \"Seat 12\" or \"Cart A-07\"). Leave empty to use what Google Admin knows.", dv.name || "");
      if (name === null) return;
      try { await api("PATCH", `/api/devices/${encodeURIComponent(dv.id)}`, { name }); editing.node = null; await loadClasses(); } catch (e) { showErr(e); }
    }});
    const remove = el("button", { textContent: "✕", title: "Remove from this class", onclick: async () => {
      if (!confirm(`Remove ${dv.label} from "${c.name}"? Whoever uses it will no longer show up in this class.`)) return;
      try { await api("DELETE", `/api/classes/${c.id}/devices/${encodeURIComponent(dv.id)}`); editing.node = null; await loadClasses(); } catch (e) { showErr(e); }
    }});
    box.append(el("span", { className: "chip", title: info },
      el("span", { className: "dot" + (who ? " on" : "") }), who ? `${shortName(who)} · ${dv.label}` : dv.label, rename, remove));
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
      row.append(el("span", { className: "codebox" }, `${KIND_WORDS[kind].button}:`, el("b", { textContent: code.code }),
        el("span", { className: "muted", textContent: `until ${clock(code.expiresAt)}` }),
        el("button", { className: "small", textContent: "Show big", onclick: () => showCodeView(c, code) }),
        el("button", { className: "small quiet", textContent: "Stop", onclick: () => stopCode(c.id, kind) })));
    } else {
      row.append(el("button", { className: "small", textContent: "New " + KIND_WORDS[kind].button.toLowerCase(),
        title: KIND_WORDS[kind].note, onclick: () => newCode(c, kind) }));
    }
  }
  return row;
}
// Makes a new join code for the class (POST /api/classes/:id/join-code) and puts it up big for the projector.
async function newCode(c, kind) {
  try {
    const code = await api("POST", `/api/classes/${c.id}/join-code`, { kind });
    showErr();
    if (editing) editing.node = null;
    await loadClasses();
    showCodeView(c, code);
  } catch (e) { showErr(e); }
}
// Stops a join code early (DELETE /api/classes/:id/join-code/:kind).
async function stopCode(classId, kind) {
  try { await api("DELETE", `/api/classes/${classId}/join-code/${kind}`); } catch (e) { showErr(e); }
  if (codeView && codeView.classId === classId && codeView.kind === kind) closeCodeView();
  if (editing) editing.node = null;
  await loadClasses();
}
let codeView = null; // { classId, kind, code, expiresAt, joined: [] }
// The full-screen join code (#codeview). It also lists who joined while it is up (onJoined).
function showCodeView(c, code) {
  codeView = { classId: c.id, kind: code.kind, code: code.code, expiresAt: code.expiresAt, joined: [] };
  $("cvclass").textContent = classTitle(c);
  $("cvkind").textContent = KIND_WORDS[code.kind].title;
  $("cvcode").textContent = code.code;
  $("cvnote").textContent = KIND_WORDS[code.kind].note;
  renderCodeView();
  $("codeview").classList.remove("hidden");
}
// Redraws the expiry line and the "joined just now" list; also every 15 seconds so an expired code shows as such.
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
    codeView.joined.push(m.kind === "devices" ? m.device : shortName(m.email));
    renderCodeView();
  }
  loadClasses().catch(() => {});
}

// ---------- student picker (inside a class's editor) ----------
// The student picker in a class's editor. Searches students the server knows (GET /api/students: anyone who has
// connected with the extension, or came from a Google directory sync), filtered by group, and adds the ticked ones to
// the textarea ta. Nothing is saved until the editor's Save.
function buildPicker(ta) {
  const box = el("div", { className: "picker" });
  const search = el("input", { placeholder: "Search students by name or email", size: 30 });
  const ouSel = el("select", {}, el("option", { value: "", textContent: "All groups" }));
  const results = el("div", { className: "results muted", textContent: "Click the search box to list students, or pick a group." });
  const addSel = el("button", { type: "button", className: "small", textContent: "Add checked", disabled: true });
  const addAll = el("button", { type: "button", className: "small", textContent: "Add all shown", disabled: true });
  // Import a class list: any CSV or text file; every email address in it is added (names and other columns are ignored).
  const file = el("input", { type: "file", accept: ".csv,.txt,text/csv,text/plain", hidden: true });
  const importBtn = el("button", { type: "button", className: "small quiet", textContent: "Import CSV…", title: "Add every email address found in a CSV or text file", onclick: () => file.click() });
  const addEmails = (emails) => {
    const cur = new Set(ta.value.split(/[\s,;]+/).filter(Boolean).map((s) => s.toLowerCase()));
    for (const e of emails) cur.add(e);
    ta.value = [...cur].sort().join("\n");
    if (editing) editing.dirty = true;
  };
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
  box.append(el("div", { className: "row", style: "margin:0" }, search, ouSel, addSel, addAll, importBtn, file), results,
    el("div", { className: "muted", textContent: "Added students show in the box below. Click Save to keep them." }));
  return box;
}

// ---------- screen 5: modes ----------
let modeEdit = null; // { id: number|null, copyOf?: id } while the editor is open
let modeSites = [];
const modeKind = () => document.querySelector('input[name="modekind"]:checked').value;
// Picks a mode kind ("allow" = only these sites, "block" = all but these, "open" = no site limits, only options).
function setModeKind(v) {
  for (const r of document.querySelectorAll('input[name="modekind"]')) r.checked = r.value === v;
  $("modesitesbox").classList.toggle("hidden", v === "open");
}
for (const r of document.querySelectorAll('input[name="modekind"]')) r.onchange = () => setModeKind(modeKind());
// The sites of the mode being edited, as removable chips.
function renderModeChips() {
  $("modechips").replaceChildren(...modeSites.map((s, i) => el("span", { className: "chip" }, s,
    el("button", { type: "button", textContent: "✕", title: "Remove", onclick: () => { modeSites.splice(i, 1); renderModeChips(); } }))));
  if (!modeSites.length) $("modechips").append(el("span", { className: "muted", textContent: "No websites yet." }));
}
// Adds what is typed in the site box (several at once, separated by spaces/commas), without http:// or a final "/".
// The server checks and normalises them again (normSites in server/src/rulesets.ts).
function addModeSites() {
  const add = $("modesiteinput").value.split(/[\s,;]+/).map((s) => s.trim().replace(/^https?:\/\//, "").replace(/\/$/, "")).filter(Boolean);
  for (const s of add) if (!modeSites.includes(s)) modeSites.push(s);
  $("modesiteinput").value = "";
  renderModeChips();
}
$("modesiteadd").onclick = addModeSites;
$("modesiteinput").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); addModeSites(); } });

// Opens the mode form for a new mode (r null), to edit r, or to make an own copy of r (copy true). The one form
// element (#modeform) is moved next to the card being edited by renderModes.
function openModeEditor(r, copy) {
  modeEdit = { id: r && !copy ? r.id : null, anchor: r ? r.id : null, copy: !!copy };
  $("modeformtitle").textContent = !r ? "New mode" : copy ? `New mode (copy of ${r.name})` : `Editing: ${r.name}`;
  $("modename").value = !r ? "" : copy ? `Copy of ${r.name}`.slice(0, 60) : r.name;
  setModeKind(r ? r.mode : "allow");
  modeSites = r ? [...r.sites] : [];
  renderModeChips();
  $("modeonetab").checked = !!(r && r.options.oneTab); $("modemute").checked = !!(r && r.options.mute);
  $("modenocopy").checked = !!(r && r.options.noCopyPaste);
  $("modeshare").checked = !!(r && !copy && r.shared);
  $("modemsg").textContent = "";
  renderModes();
  $("modename").focus();
}
function closeModeEditor() { modeEdit = null; renderModes(); }
const modeFormEl = $("modeform"); // moved next to the card being edited, so keep hold of it
// Draws the Modes screen: shared modes, then this teacher's own. Teachers can edit only their own; admins can edit
// all and mark a mode shared with every teacher. Saved through /api/rule-sets (server/src/rulesets.ts).
function renderModes() {
  const form = modeFormEl;
  const card = (r) => {
    const mine = me.role === "admin" || !r.shared;
    const isOpen = modeEdit && modeEdit.anchor === r.id;
    const c = el("div", { className: "modecard" + (isOpen ? " open" : "") },
      el("div", {}, el("b", { textContent: r.name }), " ", el("span", { className: "tag", textContent: r.shared ? "shared" : "yours" })),
      el("div", { className: "muted", textContent: modeSummary(r) }),
      r.sites.length ? el("div", { className: "sites", textContent: r.sites.slice(0, 8).join(", ") + (r.sites.length > 8 ? ` … +${r.sites.length - 8} more` : "") }) : null);
    const row = el("div", { className: "row" });
    if (mine) row.append(el("button", { type: "button", className: "small", textContent: "Edit", onclick: () => openModeEditor(r, false) }));
    if (!r.shared) row.append(el("button", { type: "button", className: "small", textContent: "Share",
      title: "Send another teacher a copy of this mode", onclick: () => { modeShareId = modeShareId === r.id ? null : r.id; renderModes(); } }));
    row.append(el("button", { type: "button", className: "small quiet", textContent: "Make my own copy", onclick: () => openModeEditor(r, true) }));
    if (mine) row.append(el("button", { type: "button", className: "small ghost", textContent: "Delete", onclick: async () => {
      if (!confirm(`Delete the mode "${r.name}"?`)) return;
      try { await api("DELETE", `/api/rule-sets/${r.id}`); if (modeEdit && modeEdit.anchor === r.id) modeEdit = null; await loadModes(); } catch (e) { showErr(e); }
    } }));
    c.append(row);
    return c;
  };
  const fill = (root, list, empty) => {
    root.replaceChildren();
    for (const r of list) {
      root.append(card(r));
      if (modeShareId === r.id) root.append(sharePanel(r));
      if (modeEdit && modeEdit.anchor === r.id) root.append(form);
    }
    if (!list.length) root.append(el("p", { className: "muted", textContent: empty }));
  };
  fill($("modeshared"), ruleSets.filter((r) => r.shared), "No shared modes yet." + (me.role === "admin" ? " Switch on “Shared with all teachers” when you make one." : ""));
  fill($("modelist"), ruleSets.filter((r) => !r.shared), "No modes of your own yet. Click + New mode.");
  if (modeEdit && modeEdit.anchor === null) $("modelist").prepend(form);
  if (!form.isConnected) $("modespanel").append(form); // parked, hidden, until the next Edit
  form.classList.toggle("hidden", !modeEdit);
}
async function loadModes() {
  await loadRuleSets();
  renderModes();
  // Suggestions for the "send to" box: every teacher and admin's sign-in email, with their name.
  api("GET", "/api/mode-recipients").then((list) =>
    $("modeteachers").replaceChildren(...list.map((t) => el("option", { value: t.email, label: t.name || "" })))).catch(() => {});
}

// ---- sending a copy of a mode to another teacher ----
// Two ways: type their email (the copy appears in their modes at once, no accepting needed), or copy a link that
// adds a copy for whichever teacher opens it. Either way it's a copy: later edits on one side don't change the other.
// Server side: /api/rule-sets/:id/send, /api/rule-sets/:id/link, /api/mode-links/:token (server/src/rulesets.ts).
let modeShareId = null; // the mode whose Share panel is open
function sharePanel(r) {
  const msg = el("span", { className: "muted" });
  const to = el("input", { type: "email", placeholder: "Teacher's email", autocomplete: "off" });
  to.setAttribute("list", "modeteachers");
  const send = async () => {
    if (!to.value.trim()) return to.focus();
    msg.className = "muted"; msg.textContent = "Sending…";
    try {
      const x = await api("POST", `/api/rule-sets/${r.id}/send`, { to: to.value.trim() });
      msg.className = "ok"; msg.textContent = `Sent. “${x.name}” is now in ${x.to}'s modes.`;
      to.value = "";
    } catch (e) { msg.className = "err"; msg.textContent = e.message; }
  };
  to.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); send(); } });
  const linkBox = el("div", { className: "row" });
  const getLink = el("button", { type: "button", className: "small", textContent: "Get a link", onclick: async () => {
    try {
      const { token } = await api("GET", `/api/rule-sets/${r.id}/link`);
      const box = el("input", { readOnly: true, value: `${location.origin}/#mode=${token}`, onfocus: () => box.select() });
      const copy = el("button", { type: "button", className: "small", textContent: "Copy", onclick: async () => {
        box.select();
        // navigator.clipboard only works on https (or localhost); the old way still works on plain http.
        try { await navigator.clipboard.writeText(box.value); } catch { document.execCommand("copy"); }
        copy.textContent = "Copied"; setTimeout(() => (copy.textContent = "Copy"), 1500);
      } });
      linkBox.replaceChildren(box, copy);
      box.select();
    } catch (e) { showErr(e); }
  } });
  linkBox.append(getLink, el("span", { className: "muted", textContent: "Any teacher who opens the link while signed in can add a copy." }));
  const panel = el("div", { className: "modeshare" },
    el("h3", { textContent: `Share “${r.name}”` }),
    el("div", { className: "muted", textContent: "They get their own copy. Changes you make later won't change theirs." }),
    el("div", { className: "row" }, to, el("button", { type: "button", className: "small primary", textContent: "Send copy", onclick: send }),
      el("button", { type: "button", className: "small quiet", textContent: "Close", onclick: () => { modeShareId = null; renderModes(); } })),
    msg, linkBox);
  setTimeout(() => to.focus(), 0);
  return panel;
}

// A mode link (#mode=<token> in the address) opened by a signed-in teacher: show what it is and offer to add it.
async function openModeLink() {
  const m = /^#mode=([\w-]+)$/.exec(location.hash);
  if (!m || !me || me.role === "filter") return;
  history.replaceState(null, "", location.pathname + location.search); // so a reload doesn't ask again
  showView("modes");
  const box = $("modeinvite");
  const hide = () => box.classList.add("hidden");
  try {
    const x = await api("GET", `/api/mode-links/${m[1]}`);
    const add = el("button", { type: "button", className: "primary small", textContent: "Add to my modes", onclick: async () => {
      try {
        const r = await api("POST", `/api/mode-links/${m[1]}`);
        box.replaceChildren(el("span", { textContent: `Added “${r.name}” to your modes.` }), el("button", { type: "button", className: "x small quiet", textContent: "✕", onclick: hide }));
        await loadModes();
      } catch (e) { showErr(e); }
    } });
    box.replaceChildren(
      el("span", {}, x.yours ? "This is a link to your own mode " : `${x.from} shared the mode `, el("b", { textContent: x.name }), ` (${modeSummary(x)}).`),
      add, el("button", { type: "button", className: "small quiet", textContent: "No thanks", onclick: hide }),
      x.sites.length ? el("div", { className: "sites", textContent: x.sites.slice(0, 12).join(", ") + (x.sites.length > 12 ? ` … +${x.sites.length - 12} more` : "") }) : null);
  } catch (e) {
    box.replaceChildren(el("span", { textContent: e.message }), el("button", { type: "button", className: "x small quiet", textContent: "✕", onclick: hide }));
  }
  box.classList.remove("hidden");
}
window.addEventListener("hashchange", () => openModeLink());
$("modenew").onclick = () => openModeEditor(null, false);
$("modecancel").onclick = closeModeEditor;
$("modeform").onsubmit = async (e) => {
  e.preventDefault();
  if ($("modesiteinput").value.trim()) addModeSites();
  const body = { name: $("modename").value, mode: modeKind(), sites: modeSites.join("\n"),
    options: { oneTab: $("modeonetab").checked, mute: $("modemute").checked, noCopyPaste: $("modenocopy").checked } };
  const shared = me.role === "admin" && $("modeshare").checked;
  try {
    if (modeEdit.id) await api("PUT", `/api/rule-sets/${modeEdit.id}`, { ...body, ...(me.role === "admin" ? { shared } : {}) });
    else await api("POST", "/api/rule-sets", { ...body, shared });
    modeEdit = null;
    await loadModes();
  } catch (err) { $("modemsg").className = "err"; $("modemsg").textContent = err.message; }
};

// ---------- screen 6: users (admin) ----------
let allUsers = [], ufilter = "", openStrip = null;
// Admin only: every account (GET /api/users, server/src/accounts.ts), sorted by name.
async function loadUsers() {
  allUsers = await api("GET", "/api/users");
  allUsers.sort((a, b) => byText(a.name || a.email, b.name || b.email));
  renderUsers();
}
// Draws the users table, filtered by the search box and the role buttons (#ufilters).
function renderUsers() {
  const q = $("usearch").value.trim().toLowerCase();
  const admins = allUsers.filter((u) => u.role === "admin").length;
  const filters = allUsers.filter((u) => u.role === "filter").length;
  const counselors = allUsers.filter((u) => u.role === "counselor").length;
  $("usercount").textContent = `${plural(allUsers.length, "account")}: ${plural(admins, "admin")}, ${plural(allUsers.length - admins - filters - counselors, "teacher")}` +
    (filters ? `, ${plural(filters, "filter admin")}` : "") + (counselors ? `, ${plural(counselors, "counselor")}` : "");
  const list = allUsers.filter((u) => (!ufilter || u.role === ufilter) &&
    (!q || `${u.name || ""} ${u.email} ${u.username || ""} ${u.googleEmail || ""}`.toLowerCase().includes(q)));
  $("ushown").textContent = list.length === allUsers.length ? "" : `showing ${list.length}`;
  $("users").replaceChildren(...list.flatMap((u) => userRows(u, admins)));
  if (!list.length) $("users").append(el("tr", {}, el("td", { colSpan: 5, className: "muted", textContent: "No accounts match." })));
}
$("usearch").oninput = renderUsers;
for (const b of document.querySelectorAll("#ufilters button")) b.onclick = () => {
  ufilter = b.dataset.f;
  for (const x of document.querySelectorAll("#ufilters button")) x.classList.toggle("on", x === b);
  renderUsers();
};
// Two table rows for one account: the summary row, and the hidden "•••" strip with its actions (set password,
// link a Google email, change role, remove). The server refuses removing or demoting the last admin too; the buttons
// are just hidden here for that case.
function userRows(u, admins) {
  const act = (fn) => async () => { try { await fn(); showErr(); loadUsers(); } catch (e) { showErr(e); } };
  const enc = encodeURIComponent(u.email);
  const how = [u.hasPassword ? "password" : "", u.googleEmail ? `Google (${u.googleEmail})` : ""].filter(Boolean).join(" + ");
  const mine = u.email === me.email;
  const lastAdmin = u.role === "admin" && admins <= 1; // the last admin can't be removed or demoted

  // "Set password": the admin types the password, and chooses whether they must change it.
  const pw = el("input", { placeholder: "New password (8+)", size: 16, autocomplete: "off" });
  const force = el("input", { type: "checkbox", checked: true });
  const pwrow = el("div", { className: "row hidden", style: "margin:.5rem 0 0" }, pw, el("label", { className: "switch" }, force, " must change"),
    el("button", { className: "small primary", textContent: "Save password", onclick: act(() => api("POST", `/api/users/${enc}/password`, { password: pw.value, mustChange: force.checked })) }));
  const strip = el("tr", { className: "strip" + (openStrip === u.email ? "" : " hidden") }, el("td", { colSpan: 5 },
    el("div", { className: "row", style: "margin:0" },
      el("button", { className: "small", textContent: "Set password", onclick: () => pwrow.classList.toggle("hidden") }),
      el("button", { className: "small", textContent: u.googleEmail ? "Change Google email" : "Link Google email", onclick: act(async () => {
        const g = prompt("Google email for this account (leave empty to unlink):", u.googleEmail || "");
        if (g !== null) await api("PATCH", `/api/users/${enc}`, { googleEmail: g });
      }) }),
      ...(mine || lastAdmin ? [] : ["teacher", "admin", "filter", "counselor"].filter((r) => r !== u.role).map((r) =>
        el("button", { className: "small", textContent: { teacher: "Make teacher", admin: "Make admin", filter: "Make filter admin", counselor: "Make counselor" }[r],
          title: r === "filter" ? "Filter admins only see the Filters page" : r === "counselor" ? "Counselors only see the Alerts page" : "",
          onclick: act(() => api("PATCH", `/api/users/${enc}`, { role: r })) }))),
      mine || lastAdmin ? null : el("button", { className: "small quiet", textContent: "Remove account", onclick: act(async () => {
        if (confirm(`Remove the account ${u.username || u.email}?`)) await api("DELETE", `/api/users/${enc}`);
      }) }),
      lastAdmin ? el("span", { className: "muted", textContent: "The only admin can't be removed or made a teacher." }) : null),
    pwrow));
  const row = el("tr", {},
    el("td", {}, el("b", { textContent: u.name || "" })),
    el("td", { textContent: u.username || u.email }),
    el("td", {}, el("span", { className: "tag" + (u.role === "admin" ? " strong" : ""), textContent: u.role === "filter" ? "filter admin" : u.role }), mine ? " (you)" : ""),
    el("td", {}, how || "—", u.mustChange ? el("div", { className: "muted", textContent: "must change password" }) : null),
    el("td", { className: "actions" }, el("button", { className: "ghost small", textContent: "•••", title: "More", onclick: () => {
      openStrip = openStrip === u.email ? null : u.email;
      strip.classList.toggle("hidden", openStrip !== u.email);
      for (const s of document.querySelectorAll("#users tr.strip")) if (s !== strip) s.classList.add("hidden");
    } })));
  return [row, strip];
}
$("adduserbtn").onclick = () => $("adduser").classList.toggle("hidden");
for (const b of document.querySelectorAll(".adduserclose")) b.onclick = () => $("adduser").classList.add("hidden");
// "Add an account" box: switches between a password account (POST /api/users/local) and Google-sign-in teachers by
// email (POST /api/users).
function addTab(local) {
  $("addtablocal").classList.toggle("on", local); $("addtabgoogle").classList.toggle("on", !local);
  $("newlocal").classList.toggle("hidden", !local); $("newteacher").classList.toggle("hidden", local);
}
$("addtablocal").onclick = () => addTab(true);
$("addtabgoogle").onclick = () => addTab(false);
$("newlocal").onsubmit = async (e) => {
  e.preventDefault();
  try {
    await api("POST", "/api/users/local", {
      email: $("nuser").value, name: $("nname").value, password: $("npass").value,
      role: $("nrole").value, mustChange: $("nforce").checked,
    });
    $("nuser").value = $("nname").value = $("npass").value = ""; showErr(); $("adduser").classList.add("hidden"); loadUsers();
  } catch (err) { showErr(err); }
};
$("newteacher").onsubmit = async (e) => {
  e.preventDefault();
  try { await api("POST", "/api/users", { emails: $("temails").value }); $("temails").value = ""; showErr(); $("adduser").classList.add("hidden"); loadUsers(); }
  catch (err) { showErr(err); }
};

// ---------- screen 7: settings ----------
// A left menu with one section on the right. Each section with settings has its own Save; leaving a section with
// unsaved changes asks first. A dot in the menu shows whether that part is set up.
let section = "sec-school", dirty = false;
const SECTIONS = ["sec-school", "sec-server", "extsection", "sec-google", "sec-directory", "sec-security", "sec-screen", "sec-concerning", "sec-backups", "sec-activity", "sec-chatlog", "sec-shots"];
const leaveOk = () => !dirty || confirm("You have unsaved changes in this section. Leave without saving?");
// Shows one settings section (ids in SECTIONS, matching the section ids in index.html) and runs its loader from the
// table below, so every section always shows fresh values from the server. force skips the unsaved-changes question.
function showSection(id, force) {
  if (!force && id !== section && !leaveOk()) return;
  section = id; dirty = false;
  for (const s of SECTIONS) $(s).classList.toggle("hidden", s !== id);
  for (const b of document.querySelectorAll("#setnav button")) b.classList.toggle("on", b.dataset.sec === id);
  const load = { "sec-school": loadServerSettings, "sec-server": loadServerSettings, extsection: loadChromebooks, "sec-google": loadGoogleSettings,
    "sec-directory": loadDirSettings, "sec-security": loadSecurity, "sec-screen": loadScreen, "sec-concerning": loadConcerningSettings, "sec-backups": loadBackups,
    "sec-activity": () => loadActivity(false), "sec-chatlog": () => loadChatLog(false), "sec-shots": () => loadShots(false) }[id];
  if (load) load().catch(showErr);
  remember();
}
for (const b of document.querySelectorAll("#setnav button")) b.onclick = () => showSection(b.dataset.sec);
for (const id of ["sec-school", "sec-server", "sec-google", "sec-security", "sec-screen", "sec-concerning"]) {
  $(id).addEventListener("input", (e) => { if (e.target.type !== "file") dirty = true; });
  $(id).addEventListener("change", (e) => { if (e.target.type !== "file") dirty = true; });
}
window.addEventListener("beforeunload", (e) => { if (dirty && view === "settings") e.preventDefault(); });
const setDot = (id, on) => { const d = document.querySelector(`#setnav button[data-sec="${id}"] .sdot`); if (d) d.classList.toggle("set", !!on); };
// Optional features that aren't set up show a dashed card with a Set up button instead of the empty form.
function setupState(id, isSetUp) {
  const sec = $(id), body = sec.querySelector(".setupbody"), card = sec.querySelector(".setupcard");
  if (!body) return;
  const show = isSetUp || sec.dataset.reveal === "1";
  body.classList.toggle("hidden", !show);
  card.classList.toggle("hidden", show);
}
for (const b of document.querySelectorAll(".setupgo")) b.onclick = () => { const s = b.closest(".setsec"); s.dataset.reveal = "1"; setupState(s.id, true); };
// saved()/failed(): the small result line next to a section's Save button (id = that line's element).
const saved = (id, text = "Saved.") => { $(id).className = "muted ok"; $(id).textContent = text; dirty = false; setTimeout(() => ($(id).textContent = ""), 3000); };
const failed = (id, err) => { $(id).className = "err"; $(id).textContent = err.message; };
// All the dots at once, when Settings opens.
async function loadSettingsDots() {
  const [s, x, g, d, sec, c, b] = await Promise.all(["/api/settings/server", "/api/settings/extension", "/api/settings/google", "/api/directory/settings",
    "/api/settings/security", "/api/settings/concerning", "/api/settings/backups"].map((u) => api("GET", u).catch(() => null)));
  if (s) { setDot("sec-school", s.schoolName); setDot("sec-server", s.publicUrl); }
  if (x) setDot("extsection", x.studentsSeen > 0);
  if (g) { setDot("sec-google", g.clientId); setupState("sec-google", g.clientId); }
  if (d) { setDot("sec-directory", d.configured); setupState("sec-directory", d.configured); }
  if (sec) setDot("sec-security", (SHOW_VERIFIED_SIGNIN && sec.verifyMode !== "off") || sec.deviceKeys);
  if (c) { setDot("sec-concerning", c.enabled); setupState("sec-concerning", c.enabled); }
  if (b) setDot("sec-backups", b.enabled);
}

// ---- School and Server ----
let curKey = "", keyShown = false;
const renderKey = () => { $("skey").textContent = keyShown ? curKey : "••••••••"; $("skeyshow").textContent = keyShown ? "Hide" : "Show"; };
// School and Server sections (GET/PUT /api/settings/server). A value set in the server's .env / Docker environment
// wins and is shown read-only (lockedByEnvironment), see server/src/config.ts. The student key is the shared secret
// the extension shows when it connects (the studentKey in the Google Admin policy).
async function loadServerSettings() {
  const s = await api("GET", "/api/settings/server");
  $("sschool").value = s.schoolName; $("snotice").value = s.signinNotice || ""; $("slook").value = s.defaultLook || "light";
  $("surl").value = s.publicUrl; curKey = s.studentKey; renderKey();
  $("sschool").disabled = s.lockedByEnvironment.schoolName;
  $("surl").disabled = s.lockedByEnvironment.publicUrl;
  $("surl").title = s.lockedByEnvironment.publicUrl ? "Set in the server's .env / Docker settings; change it there." : "";
  $("skeyrotate").disabled = s.lockedByEnvironment.studentKey;
  $("skeyrotate").title = s.lockedByEnvironment.studentKey ? "The key is set in the server's .env / Docker settings; change it there." : "";
  setDot("sec-school", s.schoolName); setDot("sec-server", s.publicUrl);
  dirty = false;
}
$("schoolsave").onclick = async () => {
  try {
    const s = await api("PUT", "/api/settings/server", { ...($("sschool").disabled ? {} : { schoolName: $("sschool").value }),
      signinNotice: $("snotice").value, defaultLook: $("slook").value });
    localStorage.setItem("schoolLook", s.defaultLook); applyLook();
    setDot("sec-school", s.schoolName); saved("schoolmsg");
  } catch (err) { failed("schoolmsg", err); }
};
// Uploading the school logo: the picture is sent as a data: URL (PUT /api/settings/logo) and shows at once.
$("logofile").onchange = () => {
  const f = $("logofile").files[0];
  if (!f) return;
  if (f.size > 512 * 1024) { $("logofile").value = ""; return failed("logomsg", new Error("That picture is too big. Use one under 512 KB.")); }
  const rd = new FileReader();
  rd.onload = async () => {
    try { const x = await api("PUT", "/api/settings/logo", { dataUrl: rd.result }); applyLogo(x.logoVersion); saved("logomsg", "Logo saved."); }
    catch (err) { failed("logomsg", err); }
    $("logofile").value = "";
  };
  rd.readAsDataURL(f);
};
$("logoremove").onclick = async () => {
  if (!confirm("Remove the school logo and go back to the red box?")) return;
  try { await api("DELETE", "/api/settings/logo"); applyLogo(0); saved("logomsg", "Removed."); } catch (err) { failed("logomsg", err); }
};
$("serverform").onsubmit = (e) => { e.preventDefault(); $("serversave").click(); };
$("serversave").onclick = async () => {
  if ($("surl").disabled) return saved("smsg", "Nothing to save: the address is set in the server's environment.");
  try { const s = await api("PUT", "/api/settings/server", { publicUrl: $("surl").value }); setDot("sec-server", s.publicUrl); saved("smsg"); }
  catch (err) { failed("smsg", err); }
};
$("skeyshow").onclick = () => { keyShown = !keyShown; renderKey(); };
$("skeyrotate").onclick = async () => {
  if (!confirm("Make a new student key?\n\nEvery Chromebook will stop connecting until you put the new key into the extension's policy in Google Admin. Only do this if the key may have leaked, or when you are ready to update the policy.")) return;
  try {
    const s = await api("POST", "/api/settings/student-key/rotate", {});
    curKey = s.studentKey; keyShown = true; renderKey(); $("smsg").className = "muted"; $("smsg").textContent = "New key created. Update the Google Admin policy with it."; showErr();
  } catch (e) { showErr(e); }
};

// ---- Chromebooks: install help and health ----
// Chromebooks section: where the extension is published and the exact JSON policy to paste into Google Admin
// (built by the server, server/src/extension.ts). With forBanner it only decides whether to show the "install the
// extension" banner at the top (hidden once any student has connected, or when dismissed in this browser).
async function loadExtensionSettings(forBanner) {
  const x = await api("GET", "/api/settings/extension");
  if (forBanner) {
    const gone = localStorage.getItem("bannerDismissed:" + me.email) === "1";
    $("extbanner").classList.toggle("hidden", x.studentsSeen > 0 || gone);
    return;
  }
  setDot("extsection", x.studentsSeen > 0);
  $("extdetails").classList.add("hidden");
  if (!x.configured) {
    $("extstate").textContent = "This server doesn't know where the extension is published yet. Set EXTENSION_ID and EXTENSION_UPDATE_URL in the server's .env, or see deploy/EXTENSION.md to host your own copy.";
  } else if (!x.policy) {
    $("extstate").textContent = "Enter your server's https address under Server and save it; then the exact policy to paste appears here.";
  } else {
    $("extstate").textContent = "Install the extension from Google Admin, then check each Chromebook is connected.";
    $("extid").textContent = x.id; $("exturl").textContent = x.updateUrl;
    $("extpolicy").value = JSON.stringify(x.policy, null, 2);
    $("extdetails").classList.remove("hidden");
  }
  $("extconnected").textContent = x.connected.length
    ? x.connected.map((c) => `${c.count} on ${c.version}`).join(", ")
    : "none connected right now";
}
async function loadChromebooks() { await loadExtensionSettings(); await loadHealth(); }
document.querySelectorAll(".copy").forEach((b) => b.onclick = async () => {
  const src = $(b.dataset.from);
  await navigator.clipboard.writeText(src.value ?? src.textContent);
  b.textContent = "Copied"; setTimeout(() => (b.textContent = "Copy"), 1500);
});
$("extbannerbtn").onclick = () => { showView("settings"); showSection("extsection", true); };
$("extbannerx").onclick = () => { localStorage.setItem("bannerDismissed:" + me.email, "1"); $("extbanner").classList.add("hidden"); };
const gb = (n) => (n >= 1e9 ? Math.round(n / 1e8) / 10 + " GB" : Math.round(n / 1e6) + " MB");
// The health table: one row per student whose extension ever connected, online or not (server: extversions.ts and
// studentHealth in index.ts). Offline rows show the last version and when it was last heard from; online rows add the
// "health" reports the extension sends every 30 seconds (sendHealth in extension/background.js). "Behind" = older
// than the newest version any student runs. "Recent errors" is that Chromebook's recentErrors list: start there
// when one Chromebook misbehaves.
let hlthData = null;
async function loadHealth() {
  const box = $("hlthbox");
  box.textContent = "Loading…";
  try {
    hlthData = await api("GET", "/api/settings/chromebooks");
    renderHealth();
  } catch (e) { box.textContent = e.message; }
}
function renderHealth() {
  const box = $("hlthbox"), d = hlthData;
  if (!d) return;
  const behind = d.rows.filter((r) => r.behind).length, online = d.rows.filter((r) => r.online).length;
  $("hlthsum").textContent = d.rows.length
    ? `${d.rows.length} students, ${online} online. Newest version: ${d.latest || "unknown"}. ${behind ? behind + " behind." : "All up to date."}`
    : "";
  const rows = $("hlthbehind").checked ? d.rows.filter((r) => r.behind) : d.rows;
  if (!d.rows.length) return void (box.textContent = "No Chromebook has connected yet.");
  if (!rows.length) return void (box.textContent = "Every Chromebook runs the newest version.");
  const mins = (s) => (s >= 3600 ? Math.round(s / 360) / 10 + " h" : Math.max(1, Math.round(s / 60)) + " min");
  const ago = (t) => { const s = (Date.now() - t) / 1000; return s < 86400 ? mins(s) + " ago" : new Date(t).toLocaleDateString(); };
  const t = el("table", { className: "hlth" },
    el("tr", {}, ...["Student", "Extension", "Last seen", ...(SHOW_VERIFIED_SIGNIN ? ["Sign-in"] : []), "Status", "Battery", "Hardware", "Recent errors"].map((h) => el("th", {}, h))));
  const signin = (r) => (SHOW_VERIFIED_SIGNIN ? [el("td", {}, r.online ? (r.verified ? "verified" : "—") : "")] : []);
  for (const r of rows) {
    const h = r.health;
    const ver = el("td", { className: r.behind ? "bad" : "" }, r.version, r.behind ? el("span", { className: "tag", style: "margin-left:.4rem" }, "behind") : "");
    const seen = el("td", {}, r.online ? "online " + mins((Date.now() - r.connectedAt) / 1000) : ago(r.lastSeen));
    seen.title = new Date(r.online ? r.connectedAt : r.lastSeen).toLocaleString();
    if (!r.online) {
      t.append(el("tr", { className: "offline" }, el("td", {}, r.email), ver, seen, ...signin(r), el("td", { className: "muted" }, "offline"), el("td", {}, ""), el("td", {}, ""), el("td", {}, "")));
      continue;
    }
    const bits = !h ? ["(no report yet)"] : [r.idle === "active" ? "active" : r.idle, h.locked && "locked", h.rules && "rules: " + h.rules, h.oneTab && "one tab", h.muted && "muted"].filter(Boolean);
    const errs = h && h.errors.length ? h.errors.map((e) => `${clock(e.at)} ${e.what}`).join(" • ") : "";
    const b = h && h.battery ? `${Math.round(h.battery.level * 100)}%${h.battery.charging ? " ⚡" : ""}` : "";
    const hardware = h ? [h.model, h.cpu && `${h.cpu.cores} cores`, h.mem && `${gb(h.mem.free)} / ${gb(h.mem.total)} memory free`, h.storage && `${gb(h.storage.free)} / ${gb(h.storage.total)} storage free`].filter(Boolean).join(", ") : "";
    t.append(el("tr", {}, el("td", {}, r.email), ver, seen, ...signin(r),
      el("td", {}, bits.join(", ")), el("td", { className: h && h.battery && !h.battery.charging && h.battery.level <= 0.2 ? "bad" : "" }, b), el("td", {}, hardware),
      el("td", { className: errs ? "bad" : "" }, errs || "none")));
  }
  box.replaceChildren(t);
}
$("hlthbehind").onchange = renderHealth;
// "Check for updates now": connected Chromebooks (extension 0.17.2+) ask Chrome for a new version right away and
// reload into it; older ones keep Chrome's own schedule (every few hours, or a restart).
$("hlthupdate").onclick = async () => {
  const b = $("hlthupdate");
  b.disabled = true;
  try {
    const r = await api("POST", "/api/settings/chromebooks/check-update");
    $("hlthsum").textContent = `Asked ${plural(r.asked, "connected Chromebook")} to check for an update now.` +
      (r.old ? ` ${plural(r.old, "Chromebook")} on a version older than ${r.needs} can't do this yet and will update on their own schedule (or when restarted).` : "") +
      " Refresh in a minute or two to see new versions.";
  } catch (e) { $("hlthsum").textContent = e.message; }
  setTimeout(() => (b.disabled = false), 5000);
};
$("hlthbtn").onclick = () => loadChromebooks().catch(showErr);

// ---- Sign-in (Google) ----
// Google sign-in for teachers (GET/PUT /api/settings/google). Empty client ID = Google sign-in off.
async function loadGoogleSettings() {
  const g = await api("GET", "/api/settings/google");
  $("gclient").value = g.clientId; $("gdomain").value = g.domain;
  const locked = g.lockedByEnvironment.clientId || g.lockedByEnvironment.domain;
  $("gclient").disabled = $("gdomain").disabled = locked;
  $("gmsg").className = "muted";
  $("gmsg").textContent = locked ? "Set in the server's environment (.env / Docker); change it there." : (g.clientId ? "Google sign-in is on." : "Google sign-in is off.");
  setDot("sec-google", g.clientId); setupState("sec-google", g.clientId);
  dirty = false;
}
$("googleform").onsubmit = (e) => { e.preventDefault(); $("googlesave").click(); };
$("googlesave").onclick = async () => {
  try { await api("PUT", "/api/settings/google", { clientId: $("gclient").value, domain: $("gdomain").value }); showErr(); await loadGoogleSettings(); saved("gmsg", $("gclient").value ? "Saved. Google sign-in is on." : "Saved. Google sign-in is off."); }
  catch (err) { failed("gmsg", err); }
};

// ---- Google directory sync ----
let dirOus = [], dirSel = { studentOus: new Set(), teacherOus: new Set() };
const fmtTime = (t) => new Date(t).toLocaleString();
// The org unit tree with tick boxes, for choosing which Google OUs are students and which are teachers. Ticking a
// parent ticks everything under it, because the server treats a parent as including its children.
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
// Google directory sync status (server/src/directory.ts): whether a service-account key is uploaded, the admin email
// it acts as, and how the last sync went. "FAILED — ..." here is the message to look up first when a sync breaks.
function renderDirState(d) {
  const st = d.status, k = d.key;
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
  $("dirstate").textContent = !d.configured
    ? "Not set up yet: open “Connection” above."
    : st ? `Last sync ${fmtTime(st.at)}: ${st.ok ? `${st.students} students, ${st.teachers} teachers` : "FAILED — " + st.message}` : "Never synced.";
  $("dirload").disabled = !d.configured;
  setDot("sec-directory", d.configured); setupState("sec-directory", d.configured);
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
const saveDir = () => api("PUT", "/api/directory/settings", { studentOus: [...dirSel.studentOus], teacherOus: [...dirSel.teacherOus] });
$("dirsave").onclick = async () => {
  try { await saveDir(); showErr(); $("dirmsg").textContent = "Selection saved."; } catch (e) { showErr(e); }
};
$("dirsync").onclick = async () => {
  $("dirmsg").textContent = "Syncing…"; $("dirsync").disabled = true;
  try {
    await saveDir();
    const r = await api("POST", "/api/directory/sync", {});
    showErr(); $("dirmsg").textContent = `Done: ${r.students} students, ${r.teachers} teachers.`;
    loadDirSettings();
  } catch (e) { $("dirmsg").textContent = ""; showErr(e); }
  $("dirsync").disabled = false;
};

// ---- Security: verified sign-in and device keys ----
// Security section (server/src/security.ts): verified sign-in (off / warn / required, and the Google client ID the
// extension uses), and per-Chromebook device keys with open/closed registration. The redirect address shown is the
// one to register with Google for the extension (deploy/VERIFIED-SIGNIN.md).
async function loadSecurity() {
  const s = await api("GET", "/api/settings/security");
  $("secredirect").textContent = s.extensionId ? `https://${s.extensionId}.chromiumapp.org/` : "(set the server address first, then reload this page)";
  $("secmode").value = s.verifyMode; $("secclient").value = s.verifyClientId;
  $("devkeys").checked = s.deviceKeys; $("devenroll").checked = s.enrollmentOpen;
  setDot("sec-security", (SHOW_VERIFIED_SIGNIN && s.verifyMode !== "off") || s.deviceKeys);
  await loadDeviceKeys();
  dirty = false;
}
$("secform").onsubmit = (e) => { e.preventDefault(); $("secsave").click(); };
$("secsave").onclick = async () => {
  try {
    // Hidden: save only the mode, as off, and keep the client ID that is stored so it is still there later.
    await api("PUT", "/api/settings/security", SHOW_VERIFIED_SIGNIN ? { verifyMode: $("secmode").value, verifyClientId: $("secclient").value } : { verifyMode: "off" });
    await api("PUT", "/api/settings/security", { deviceKeys: $("devkeys").checked, enrollmentOpen: $("devenroll").checked });
    setDot("sec-security", (SHOW_VERIFIED_SIGNIN && $("secmode").value !== "off") || $("devkeys").checked);
    await loadDeviceKeys();
    saved("secmsg");
  } catch (err) { failed("secmsg", err); }
};
// Registered Chromebooks (device keys). Block = that Chromebook is refused (close code 4411); Remove = forget it, so
// it registers again next time if registration is open.
async function loadDeviceKeys() {
  const rows = await api("GET", "/api/settings/device-keys");
  const when = (t) => new Date(t).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  $("devlist").replaceChildren(...(rows.length ? rows.map((r) => el("tr", {},
    el("td", {}, r.email + (r.revoked ? "  (blocked)" : "")), el("td", {}, (r.hw || r.deviceId).slice(0, 16)), el("td", {}, when(r.createdAt)), el("td", {}, when(r.lastSeen)),
    el("td", { className: "actions" },
      ...(r.revoked ? [] : [el("button", { type: "button", className: "small", onclick: async () => { try { await api("POST", `/api/settings/device-keys/${r.id}/revoke`); await loadDeviceKeys(); } catch (e) { showErr(e); } } }, "Block")]),
      el("button", { type: "button", className: "small quiet", title: "Forget this registration; that Chromebook registers again next time (if registration is open)",
        onclick: async () => { try { await api("DELETE", `/api/settings/device-keys/${r.id}`); await loadDeviceKeys(); } catch (e) { showErr(e); } } }, "Remove"))))
    : [el("tr", {}, el("td", { colSpan: 5, className: "muted" }, "No Chromebooks registered."))]));
}

// ---- Screen pictures (how often / how big / how sharp) ----
const SCREEN_KEYS = ["thumbMs", "thumbWidth", "thumbQuality", "fullMs", "fullWidth", "fullQuality"];
let screenPresets = {};
const screenFields = (v) => { for (const k of SCREEN_KEYS) $("sc-" + k).value = k.endsWith("Ms") ? v[k] / 1000 : v[k]; showScreenEstimate(); };
const readScreen = () => Object.fromEntries(SCREEN_KEYS.map((k) => [k, k.endsWith("Ms") ? Math.round(Number($("sc-" + k).value) * 1000) : Number($("sc-" + k).value)]));
// A rough "pictures per second" figure for the chosen rates, to help an admin see the load before saving.
function showScreenEstimate() {
  const v = readScreen();
  if (!(v.thumbMs > 0) || !(v.fullMs > 0)) return ($("sc-estimate").textContent = "");
  const rate = (n) => Math.round((n * 1000) / v.thumbMs + 1000 / v.fullMs);
  $("sc-estimate").textContent = `Watching one class of 30 makes about ${rate(30)} pictures a second; a school of 1000 Chromebooks all watched at once, about ${rate(1000)}.`;
}
// Screen pictures section (server/src/screen.ts): rate, width and JPEG quality for thumbnails and the zoomed
// student. Saved values reach watched Chromebooks at once in a {type:"monitor"} message.
async function loadScreen() {
  const v = await api("GET", "/api/settings/screen");
  screenPresets = v.presets; screenFields(v); dirty = false;
}
for (const b of document.querySelectorAll("#sec-screen [data-preset]")) b.onclick = () => { screenFields(screenPresets[b.dataset.preset]); dirty = true; };
for (const k of SCREEN_KEYS) $("sc-" + k).addEventListener("input", showScreenEstimate);
$("scsave").onclick = async () => {
  try { const v = await api("PUT", "/api/settings/screen", readScreen()); screenPresets = v.presets; screenFields(v); saved("scmsg", "Saved. Chromebooks that are being watched switch over right away."); }
  catch (err) { failed("scmsg", err); }
};

// ---- Safety alerts (concerning content) ----
const termsToText = (t) => Object.entries(t).map(([cat, words]) => `[${cat}]\n${words.join("\n")}`).join("\n\n");
// The word-list box uses a simple text format: a "[category]" line, then one word or phrase per line.
// termsToText()/textToTerms() convert between that and { category: [words] }.
function textToTerms(text) {
  const out = {}; let cat = null;
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*\[(.+)\]\s*$/);
    if (m) { cat = m[1].trim(); out[cat] = out[cat] || []; }
    else if (cat && line.trim()) out[cat].push(line.trim());
  }
  return out;
}
// Safety alerts section (server/src/concerning.ts): on/off, whether page titles are checked too, how long alerts are
// kept, the word lists typed here, and imported lists (loadConcernSources).
async function loadConcerningSettings() {
  const c = await api("GET", "/api/settings/concerning");
  $("conon").checked = c.enabled; $("contitles").checked = c.includeTitles; $("condays").value = c.retentionDays;
  $("conterms").value = termsToText(c.terms);
  setDot("sec-concerning", c.enabled); setupState("sec-concerning", c.enabled);
  $("cscats").replaceChildren(...Object.keys(c.terms).map((k) => el("option", { value: k })));
  await loadConcernSources();
  await loadPrompts();
  await loadEmailSender();
  await loadAiCheck();
  dirty = false;
}
// How long a history is kept (server/src/keep.ts): 0 = forever.
function keepOptions(sel, choices, now) {
  const all = choices.includes(now) ? choices : [...choices, now];
  sel.replaceChildren(...all.map((d) => el("option", { value: String(d), textContent: !d ? "Forever" : d % 365 === 0 ? `${d / 365} year${d === 365 ? "" : "s"}` : `${d} days` })));
  sel.value = String(now);
}
// ---- AI chatbot prompts (server/src/prompts.ts; off by default, needs a student/parent disclosure first) ----
async function loadPrompts() {
  const p = await api("GET", "/api/settings/prompts");
  keepOptions($("prdays"), p.keepChoices, p.keepDays);
  $("pron").checked = p.enabled; $("prver").textContent = p.extensionVersion;
  $("prsites").textContent = `Sites: ${p.sites.join(", ")}.`;
  $("prcount").textContent = p.enabled || p.kept ? `Last 7 days: ${p.lastWeek} message${p.lastWeek === 1 ? "" : "s"}, ${p.flaggedLastWeek} flagged. Kept in all: ${p.kept.toLocaleString()}${p.firstAt ? ` since ${new Date(p.firstAt).toLocaleDateString()}` : ""}.` : "";
}
$("prsave").onclick = async () => {
  const on = $("pron").checked;
  try {
    const before = await api("GET", "/api/settings/prompts"), was = before.enabled;
    if (on && !was && !confirm("Have students and parents been told that messages sent to AI chatbots on school Chromebooks are recorded, kept and checked for safety?\n\nOnly turn this on if they have.")) return;
    const keep = Number($("prdays").value) || 0;
    if (keep && keep !== before.keepDays && !confirm(`Delete AI chatbot messages older than ${keep} days? Messages that are part of a safety alert stay.`)) return;
    await api("PUT", "/api/settings/prompts", { enabled: on, keepDays: keep });
    await loadPrompts();
    saved("prmsg", on ? "Saved. Chromebooks with extension 0.23.0 or later start within moments." : "Saved.");
  } catch (err) { failed("prmsg", err); }
};
// ---- Alert emails: the sender account (server/src/alert-email.ts). The app password is write-only. ----
const TIMING_TEXT = (r) => (r.timing === "now" ? "Right away" : r.timing === "15m" ? "Every 15 min" : `Daily ${r.dailyAt}`) + (r.quietOn ? " (quiet hours)" : "");
async function loadEmailSender() {
  const e = await api("GET", "/api/settings/email");
  $("emhost").textContent = `${e.host}:${e.port}`;
  $("emfrom").value = e.from; $("emfrom").disabled = e.fromFromEnv; $("emname").value = e.fromName; $("empass").value = "";
  $("empassstate").textContent = e.passwordFromEnv ? "Password set on the server" : e.passwordSet ? "Password saved" : "No password yet";
  $("empassclear").classList.toggle("hidden", !e.passwordSet || e.passwordFromEnv);
  $("emzone").value = e.timeZone;
  if (!$("emzones").children.length && Intl.supportedValuesOf) $("emzones").replaceChildren(...Intl.supportedValuesOf("timeZone").map((z) => el("option", { value: z })));
  $("emwho").replaceChildren(...(e.recipients.length ? e.recipients.map((r) => el("tr", {},
    el("td", {}, `${r.name || r.email}${r.address !== r.email ? ` (${r.address})` : ""}${r.role === "admin" ? " · admin" : ""}`),
    el("td", {}, r.which === "high" ? "High only" : "Every alert"), el("td", {}, TIMING_TEXT(r)),
    el("td", {}, r.lastSent ? fmtTime(r.lastSent) : "none yet"), el("td", {}, String(r.waiting)),
    el("td", { className: r.lastError ? "err" : "muted" }, r.lastError || ""))) :
    [el("tr", {}, el("td", { colSpan: 6, className: "muted" }, "Nobody has turned on alert emails yet. Each person does it on the Alerts page."))]));
}
$("emsave").onclick = async () => {
  try {
    const body = { fromName: $("emname").value, timeZone: $("emzone").value.trim() };
    if (!$("emfrom").disabled) body.from = $("emfrom").value.trim();
    if ($("empass").value.trim()) body.password = $("empass").value;
    await api("PUT", "/api/settings/email", body);
    await loadEmailSender();
    saved("emmsg");
  } catch (err) { failed("emmsg", err); }
};
$("empassclear").onclick = async () => {
  if (!confirm("Remove the saved app password? No alert emails go out until a new one is saved.")) return;
  try { await api("PUT", "/api/settings/email", { clearPassword: true }); await loadEmailSender(); saved("emmsg", "Password removed."); } catch (err) { failed("emmsg", err); }
};
$("emtest").onclick = async () => {
  $("emmsg").className = "muted"; $("emmsg").textContent = "Sending…";
  try {
    const r = await api("POST", "/api/settings/email/test", { to: $("emtestto").value.trim() || undefined });
    saved("emmsg", `Test sent to ${r.to}. Check that inbox (and spam).`);
  } catch (err) { failed("emmsg", err); }
};
// ---- AI check of searches (server/src/ai-check.ts) ----
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
async function loadAiCheck() {
  const a = await api("GET", "/api/settings/concerning/ai");
  $("aisearchoff").classList.toggle("hidden", a.searchesOn);
  $("aiprov").replaceChildren(...a.providers.map((p) => el("option", { value: p.key, textContent: p.label, selected: p.key === a.provider })));
  $("aikey").value = "";
  $("aikeystate").textContent = a.keyFromEnv ? `Key set on the server (…${a.keyEnds})` : a.keySet ? `Key set (…${a.keyEnds})` : "No key set";
  $("aikeyclear").classList.toggle("hidden", !a.keySet || a.keyFromEnv);
  document.querySelectorAll('input[name="aiwhere"]').forEach((r) => { r.checked = r.value === a.localWhere; });
  $("aithisurl").textContent = `(${a.thisServerUrl})`;
  $("aiurl").value = a.localUrl; $("aiapi").value = a.localApi; $("aimodel").value = a.localModel; $("ailkey").value = "";
  $("ailkeystate").textContent = a.localKeySet ? `Key set (…${a.localKeyEnds})` : "";
  $("ailkeyclear").classList.toggle("hidden", !a.localKeySet);
  $("aifindout").textContent = "";
  aiShowFields();
  $("aithr").value = Math.round(a.threshold * 100);
  $("aievery").value = a.everyMinutes;
  $("aistart").value = a.start; $("aiend").value = a.end; $("aitz").value = a.timeZone === "UTC" ? Intl.DateTimeFormat().resolvedOptions().timeZone : a.timeZone; // a Docker server says UTC
  $("aicats").replaceChildren(el("span", {}, "Alert on: "), ...a.categoryList.map((c) =>
    el("label", { className: "switch" }, el("input", { type: "checkbox", value: c.key, checked: a.categories.includes(c.key) }), " " + c.label)));
  $("aidays").replaceChildren(...DAYS.map((d, i) => el("label", { className: "small" }, el("input", { type: "checkbox", value: String(i), checked: a.days.includes(i) }), d)));
  await loadAiBatches();
}
async function loadAiBatches() {
  const list = await api("GET", "/api/settings/concerning/ai/batches?limit=50");
  $("aibatches").replaceChildren(...(list.length ? list.flatMap((b) => {
    const text = el("tr", { className: "hidden" }, el("td", { colSpan: 5 }, el("pre", { style: "white-space:pre-wrap;margin:0", textContent: b.sent.join("\n") })));
    const show = el("button", { className: "small", textContent: "Show text" });
    show.onclick = () => { text.classList.toggle("hidden"); show.textContent = text.classList.contains("hidden") ? "Show text" : "Hide text"; };
    return [el("tr", {},
      el("td", {}, new Date(b.at).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + (b.kind === "try" ? " (try)" : "")),
      el("td", {}, b.kind === "prompts" ? `${b.searches} chatbot` : String(b.searches)), el("td", {}, b.kind === "prompts" ? "text not kept" : `${b.sent.length} different`),
      el("td", {}, b.error ? el("span", { className: "err" }, `Failed: ${b.error}`) : String(b.flagged)),
      el("td", { className: "actions" }, show)), text];
  }) : [el("tr", {}, el("td", { colSpan: 5 }, "Nothing has been sent yet."))]));
}
const aiWhere = () => document.querySelector('input[name="aiwhere"]:checked')?.value || "this-server";
function aiShowFields() {
  const local = $("aiprov").value === "local";
  $("ailocal").classList.toggle("hidden", !local);
  $("aikeyrow").classList.toggle("hidden", $("aiprov").value !== "openai-moderation");
  $("aiotherrow").classList.toggle("hidden", aiWhere() !== "other");
  // "This server" is Ollama (LOCAL_AI_URL); another computer can be either kind.
  if (aiWhere() !== "other") $("aiapi").value = "ollama";
}
$("aiprov").onchange = aiShowFields;
document.querySelectorAll('input[name="aiwhere"]').forEach((r) => { r.onchange = aiShowFields; });
const aiLocalBody = () => ({ localWhere: aiWhere(), localUrl: $("aiurl").value.trim(), localApi: $("aiapi").value, localModel: $("aimodel").value.trim() || "qwen3:4b", localKey: $("ailkey").value });
$("aifind").onclick = async () => {
  $("aifindout").textContent = "Checking…";
  try {
    const r = await api("POST", "/api/settings/concerning/ai/local-models", aiLocalBody());
    $("aimodels").replaceChildren(...r.models.map((m) => el("option", { value: m })));
    const want = $("aimodel").value.trim();
    $("aifindout").replaceChildren(el("span", {}, `Connected to ${r.url}: ${r.models.length} model${r.models.length === 1 ? "" : "s"} (${r.models.join(", ") || "none yet"}). `),
      want && !r.models.includes(want) && !r.models.includes(`${want}:latest`) ? el("b", { className: "err" }, `${want} isn't on it yet.`) : "");
  } catch (err) { $("aifindout").replaceChildren(el("span", { className: "err" }, err.message || String(err))); }
};
$("ailkeyclear").onclick = async () => {
  try { await api("PUT", "/api/settings/concerning/ai", { clearLocalKey: true }); await loadAiCheck(); } catch (err) { failed("aimsg", err); }
};
const aiBody = () => ({
  ...aiLocalBody(),
  provider: $("aiprov").value, key: $("aikey").value, threshold: (Number($("aithr").value) || 50) / 100, everyMinutes: Number($("aievery").value) || 15,
  categories: [...$("aicats").querySelectorAll("input:checked")].map((x) => x.value),
  days: [...$("aidays").querySelectorAll("input:checked")].map((x) => Number(x.value)),
  start: $("aistart").value, end: $("aiend").value, timeZone: $("aitz").value.trim(),
});
$("aisave").onclick = async () => {
  try { await api("PUT", "/api/settings/concerning/ai", aiBody()); await loadAiCheck(); saved("aimsg", "Saved."); } catch (err) { failed("aimsg", err); }
};
$("aikeyclear").onclick = async () => {
  if (!confirm("Remove the API key? The AI check stops until a new one is set.")) return;
  try { await api("PUT", "/api/settings/concerning/ai", { clearKey: true }); await loadAiCheck(); } catch (err) { failed("aimsg", err); }
};
$("airun").onclick = async () => {
  $("airun").disabled = true;
  try {
    const r = await api("POST", "/api/settings/concerning/ai/run");
    if (r.error) failed("aimsg", new Error(r.error));
    else saved("aimsg", r.searches ? `Checked ${r.searches} searches (${r.sent} different). ${r.flagged} flagged.` : "No new searches to check.");
    await loadAiBatches();
  } catch (err) { failed("aimsg", err); }
  $("airun").disabled = false;
};
$("aitry").onclick = async () => {
  try {
    const r = await api("POST", "/api/settings/concerning/ai/try", { text: $("aitrytext").value });
    $("aitryout").replaceChildren(el("div", {}, "Sent: ", el("code", { textContent: r.sent }), r.flagged ? el("b", { className: "err" }, ` → would alert (${r.flagged})`) : " → no alert"),
      el("div", {}, r.scores.map((x) => `${x.label} ${Math.round(x.score * 100)}%${x.on ? "" : " (not alerting)"}`).join(" · ")));
    await loadAiBatches();
  } catch (err) { $("aitryout").replaceChildren(el("span", { className: "err" }, err.message || String(err))); }
};
// Imported word lists (see concerning.ts)
async function loadConcernSources() {
  const list = await api("GET", "/api/settings/concerning/sources");
  if (!list.length) return $("consources").replaceChildren(el("p", { className: "muted" }, "No imported lists yet."));
  $("consources").replaceChildren(el("table", { className: "list" },
    el("thead", {}, el("tr", {}, ...["List", "Heading", "Words", "From", ""].map((h) => el("th", {}, h)))),
    el("tbody", {}, ...list.map((x) => {
      const view = el("button", { className: "small", textContent: "View" });
      view.onclick = async () => {
        try { const r = await api("GET", `/api/settings/concerning/sources/${x.id}`); alert(`${x.name} (${r.words.length} words):\n\n${r.words.slice(0, 400).join(", ")}${r.words.length > 400 ? " …" : ""}`); }
        catch (e) { showErr(e); }
      };
      const again = x.url ? el("button", { className: "small", textContent: "Refresh now" }) : null;
      if (again) again.onclick = async () => { again.disabled = true; try { await api("POST", `/api/settings/concerning/sources/${x.id}/refresh`); await loadConcernSources(); } catch (e) { showErr(e); } };
      const del = el("button", { className: "quiet small", textContent: "Remove" });
      del.onclick = async () => {
        if (!confirm(`Remove ${x.name}? Its words stop being checked.`)) return;
        try { await api("DELETE", `/api/settings/concerning/sources/${x.id}`); await loadConcernSources(); } catch (e) { showErr(e); }
      };
      const from = x.url
        ? el("span", {}, el("a", { href: x.url, target: "_blank", rel: "noopener", textContent: new URL(x.url).hostname }),
          x.updatedAt ? ` · updated ${new Date(x.updatedAt).toLocaleDateString()}` : "",
          x.status === "error" ? el("span", { className: "err" }, ` · last download failed: ${x.error}`) : "")
        : "Pasted or uploaded";
      return el("tr", {}, el("td", {}, el("b", {}, x.name)), el("td", {}, x.category), el("td", {}, String(x.count)), el("td", {}, from),
        el("td", { className: "actions" }, view, again, del));
    }))));
}
$("csfile").onchange = async () => {
  const f = $("csfile").files[0];
  if (!f) return;
  if (f.size > 2_000_000) { $("csfile").value = ""; return failed("csmsg", new Error("That file is too big (2 MB at most).")); }
  $("cstext").value = await f.text();
  if (!$("csname").value) $("csname").value = f.name.replace(/\.[a-z]+$/i, "");
};
$("csadd").onclick = async () => {
  $("csadd").disabled = true;
  try {
    const src = await api("POST", "/api/settings/concerning/sources", { name: $("csname").value, category: $("cscat").value, url: $("csurl").value, text: $("cstext").value });
    for (const id of ["csname", "cscat", "csurl", "cstext", "csfile"]) $(id).value = "";
    await loadConcernSources();
    if (src.status === "error") failed("csmsg", new Error(`Added, but the download failed: ${src.error}`));
    else saved("csmsg", `Added ${src.count} words to ${src.category}.`);
  } catch (err) { failed("csmsg", err); }
  $("csadd").disabled = false;
};
$("consave").onclick = async () => {
  try {
    await api("PUT", "/api/settings/concerning", { enabled: $("conon").checked, includeTitles: $("contitles").checked,
      retentionDays: Number($("condays").value) || 90, terms: textToTerms($("conterms").value) });
    setDot("sec-concerning", $("conon").checked);
    saved("conmsg", "Saved. Chromebooks pick up the new lists within moments.");
  } catch (err) { failed("conmsg", err); }
};
$("conlog").onclick = async () => {
  try {
    const rows = await api("GET", "/api/concerning?limit=200");
    $("conlist").replaceChildren(...(rows.length ? rows.map((r) => el("tr", {},
      el("td", {}, new Date(r.at).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })),
      el("td", {}, r.email), el("td", {}, r.className || ""), el("td", {}, r.category), el("td", {}, r.source === "ai" ? `${r.term} (AI check)` : r.source === "prompt" ? `${r.term} (AI chatbot prompt)` : `${r.term} (${r.source})`),
      el("td", { title: r.url }, (r.title || r.url).slice(0, 70)))) : [el("tr", {}, el("td", { colSpan: 6 }, "Nothing has been flagged."))]));
  } catch (e) { showErr(e); }
};

// ---- Backups ----
// Backups section (server/src/backup.ts): where they are kept and the latest ones, each a download link.
function renderBackups(b) {
  $("bknow").disabled = !b.enabled;
  $("bkstate").textContent = b.enabled
    ? `The server saves a copy of its database once a day in ${b.folder} and keeps two weeks of copies. Download one now and then to keep it somewhere else too.`
    : "Automatic backups are turned off on this server (BACKUPS=off).";
  setDot("sec-backups", b.enabled);
  const list = $("bklist"); list.replaceChildren();
  for (const f of b.backups.slice(0, 15)) {
    list.append(el("li", {}, el("a", { href: "/api/settings/backups/" + encodeURIComponent(f.name), textContent: f.name }),
      ` (${Math.max(1, Math.round(f.size / 1024))} KB, ${new Date(f.at).toLocaleString()})`));
  }
  if (b.enabled && !b.backups.length) list.append(el("li", { textContent: "No backups yet. The first one is made about a minute after the server starts." }));
}
async function loadBackups() { renderBackups(await api("GET", "/api/settings/backups")); }
$("bknow").onclick = async () => {
  $("bknow").disabled = true; $("bkmsg").textContent = "Backing up…";
  try { renderBackups(await api("POST", "/api/settings/backups", {})); $("bkmsg").textContent = "Done."; showErr(); }
  catch (e) { $("bkmsg").textContent = ""; showErr(e); $("bknow").disabled = false; }
};

// ---- Activity log ----
const ACT_KINDS = {
  class: "lock,unlock,mute,unmute,rules,rules-off,ruleset-save,ruleset-delete,ruleset-share,open-url,announce,close-tabs,focus-tab,end-class,lock-in,lock-in-release,screenshot",
  blocked: "blocked-site",
  admin: "class-create,class-edit,class-delete,join-code,joined,device-remove,device-rename,user-create,user-remove,user-role,user-password,user-google,settings,screenshot-view,screenshot-delete,watch-only,alert-handled",
};
const ACT_WORDS = {
  lock: "Locked screens", unlock: "Unlocked screens", rules: "Started a mode", "rules-off": "Stopped a mode", mute: "Muted audio", unmute: "Unmuted audio", "ruleset-save": "Saved a mode", "ruleset-delete": "Deleted a mode", "ruleset-share": "Shared a mode", "class-share": "Sent a class to a sub", "focus-tab": "Sent back to a tab", "watch-only": "Switched watch only", "alert-handled": "Marked an alert",
  "open-url": "Opened a page", announce: "Sent a message", sound: "Played a sound", timer: "Started a timer", "close-tabs": "Closed tabs", "end-class": "Ended class", "lock-in": "Locked in Chromebooks", "lock-in-release": "Let go of Chromebooks",
  "blocked-site": "Tried a blocked site", "unblock-allow": "Allowed a requested site", "unblock-deny": "Declined a requested site", "unblock-forward": "Sent a requested site to the admins", "class-create": "Created a class", "class-edit": "Changed a class", "class-groups": "Changed groups",
  "class-delete": "Deleted a class", "join-code": "Put up a join code", joined: "Joined with a code",
  "device-remove": "Removed a Chromebook", "device-rename": "Renamed a Chromebook", "user-create": "Added an account", "user-remove": "Removed an account",
  "user-role": "Changed a role", "user-password": "Set a password", "user-google": "Changed a Google link",
  settings: "Changed settings", "records-export": "Exported history", "records-lookup": "Looked up a student's history", screenshot: "Took a screenshot", "screenshot-view": "Looked at a screenshot", "screenshot-delete": "Deleted a screenshot",
};
let actOldest = null;
// The activity log (GET /api/activity, server/src/activity.ts), 100 rows at a time; more = load the next older 100.
// ACT_KINDS above filters by kind, ACT_WORDS turns action names into words (an unknown action shows its raw name,
// which tells you which code wrote it).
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

// ---- Message log (teacher/student chat, admins only) ----
let clOldest = 0;
// The message log (GET /api/chat-log, server/src/chat.ts) and the permanent archive files (server/src/archive.ts).
// A red line here means writing to the archive failed; the reason comes from the server (archive lastError).
async function loadChatLog(more) {
  const qs = new URLSearchParams({ limit: 100 });
  if ($("clstudent").value.trim()) qs.set("student", $("clstudent").value.trim());
  if (more && clOldest) qs.set("before", clOldest);
  const r = await api("GET", "/api/chat-log?" + qs);
  if (!more) {
    $("clkeep").value = r.keepDays;
    $("clfolder").textContent = r.archive.folder;
    $("clfiles").replaceChildren(...(r.archive.files.length
      ? r.archive.files.map((f) => el("li", {}, el("a", { href: "/api/chat-archive/" + f.name, textContent: f.name }), ` (${f.bytes < 1024 ? f.bytes + " bytes" : Math.round(f.bytes / 1024) + " KB"})`))
      : [el("li", { textContent: "No messages have been sent yet." })]));
    $("clarchiveerr").textContent = r.archive.lastError ? "The last attempt to save a message to the permanent record failed: " + r.archive.lastError + " Fix this right away." : "";
    $("clarchiveerr").classList.toggle("hidden", !r.archive.lastError);
  }
  const rows = r.entries.map((e) => el("tr", {},
    el("td", { textContent: new Date(e.at).toLocaleString(), style: "white-space:nowrap" }),
    el("td", { textContent: e.className || "" }),
    el("td", { textContent: e.student }),
    el("td", { textContent: e.sender === "student" ? "Student" : e.teacher || "Teacher", style: e.sender === "student" ? "color:var(--ok);font-weight:600" : "" }),
    el("td", { textContent: e.text })));
  if (more) $("cllist").append(...rows);
  else {
    $("cllist").replaceChildren(...rows);
    if (!rows.length) $("cllist").append(el("tr", {}, el("td", { colSpan: 5, className: "muted", textContent: "No messages logged." })));
  }
  if (r.entries.length) clOldest = r.entries[r.entries.length - 1].id;
  $("clmore").classList.toggle("hidden", r.entries.length < 100);
}
$("clreload").onclick = () => loadChatLog(false).catch(showErr);
$("clmore").onclick = () => loadChatLog(true).catch(showErr);
$("clstudent").addEventListener("keydown", (e) => { if (e.key === "Enter") loadChatLog(false).catch(showErr); });
$("clsave").onclick = async () => {
  try { await api("PUT", "/api/settings/chat-log", { keepDays: Number($("clkeep").value) }); saved("clmsg"); } catch (err) { failed("clmsg", err); }
};

// ---- Screenshots (admins only): GET /api/screenshots, server/src/screenshots.ts ----
// The list has no pictures in it on purpose: opening one (View) is a separate request that the server logs.
let shOldest = 0;
async function loadShots(more) {
  const qs = new URLSearchParams({ limit: 50 });
  if ($("shstudent").value.trim()) qs.set("student", $("shstudent").value.trim());
  if ($("shteacher").value.trim()) qs.set("teacher", $("shteacher").value.trim());
  if (more && shOldest) qs.set("before", shOldest);
  const r = await api("GET", "/api/screenshots?" + qs);
  if (!more) $("shkeep").value = r.keepDays;
  const rows = r.entries.map((s) => el("tr", {},
    el("td", { textContent: new Date(s.takenAt).toLocaleString(), style: "white-space:nowrap" }),
    el("td", { textContent: s.student }),
    el("td", { textContent: s.teacher }),
    el("td", { textContent: s.className }),
    el("td", { textContent: s.title || s.url, title: s.url, style: "max-width:16rem;overflow-wrap:anywhere" }),
    el("td", { textContent: s.note, className: s.note ? "" : "muted" }, s.note ? null : "(no note)"),
    el("td", { style: "white-space:nowrap" },
      el("button", { type: "button", className: "small", textContent: "View", onclick: () => viewShot(s) }), " ",
      el("button", { type: "button", className: "small quiet", textContent: "Delete", onclick: () => deleteShot(s) }))));
  if (more) $("shlist").append(...rows);
  else {
    $("shlist").replaceChildren(...rows);
    if (!rows.length) $("shlist").append(el("tr", {}, el("td", { colSpan: 7, className: "muted", textContent: "No screenshots." })));
  }
  if (r.entries.length) shOldest = r.entries[r.entries.length - 1].id;
  $("shmore").classList.toggle("hidden", r.entries.length < 50);
}
function viewShot(s) {
  $("shotvtitle").textContent = `${s.student}, ${new Date(s.takenAt).toLocaleString()}`;
  $("shotvimg").src = `/api/screenshots/${s.id}/image`;
  $("shotvdl").href = `/api/screenshots/${s.id}/image?download=1`;
  const row = (k, v) => [el("dt", { textContent: k }), el("dd", { textContent: v || "—" })];
  $("shotvmeta").replaceChildren(
    ...row("Student", s.student), ...row("Taken by", s.teacher), ...row("When", new Date(s.takenAt).toLocaleString()),
    ...row("Class", s.className), ...row("Page", s.title ? `${s.title} (${s.url})` : s.url),
    ...row("Note", s.note ? `${s.note}${s.noteBy && s.noteBy !== s.teacher ? ` (by ${s.noteBy})` : ""}` : ""),
    ...row("Fingerprint", `SHA-256 ${s.sha256}`), ...row("Record", `#${s.id}, ${Math.round(s.bytes / 1024)} KB`));
  $("shotview").classList.remove("hidden");
}
$("shotvclose").onclick = () => { $("shotview").classList.add("hidden"); $("shotvimg").removeAttribute("src"); };
$("shotview").onclick = (e) => { if (e.target === $("shotview")) $("shotvclose").click(); };
async function deleteShot(s) {
  if (!confirm(`Delete the screenshot of ${s.student} from ${new Date(s.takenAt).toLocaleString()}? This can't be undone. The deletion is recorded in the Activity log.`)) return;
  try { await api("DELETE", `/api/screenshots/${s.id}`); await loadShots(false); } catch (err) { showErr(err); }
}
$("shreload").onclick = () => loadShots(false).catch(showErr);
$("shmore").onclick = () => loadShots(true).catch(showErr);
for (const id of ["shstudent", "shteacher"]) $(id).addEventListener("keydown", (e) => { if (e.key === "Enter") loadShots(false).catch(showErr); });
$("shsave").onclick = async () => {
  try { await api("PUT", "/api/settings/screenshots", { keepDays: Number($("shkeep").value) }); saved("shmsg"); } catch (err) { failed("shmsg", err); }
};

// ---------- first-run setup wizard ----------
let setupStep = 1;
const teacherRows = [];
function addTeacherRow() {
  const email = el("input", { type: "email", placeholder: "Email", size: 20 });
  const name = el("input", { placeholder: "Name", size: 16 });
  const pass = el("input", { placeholder: "Password (8+)", size: 13, autocomplete: "off" });
  const force = el("input", { type: "checkbox", checked: true });
  const row = el("div", { className: "row" }, email, name, pass, el("label", { className: "switch" }, force, " must change"));
  teacherRows.push({ email, name, pass, force });
  $("trows").append(row);
}
// The wizard has 5 steps (#s1..#s5 in index.html): setup code, first admin, server address and school, Chromebook
// security, teachers. Only the last step saves anything (POST /api/setup, server/src/setup.ts); an error sends the
// person back to the step it belongs to.
function gotoStep(n) {
  setupStep = n;
  for (let i = 1; i <= 5; i++) $("s" + i).classList.toggle("hidden", i !== n);
  $("setupstep").textContent = n;
  $("sback").classList.toggle("hidden", n === 1);
  $("snext").textContent = n === 5 ? "Finish setup" : "Next";
  $("seterr").textContent = "";
}
// Shown instead of everything else while the server has no admin yet (see start). The setup code is printed in the
// server's log when it starts.
function showSetup() {
  for (const id of ["app", "login", "pwbox"]) $(id).classList.add("hidden");
  $("setupwrap").classList.remove("hidden");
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
    if (SHOW_VERIFIED_SIGNIN && $("wverify").value !== "off" && !/^[\w-]+\.apps\.googleusercontent\.com$/.test($("wclient").value.trim()))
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
      security: { verifyMode: SHOW_VERIFIED_SIGNIN ? $("wverify").value : "off", verifyClientId: SHOW_VERIFIED_SIGNIN ? $("wclient").value.trim() : "", deviceKeys: $("wdevkeys").checked, concerning: $("wconcern").checked },
    });
    $("setupwrap").classList.add("hidden");
    start();
  } catch (e) {
    if (/setup code/i.test(e.message)) { gotoStep(1); err(e.message); }
    else if (/^Admin:/.test(e.message)) { gotoStep(2); err(e.message); }
    else if (/^Security:/.test(e.message)) { gotoStep(4); err(e.message); }
    else if (/address|https/i.test(e.message)) { gotoStep(3); err(e.message); }
    else err(e.message);
  }
};

// ---------- switching between Classes, Modes, Users and Settings ----------
let view = "classes";
// Switches the top-level page (classes, modes, users, settings, filters), loading what that page needs. Screen
// pictures are paused while the live view isn't on screen.
function showView(v) {
  if (view === "settings" && v !== "settings" && !leaveOk()) return;
  if (view === "settings") dirty = false;
  view = v;
  $("classessec").classList.toggle("hidden", v !== "classes" || !!watching);
  $("live").classList.toggle("hidden", v !== "classes" || !watching);
  $("modespanel").classList.toggle("hidden", v !== "modes");
  $("userspanel").classList.toggle("hidden", v !== "users");
  $("adminpanel").classList.toggle("hidden", v !== "settings");
  $("filterspanel").classList.toggle("hidden", v !== "filters");
  $("alertspanel").classList.toggle("hidden", v !== "alerts");
  for (const [id, name] of [["classesbtn", "classes"], ["modesbtn", "modes"], ["usersbtn", "users"], ["settingsbtn", "settings"], ["filtersbtn", "filters"], ["alertsbtn", "alerts"]]) $(id).classList.toggle("on", v === name);
  // Screens are only captured while the live view is actually on screen.
  if (watching && screensOn) {
    if (v !== "classes") closeZoom(false);
    wsSend({ type: "watch", classId: v === "classes" ? watching.id : null });
  }
  if (v === "modes") { modeEdit = null; modeShareId = null; loadModes().catch(showErr); }
  if (v !== "modes") $("modeinvite").classList.add("hidden");
  if (v === "classes" && watching) loadRuleSets().catch(showErr);
  if (v === "users") loadUsers().catch(showErr);
  if (v === "settings") { loadSettingsDots().catch(() => {}); showSection(section, true); }
  if (v === "filters") loadFilters().catch(showErr); // filters.js
  if (v === "alerts") loadAlerts().catch(showErr);
  window.scrollTo(0, 0);
  remember();
}
$("classesbtn").onclick = () => { if (view === "classes" && watching) stopWatching(); showView("classes"); };
$("modesbtn").onclick = () => showView("modes");
$("usersbtn").onclick = () => showView("users");
$("settingsbtn").onclick = () => showView("settings");
$("filtersbtn").onclick = () => showView("filters");
$("alertsbtn").onclick = () => showView("alerts");

// ---------- the browser's Back and Forward buttons ----------
// Every screen is in this one page, so without help the browser sees a single page: Back would leave the site (often
// to the Google sign-in), and a reload would always land on the class list. So each screen change writes where we are
// into the address after "#" as a new history entry (remember), and Back/Forward (popstate) reopen that screen
// (applyRoute). The addresses:
//   #classes                 the class list
//   #class/<id>              the live view of a class      #class/<id>/<email>   ...with one student zoomed in
//   #modes  #users  #alerts  those pages
//   #settings/<section>      a Settings section (ids in SECTIONS)
//   #filters/<section>       a Filters sub-page (ids in FSECTIONS, filters.js)
// A reload or a bookmark opens the same screen again. Shared mode links (#mode=...) are handled by openModeLink.
let routeReady = false; // false until boot has opened the first screen; nothing is remembered before that
let routing = false; // true while Back/Forward reopens a screen, so that doesn't add new entries
function currentRoute() {
  if (me && me.role === "filter") return `#filters/${fsection}`;
  if (me && me.role === "counselor") return "#alerts";
  if (view === "classes") return watching ? `#class/${watching.id}` + (zoomEmail ? "/" + encodeURIComponent(zoomEmail) : "") : "#classes";
  if (view === "settings") return `#settings/${section}`;
  if (view === "filters") return `#filters/${fsection}`;
  return "#" + view;
}
const routeUrl = () => location.pathname + location.search + currentRoute();
// Adds a history entry for the screen now showing (called at the end of everything that changes screens).
function remember() {
  if (!routeReady || routing || location.hash === currentRoute()) return;
  history.pushState(null, "", routeUrl());
}
// Opens the screen an address names. Unknown or not-allowed addresses land on the first page instead.
function applyRoute(hash) {
  const [kind, a, b] = hash.replace(/^#/, "").split("/").map((x) => { try { return decodeURIComponent(x); } catch { return x; } });
  routing = true;
  try {
    // Pop-ups that aren't part of the address close on Back.
    if (codeView) closeCodeView();
    if (!$("shotview").classList.contains("hidden")) $("shotvclose").click();
    if (me.role === "counselor" || kind === "alerts") {
      if (me.role !== "admin" && me.role !== "counselor") return applyRoute("#classes");
      if (view !== "alerts") showView("alerts");
      return;
    }
    if (me.role === "filter" || kind === "filters") {
      if (me.role !== "admin" && me.role !== "filter") return applyRoute("#classes");
      const fs = FSECTIONS.includes(a) ? a : fsection;
      if (view === "filters") { if (fs !== fsection) showFSection(fs); }
      else { fsection = fs; showView("filters"); }
      return;
    }
    if (kind === "settings" && me.role === "admin") {
      const sec = SECTIONS.includes(a) ? a : section;
      if (view === "settings") showSection(sec);
      else { const before = section; section = sec; showView("settings"); if (view !== "settings") section = before; }
      return;
    }
    if (kind === "modes" || (kind === "users" && me.role === "admin")) return showView(kind);
    const c = kind === "class" && classes.find((x) => String(x.id) === a);
    if (c) {
      if (view !== "classes") showView("classes");
      if (view !== "classes") return; // stayed on Settings with unsaved changes
      if (!watching || watching.id !== c.id) { closeZoom(); watchClass(c); }
      if (b && b !== zoomEmail && screensOn) openZoom(b);
      else if (!b && zoomEmail) closeZoom();
      return;
    }
    if (view !== "classes") showView("classes");
    if (view === "classes" && watching) stopWatching();
  } finally {
    routing = false;
    // The address shows the screen we actually ended up on (e.g. still Settings after "keep my unsaved changes").
    if (location.hash !== currentRoute()) history.replaceState(null, "", routeUrl());
  }
}
window.addEventListener("popstate", () => {
  if (!routeReady || !me || /^#mode=/.test(location.hash)) return; // a pasted mode link: openModeLink (hashchange)
  applyRoute(location.hash);
});
// Boot: open the screen the address names (a reload or bookmark), then start remembering.
function startRouting() {
  if (location.hash && !/^#mode=/.test(location.hash)) applyRoute(location.hash);
  history.replaceState(null, "", routeUrl());
  routeReady = true;
}

// ---------- page history, red flags and low battery in the class view ----------
let flagged = new Map(); // email -> time of the last concerning-content mark (shown 30 minutes)
let lowBattery = new Set();
let chatUnread = new Set(); // students who wrote and haven't been answered or opened yet (green mark)
let chats = new Map(); // email -> messages of the chat, for the zoomed view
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

// ---------- Alerts (admins and counselors; server/src/counselor.ts) ----------
// Two lists: concerning searches and page titles (word lists and the AI check), and blocked tries on sensitive sites.
// Each row can be marked handled with a short note; handled rows are hidden unless "Show handled ones too" is on.
let alKind = "concern", alNext = null;
const AL_HELP = {
  concern: "Searches and page titles that matched a concerning-content word list, searches the AI check flagged, and (if the school turned it on) messages students sent to AI chatbots that were flagged. Nothing was blocked because of these.",
  prompts: "Every message students sent to AI chatbots on school Chromebooks, kept as set in Settings → Safety alerts → AI chatbot prompts. Search by words, student, site or dates, and export what matches. Only admins see this tab.",
  lookup: "Look up one student by name or email to see everything kept for them: their searches and the messages they sent to AI chatbots, newest first. Each student you open is noted in the activity log.",
  searches: "Every search students made on Google, Bing, YouTube and the other main search engines, kept as set in Filters → Searches. Search by words, student, site or dates, and export what matches. Only admins see this tab.",
  blocked: "Blocked tries on sites from the adult, dating, gambling, drugs or hate and violence block lists (when the school has them switched on), and blocked addresses that contain a concerning word. Ordinary blocks are left out.",
};
const alWhen = (t) => new Date(t).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
async function loadAlertCount() {
  try {
    const c = await api("GET", "/api/alerts/count");
    $("alertcount").textContent = c.concern > 99 ? "99+" : String(c.concern);
    $("alertcount").classList.toggle("hidden", !c.concern);
    $("alertcount").title = "Concerning searches in the last 7 days not marked handled yet";
  } catch { /* not important */ }
}
function alertRow(r) {
  const handled = !!r.review;
  const mark = el("button", { className: "small" + (handled ? " quiet" : ""), textContent: handled ? "Not handled" : "Mark handled", onclick: async () => {
    let note = "";
    if (!handled) {
      note = prompt("Mark handled. Add a short note if you like (who you talked to, what happens next):", "");
      if (note === null) return;
    }
    try { await api("POST", `/api/alerts/${alKind}/${r.id}`, { handled: !handled, note }); showErr(); loadAlerts(); loadAlertCount(); }
    catch (e) { showErr(e); }
  } });
  const done = handled ? el("div", { className: "muted", textContent: `Handled by ${r.review.by}, ${alWhen(r.review.at)}${r.review.note ? ": " + r.review.note : ""}` }) : null;
  if (alKind === "concern") {
    const what = r.source === "prompt"
      ? (r.term.startsWith("AI ") ? `AI chatbot message, AI check (${r.term.replace(/^AI /, "")})` : `AI chatbot message: “${r.term}”`)
      : r.source === "ai" ? `AI check (${r.term.replace(/^AI /, "")})` : r.source === "title" ? `Page title: “${r.term}”` : `Search: “${r.term}”`;
    // A chatbot message: the site, then the start of the message; "Show all" opens the whole of it.
    const page = r.source === "prompt"
      ? el("td", {}, el("div", { className: "muted", textContent: r.url.replace(/^https?:\/\//, "") }),
        (() => {
          const full = r.prompt || r.title || "";
          const box = el("div", { style: "white-space:pre-wrap", textContent: full.length > 160 ? full.slice(0, 160) + "…" : full });
          if (full.length <= 160) return box;
          const more = el("button", { className: "small quiet", textContent: "Show all" });
          more.onclick = () => { const open = more.textContent === "Show all"; box.textContent = open ? full : full.slice(0, 160) + "…"; more.textContent = open ? "Show less" : "Show all"; };
          return el("div", {}, box, more);
        })())
      : el("td", { title: r.url }, (r.title || r.url || "").slice(0, 90), r.url && r.title ? el("div", { className: "muted", textContent: r.url.replace(/^https?:\/\//, "").slice(0, 70) }) : null);
    return el("tr", { className: handled ? "handled" : "" },
      el("td", {}, alWhen(r.at)), el("td", {}, r.email, r.className ? el("div", { className: "muted", textContent: r.className }) : null),
      el("td", {}, r.category), el("td", {}, what), page,
      el("td", {}, mark, done));
  }
  const why = r.why === "list" ? `On a ${r.category} block list (${r.match})` : `Address has “${r.match}” (${r.category})`;
  return el("tr", { className: handled ? "handled" : "" },
    el("td", {}, alWhen(r.at)), el("td", {}, r.email), el("td", {}, r.category), el("td", {}, why),
    el("td", { title: r.url }, (r.url || r.host).replace(/^https?:\/\//, "").slice(0, 90)), el("td", {}, mark, done));
}
async function loadAlerts(more = false) {
  for (const [id, k] of [["altabconcern", "concern"], ["altabblocked", "blocked"], ["altabprompts", "prompts"], ["altabsearches", "searches"], ["altablookup", "lookup"]]) $(id).classList.toggle("on", alKind === k);
  $("alhelp").textContent = AL_HELP[alKind];
  const rec = alKind === "prompts" || alKind === "searches", lk = alKind === "lookup";
  $("rcbox").classList.toggle("hidden", !rec);
  $("lkbox").classList.toggle("hidden", !lk);
  $("alfilters").classList.toggle("hidden", rec || lk);
  $("alshowall").parentElement.classList.toggle("hidden", rec || lk);
  if (rec) return loadRecords(more);
  if (lk) return loadLookup(more);
  $("alhead").replaceChildren(el("tr", {}, ...(alKind === "concern" ? ["When", "Student", "List", "Matched", "Page", ""] : ["When", "Student", "Kind", "Why it's flagged", "Site", ""]).map((h) => el("th", {}, h))));
  const q = new URLSearchParams({ kind: alKind, show: $("alshowall").checked ? "all" : "open" });
  const email = $("alemail").value.trim();
  if (email) q.set("email", email);
  if (more && alNext) q.set("before", alNext);
  const res = await api("GET", "/api/alerts?" + q);
  alNext = res.next;
  const rows = res.rows.map(alertRow);
  if (more) $("allist").append(...rows);
  else $("allist").replaceChildren(...(rows.length ? rows : [el("tr", {}, el("td", { colSpan: 6, className: "muted" }, $("alshowall").checked ? "Nothing has been flagged." : "Nothing waiting. Turn on “Show handled ones too” to see older alerts."))]));
  $("almore").classList.toggle("hidden", !alNext);
  $("alnote").textContent = alKind === "blocked" && alNext && !res.rows.length ? "Nothing flagged in this stretch; Show older looks further back." : "";
}
$("altabconcern").onclick = () => { alKind = "concern"; loadAlerts().catch(showErr); };
$("altabblocked").onclick = () => { alKind = "blocked"; loadAlerts().catch(showErr); };
$("altabprompts").onclick = () => { alKind = "prompts"; loadAlerts().catch(showErr); };
$("altabsearches").onclick = () => { alKind = "searches"; loadAlerts().catch(showErr); };

// ---- Alerts page: History tabs (server/src/records.ts) ----
// Every kept AI chatbot message (Settings -> Safety alerts -> AI chatbot prompts) and every recorded search (Filters ->
// Searches), newest first, 200 at a time, searchable by words, student, site and dates. Admins can export what matches
// as CSV: every row, or one line per student with counts (for parent reports). Admins only: the tabs are hidden for counselors.
let rcSites = null;
const rcQuery = () => {
  const q = new URLSearchParams();
  for (const [k, id] of [["q", "rcq"], ["email", "rcemail"], ["site", "rcsite"], ["from", "rcfrom"], ["to", "rcto"]]) { const v = $(id).value.trim(); if (v) q.set(k, v); }
  return q;
};
function longText(full, n = 220) {
  const box = el("div", { style: "white-space:pre-wrap", textContent: full.length > n ? full.slice(0, n) + "…" : full });
  if (full.length <= n) return box;
  const more = el("button", { className: "small quiet", textContent: "Show all" });
  more.onclick = () => { const open = more.textContent === "Show all"; box.textContent = open ? full : full.slice(0, n) + "…"; more.textContent = open ? "Show less" : "Show all"; };
  return el("div", {}, box, more);
}
const rcStudent = (r) => el("td", {}, el("button", { className: "linkbtn", textContent: r.name || r.email, title: "Only this student",
  onclick: () => { $("rcemail").value = r.email; loadRecords().catch(showErr); } }), r.name ? el("div", { className: "muted small", textContent: r.email }) : null);
async function loadRecords(more = false) {
  const ai = alKind === "prompts";
  if (!rcSites) rcSites = await api("GET", "/api/records/sites");
  const sel = $("rcsite"), keep = sel.value, list = ai ? rcSites.ai : rcSites.searches;
  if (sel.dataset.kind !== alKind) {
    sel.replaceChildren(el("option", { value: "", textContent: "Every site" }), ...list.map((x) => el("option", { value: x.site, textContent: `${x.name} (${x.n})` })));
    sel.dataset.kind = alKind;
    sel.value = list.some((x) => x.site === keep) ? keep : "";
  }
  $("alhead").replaceChildren(el("tr", {}, ...(ai ? ["When", "Student", "Class", "AI site", "Message"] : ["When", "Student", "Searched on", "Searched for"]).map((h) => el("th", {}, h))));
  const q = rcQuery();
  if (more && alNext) q.set("before", alNext);
  const res = await api("GET", `/api/records/${alKind}?` + q);
  alNext = res.next;
  const rows = res.rows.map((r) => ai
    ? el("tr", {}, el("td", {}, alWhen(r.at)), rcStudent(r), el("td", {}, r.className || ""),
      el("td", {}, r.siteName, r.flagged ? el("div", {}, el("span", { className: "tag", textContent: "flagged", title: "This message is also on the Concerning searches tab" })) : null),
      el("td", {}, longText(r.text)))
    : el("tr", {}, el("td", {}, alWhen(r.at)), rcStudent(r), el("td", {}, r.engine.replace(/^www\./, "")), el("td", {}, longText(r.query))));
  if (more) $("allist").append(...rows);
  else $("allist").replaceChildren(...(rows.length ? rows : [el("tr", {}, el("td", { colSpan: 5, className: "muted" },
    q.toString() ? "Nothing matches." : ai ? "No AI chatbot messages kept yet. An admin turns this on in Settings → Safety alerts → AI chatbot prompts." : "No searches recorded yet. An admin or filter admin turns this on in Filters → Searches."))]));
  $("rccount").textContent = `${res.total.toLocaleString()} ${ai ? "message" : "search"}${res.total === 1 ? "" : ai ? "s" : "es"} ${res.total === 1 ? "matches" : "match"}.`;
  $("almore").classList.toggle("hidden", !alNext);
  $("alnote").textContent = "";
}
const rcExport = (shape) => {
  const q = rcQuery(); q.set("shape", shape);
  location.href = `/api/records/${alKind}/export?` + q; // a download (Content-Disposition), the page stays
};
// ---- Alerts page: Student lookup (server/src/records.ts findStudents / studentTimeline). Counselors and admins. ----
let lkEmail = "";
const lkQuery = () => {
  const q = new URLSearchParams({ email: lkEmail });
  for (const [k, id] of [["q", "lkq"], ["type", "lktype"], ["from", "lkfrom"], ["to", "lkto"]]) { const v = $(id).value.trim(); if (v) q.set(k, v); }
  return q;
};
async function lkFind() {
  const q = $("lkfind").value.trim();
  if (q.length < 2) { $("lkmatches").replaceChildren(el("span", { className: "muted", textContent: "Type at least 2 letters of a name or email." })); return; }
  const list = await api("GET", "/api/records/find?q=" + encodeURIComponent(q));
  $("lkmatches").replaceChildren(...(list.length ? list.map((s) => el("button", { className: "small" + (s.email === lkEmail ? " on" : ""), type: "button",
    textContent: `${s.name || s.email}${s.name ? ` (${s.email})` : ""} · ${s.searches} searches, ${s.prompts} AI`,
    onclick: () => { lkEmail = s.email; for (const id of ["lkq", "lktype", "lkfrom", "lkto"]) $(id).value = ""; $("lkmatches").replaceChildren(); loadLookup().catch(showErr); } }))
    : [el("span", { className: "muted", textContent: "No student found." })]));
  if (list.length === 1 && list[0].email !== lkEmail) { lkEmail = list[0].email; $("lkmatches").replaceChildren(); await loadLookup(); }
}
async function loadLookup(more = false) {
  $("lkstudent").classList.toggle("hidden", !lkEmail);
  $("alhead").replaceChildren(el("tr", {}, ...["When", "Type", "Site", "Searched for or sent to AI", "Class"].map((h) => el("th", {}, h))));
  if (!lkEmail) { $("allist").replaceChildren(); $("almore").classList.add("hidden"); $("alnote").textContent = ""; setTimeout(() => $("lkfind").focus(), 0); return; }
  const q = lkQuery();
  if (more && alNext) q.set("before", alNext);
  const t = await api("GET", "/api/records/student?" + q);
  alNext = t.next;
  $("lkname").textContent = t.name ? `${t.name} (${t.email})` : t.email;
  $("lkcounts").textContent = `${t.searches.toLocaleString()} search${t.searches === 1 ? "" : "es"} and ${t.prompts.toLocaleString()} AI chatbot message${t.prompts === 1 ? "" : "s"}${q.has("q") || q.has("from") || q.has("to") || q.has("type") ? " match" : " kept"}.`;
  const rows = t.rows.map((r) => el("tr", {}, el("td", {}, alWhen(r.at)),
    el("td", {}, r.kind === "ai" ? "AI chat" : "Search", r.flagged ? el("div", {}, el("span", { className: "tag", textContent: "flagged" })) : null),
    el("td", {}, r.siteName), el("td", {}, longText(r.text)), el("td", {}, r.className)));
  if (more) $("allist").append(...rows);
  else $("allist").replaceChildren(...(rows.length ? rows : [el("tr", {}, el("td", { colSpan: 5, className: "muted" }, "Nothing kept for this student" + (q.toString().includes("&") ? " that matches." : ".")))]));
  $("almore").classList.toggle("hidden", !alNext);
  $("alnote").textContent = "";
}
$("altablookup").onclick = () => { alKind = "lookup"; loadAlerts().catch(showErr); };
$("lkfindgo").onclick = () => lkFind().catch(showErr);
$("lkfind").onkeydown = (e) => { if (e.key === "Enter") lkFind().catch(showErr); };
$("lkgo").onclick = () => loadLookup().catch(showErr);
$("lkq").onkeydown = (e) => { if (e.key === "Enter") loadLookup().catch(showErr); };
for (const id of ["lktype", "lkfrom", "lkto"]) $(id).onchange = () => loadLookup().catch(showErr);
$("lkexport").onclick = () => { location.href = "/api/records/student/export?" + lkQuery(); };
$("rcexrows").onclick = () => rcExport("rows");
$("rcexsum").onclick = () => rcExport("summary");
$("rcgo").onclick = () => loadRecords().catch(showErr);
$("rcclear").onclick = () => { for (const id of ["rcq", "rcemail", "rcsite", "rcfrom", "rcto"]) $(id).value = ""; loadRecords().catch(showErr); };
for (const id of ["rcq", "rcemail"]) $(id).onkeydown = (e) => { if (e.key === "Enter") loadRecords().catch(showErr); };
for (const id of ["rcsite", "rcfrom", "rcto"]) $(id).onchange = () => loadRecords().catch(showErr);
$("alshowall").onchange = () => loadAlerts().catch(showErr);
$("alrefresh").onclick = () => { loadAlerts().catch(showErr); loadAlertCount(); };
$("alemail").onkeydown = (e) => { if (e.key === "Enter") loadAlerts().catch(showErr); };
$("almore").onclick = () => loadAlerts(true).catch(showErr);

// ---- Alerts page: this person's own alert emails (server/src/alert-email.ts) ----
async function loadMyAlertEmail() {
  const p = await api("GET", "/api/alerts/email");
  $("aeaddr").textContent = p.address; $("aehigh").textContent = `High means ${p.highText}.`;
  $("aenosender").classList.toggle("hidden", p.senderReady);
  $("aeon").checked = p.enabled;
  document.querySelectorAll('input[name="aewhich"]').forEach((r) => { r.checked = r.value === p.which; });
  document.querySelectorAll('input[name="aetiming"]').forEach((r) => { r.checked = r.value === p.timing; });
  $("aedaily").value = p.dailyAt; $("aequiet").checked = p.quietOn; $("aeqs").value = p.quietStart; $("aeqe").value = p.quietEnd;
  $("aezone").textContent = p.timeZone.replace(/_/g, " ");
  $("aemsg").className = p.lastError ? "err" : "muted";
  $("aemsg").textContent = p.lastError ? `Last email failed: ${p.lastError}` : p.lastSent ? `Last email: ${fmtTime(p.lastSent)}` : "";
  aeShow();
}
const aeShow = () => $("aeopts").classList.toggle("hidden", !$("aeon").checked);
$("aeon").onchange = aeShow;
$("alemailbtn").onclick = () => {
  const box = $("alemailbox"), open = box.classList.toggle("hidden") === false;
  $("alemailbtn").classList.toggle("on", open);
  if (open) loadMyAlertEmail().catch(showErr);
};
$("aesave").onclick = async () => {
  try {
    await api("PUT", "/api/alerts/email", {
      enabled: $("aeon").checked,
      which: document.querySelector('input[name="aewhich"]:checked')?.value,
      timing: document.querySelector('input[name="aetiming"]:checked')?.value,
      dailyAt: $("aedaily").value, quietOn: $("aequiet").checked, quietStart: $("aeqs").value, quietEnd: $("aeqe").value,
    });
    await loadMyAlertEmail();
    saved("aemsg", $("aeon").checked ? "Saved. New alerts will be emailed to you." : "Saved. Alert emails are off.");
  } catch (err) { failed("aemsg", err); }
};
$("aetest").onclick = async () => {
  $("aemsg").className = "muted"; $("aemsg").textContent = "Sending…";
  try { const r = await api("POST", "/api/alerts/email/test"); saved("aemsg", `Test sent to ${r.to}. Check your inbox (and spam).`); }
  catch (err) { failed("aemsg", err); }
};

// ---------- boot ----------
// Order on page load: first-run setup if the server has no admin yet -> sign-in if there is no session -> forced
// password change -> the app (buttons shown by role; a filter admin goes straight to the Filters page; everyone else
// gets the class list, the "install the extension" banner for admins, and the live connection).
async function start() {
  try { if ((await api("GET", "/api/setup/status")).needsSetup) return showSetup(); } catch {}
  try { me = await api("GET", "/api/me"); } catch { return showLogin(); }
  $("login").classList.add("hidden");
  if (me.mustChange) return showPasswordBox(true); // nothing else works until they choose a password
  $("pwbox").classList.add("hidden");
  $("app").classList.remove("hidden");
  api("GET", "/api/config").then((cfg) => applyLogo(cfg.logoVersion)).catch(() => {});
  $("who").textContent = `${me.name || me.email}${me.role === "admin" ? " (admin)" : me.role === "filter" ? " (filter admin)" : me.role === "counselor" ? " (counselor)" : ""}`;
  const admin = me.role === "admin";
  $("usersbtn").classList.toggle("hidden", !admin);
  $("settingsbtn").classList.toggle("hidden", !admin);
  $("filtersbtn").classList.toggle("hidden", !admin && me.role !== "filter");
  $("alertsbtn").classList.toggle("hidden", !admin && me.role !== "counselor");
  for (const id of ["altabprompts", "altabsearches"]) $(id).classList.toggle("hidden", !admin); // History tabs: admins only
  if (admin || me.role === "counselor") loadAlertCount();
  if (me.role === "counselor") {
    // A counselor's account only reaches the Alerts page: no classes, live view, modes, users, settings or filters.
    $("classesbtn").classList.add("hidden");
    $("modesbtn").classList.add("hidden");
    api("GET", "/api/config").then((cfg) => { if (cfg.defaultLook) { localStorage.setItem("schoolLook", cfg.defaultLook); applyLook(); } }).catch(() => {});
    showView("alerts");
    return startRouting();
  }
  if (me.role === "filter") {
    // A filter admin's account only reaches the Filters page: no classes, live view, modes, users or settings.
    $("classesbtn").classList.add("hidden");
    $("modesbtn").classList.add("hidden");
    api("GET", "/api/config").then((cfg) => { if (cfg.defaultLook) { localStorage.setItem("schoolLook", cfg.defaultLook); applyLook(); } }).catch(() => {});
    showView("filters");
    return startRouting();
  }
  document.querySelectorAll(".admin-only").forEach((n) => n.classList.toggle("hidden", !admin));
  api("GET", "/api/config").then((cfg) => { if (cfg.defaultLook) { localStorage.setItem("schoolLook", cfg.defaultLook); applyLook(); } }).catch(() => {});
  showView("classes");
  openModeLink(); // a shared mode link (#mode=...) opens the Modes page with an "Add to my modes" offer
  if (admin) loadExtensionSettings(true).catch(() => {}); // "install the extension" reminder until a student connects
  await loadClasses();
  startRouting();
  connectWs();
}
start();

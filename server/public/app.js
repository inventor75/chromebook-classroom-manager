// Dashboard logic. Kept in its own file (not inline in index.html) so the content security policy can forbid
// inline scripts: any script injected into the page is then refused by the browser.
const $ = (id) => document.getElementById(id);
let me = null, classes = [], online = new Set(), ws = null;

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
  ws.onopen = () => { if (watching && screensOn) ws.send(JSON.stringify({ type: "watch", classId: watching.id })); };
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.type === "presence") { online = new Set(m.students.map((s) => s.email)); renderClasses(); updateTiles(); }
    else if (m.type === "frame") onFrame(m);
    else if (m.type === "locks") { lockedIds = new Set(m.classIds); updateLockUi(); }
    else if (m.type === "rulesState") { rulesById = m.rules; updateRulesUi(true); }
    else if (m.type === "sent") $("pushstatus").textContent = `Opened on ${m.count} online student${m.count === 1 ? "" : "s"}.`;
    else if (m.type === "error") { $("pushstatus").textContent = ""; showErr(new Error(m.error)); }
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
let watching = null; // { id, name, students: [emails] }
let zoomEmail = null;
const frames = new Map();
const wsSend = (o) => ws && ws.readyState === 1 && ws.send(JSON.stringify(o));
const shortName = (email) => email.split("@")[0];

let screensOn = true, lockedIds = new Set();

function updateLockUi() {
  if (!watching) return;
  const locked = lockedIds.has(watching.id);
  $("lockstatus").textContent = locked ? "🔒 Screens are LOCKED" : "";
  $("lockbtn").disabled = locked;
  $("unlockbtn").disabled = !locked;
}
let rulesById = {};
// fill = true copies the active rules into the form (when the panel opens or rules change elsewhere)
function updateRulesUi(fill) {
  if (!watching) return;
  const r = rulesById[watching.id];
  $("rulestatus").textContent = r
    ? (r.mode === "allow" ? `ACTIVE: only ${r.sites.length} allowed site(s)` : `ACTIVE: ${r.sites.length} blocked site(s)`)
    : "";
  if (fill && !(document.activeElement && document.activeElement.id === "rulesites")) {
    $("rulemode").value = r ? r.mode : "off";
    if (r) $("rulesites").value = r.sites.join("\n");
  }
}
$("rulebtn").onclick = () => {
  showErr();
  wsSend({ type: "rules", classId: watching.id, mode: $("rulemode").value, sites: $("rulesites").value });
};
$("lockbtn").onclick = () => { showErr(); wsSend({ type: "lock", classId: watching.id, locked: true, message: $("lockmsg").value }); };
$("unlockbtn").onclick = () => wsSend({ type: "lock", classId: watching.id, locked: false });
$("pushbtn").onclick = () => {
  showErr(); $("pushstatus").textContent = "";
  const url = $("pushurl").value.trim();
  if (url) wsSend({ type: "openUrl", classId: watching.id, url });
};
$("pushurl").addEventListener("keydown", (e) => { if (e.key === "Enter") $("pushbtn").click(); });
$("screens").onclick = () => {
  screensOn = !screensOn;
  $("screens").textContent = screensOn ? "Hide screens" : "Show screens";
  $("grid").hidden = !screensOn;
  if (!screensOn) closeZoom(false);
  wsSend({ type: "watch", classId: screensOn ? watching.id : null });
};

function watchClass(c) {
  watching = { id: c.id, name: c.name, students: c.students };
  frames.clear();
  screensOn = true; $("screens").textContent = "Hide screens"; $("grid").hidden = false;
  $("pushstatus").textContent = ""; $("lockmsg").value = "";
  wsSend({ type: "watch", classId: c.id });
  $("rulemode").value = "off"; $("rulesites").value = "";
  updateLockUi();
  updateRulesUi(true);
  buildGrid();
  $("live").classList.remove("hidden");
  $("live").scrollIntoView({ behavior: "smooth" });
}
function stopWatching() {
  watching = null; closeZoom(false);
  wsSend({ type: "watch", classId: null });
  $("live").classList.add("hidden");
}
$("stopwatch").onclick = stopWatching;

function buildGrid() {
  $("livetitle").textContent = watching.name;
  const grid = $("grid");
  grid.replaceChildren();
  for (const email of watching.students) {
    const img = el("img", { alt: "" }); img.hidden = true;
    const shot = el("div", { className: "shot" }, el("span", { textContent: "waiting…" }), img);
    const tile = el("div", { className: "tile" }, shot,
      el("div", { className: "cap" }, el("b", { textContent: shortName(email), title: email }), el("span", { textContent: "" })));
    tile.dataset.email = email;
    tile.onclick = () => online.has(email) && openZoom(email);
    grid.append(tile);
  }
  updateTiles();
}
function tileFor(email) { return [...document.querySelectorAll("#grid .tile")].find((t) => t.dataset.email === email); }
function updateTiles() {
  if (!watching) return;
  for (const t of document.querySelectorAll("#grid .tile")) {
    const isOn = online.has(t.dataset.email);
    t.classList.toggle("offline", !isOn);
    if (!isOn) t.querySelector(".shot span").textContent = "offline";
  }
}
function onFrame(m) {
  if (!watching) return;
  frames.set(m.email, m);
  const t = tileFor(m.email);
  if (t) {
    const img = t.querySelector("img"), ph = t.querySelector(".shot span");
    if (m.image) { img.src = m.image; img.hidden = false; ph.hidden = true; }
    else { img.hidden = true; ph.hidden = false; ph.textContent = "(page can't be captured)"; }
    t.querySelector(".cap span").textContent = m.title || m.url;
  }
  if (zoomEmail === m.email && m.image) { $("zimg").src = m.image; $("zurl").textContent = m.url; }
}
function openZoom(email) {
  zoomEmail = email;
  $("zname").textContent = email;
  const f = frames.get(email);
  $("zimg").src = f && f.image ? f.image : "";
  $("zurl").textContent = f ? f.url : "";
  $("zoom").classList.remove("hidden");
  wsSend({ type: "focus", email });
}
function closeZoom(notify = true) {
  zoomEmail = null;
  $("zoom").classList.add("hidden");
  if (notify) wsSend({ type: "focus", email: null });
}
$("zclose").onclick = () => closeZoom();
document.addEventListener("keydown", (e) => e.key === "Escape" && zoomEmail && closeZoom());

// ---------- classes ----------
async function loadClasses() {
  classes = await api("GET", "/api/classes");
  renderClasses();
  if (watching) {
    const c = classes.find((x) => x.id === watching.id);
    if (!c) stopWatching(); else { watching.students = c.students; watching.name = c.name; buildGrid(); }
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
    const d = el("details", { className: "class" });
    d.dataset.id = c.id;
    if (openIds.has(String(c.id))) d.open = true;
    d.append(el("summary", {
      textContent: `${c.period ? "Period " + c.period + " — " : ""}${c.name}  (${onlineCount}/${c.students.length} online)` +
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
          name: name.value, period: period.value, students: ta.value,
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
    d.append(chips,
      el("div", { className: "row" }, name, period, ...(me.role === "admin" ? [owner] : [])),
      buildPicker(ta), ta, el("div", { className: "row" }, watch, save, del));
    root.append(d);
  }
}

$("newclass").onsubmit = async (e) => {
  e.preventDefault();
  try {
    await api("POST", "/api/classes", { name: $("cname").value, period: $("cperiod").value, ownerEmail: $("cowner").value });
    $("cname").value = ""; $("cperiod").value = ""; showErr(); await loadClasses();
  } catch (err) { showErr(err); }
};

// ---------- admin ----------
async function loadUsers() {
  const users = await api("GET", "/api/users");
  const root = $("users");
  const act = (fn) => async () => { try { await fn(); showErr(); loadUsers(); } catch (e) { showErr(e); } };
  const enc = (u) => encodeURIComponent(u.email);
  root.replaceChildren(...users.map((u) => {
    const how = [u.hasPassword ? "password" : "", u.googleEmail ? `Google: ${u.googleEmail}` : ""].filter(Boolean).join(" · ");
    const label = el("span", { textContent: `${u.name ? u.name + " — " : ""}${u.username || u.email} (${u.role}) ` },
      el("span", { className: "muted", textContent: how + (u.mustChange ? " · must change password" : "") }));

    // Inline "set password" form: the admin types the password, and chooses whether they must change it.
    const pw = el("input", { placeholder: "New password (8+)", size: 16, autocomplete: "off" });
    const force = el("input", { type: "checkbox", checked: true });
    const user = null; // an account without a password login uses its email address as the login name
    const save = el("button", { textContent: "Save password", onclick: act(() =>
      api("POST", `/api/users/${enc(u)}/password`, { password: pw.value, mustChange: force.checked, username: user?.value })) });
    const form = el("span", { className: "hidden" }, user ?? "", pw, el("label", {}, force, " must change at next sign-in"), save);

    const mine = u.email === me.email;
    return el("div", { className: "row" }, label,
      el("button", { textContent: "Set password", onclick: () => form.classList.toggle("hidden") }), form,
      el("button", { textContent: u.googleEmail ? "Change Google link" : "Link Google", onclick: act(async () => {
        const g = prompt("Google email for this account (leave empty to unlink):", u.googleEmail || "");
        if (g !== null) await api("PATCH", `/api/users/${enc(u)}`, { googleEmail: g });
      }) }),
      mine ? "" : el("button", { textContent: u.role === "admin" ? "Make teacher" : "Make admin",
        onclick: act(() => api("PATCH", `/api/users/${enc(u)}`, { role: u.role === "admin" ? "teacher" : "admin" })) }),
      mine ? "" : el("button", { textContent: "Remove", onclick: act(() => api("DELETE", `/api/users/${enc(u)}`)) }));
  }));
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
  box.append(el("div", { className: "row" }, search, ouSel, addSel, addAll), results,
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
  for (let i = 1; i <= 4; i++) $("s" + i).classList.toggle("hidden", i !== n);
  $("setupstep").textContent = n;
  $("sback").classList.toggle("hidden", n === 1);
  $("snext").textContent = n === 4 ? "Finish setup" : "Next";
  $("seterr").textContent = "";
}
function showSetup() {
  for (const id of ["app", "login", "pwbox"]) $(id).classList.add("hidden");
  $("setup").classList.remove("hidden");
  if (!teacherRows.length) addTeacherRow();
  gotoStep(1);
}
$("taddrow").onclick = addTeacherRow;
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
  const teachers = teacherRows.filter((r) => r.email.value || r.name.value || r.pass.value)
    .map((r) => ({ email: r.email.value, name: r.name.value, password: r.pass.value, mustChange: r.force.checked }));
  try {
    await api("POST", "/api/setup", {
      code: $("scode").value,
      admin: { email: $("aemail").value, name: $("aname").value, password: $("apass").value },
      publicUrl: $("wurl").value, schoolName: $("wschool").value, teachers,
    });
    $("setup").classList.add("hidden");
    start();
  } catch (e) {
    if (/setup code/i.test(e.message)) { gotoStep(1); err(e.message); }
    else if (/^Admin:/.test(e.message)) { gotoStep(2); err(e.message); }
    else if (/address|https/i.test(e.message)) { gotoStep(3); err(e.message); }
    else err(e.message);
  }
};

// ---------- settings view (admin) ----------
let wasLive = false, curKey = "", keyShown = false;
function showSettings(on) {
  $("classessec").classList.toggle("hidden", on);
  $("adminpanel").classList.toggle("hidden", !on);
  $("settingsbtn").classList.toggle("hidden", on || me.role !== "admin");
  if (on) {
    wasLive = !$("live").classList.contains("hidden");
    $("live").classList.add("hidden");
    loadServerSettings().catch(showErr);
    loadExtensionSettings().catch(showErr);
    loadBackups().catch(showErr);
  } else if (wasLive) { $("live").classList.remove("hidden"); wasLive = false; }
}
$("settingsbtn").onclick = () => showSettings(true);
$("settingsback").onclick = () => showSettings(false);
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
$("extbannerbtn").onclick = () => { showSettings(true); $("extsection").scrollIntoView(); };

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
  if (me.role === "admin") {
    showSettings(false); // shows the Settings button; the settings themselves open from there
    loadExtensionSettings(true).catch(() => {}); // "install the extension" reminder until a student connects
    document.querySelectorAll(".admin-only").forEach((n) => n.classList.remove("hidden"));
    loadUsers();
    loadGoogleSettings().catch(showErr);
    loadDirSettings().catch(showErr);
  }
  await loadClasses();
  connectWs();
}
start();
  

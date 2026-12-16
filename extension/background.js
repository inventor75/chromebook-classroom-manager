// Student extension service worker (MV3).
//
// WHAT THIS FILE IS
//   The "brain" of the extension that runs on every student Chromebook. It keeps one WebSocket open to the classroom
//   server (server/src/index.ts, path /ws/student), obeys the commands the server sends (lock, class modes, open a page,
//   mute, timer, screen pictures...) and reports back what the teacher dashboard needs (screen pictures, open tabs,
//   health, idle state, blocked attempts, class browsing history, safety alerts).
//
//   Chrome MV3 service workers are not long-lived: Chrome stops this worker when idle and starts it again on an event.
//   So every piece of state that must survive (lock, class rules, mute, timer, filter...) is also kept in
//   chrome.storage.session and restored at the top level when the worker starts. A 30-second alarm (bottom of the file)
//   wakes the worker to reconnect and to check expiry/failsafe timers.
//
// HOW IT CONNECTS TO THE REST
//   - filter.js and unblock.js are loaded at the very end with importScripts(); they share this global scope, so
//     functions such as filterBlocks, teacherOpens, teacherOverrideRules, installFilter, approvedRules, onChecked,
//     setApproved, sendUnblockRequest, alwaysBlocks and filterReport are defined there but called here (and vice versa:
//     they use ws, rulesState, getConfig, BLOCKED_PAGE... from this file).
//   - Extension pages talk to this worker with chrome.runtime.sendMessage: popup.js (status / join / chat),
//     announce.js (reply), blocked.js (blocked / unblockRequest / canRequest), lock.js (unlockAsk / chat), offscreen.js (battery / sounds),
//     identify.js (writes typedEmail to storage), lock.js, timer.js and nocopy.js (read chrome.storage.session;
//     nocopy.js also sends noCopyTry), aiprompts.js (reads "aiPrompts" from session storage, sends aiPrompt).
//   - The message vocabulary in both directions is listed in the header of server/src/index.ts; the version number
//     of that conversation is PROTOCOL below and server/src/protocol.ts on the server.
//
// MAP OF THIS FILE (search for the "----------" markers)
//   config + sign-in token + device ID + hardware IDs -> connect() -> handleCommand() (server -> extension messages)
//   join a class / chat   website rules (class modes)   one tab only   mute   idle   class history
//   concerning content (safety alerts)   AI chatbot prompts   offscreen helper   class timer   sounds   hardware status   health
//   teacher message popup   close tabs   push a URL   screen lock   screen capture   messages from extension pages
//   keepalive alarm   importScripts(filter.js, unblock.js)
//
// DEBUGGING
//   - Open chrome://extensions, turn on Developer mode, and click "service worker" under this extension to get its
//     DevTools console. Useful things to inspect there: ws.readyState, rulesState, lockState, muteState, filterState,
//     concern, historyOn, recentErrors, frameCfg.
//   - chrome.storage.session.get(null).then(console.log) shows everything that survives a worker restart.
//   - chrome.declarativeNetRequest.getSessionRules().then(console.log) shows the blocking rules actually in force
//     for class modes (ids below 1000 class mode, 1000+ teacher overrides, 5000+ approved unblock requests). The school
//     filter uses DYNAMIC rules instead: chrome.declarativeNetRequest.getDynamicRules() (see filter.js).
//   - If a Chromebook never shows up on the dashboard: check the WebSocket close code in the console. The server's
//     codes are explained in the header of server/src/index.ts; the ones this file reacts to are in sock.onclose.
//   - "recentErrors" is what an admin sees as this device's health errors on the dashboard.
//
// Config: when Google Admin pushes a managed policy (serverUrl set), ONLY the policy is used,
// so students can't repoint or impersonate via the options page. Without a policy (local
// development), settings come from the options page.
const DEV_DEFAULTS = { serverUrl: "ws://localhost:3000", studentKey: "dev-student", emailOverride: "" };

let ws = null;
let mode = "off"; // "off" | "thumb" | "full" -- set by the server only while a teacher is watching
let timer = null;
// Version of the extension<->server conversation this build speaks (server/src/protocol.ts). Raise it only when a
// change would confuse an older server, and keep the server accepting the previous number.
const PROTOCOL = 1;
let serverProtocol = 1; // what the server says it speaks (from its "hello"); not needed yet, kept for future use
// Last few errors this worker hit, and connection counters, reported to the server as "health" so an admin can see
// which Chromebooks are struggling. Only short error text; never page content.
const recentErrors = [];
const noteError = (what) => {
  recentErrors.push({ at: Date.now(), what: String(what).slice(0, 160) });
  if (recentErrors.length > 5) recentErrors.shift();
};
self.addEventListener("error", (e) => noteError(e.message));
self.addEventListener("unhandledrejection", (e) => noteError(e.reason?.message ?? e.reason));
const startedAt = Date.now();
let reconnects = 0, connectedSince = 0;
let askedForEmail = false; // only open the "type your email" page once per browser session

// When the student saves their email on the identify page, connect right away.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.typedEmail) connect();
});

// ---------- configuration ----------
// Where settings come from: the managed policy pushed by Google Admin (keys described in extension/schema.json:
// serverUrl, studentKey, group, askForEmail...) or, on a test machine with no policy, the options page (options.js).
async function getConfig() {
  const managed = await chrome.storage.managed.get(null).catch(() => ({}));
  if (managed.serverUrl) return { ...managed, emailOverride: "", managed: true };
  const local = await chrome.storage.local.get(["serverUrl", "studentKey", "emailOverride"]);
  return { ...DEV_DEFAULTS, ...Object.fromEntries(Object.entries(local).filter(([, v]) => v)) };
}

// Verified sign-in. The school's Google client ID is NOT built into this extension: the server publishes it (and says
// whether sign-in checking is on) at /api/extension-config, so an admin sets it up in the server's Settings and every
// school can use its own. We ask Google for an ID token for the signed-in account, silently (no window, no prompt), and
// show it to the server, which asks Google whether it is real. Anything that goes wrong just means "no token": the
// server decides (in Warn mode it lets the student in and marks them unverified).
let tokenCache = { token: "", until: 0 };
let tokenFailedAt = 0;
// Returns a Google ID token for the signed-in student, or "" (sign-in checking off, not set up, or Google said no).
// Cached until 2 minutes before it expires; after a failure it waits 5 minutes before trying again. Failures are
// recorded in recentErrors as "sign-in token: ...", which is the first thing to look at when a school using
// "required" mode sees Chromebooks refused with close code 4403.
async function getGoogleToken(cfg, email) {
  if (tokenCache.token && tokenCache.until > Date.now() + 120_000) return tokenCache.token;
  if (Date.now() - tokenFailedAt < 5 * 60_000) return ""; // don't retry every 30 seconds
  try {
    const http = cfg.serverUrl.replace(/^ws/, "http").replace(/\/+$/, "");
    const conf = await (await fetch(http + "/api/extension-config", { cache: "no-store" })).json();
    if (!conf?.clientId || conf.verifyMode === "off") return "";
    const url = "https://accounts.google.com/o/oauth2/v2/auth?" + new URLSearchParams({
      client_id: conf.clientId, response_type: "id_token", scope: "openid email", nonce: crypto.randomUUID(),
      redirect_uri: chrome.identity.getRedirectURL(), login_hint: email, prompt: "none",
    });
    const back = await chrome.identity.launchWebAuthFlow({ url, interactive: false });
    const token = new URLSearchParams(new URL(back).hash.slice(1)).get("id_token") || "";
    if (!token) throw new Error("Google gave no token");
    let exp = Date.now() + 50 * 60_000;
    try { exp = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).exp * 1000; } catch { /* keep the default */ }
    tokenCache = { token, until: exp };
    return token;
  } catch (e) {
    tokenFailedAt = Date.now();
    noteError("sign-in token: " + (e?.message ?? e));
    return "";
  }
}

// A random ID made the first time this extension runs on this Chrome profile, kept in chrome.storage.local. The server
// uses it (with the email) to tell two Chromebooks of the same student apart. Not the hardware ID: see getHardware.
async function getDeviceId() {
  const { deviceId } = await chrome.storage.local.get("deviceId");
  if (deviceId) return deviceId;
  const id = crypto.randomUUID();
  await chrome.storage.local.set({ deviceId: id });
  return id;
}

// Which Chromebook this is, from Google Admin (chrome.enterprise.deviceAttributes). It only works on a school-managed
// Chromebook with this extension force-installed and a student from the school's own domain signed in; anywhere else
// the answers are empty. Lets a teacher tie the Chromebooks in their room to a class with a join code.
// Without a policy (a test machine) we use a made-up "local-" ID so the feature can still be tried.
let hardware = null; // { id, serial, asset, loc }
// Asks Google Admin's device attributes once per worker start. An empty id on a school Chromebook usually means the
// extension isn't force-installed by policy, or the signed-in user isn't from the school's own domain.
async function getHardware(cfg) {
  if (hardware) return hardware;
  const da = chrome.enterprise?.deviceAttributes;
  const ask = (fn) =>
    new Promise((resolve) => {
      try {
        da[fn]((v) => resolve(chrome.runtime.lastError ? "" : String(v || "")));
      } catch {
        resolve("");
      }
    });
  let id = "", serial = "", asset = "", loc = "";
  if (da) [id, serial, asset, loc] = await Promise.all(["getDirectoryDeviceId", "getDeviceSerialNumber", "getDeviceAssetId", "getDeviceAnnotatedLocation"].map(ask));
  if (!id && !cfg.managed) id = "local-" + (await getDeviceId());
  hardware = { id, serial, asset, loc };
  return hardware;
}

// ---------- connect to the classroom server ----------
// Opens the WebSocket if one isn't already open or opening. Safe to call as often as you like: the keepalive alarm,
// browser startup, settings changes and the identify page all call it. Returns early (staying offline) when there is
// no email to connect as, or no usable key. What the server checks on its side (key, device key, Google token,
// protocol version) is in the WebSocket section of server/src/index.ts.
async function connect() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  const cfg = await getConfig();
  const info = await chrome.identity.getProfileUserInfo({ accountStatus: "ANY" });
  let email = cfg.emailOverride || info.email;
  if (!email) {
    // Chrome has no signed-in account (for example a school that isn't on Google accounts). If allowed, ask the
    // student to type their school email once. Managed devices only do this when the policy sets askForEmail.
    const mayAsk = cfg.managed ? cfg.askForEmail === true : true;
    if (!mayAsk) return;
    email = (await chrome.storage.local.get("typedEmail")).typedEmail;
    if (!email) {
      if (!askedForEmail) {
        askedForEmail = true;
        chrome.tabs.create({ url: chrome.runtime.getURL("identify.html") });
      }
      return;
    }
  }
  const deviceId = await getDeviceId();
  // The shared key goes in the WebSocket subprotocol header, not the URL, so it never shows up in
  // server logs, proxies, or the address of the request. Keys are limited to token characters.
  // `group` is an optional label from the Google Admin policy (for example "Grade 7") that lets teachers
  // add a whole group of students to a class at once.
  const group = typeof cfg.group === "string" ? cfg.group.slice(0, 100) : "";
  // `proto` and `ext` tell the server which version of this conversation we speak and which extension build this is,
  // so servers and extensions on different versions keep working together (see server/src/protocol.ts).
  const hw = await getHardware(cfg);
  const q = new URLSearchParams({ deviceId, email, group, proto: PROTOCOL, ext: chrome.runtime.getManifest().version });
  if (hw.id) for (const [k, v] of Object.entries({ hw: hw.id, serial: hw.serial, asset: hw.asset, loc: hw.loc })) if (v) q.set(k, v.slice(0, 200));
  const url = `${cfg.serverUrl}/ws/student?${q}`;
  // Which secret to show: this Chromebook's own device key once the server has given it one, otherwise the shared key.
  // With verified sign-in switched on (the extension was packed with a Google client ID), also a Google token for the
  // signed-in account, so the server can confirm who this really is.
  const { deviceKey } = await chrome.storage.local.get("deviceKey");
  const secret = deviceKey || cfg.studentKey;
  if (!/^[A-Za-z0-9._~+_-]+$/.test(secret ?? "")) return; // would be rejected by the browser anyway
  const protocols = ["classroom", secret];
  const gtoken = await getGoogleToken(cfg, email);
  if (gtoken && /^[A-Za-z0-9._~+_-]+$/.test(gtoken)) protocols.push(gtoken);
  const sock = new WebSocket(url, protocols);
  ws = sock;
  sock.onopen = () => {
    lastSeen = Date.now();
    connectedEmail = email;
    connectedSince = Date.now();
    reconnects++;
    connectProblem = "";
    // health and idle go out once the server has said hello (see handleCommand): it is not listening before that
  };
  sock.onmessage = (e) => handleCommand(JSON.parse(e.data));
  sock.onclose = async (ev) => {
    // Codes the server uses to say why: 4412 = it doesn't know this device key (forget it and register again),
    // 4411 = an admin blocked this Chromebook, 4413 = registration of new Chromebooks is closed,
    // 4403 = the Google sign-in could not be verified.
    if (ev.code === 4412) await chrome.storage.local.remove("deviceKey");
    connectProblem = { 4411: "This Chromebook was blocked by your school.", 4413: "New Chromebooks can't register right now. Ask your school.",
      4403: "Your school sign-in could not be verified." }[ev.code] || "";
    if (ws === sock) ws = null;
    connectedEmail = "";
    connectedSince = 0;
    for (const [id, p] of pendingJoins) p({ ok: false, error: "Lost the connection to the classroom server. Try again." }), pendingJoins.delete(id);
    setMode("off");
  };
}

// ---------- messages from the server ----------
// One branch per message type; each hands off to the function for that feature further down (or in filter.js /
// unblock.js). To trace a teacher action end to end: dashboard (server/public/app.js) -> server (index.ts, which sends
// the message) -> the branch here -> the feature's function.
// Messages from the server. Anything this version doesn't recognise is ignored on purpose: a newer server may
// send commands an older extension doesn't know, and that must never break it.
function handleCommand(msg) {
  lastSeen = Date.now();
  if (msg.type === "hello") {
    serverProtocol = Number(msg.protocol) || 1;
    sendHealth();
    sendIdle(true);
    reportFilterApplied();
    flushFilterOutbox();
    flushChecks();
    flushPrompts();
    requestChatHistory();
  }
  else if (msg.type === "enrolled") chrome.storage.local.set({ deviceKey: String(msg.key).slice(0, 80) }); // this Chromebook's own key
  else if (msg.type === "history") setHistory(msg.on === true);
  else if (msg.type === "concerning") setConcerning(msg);
  else if (msg.type === "aiPrompts") setAiPrompts(msg.on === true);
  else if (msg.type === "monitor") {
    // The server says how often to send pictures and how big/sharp they are (admin: Settings → Screen pictures).
    // Whatever arrives is held inside sane limits here too; anything missing keeps the built-in default.
    const n = (v, lo, hi, d) => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : d);
    frameCfg = {
      thumbMs: n(msg.thumbMs, 500, 10_000, 3000), thumbWidth: n(msg.thumbWidth, 160, 640, 320), thumbQuality: n(msg.thumbQuality, 20, 90, 40),
      fullMs: n(msg.fullMs, 500, 10_000, 1000), fullWidth: n(msg.fullWidth, 640, 1920, 1280), fullQuality: n(msg.fullQuality, 20, 90, 60),
    };
    setMode(msg.mode);
  }
  else if (msg.type === "lock") setLock(msg);
  else if (msg.type === "openUrl") openUrl(msg.url);
  else if (msg.type === "rules") setRules(msg);
  else if (msg.type === "filter") setFilter(msg);
  else if (msg.type === "checked") onChecked(msg);
  else if (msg.type === "approved") setApproved(msg.sites);
  else if (msg.type === "unblockResult") onUnblockResult(msg);
  else if (msg.type === "unblockDecision") onUnblockDecision(msg);
  else if (msg.type === "announce") showAnnouncement(msg);
  else if (msg.type === "closeTabs") closeTabs(msg.tabIds);
  else if (msg.type === "focusTab") focusTab(msg.tabId);
  else if (msg.type === "checkUpdate") checkForUpdate();
  else if (msg.type === "mute") setMute(msg);
  else if (msg.type === "sound") playSound(msg);
  else if (msg.type === "timer") setTimer(msg);
  else if (msg.type === "classes") setClassNames(msg.names);
  else if (msg.type === "joinResult") pendingJoins.get(msg.id)?.(msg), pendingJoins.delete(msg.id);
  else if (msg.type === "chatResult") pendingChats.get(msg.id)?.(msg), pendingChats.delete(msg.id);
  else if (msg.type === "unlockAskResult") pendingUnlockAsks.get(msg.id)?.(msg), pendingUnlockAsks.delete(msg.id);
  else if (msg.type === "chatMsg") addChatMsg(msg.msg);
  else if (msg.type === "chatHistory") setChatHistory(msg.msgs);
  else if (msg.type === "chatReset") requestChatHistory();
  // May the student write to a teacher now? {allowed, once}: once = chat is off and a teacher's message is waiting for
  // its one reply. Kept in chrome.storage.session "chatState" for popup.js / announce.js / lock.js (via chatview.js).
  else if (msg.type === "chatState") chrome.storage.session.set({ chatState: { allowed: msg.allowed !== false, once: msg.once === true } }).catch(() => {});
}

// ---------- the student's conversation with their teacher(s) ----------
// The server keeps the live conversation for the current class only (it is gone once the class ends). Each new message,
// from either side, arrives as {type:"chatMsg"}; {type:"chatHistory"} brings the whole conversation (asked for on
// connect, when a class ends, and whenever the pop-up or message window opens). Kept in chrome.storage.session "chat",
// which popup.js and announce.js draw as speech bubbles (chatview.js).
let chatChain = Promise.resolve();
const cleanChatMsg = (m) => ({ from: m?.from === "teacher" ? "teacher" : "student", text: String(m?.text ?? "").slice(0, 500),
  by: String(m?.by ?? "").slice(0, 100), at: Number(m?.at) || Date.now() });
function addChatMsg(m) {
  chatChain = chatChain.then(async () => {
    const { chat } = await chrome.storage.session.get("chat");
    const list = Array.isArray(chat) ? chat : [];
    const c = cleanChatMsg(m);
    if (!c.text || list.some((x) => x.at === c.at && x.from === c.from && x.text === c.text)) return;
    list.push(c);
    await chrome.storage.session.set({ chat: list.slice(-100) });
  }).catch(() => {});
}
function setChatHistory(msgs) {
  const list = (Array.isArray(msgs) ? msgs : []).map(cleanChatMsg).filter((m) => m.text).slice(-100);
  chatChain = chatChain.then(() => chrome.storage.session.set({ chat: list })).catch(() => {});
}
function requestChatHistory() {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "chatHistory" }));
}

// ---------- join a class with a code (typed in the toolbar popup) ----------
// The server decides what the code does: a student code adds this student to the class, a Chromebook code adds this
// Chromebook (whoever uses it later shows up in that class).
let connectedEmail = "";
let classNames = []; // the classes this student is in, for the toolbar popup
function setClassNames(names) {
  classNames = Array.isArray(names) ? names.slice(0, 20).map((n) => String(n).slice(0, 80)) : [];
  chrome.storage.session.set({ classes: classNames });
}
chrome.storage.session.get("classes").then(({ classes }) => { if (Array.isArray(classes)) classNames = classes; });
let connectProblem = ""; // why the server turned this Chromebook away, shown in the toolbar popup
let joinSeq = 0;
const pendingJoins = new Map(); // request id -> function that answers the popup
const pendingChats = new Map(); // same, for "Message my teacher"
let chatSeq = 0;
// "Message my teacher" from the popup: sends {type:"chat", id, text} and waits up to 10 seconds for the server's
// {type:"chatResult", id} (matched through pendingChats). joinClass below works the same way for join codes.
function sendChat(text) {
  return new Promise((resolve) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return resolve({ ok: false, error: "Not connected to the classroom server right now. Try again in a moment." });
    const id = ++chatSeq;
    pendingChats.set(id, resolve);
    ws.send(JSON.stringify({ type: "chat", id, text: String(text).slice(0, 300) }));
    setTimeout(() => { if (pendingChats.delete(id)) resolve({ ok: false, error: "The server didn't answer. It may need an update before messages work." }); }, 10_000);
  });
}
// "Request to unlock" on the lock screen: {type:"unlockAsk", id} -> the server makes this student's tile glow on the
// teacher's live view until the teacher unlocks them or clears it, and answers {type:"unlockAskResult", id, ok}.
const pendingUnlockAsks = new Map();
let unlockAskSeq = 0;
function sendUnlockAsk() {
  return new Promise((resolve) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return resolve({ ok: false, error: "Not connected to the classroom server right now. Try again in a moment." });
    const id = ++unlockAskSeq;
    pendingUnlockAsks.set(id, resolve);
    ws.send(JSON.stringify({ type: "unlockAsk", id }));
    setTimeout(() => { if (pendingUnlockAsks.delete(id)) resolve({ ok: false, error: "The server didn't answer. It may need an update first." }); }, 10_000);
  });
}
function joinClass(code) {
  return new Promise((resolve) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      connect();
      return resolve({ ok: false, error: "Not connected to the classroom server yet. Wait a few seconds and try again." });
    }
    const id = ++joinSeq;
    pendingJoins.set(id, resolve);
    ws.send(JSON.stringify({ type: "join", id, code: String(code).slice(0, 20) }));
    setTimeout(() => {
      if (!pendingJoins.delete(id)) return;
      resolve({ ok: false, error: "The server didn't answer. It may need an update before codes work." });
    }, 10_000);
  });
}

// ---------- website rules ----------
// "allow": only the listed sites (plus a few essentials) can be opened. "block": the listed sites can't.
// Uses declarativeNetRequest SESSION rules, which Chrome drops on restart, so stale rules can't linger.
// Only page navigations (main frame / iframes) are filtered; an allowed page can still load its images,
// scripts and fonts from anywhere, so allowed sites keep working.
const ALWAYS_ALLOW = ["accounts.google.com"];
let rulesState = null; // { mode, sites, until }
const BLOCKED_PAGE = chrome.runtime.getURL("blocked.html");

const hostMatches = (host, domain) => host === domain || host.endsWith("." + domain);

// A rule entry is a whole site ("youtube.com", covering its subdomains) or part of one ("docs.google.com/forms",
// covering that page and everything under it). Entries come from the server, but are checked again here because
// they end up inside Chrome's filter patterns.
const ENTRY_OK = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(\/[A-Za-z0-9._~%@:+-]+)*$/;
const cleanEntries = (list) => (Array.isArray(list) ? list : []).map(String).filter((e) => ENTRY_OK.test(e)).slice(0, 200);
const wholeSites = (list) => list.filter((e) => !e.includes("/"));
const pageEntries = (list) => list.filter((e) => e.includes("/"));

// Does this address fall under any entry? "site.com" covers the site and its subdomains; "site.com/path" covers that
// page and everything under it. Same meaning as entryCovers in server/src/filtering.ts.
function matchesEntries(urlString, entries) {
  let u;
  try { u = new URL(urlString); } catch { return false; }
  return entries.some((e) => {
    const [h, ...rest] = e.split("/");
    if (!hostMatches(u.hostname, h)) return false;
    if (!rest.length) return true;
    const path = "/" + rest.join("/");
    return u.pathname === path || u.pathname.startsWith(path + "/");
  });
}

// The sites allowed in an "allow" class mode, plus what must always open: Google sign-in and the classroom server.
async function allowedEntries() {
  const cfg = await getConfig();
  let serverHost = "";
  try {
    serverHost = new URL(cfg.serverUrl.replace(/^ws/, "http")).hostname;
  } catch {}
  return [...new Set([...rulesState.sites, ...ALWAYS_ALLOW, serverHost].filter(Boolean))];
}

// The blocked page is opened with the address it replaced after a "#", so it can say which site was blocked and
// report it to the teacher. (The "#" part never leaves the Chromebook.)
// "docs.google.com/forms" -> a pattern for that page and anything under it (capturing the whole address).
const pageRegex = (entry) => {
  const [h, ...rest] = entry.split("/");
  const esc = (x) => x.replace(/[.+]/g, "\\$&");
  return `^(https?://(?:[^/@?#]*\\.)?${esc(h)}(?::[0-9]+)?/${rest.map(esc).join("/")}(?:[/?#].*)?)$`;
};
// Turns the class mode (rulesState) into Chrome session rules. Rule ids: 1-2 the main rule, 200+ the page entries,
// 1000+ the teacher's overrides of the school filter. Page navigations go to the block page; frames are just blocked.
async function buildRules() {
  const redirect = { regexSubstitution: BLOCKED_PAGE + "#\\0" }; // \0 = the whole address that matched
  const page = "^https?://.*";
  const sites = cleanEntries(rulesState.sites);
  if (rulesState.mode === "block") {
    const rules = [];
    const whole = wholeSites(sites);
    if (whole.length) rules.push(
      { id: 1, priority: 2, action: { type: "redirect", redirect },
        condition: { regexFilter: page, requestDomains: whole, resourceTypes: ["main_frame"] } },
      { id: 2, priority: 2, action: { type: "block" }, condition: { requestDomains: whole, resourceTypes: ["sub_frame"] } });
    pageEntries(sites).forEach((e, i) => rules.push(
      { id: 200 + i * 2, priority: 2, action: { type: "redirect", redirect: { regexSubstitution: BLOCKED_PAGE + "#\\1" } },
        condition: { regexFilter: pageRegex(e), resourceTypes: ["main_frame"] } },
      { id: 201 + i * 2, priority: 2, action: { type: "block" }, condition: { urlFilter: `||${e}^`, resourceTypes: ["sub_frame"] } }));
    return rules;
  }
  // allow: everything except the listed sites is sent to the blocked page; a listed page of a site is let through by a
  // stronger rule, while the rest of that site stays blocked.
  const allowed = await allowedEntries();
  const rules = [
    { id: 1, priority: 2, action: { type: "redirect", redirect },
      condition: { regexFilter: page, excludedRequestDomains: wholeSites(cleanEntries(allowed)), resourceTypes: ["main_frame"] } },
    { id: 2, priority: 2, action: { type: "block" },
      condition: { urlFilter: "|http", excludedRequestDomains: wholeSites(cleanEntries(allowed)), resourceTypes: ["sub_frame"] } },
  ];
  pageEntries(sites).forEach((e, i) => rules.push(
    { id: 200 + i, priority: 3, action: { type: "allow" }, condition: { urlFilter: `||${e}^`, resourceTypes: ["main_frame", "sub_frame"] } }));
  // The teacher is in charge of the class: their allowed sites open even where the school filter blocks them
  // (except the school's Always blocked list). See teacherOverrideRules in filter.js.
  rules.push(...teacherOverrideRules(1000));
  return rules;
}

// Replaces all session rules at once: the class mode's (if any) plus the sites a teacher approved (unblock.js).
// Called whenever either changes, and by installFilter() since the teacher overrides depend on the filter.
async function installRules() {
  const old = await chrome.declarativeNetRequest.getSessionRules();
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: old.map((r) => r.id),
    // plus the sites a teacher opened after a student asked (unblock.js), which apply with or without a class mode
    addRules: [...(rulesState && rulesState.mode !== "open" ? await buildRules() : []), ...approvedRules(5000)],
  });
}

// Does this address break the class rules in force? (The school filter is checked in filter.js; where the two
// disagree, the school filter's own block page is shown, see the rule priorities there.)
async function violates(url) {
  if (!/^https?:/.test(url || "") || approvedOpens(url)) return false;
  return teacherBlocks(url);
}

// Rules only affect new navigations, so also move tabs that are already on a disallowed page.
async function sweepOpenTabs() {
  if (!rulesState || rulesState.mode === "open") return;
  const sh = await serverHostName();
  for (const tab of await chrome.tabs.query({})) {
    if (filterBlocks(tab.url, sh) && !(await teacherOpens(tab.url))) continue; // the filter's own sweep handles it
    if (await violates(tab.url)) chrome.tabs.update(tab.id, { url: BLOCKED_PAGE + "#" + tab.url }).catch(() => {});
  }
}
// Pages like YouTube and Google Docs change address without loading a new page, which Chrome's filter doesn't see.
chrome.webNavigation.onHistoryStateUpdated.addListener(async (d) => {
  if (d.frameId !== 0 || !rulesState || rulesState.mode === "open") return;
  if (filterBlocks(d.url, await serverHostName()) && !(await teacherOpens(d.url))) return; // filter.js redirects it
  if (await violates(d.url)) chrome.tabs.update(d.tabId, { url: BLOCKED_PAGE + "#" + d.url }).catch(() => {});
});

// mode "open" = no website limits, only the options (one tab, mute) below.
async function setRules(msg) {
  if (msg.mode !== "allow" && msg.mode !== "block" && msg.mode !== "open") return clearRules();
  rulesState = {
    mode: msg.mode, sites: msg.sites ?? [], until: msg.until, by: msg.by, name: String(msg.name ?? "").slice(0, 60),
    oneTab: msg.oneTab === true, mute: msg.mute === true, noCopyPaste: msg.noCopyPaste === true, // nocopy.js reads this
  };
  await chrome.storage.session.set({ rules: rulesState });
  await (filterState ? installFilter() : installRules()); // the filter's exceptions depend on the class rules
  await sweepOpenTabs();
  if (rulesState.oneTab) await enforceOneTab(true);
  applyMute();
}

// The class mode ended (or the server sent an unknown mode): remove its rules and its mute.
async function clearRules() {
  rulesState = null;
  await chrome.storage.session.remove("rules");
  await (filterState ? installFilter() : installRules());
  applyMute();
}

// Failsafe, run by the 30-second alarm: a class mode ends by itself at its "until" time, or if the server has been
// unreachable for longer than FAILSAFE_MS, so a server outage never leaves students stuck in a mode.
function checkRulesExpiry() {
  if (!rulesState) return;
  const serverGone = !ws || ws.readyState !== WebSocket.OPEN;
  if (Date.now() > rulesState.until || (serverGone && Date.now() - lastSeen > FAILSAFE_MS)) clearRules();
}

chrome.storage.session.get("rules").then(({ rules }) => {
  if (rules) rulesState = rules; // session rules themselves survive worker restarts
});

let lastPasteTry = 0; // a paste try is reported to the server at most every 3 seconds (see "noCopyTry" below)

// ---------- one tab only (a test mode option) ----------
// While rulesState.oneTab is on: any other tab or window is closed the moment it opens, and the ones already open are
// closed when the mode starts. The one tab that is kept is the tab the student was looking at. Extension pages (the
// lock screen, a teacher's message, the blocked page) are never touched. If the student closes their only tab, the
// next one they open becomes the kept tab, so they are never locked out of the browser.
const isExtPage = (t) => (t.url || t.pendingUrl || "").startsWith(chrome.runtime.getURL(""));
let keptTabId = null;

// Closes every tab except the one being kept. starting = the mode just began, so keep the tab the student is on.
async function enforceOneTab(starting) {
  if (!rulesState?.oneTab) return;
  const all = (await chrome.tabs.query({})).filter((t) => !isExtPage(t));
  if (!all.length) return;
  let keep = all.find((t) => t.id === keptTabId);
  if (!keep || starting) {
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    keep = (active && !isExtPage(active) && active) || all.find((t) => t.active) || all[0];
  }
  keptTabId = keep.id;
  const extra = all.filter((t) => t.id !== keep.id).map((t) => t.id);
  if (extra.length) await chrome.tabs.remove(extra).catch(() => {});
  chrome.windows.update(keep.windowId, { focused: true }).catch(() => {});
  chrome.tabs.update(keep.id, { active: true }).catch(() => {});
}

chrome.tabs.onCreated.addListener(async (tab) => {
  if (!rulesState?.oneTab || isExtPage(tab)) return;
  const others = (await chrome.tabs.query({})).filter((t) => t.id !== tab.id && !isExtPage(t));
  if (others.length) chrome.tabs.remove(tab.id).catch(() => {});
  else keptTabId = tab.id; // the student's only tab was closed: this one takes its place
});
chrome.tabs.onRemoved.addListener((id) => {
  if (id === keptTabId) keptTabId = null;
});

// ---------- mute ----------
// "Mute all" from the teacher, or the Mute option of a mode. Held until the teacher unmutes, the mode ends, the
// server has been gone too long, or it times out; tabs opened meanwhile are muted too.
let muteState = null; // { until } when a teacher pressed "Mute all"
const MUTE_MAX_MS = 2 * 60 * 60 * 1000;
const muteWanted = () => !!muteState || !!rulesState?.mute;
let wasMuted = false;

// Mutes (or unmutes) every tab to match muteWanted(); does nothing if nothing changed and nothing was muted.
async function applyMute() {
  const want = muteWanted();
  if (!want && !wasMuted) return;
  wasMuted = want;
  for (const t of await chrome.tabs.query({})) {
    if (t.mutedInfo?.muted !== want) chrome.tabs.update(t.id, { muted: want }).catch(() => {});
  }
}
// {type:"mute", muted} from the teacher's "Mute all". Kept in session storage so a worker restart doesn't unmute.
function setMute(msg) {
  muteState = msg.muted ? { until: Date.now() + MUTE_MAX_MS } : null;
  chrome.storage.session.set({ mute: muteState });
  if (!msg.muted) chrome.storage.session.remove("mute");
  applyMute();
}
chrome.storage.session.get("mute").then(({ mute }) => { if (mute) muteState = mute; });
chrome.tabs.onCreated.addListener((tab) => { if (muteWanted()) chrome.tabs.update(tab.id, { muted: true }).catch(() => {}); });
chrome.tabs.onUpdated.addListener((id, change, tab) => {
  // a tab that navigated may have been unmuted by the student
  if (muteWanted() && (change.status === "complete" || change.mutedInfo) && !tab.mutedInfo?.muted) chrome.tabs.update(id, { muted: true }).catch(() => {});
});
// Failsafe like checkRulesExpiry: "Mute all" ends after MUTE_MAX_MS or when the server has been gone too long.
function checkMuteExpiry() {
  if (!muteState) return;
  const serverGone = !ws || ws.readyState !== WebSocket.OPEN;
  if (Date.now() > muteState.until || (serverGone && Date.now() - lastSeen > FAILSAFE_MS)) setMute({ muted: false });
}

// ---------- idle / active ----------
// "active", "idle" (no keyboard or mouse for a minute) or "locked" (Chromebook screen locked). Teachers see an
// "away" marker; nothing about what the student was doing is sent.
let idleState = "active";
if (chrome.idle) {
  chrome.idle.setDetectionInterval(60);
  chrome.idle.onStateChanged.addListener((st) => { idleState = st; sendIdle(); });
  chrome.idle.queryState(60, (st) => { idleState = st; });
}
let lastIdleSent = "";
// Tells the server the idle state when it changes (force = send even if unchanged, used on hello and by the alarm).
function sendIdle(force) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  if (!force && idleState === lastIdleSent) return;
  lastIdleSent = idleState;
  ws.send(JSON.stringify({ type: "idle", state: idleState }));
}

// ---------- class browsing history (only while a class is in session) ----------
// The server says "history on" only while a class this student is in is in session, and "off" when the teacher ends
// class. While on, each page the student opens (address and title) is sent to the server, which keeps it in memory for
// the teacher and throws it away when class ends. Nothing is stored on the Chromebook.
let historyOn = false;
chrome.storage.session.get("historyOn").then(({ historyOn: v }) => { historyOn = !!v; });
// {type:"history", on}: start or stop reporting page visits for the class history.
function setHistory(on) {
  historyOn = on;
  chrome.storage.session.set({ historyOn: on });
}
const isWebUrl = (u) => /^https?:/.test(u || "");
// One {type:"nav", url, title} per page change while class history is on. Never for incognito tabs.
function reportPage(tab) {
  if (!historyOn || !tab || tab.incognito || !isWebUrl(tab.url)) return;
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "nav", url: tab.url.slice(0, 400), title: (tab.title || "").slice(0, 150) }));
}

// ---------- concerning content ----------
// The server sends word lists (admins edit them). We look at what the student SEARCHES for (the search words in the
// address) and, if the admin allows, page titles, and report only a match. Nothing is blocked, and page text and
// typing are never looked at (the one exception is "AI chatbot prompts" below, off unless the school turns it on).
let concern = { enabled: false, titles: false, lists: [] };
chrome.storage.session.get("concern").then(({ concern: v }) => { if (v) concern = v; });
const normText = (t) => " " + String(t || "").toLowerCase().replace(/[^\p{L}\p{N}']+/gu, " ").trim() + " ";
// {type:"concerning", enabled, titles, lists}: the safety-alert word lists from the server (server/src/concerning.ts).
// Each word is normalised once here (normText), so matching while browsing is a plain substring check.
function setConcerning(msg) {
  concern = {
    enabled: msg.enabled === true, titles: msg.titles === true,
    lists: (Array.isArray(msg.lists) ? msg.lists : []).slice(0, 20).map((l) => ({
      cat: String(l.cat).slice(0, 40),
      words: (Array.isArray(l.words) ? l.words : []).slice(0, 5000).map((w) => ({ w: String(w), n: normText(w) })),
    })),
  };
  chrome.storage.session.set({ concern });
}
const SEARCH_KEYS = ["q", "query", "search_query", "p", "text", "search", "k", "wd", "s"];
const reportedConcerns = new Map(); // "term|address" -> time, so reloads don't repeat
// Looks for list words in the search words of the address (SEARCH_KEYS) and, if allowed, in the page title. Reports
// at most one match per page, and the same word on the same address at most once a minute.
function checkConcerning(tab) {
  if (!concern.enabled || !tab || tab.incognito || !isWebUrl(tab.url)) return;
  let searches = [];
  try {
    const u = new URL(tab.url);
    searches = SEARCH_KEYS.map((k) => u.searchParams.get(k)).filter(Boolean).map(normText);
  } catch { return; }
  const title = concern.titles ? normText(tab.title) : "";
  for (const list of concern.lists) {
    for (const { w, n } of list.words) {
      const where = searches.some((t) => t.includes(n)) ? "search" : title && title.includes(n) ? "title" : "";
      if (!where) continue;
      const key = n + "|" + tab.url;
      if (Date.now() - (reportedConcerns.get(key) ?? 0) < 60_000) return;
      reportedConcerns.set(key, Date.now());
      if (reportedConcerns.size > 200) reportedConcerns.clear();
      if (ws && ws.readyState === WebSocket.OPEN)
        ws.send(JSON.stringify({ type: "concerning", cat: list.cat, term: w, source: where, url: tab.url.slice(0, 400), title: (tab.title || "").slice(0, 150) }));
      return; // one report per page is enough
    }
  }
}

// ---------- AI chatbot prompts ----------
// Off unless the school turned it on (server/src/prompts.ts; the school must tell students and parents first). Then
// aiprompts.js, which runs only on AI chat sites, hands over each message the student SENDS to a chatbot (not
// keystrokes, not the chatbot's answer), and it goes to the server for the safety-alert checks. Messages sent while
// the server can't be reached wait in session storage (at most 20) and go when it is back.
let aiPromptsOn = false;
chrome.storage.session.get("aiPrompts").then(({ aiPrompts }) => { aiPromptsOn = aiPrompts === true; });
function setAiPrompts(on) {
  aiPromptsOn = on;
  chrome.storage.session.set({ aiPrompts: on }); // aiprompts.js reads this
  if (!on) chrome.storage.session.remove("promptOutbox");
}
// Must match the matches of aiprompts.js in manifest.json and AI_SITES in server/src/prompts.ts.
const AI_HOSTS = ["chatgpt.com", "chat.openai.com", "claude.ai", "gemini.google.com", "aistudio.google.com", "copilot.microsoft.com",
  "perplexity.ai", "character.ai", "poe.com", "chat.deepseek.com", "grok.com", "meta.ai", "chat.mistral.ai", "huggingface.co", "pi.ai",
  "you.com", "chat.qwen.ai"];
const aiHostOf = (url) => {
  try {
    const h = new URL(url).hostname;
    return AI_HOSTS.some((d) => h === d || h.endsWith("." + d)) ? h : "";
  } catch { return ""; }
};
async function sendPrompt(site, text) {
  const m = { type: "aiPrompt", site, text: String(text).slice(0, 4000) };
  if (ws && ws.readyState === WebSocket.OPEN) return ws.send(JSON.stringify(m));
  const { promptOutbox = [] } = await chrome.storage.session.get("promptOutbox");
  chrome.storage.session.set({ promptOutbox: [...promptOutbox, m].slice(-20) });
}
async function flushPrompts() {
  const { promptOutbox = [] } = await chrome.storage.session.get("promptOutbox");
  if (!promptOutbox.length || !ws || ws.readyState !== WebSocket.OPEN) return;
  await chrome.storage.session.remove("promptOutbox");
  for (const m of promptOutbox) ws.send(JSON.stringify(m));
}

// One place sees every page change, for both of the above.
chrome.tabs.onUpdated.addListener((id, change, tab) => {
  if (!change.url && !change.title) return;
  reportPage(tab);
  checkConcerning(tab);
});

// Chrome allows ONE hidden helper page per extension, and closes it again some time after it stops playing sound, so
// it is (re)made whenever something needs it. It reads the battery and plays sounds a teacher sends.
async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument()) return;
  await chrome.offscreen.createDocument({
    url: "offscreen.html", reasons: ["BATTERY_STATUS", "AUDIO_PLAYBACK"],
    justification: "Read the battery level for the teacher's status view, and play a sound the teacher sends to this Chromebook.",
  });
}

// ---------- class timer ----------
// A teacher starts a countdown; timer.js draws it in a corner of the page. The end time is kept in session storage, which
// the page script can read (set below). "remainingMs" arrives instead of a clock time so a wrong clock on the Chromebook
// doesn't matter.
Promise.resolve(chrome.storage.session.setAccessLevel?.({ accessLevel: "TRUSTED_AND_UNTRUSTED_CONTEXTS" })).catch(() => {});
// {type:"timer", remainingMs, label, by} or {type:"timer", stop:true}. timer.js reacts to the storage change.
async function setTimer(msg) {
  if (msg.stop === true || !(msg.remainingMs > 0)) return void chrome.storage.session.remove("timer");
  const remaining = Math.min(4 * 3600_000, Number(msg.remainingMs));
  await chrome.storage.session.set({ timer: { endsAt: Date.now() + remaining, label: String(msg.label ?? "").slice(0, 40), by: String(msg.by ?? "").slice(0, 100) } });
}

// ---------- sounds from a teacher ----------
// {type:"sound", url, volume} plays a short sound out loud; {type:"sound", stop:true} stops it. The sound file must come
// from the school's own server (a path like /sounds/ding.wav), never another site. Long sounds are cut off at 20 seconds.
// This is separate from "Mute all", which only silences web pages. The Chromebook's own volume still applies.
async function playSound(msg) {
  try {
    if (msg.stop === true) { await ensureOffscreen(); return void chrome.runtime.sendMessage({ type: "stopSound" }).catch(() => {}); }
    const cfg = await getConfig();
    const base = new URL(cfg.serverUrl.replace(/^ws/, "http"));
    const url = new URL(String(msg.url ?? ""), base.origin + "/");
    if (url.origin !== base.origin) return;
    const volume = Number.isFinite(msg.volume) ? Math.min(1, Math.max(0.05, msg.volume)) : 1;
    await ensureOffscreen();
    chrome.runtime.sendMessage({ type: "playSound", url: url.href, volume, maxMs: 20_000 }).catch(() => {});
  } catch (e) {
    noteError("sound: " + (e?.message ?? e));
  }
}

// ---------- hardware status (battery, model, memory, storage) ----------
// Battery isn't available inside the background worker, so a small hidden page reads it (offscreen.js).
async function readBattery() {
  try {
    await ensureOffscreen();
    const b = await chrome.runtime.sendMessage({ type: "battery" });
    return b && typeof b.level === "number" ? b : null;
  } catch (e) {
    noteError("battery: " + (e?.message ?? e));
    return null;
  }
}
let hwStatic = null; // things that never change while running
// Battery, model, CPU, memory and storage for the health report. Each part is optional: anything Chrome won't tell
// (for example the model on an unmanaged machine) is simply left empty.
async function readHardware() {
  const out = { battery: await readBattery(), model: "", cpu: null, mem: null, storage: null };
  try {
    const m = await chrome.enterprise?.hardwarePlatform?.getHardwarePlatformInfo?.();
    out.model = [m?.manufacturer, m?.model].filter(Boolean).join(" ");
  } catch { /* only on managed devices */ }
  try {
    if (!hwStatic) { const c = await chrome.system.cpu.getInfo(); hwStatic = { cores: c.numOfProcessors, name: c.modelName || "" }; }
    out.cpu = hwStatic;
  } catch { /* ignore */ }
  try {
    const m = await chrome.system.memory.getInfo();
    out.mem = { total: m.capacity, free: m.availableCapacity };
  } catch { /* ignore */ }
  try {
    const disks = (await chrome.system.storage.getInfo()).filter((d) => d.type === "fixed");
    const total = disks.reduce((a, d) => a + d.capacity, 0);
    if (total) {
      let free = 0;
      for (const d of disks) free += (await chrome.system.storage.getAvailableCapacity(d.id)).availableCapacity;
      out.storage = { total, free };
    }
  } catch { /* ignore */ }
  return out;
}

// ---------- health ----------
async function sendHealth() {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const hwInfo = await readHardware();
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({
    ...hwInfo,
    type: "health",
    version: chrome.runtime.getManifest().version,
    uptimeSec: Math.round((Date.now() - startedAt) / 1000),
    connectedSec: connectedSince ? Math.round((Date.now() - connectedSince) / 1000) : 0,
    reconnects,
    errors: recentErrors,
    locked: !!lockState, rules: rulesState ? rulesState.mode : "", oneTab: !!rulesState?.oneTab, muted: wasMuted,
    filter: filterState?.v ?? "",
  }));
}

// ---------- message from the teacher (pops up on screen) ----------
const ANNOUNCE_URL = chrome.runtime.getURL("announce.html");
// One at a time, so several messages arriving together reuse one window instead of opening several.
let announceChain = Promise.resolve();
// {type:"announce", message, by, className}: a teacher's message pop-up (announce.html). Queued one at a time.
function showAnnouncement(msg) {
  announceChain = announceChain.then(() => showAnnouncementNow(msg)).catch(() => {});
  return announceChain;
}
async function showAnnouncementNow(msg) {
  if (lockState) return; // the lock screen stays on top; the message would be hidden behind it
  const text = String(msg.message ?? "").slice(0, 500);
  if (!text) return;
  await chrome.storage.session.set({ announce: { message: text, by: String(msg.by ?? "").slice(0, 100), className: String(msg.className ?? "").slice(0, 80), at: Date.now() } });
  // Reuse the message window if one is already open, so several messages don't pile up windows.
  const wins = await chrome.windows.getAll({ populate: true });
  const open = wins.find((w) => w.tabs?.some((t) => (t.url || t.pendingUrl || "").startsWith(ANNOUNCE_URL)));
  if (open) return chrome.windows.update(open.id, { focused: true, drawAttention: true }).catch(() => {});
  await chrome.windows.create({ url: ANNOUNCE_URL, type: "popup", width: 480, height: 560, focused: true }).catch(() => {});
}

// ---------- close tabs ----------
// With tabIds: close those tabs. Without: close every web page (http/https), leaving a new tab so no window closes.
// Extension pages (the lock screen, a teacher's message) are never closed.
async function closeTabs(tabIds) {
  const all = await chrome.tabs.query({});
  const isWeb = (t) => /^https?:/.test(t.url || t.pendingUrl || "");
  const doomed = Array.isArray(tabIds)
    ? all.filter((t) => tabIds.includes(t.id) && isWeb(t))
    : all.filter(isWeb);
  if (!doomed.length) return;
  const gone = new Set(doomed.map((t) => t.id));
  for (const winId of new Set(doomed.map((t) => t.windowId))) {
    if (all.filter((t) => t.windowId === winId).every((t) => gone.has(t.id))) {
      await chrome.tabs.create({ windowId: winId, active: true }).catch(() => {});
    }
  }
  await chrome.tabs.remove([...gone]).catch(() => {});
}

// ---------- send the student back to one tab ----------
// The teacher picked one of the student's open tabs (from the tab list in the zoomed view): bring it to the front and
// focus its window. Only web pages; a locked screen stays locked.
async function focusTab(tabId) {
  if (lockState || !Number.isInteger(tabId)) return;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || !/^https?:/.test(tab.url || tab.pendingUrl || "")) return;
  await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
  await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  // A minimized window can take focus and stay minimized, so the student would see nothing change: bring it back up
  // (maximized, the usual Chromebook layout).
  const win = await chrome.windows.get(tab.windowId).catch(() => null);
  if (win?.state === "minimized") chrome.windows.update(tab.windowId, { state: "maximized", focused: true }).catch(() => {});
}

// ---------- "check for updates now" (Settings -> Chromebooks) ----------
// An admin asked every connected Chromebook to look for a new extension version right away instead of waiting for
// Chrome's own check (every few hours). If one is found, Chrome downloads it and fires onUpdateAvailable; reloading
// then installs it and the extension reconnects within seconds. A locked screen is left alone: it updates later.
let updateAsked = false;
async function checkForUpdate() {
  updateAsked = true;
  const r = await chrome.runtime.requestUpdateCheck().catch((e) => ({ status: "error: " + e.message }));
  console.log("update check:", r?.status, r?.version || "");
}
chrome.runtime.onUpdateAvailable.addListener((d) => {
  console.log("update ready:", d.version);
  if (updateAsked && !lockState) chrome.runtime.reload();
});

// ---------- push a URL ----------
async function openUrl(raw) {
  if (lockState) return; // a locked student's screen stays locked
  let url;
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" && u.protocol !== "http:") return;
    url = u.toString();
  } catch {
    return;
  }
  if (rulesState?.oneTab && keptTabId !== null) {
    // one-tab mode: the page replaces what the student has open rather than opening a second tab
    const kept = await chrome.tabs.update(keptTabId, { url, active: true }).catch(() => null);
    if (kept) return void chrome.windows.update(kept.windowId, { focused: true }).catch(() => {});
  }
  const tab = await chrome.tabs.create({ url, active: true });
  chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
}

// ---------- screen lock ----------
// A full-screen extension page (lock.html) covers the Chromebook. While locked we pull focus back
// to it, re-open it if closed, and close any new tabs/windows. It is released on unlock, when the
// lock expires, or if the server has been unreachable for FAILSAFE_MS (so an outage can't strand a class).
const FAILSAFE_MS = 3 * 60 * 1000;
const LOCK_URL = chrome.runtime.getURL("lock.html");
let lockState = null; // { message, by, until }
let lastSeen = Date.now(); // last time we heard from the server
let lockBusy = false;

// {type:"lock", locked, message, by, until, className, chat}. locked false = unlock.
async function setLock(msg) {
  if (!msg.locked) return releaseLock();
  // chat: may the student write to the teacher right now (lock.js shows "Message my teacher" only then).
  lockState = { message: msg.message, by: msg.by, until: msg.until, className: String(msg.className ?? "").slice(0, 80), chat: msg.chat !== false };
  await chrome.storage.session.set({ lock: lockState });
  enforceLock();
}

// Unlock: forget the lock and close the lock window(s).
async function releaseLock() {
  lockState = null;
  await chrome.storage.session.remove(["lock", "unlockAsked"]);
  const wins = await chrome.windows.getAll({ populate: true });
  for (const w of wins) {
    if (w.tabs?.some((t) => (t.url || t.pendingUrl || "").startsWith(LOCK_URL))) {
      chrome.windows.remove(w.id).catch(() => {});
    }
  }
}

// Makes sure the lock window exists, is full screen and has focus. Called on lock, and whenever a window closes,
// focus moves or a tab opens while locked. lockBusy stops two calls from opening two lock windows.
async function enforceLock() {
  if (!lockState || lockBusy) return;
  lockBusy = true;
  try {
    const wins = await chrome.windows.getAll({ populate: true });
    const lockWin = wins.find((w) => w.tabs?.some((t) => (t.url || t.pendingUrl || "").startsWith(LOCK_URL)));
    if (lockWin) {
      if (lockWin.state !== "fullscreen" || !lockWin.focused) {
        await chrome.windows.update(lockWin.id, { state: "fullscreen", focused: true });
      }
    } else {
      await chrome.windows.create({ url: LOCK_URL, state: "fullscreen", focused: true });
    }
  } finally {
    lockBusy = false;
  }
}

chrome.windows.onRemoved.addListener(() => lockState && setTimeout(enforceLock, 150));
chrome.windows.onFocusChanged.addListener((id) => {
  if (lockState && id !== chrome.windows.WINDOW_ID_NONE) enforceLock();
});
chrome.tabs.onCreated.addListener((tab) => {
  if (!lockState) return;
  if ((tab.pendingUrl || tab.url || "").startsWith(LOCK_URL)) return;
  chrome.tabs.remove(tab.id).catch(() => {});
  setTimeout(enforceLock, 150);
});

// Failsafe: the lock ends at its "until" time, or after FAILSAFE_MS without the server, so an outage can't strand a
// class behind locked screens.
function checkLockExpiry() {
  if (!lockState) return;
  const serverGone = !ws || ws.readyState !== WebSocket.OPEN;
  if (Date.now() > lockState.until || (serverGone && Date.now() - lastSeen > FAILSAFE_MS)) releaseLock();
}

// Service workers restart; restore a lock that was in force.
chrome.storage.session.get("lock").then(({ lock }) => {
  if (lock) {
    lockState = lock;
    enforceLock();
  }
});

// ---------- screen capture (only while mode != "off") ----------
let frameCfg = { thumbMs: 3000, thumbWidth: 320, thumbQuality: 40, fullMs: 1000, fullWidth: 1280, fullQuality: 60 }; // picture rate/size/sharpness; the server overrides these
let loopId = 0; // bumped on every mode change, so an older capture loop that was mid-capture stops instead of running alongside the new one
// {type:"monitor", mode}: "off" (no pictures), "thumb" (small pictures for the grid) or "full" (the zoomed student).
// Starts or stops the capture loop and shows the red dot on the toolbar icon while a teacher is watching.
function setMode(next) {
  mode = next;
  clearTimeout(timer);
  loopId++;
  try {
    chrome.action?.setBadgeText({ text: mode === "off" ? "" : "●" });
    chrome.action?.setBadgeBackgroundColor({ color: "#d93025" });
  } catch (e) {
    console.warn("badge failed", e); // cosmetic only: never block capture
  }
  if (mode !== "off") tick();
}

// One round of the capture loop: send a frame, then schedule the next. id ties the loop to the mode it was started
// for, so an old loop quietly stops after a mode change.
async function tick(id = loopId) {
  if (id !== loopId || mode === "off" || !ws || ws.readyState !== WebSocket.OPEN) return;
  const started = Date.now();
  try {
    await sendFrame();
  } catch (e) {
    console.warn("frame failed", e);
  }
  if (id !== loopId) return; // the mode changed while this frame was being made: a newer loop owns the timer now
  // Keep a steady rhythm: the wait is the interval minus the time the capture itself took (Chrome allows about two
  // screen captures per second, so never go below 500 ms).
  const every = Math.max(500, mode === "full" ? frameCfg.fullMs : frameCfg.thumbMs);
  timer = setTimeout(() => tick(id), Math.max(0, every - (Date.now() - started)));
}

// Captures the visible tab, shrinks it, and sends {type:"frame", image, url, title, tabs} with the list of open tabs.
// Pages Chrome won't capture (chrome:// pages, the new tab page...) are still reported, with image null.
async function sendFrame() {
  // Capture the student's real browser window. When a message pop-up (or other small window) has focus, the last
  // focused window is that pop-up, so ask for the last focused NORMAL window instead.
  const win = await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => null);
  const [tab] = win ? await chrome.tabs.query({ active: true, windowId: win.id }) : await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) return;
  let image = null;
  try {
    const full = mode === "full";
    const maxW = full ? frameCfg.fullWidth : frameCfg.thumbWidth;
    const quality = (full ? frameCfg.fullQuality : frameCfg.thumbQuality) / 100;
    // Capture a little sharper than the final picture, since it is shrunk and saved again afterwards.
    const shot = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: Math.min(95, Math.max(70, Math.round(quality * 100) + 15)) });
    image = await downscale(shot, maxW, quality);
  } catch {
    // chrome:// pages, the new tab page, etc. can't be captured; still report URL/title.
  }
  // Every open tab, so the teacher can see (and close) what else is open, not just the visible one.
  const tabs = (await chrome.tabs.query({})).slice(0, 60).map((t) => ({
    id: t.id,
    url: (t.url || t.pendingUrl || "").slice(0, 500),
    title: (t.title || "").slice(0, 200),
    active: t.id === tab.id,
  }));
  if (ws && ws.readyState === WebSocket.OPEN && mode !== "off") {
    ws.send(JSON.stringify({ type: "frame", image, url: tab.url ?? "", title: tab.title ?? "", tabs }));
  }
}

// Shrinks a screenshot to at most maxW pixels wide and re-encodes it as JPEG at the given quality (0-1).
async function downscale(dataUrl, maxW, quality) {
  const bmp = await createImageBitmap(await (await fetch(dataUrl)).blob());
  const scale = Math.min(1, maxW / bmp.width);
  const w = Math.max(1, Math.round(bmp.width * scale));
  const h = Math.max(1, Math.round(bmp.height * scale));
  const canvas = new OffscreenCanvas(w, h);
  canvas.getContext("2d").drawImage(bmp, 0, 0, w, h);
  const out = new Uint8Array(await (await canvas.convertToBlob({ type: "image/jpeg", quality })).arrayBuffer());
  let bin = "";
  for (let i = 0; i < out.length; i += 0x8000) bin += String.fromCharCode(...out.subarray(i, i + 0x8000));
  return "data:image/jpeg;base64," + btoa(bin);
}

// (No notice is drawn on students' pages. The toolbar popup and the red dot on the toolbar icon show when a teacher is
// viewing the screen; see popup.js.)
// ---------- messages from the extension's own pages ----------
// Each kind of message is accepted only from the page that is meant to send it (checked with sender.url), so a web
// page can never pretend to be the popup or the block page. Returning true keeps sendResponse open for an async answer.
const POPUP_URL = chrome.runtime.getURL("popup.html");
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id === chrome.runtime.id && (sender.url || "").startsWith(POPUP_URL)) {
    // The toolbar popup: what to show, and joining a class.
    if (msg.type === "status") {
      getConfig().then(async (cfg) => {
        const hw = await getHardware(cfg);
        sendResponse({ connected: !!ws && ws.readyState === WebSocket.OPEN, email: connectedEmail, mode,
          identified: !!hw.id, managed: !!cfg.managed, version: chrome.runtime.getManifest().version, problem: connectProblem,
          recording: historyOn, aiPrompts: aiPromptsOn, locked: !!lockState, classes: classNames, timer: (await chrome.storage.session.get("timer")).timer || null,
          rules: rulesState ? { mode: rulesState.mode, name: rulesState.name || "", by: rulesState.by || "" } : null });
      });
      return true; // answer comes later
    }
    if (msg.type === "join") {
      joinClass(msg.code).then(sendResponse);
      return true;
    }
    if (msg.type === "chat") {
      sendChat(msg.text).then(sendResponse);
      return true;
    }
  }
  // The pop-up or the message window opened: bring the conversation up to date.
  else if (msg.type === "chatRefresh" && sender.id === chrome.runtime.id) {
    requestChatHistory();
    sendResponse({ ok: true });
  }
  // A student's reply to a teacher's message ("Got it", "I need help", or a short typed reply): passed on to the server.
  else if (msg.type === "reply" && sender.id === chrome.runtime.id) {
    const text = String(msg.text ?? "").trim().slice(0, 140);
    if (!text) sendResponse({ ok: false, error: "Type a reply first." });
    else sendChat(text).then(sendResponse); // same path as "Message my teacher": waits for the server's answer (turned off, too many...)
    return true;
  }
  // The lock screen (lock.js): "Request to unlock" (the teacher's tile for this student glows) and "Message my teacher".
  else if (msg.type === "unlockAsk" && sender.id === chrome.runtime.id && (sender.url || "").startsWith(LOCK_URL)) {
    sendUnlockAsk().then(sendResponse);
    return true;
  }
  else if (msg.type === "chat" && sender.id === chrome.runtime.id && (sender.url || "").startsWith(LOCK_URL)) {
    sendChat(msg.text).then(sendResponse);
    return true;
  }
  // nocopy.js: the student tried to copy, cut, paste or drag while the mode blocks it. Show the note in the tab's top
  // frame, and for a paste or drop tell the server, which makes their tile flash on the teacher's live view.
  else if (msg.type === "noCopyTry" && sender.id === chrome.runtime.id && sender.tab) {
    // rulesState may not be loaded yet if this message is what woke the worker.
    (rulesState ? Promise.resolve(rulesState) : chrome.storage.session.get("rules").then((x) => x.rules)).then((r) => {
      if (!r?.noCopyPaste) return;
      chrome.tabs.sendMessage(sender.tab.id, { type: "noCopyNote" }, { frameId: 0 }).catch(() => {});
      if (msg.paste === true && Date.now() - lastPasteTry > 3000 && ws && ws.readyState === WebSocket.OPEN) {
        lastPasteTry = Date.now();
        ws.send(JSON.stringify({ type: "pasteTry" }));
      }
    });
  }
  // aiprompts.js on an AI chat site: a message the student just sent to the chatbot (only while the school has this on).
  else if (msg.type === "aiPrompt" && sender.id === chrome.runtime.id && sender.tab && !sender.tab.incognito) {
    const site = aiHostOf(sender.url || "");
    (aiPromptsOn ? Promise.resolve(true) : chrome.storage.session.get("aiPrompts").then((x) => x.aiPrompts === true)).then((on) => {
      if (on && site && typeof msg.text === "string" && msg.text.trim().length >= 2) sendPrompt(site, msg.text.trim());
    });
  }
  // The blocked page asks to unblock its site, and whether it can.
  else if (msg.type === "unblockRequest" && sender.id === chrome.runtime.id && (sender.url || "").startsWith(BLOCKED_PAGE)) {
    sendUnblockRequest(String(msg.url), msg.reason).then(sendResponse);
    return true;
  }
  else if (msg.type === "canRequest" && sender.id === chrome.runtime.id && (sender.url || "").startsWith(BLOCKED_PAGE)) {
    sendResponse({ can: /^https?:/.test(String(msg.url)) && !alwaysBlocks(String(msg.url)) });
  }
  // The blocked page tells us which site it replaced; pass it on so the teacher sees who tried what.
  else if (msg.type === "blocked" && sender.id === chrome.runtime.id && (sender.url || "").startsWith(BLOCKED_PAGE)) {
    if (msg.filter === true) filterReport("blocked", String(msg.url));
    else if (rulesState && ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "blocked", url: String(msg.url).slice(0, 500) }));
  }
});

// ---------- keepalive and startup ----------
// MV3 workers sleep; an alarm wakes us to reconnect.
// Every 30 seconds: release a lock / class mode / mute whose time is up or whose server has been gone longer than
// FAILSAFE_MS, re-check one-tab mode and other extensions, send health and idle, and reconnect if needed.
chrome.alarms.create("keepalive", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => {
  checkLockExpiry();
  checkRulesExpiry();
  checkMuteExpiry();
  if (rulesState?.oneTab) enforceOneTab(false);
  if (filterState) checkOtherExtensions();
  sendHealth();
  sendIdle(true);
  connect();
});
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
chrome.storage.onChanged.addListener((_c, area) => {
  if (area === "local") {
    // settings changed in the options page: reconnect with the new values
    if (ws) ws.close();
    setTimeout(connect, 300);
  }
});
connect();

// The school web filter (always on, separate from class modes) lives in its own file.
importScripts("filter.js", "unblock.js");

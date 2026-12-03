// Student extension service worker (MV3).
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

async function getConfig() {
  const managed = await chrome.storage.managed.get(null).catch(() => ({}));
  if (managed.serverUrl) return { ...managed, emailOverride: "", managed: true };
  const local = await chrome.storage.local.get(["serverUrl", "studentKey", "emailOverride"]);
  return { ...DEV_DEFAULTS, ...Object.fromEntries(Object.entries(local).filter(([, v]) => v)) };
}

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
  if (!/^[A-Za-z0-9._~+-]+$/.test(cfg.studentKey ?? "")) return; // would be rejected by the browser anyway
  const sock = new WebSocket(url, ["classroom", cfg.studentKey]);
  ws = sock;
  sock.onopen = () => {
    lastSeen = Date.now();
    connectedEmail = email;
    connectedSince = Date.now();
    reconnects++;
    sendHealth();
    sendIdle(true);
  };
  sock.onmessage = (e) => handleCommand(JSON.parse(e.data));
  sock.onclose = () => {
    if (ws === sock) ws = null;
    connectedEmail = "";
    connectedSince = 0;
    for (const [id, p] of pendingJoins) p({ ok: false, error: "Lost the connection to the classroom server. Try again." }), pendingJoins.delete(id);
    setMode("off");
  };
}

// Messages from the server. Anything this version doesn't recognise is ignored on purpose: a newer server may
// send commands an older extension doesn't know, and that must never break it.
function handleCommand(msg) {
  lastSeen = Date.now();
  if (msg.type === "hello") serverProtocol = Number(msg.protocol) || 1;
  else if (msg.type === "monitor") setMode(msg.mode);
  else if (msg.type === "lock") setLock(msg);
  else if (msg.type === "openUrl") openUrl(msg.url);
  else if (msg.type === "rules") setRules(msg);
  else if (msg.type === "announce") showAnnouncement(msg);
  else if (msg.type === "closeTabs") closeTabs(msg.tabIds);
  else if (msg.type === "mute") setMute(msg);
  else if (msg.type === "joinResult") pendingJoins.get(msg.id)?.(msg), pendingJoins.delete(msg.id);
}

// ---------- join a class with a code (typed in the toolbar popup) ----------
// The server decides what the code does: a student code adds this student to the class, a Chromebook code adds this
// Chromebook (whoever uses it later shows up in that class).
let connectedEmail = "";
let joinSeq = 0;
const pendingJoins = new Map(); // request id -> function that answers the popup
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

async function allowedDomains() {
  const cfg = await getConfig();
  let serverHost = "";
  try {
    serverHost = new URL(cfg.serverUrl.replace(/^ws/, "http")).hostname;
  } catch {}
  return [...new Set([...rulesState.sites, ...ALWAYS_ALLOW, serverHost].filter(Boolean))];
}

// The blocked page is opened with the address it replaced after a "#", so it can say which site was blocked and
// report it to the teacher. (The "#" part never leaves the Chromebook.)
async function buildRules() {
  const redirect = { regexSubstitution: BLOCKED_PAGE + "#\\0" }; // \0 = the whole address that matched
  const page = "^https?://.*";
  if (rulesState.mode === "block") {
    return [
      { id: 1, priority: 1, action: { type: "redirect", redirect },
        condition: { regexFilter: page, requestDomains: rulesState.sites, resourceTypes: ["main_frame"] } },
      { id: 2, priority: 1, action: { type: "block" },
        condition: { requestDomains: rulesState.sites, resourceTypes: ["sub_frame"] } },
    ];
  }
  const allowed = await allowedDomains();
  return [
    { id: 1, priority: 1, action: { type: "redirect", redirect },
      condition: { regexFilter: page, excludedRequestDomains: allowed, resourceTypes: ["main_frame"] } },
    { id: 2, priority: 1, action: { type: "block" },
      condition: { urlFilter: "|http", excludedRequestDomains: allowed, resourceTypes: ["sub_frame"] } },
  ];
}

async function installRules() {
  const old = await chrome.declarativeNetRequest.getSessionRules();
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: old.map((r) => r.id),
    addRules: rulesState && rulesState.mode !== "open" ? await buildRules() : [],
  });
}

// Rules only affect new navigations, so also move tabs that are already on a disallowed site.
async function sweepOpenTabs() {
  if (!rulesState || rulesState.mode === "open") return;
  const allowed = rulesState.mode === "allow" ? await allowedDomains() : null;
  for (const tab of await chrome.tabs.query({})) {
    let host;
    try {
      const u = new URL(tab.url || "");
      if (u.protocol !== "http:" && u.protocol !== "https:") continue;
      host = u.hostname;
    } catch {
      continue;
    }
    const violates = allowed
      ? !allowed.some((d) => hostMatches(host, d))
      : rulesState.sites.some((d) => hostMatches(host, d));
    if (violates) chrome.tabs.update(tab.id, { url: BLOCKED_PAGE + "#" + tab.url }).catch(() => {});
  }
}

// mode "open" = no website limits, only the options (one tab, mute) below.
async function setRules(msg) {
  if (msg.mode !== "allow" && msg.mode !== "block" && msg.mode !== "open") return clearRules();
  rulesState = {
    mode: msg.mode, sites: msg.sites ?? [], until: msg.until, by: msg.by,
    oneTab: msg.oneTab === true, mute: msg.mute === true,
  };
  await chrome.storage.session.set({ rules: rulesState });
  await installRules();
  await sweepOpenTabs();
  if (rulesState.oneTab) await enforceOneTab(true);
  applyMute();
}

async function clearRules() {
  rulesState = null;
  await chrome.storage.session.remove("rules");
  await installRules();
  applyMute();
}

function checkRulesExpiry() {
  if (!rulesState) return;
  const serverGone = !ws || ws.readyState !== WebSocket.OPEN;
  if (Date.now() > rulesState.until || (serverGone && Date.now() - lastSeen > FAILSAFE_MS)) clearRules();
}

chrome.storage.session.get("rules").then(({ rules }) => {
  if (rules) rulesState = rules; // session rules themselves survive worker restarts
});

// ---------- one tab only (a test mode option) ----------
// While rulesState.oneTab is on: any other tab or window is closed the moment it opens, and the ones already open are
// closed when the mode starts. The one tab that is kept is the tab the student was looking at. Extension pages (the
// lock screen, a teacher's message, the blocked page) are never touched. If the student closes their only tab, the
// next one they open becomes the kept tab, so they are never locked out of the browser.
const isExtPage = (t) => (t.url || t.pendingUrl || "").startsWith(chrome.runtime.getURL(""));
let keptTabId = null;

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

async function applyMute() {
  const want = muteWanted();
  if (!want && !wasMuted) return;
  wasMuted = want;
  for (const t of await chrome.tabs.query({})) {
    if (t.mutedInfo?.muted !== want) chrome.tabs.update(t.id, { muted: want }).catch(() => {});
  }
}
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
function sendIdle(force) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  if (!force && idleState === lastIdleSent) return;
  lastIdleSent = idleState;
  ws.send(JSON.stringify({ type: "idle", state: idleState }));
}

// ---------- health ----------
function sendHealth() {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({
    type: "health",
    version: chrome.runtime.getManifest().version,
    uptimeSec: Math.round((Date.now() - startedAt) / 1000),
    connectedSec: connectedSince ? Math.round((Date.now() - connectedSince) / 1000) : 0,
    reconnects,
    errors: recentErrors,
    locked: !!lockState, rules: rulesState ? rulesState.mode : "", oneTab: !!rulesState?.oneTab, muted: wasMuted,
  }));
}

// ---------- message from the teacher (pops up on screen) ----------
const ANNOUNCE_URL = chrome.runtime.getURL("announce.html");
async function showAnnouncement(msg) {
  if (lockState) return; // the lock screen stays on top; the message would be hidden behind it
  const text = String(msg.message ?? "").slice(0, 500);
  if (!text) return;
  await chrome.storage.session.set({ announce: { message: text, by: String(msg.by ?? "").slice(0, 100), at: Date.now() } });
  // Reuse the message window if one is already open, so several messages don't pile up windows.
  const wins = await chrome.windows.getAll({ populate: true });
  const open = wins.find((w) => w.tabs?.some((t) => (t.url || t.pendingUrl || "").startsWith(ANNOUNCE_URL)));
  if (open) return chrome.windows.update(open.id, { focused: true, drawAttention: true }).catch(() => {});
  chrome.windows.create({ url: ANNOUNCE_URL, type: "popup", width: 520, height: 340, focused: true }).catch(() => {});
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

async function setLock(msg) {
  if (!msg.locked) return releaseLock();
  lockState = { message: msg.message, by: msg.by, until: msg.until };
  await chrome.storage.session.set({ lock: lockState });
  enforceLock();
}

async function releaseLock() {
  lockState = null;
  await chrome.storage.session.remove("lock");
  const wins = await chrome.windows.getAll({ populate: true });
  for (const w of wins) {
    if (w.tabs?.some((t) => (t.url || t.pendingUrl || "").startsWith(LOCK_URL))) {
      chrome.windows.remove(w.id).catch(() => {});
    }
  }
}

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
function setMode(next) {
  mode = next;
  clearTimeout(timer);
  try {
    chrome.action?.setBadgeText({ text: mode === "off" ? "" : "●" });
    chrome.action?.setBadgeBackgroundColor({ color: "#d93025" });
  } catch (e) {
    console.warn("badge failed", e); // cosmetic only: never block capture
  }
  broadcastMode();
  if (mode !== "off") tick();
}

async function tick() {
  if (mode === "off" || !ws || ws.readyState !== WebSocket.OPEN) return;
  try {
    await sendFrame();
  } catch (e) {
    console.warn("frame failed", e);
  }
  timer = setTimeout(tick, mode === "full" ? 1000 : 3000);
}

async function sendFrame() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) return;
  let image = null;
  try {
    const maxW = mode === "full" ? 1280 : 320;
    const quality = mode === "full" ? 0.6 : 0.4;
    const shot = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: 70 });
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

// ---------- "your screen is being viewed" indicator ----------
async function broadcastMode() {
  const tabs = await chrome.tabs.query({});
  for (const t of tabs) chrome.tabs.sendMessage(t.id, { type: "mode", mode }).catch(() => {});
}

const POPUP_URL = chrome.runtime.getURL("popup.html");
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "getMode") sendResponse({ mode });
  else if (sender.id === chrome.runtime.id && (sender.url || "").startsWith(POPUP_URL)) {
    // The toolbar popup: what to show, and joining a class.
    if (msg.type === "status") {
      getConfig().then(async (cfg) => {
        const hw = await getHardware(cfg);
        sendResponse({ connected: !!ws && ws.readyState === WebSocket.OPEN, email: connectedEmail, mode,
          identified: !!hw.id, managed: !!cfg.managed, version: chrome.runtime.getManifest().version });
      });
      return true; // answer comes later
    }
    if (msg.type === "join") {
      joinClass(msg.code).then(sendResponse);
      return true;
    }
  }
  // The blocked page tells us which site it replaced; pass it on so the teacher sees who tried what.
  else if (msg.type === "blocked" && sender.id === chrome.runtime.id && (sender.url || "").startsWith(BLOCKED_PAGE)) {
    if (rulesState && ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "blocked", url: String(msg.url).slice(0, 500) }));
  }
});

// MV3 workers sleep; an alarm wakes us to reconnect.
chrome.alarms.create("keepalive", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => {
  checkLockExpiry();
  checkRulesExpiry();
  checkMuteExpiry();
  if (rulesState?.oneTab) enforceOneTab(false);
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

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
  const url = `${cfg.serverUrl}/ws/student?deviceId=${encodeURIComponent(deviceId)}&email=${encodeURIComponent(email)}&group=${encodeURIComponent(group)}&proto=${PROTOCOL}&ext=${encodeURIComponent(chrome.runtime.getManifest().version)}`;
  if (!/^[A-Za-z0-9._~+-]+$/.test(cfg.studentKey ?? "")) return; // would be rejected by the browser anyway
  const sock = new WebSocket(url, ["classroom", cfg.studentKey]);
  ws = sock;
  sock.onopen = () => (lastSeen = Date.now());
  sock.onmessage = (e) => handleCommand(JSON.parse(e.data));
  sock.onclose = () => {
    if (ws === sock) ws = null;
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
    addRules: rulesState ? await buildRules() : [],
  });
}

// Rules only affect new navigations, so also move tabs that are already on a disallowed site.
async function sweepOpenTabs() {
  if (!rulesState) return;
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

async function setRules(msg) {
  if (msg.mode !== "allow" && msg.mode !== "block") return clearRules();
  rulesState = { mode: msg.mode, sites: msg.sites ?? [], until: msg.until, by: msg.by };
  await chrome.storage.session.set({ rules: rulesState });
  await installRules();
  await sweepOpenTabs();
}

async function clearRules() {
  rulesState = null;
  await chrome.storage.session.remove("rules");
  await installRules();
}

function checkRulesExpiry() {
  if (!rulesState) return;
  const serverGone = !ws || ws.readyState !== WebSocket.OPEN;
  if (Date.now() > rulesState.until || (serverGone && Date.now() - lastSeen > FAILSAFE_MS)) clearRules();
}

chrome.storage.session.get("rules").then(({ rules }) => {
  if (rules) rulesState = rules; // session rules themselves survive worker restarts
});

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

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "getMode") sendResponse({ mode });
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

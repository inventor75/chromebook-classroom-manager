// Unblock requests (loaded into the background worker by importScripts in background.js, after filter.js, so it
// shares their globals: ws, rulesState, BLOCKED_PAGE, FP, alwaysBlocks, matchesEntries, cleanEntries...).
//
// From the block page a student can ask for the site. The server sends it to the class's teacher when the student is
// in class, otherwise to the school's admins (server/src/unblock.ts). A teacher's yes opens the site until the class
// ends: the server sends the list of such sites ("approved"), and they go in as SESSION rules that beat the class mode
// and the school filter, but never the Always blocked list (whose rules have a higher priority still).
//
// THE WHOLE TRIP OF ONE REQUEST
//   blocked.js "Request to unblock site" -> runtime message {type:"unblockRequest"} -> background.js -> sendUnblockRequest() here
//   -> WebSocket {type:"unblockRequest", id, url, reason} -> server/src/unblock.ts stores it and tells the teacher/admins
//   -> the server answers at once with {type:"unblockResult", id, ok, to} (the block page says who it went to)
//   -> later a teacher/admin decides on the dashboard -> the server sends {type:"unblockDecision"} (onUnblockDecision
//      below) and, for a teacher's yes (this student or the whole class), a new {type:"approved", sites} list (setApproved below).
//   An admin's yes (for the school or for this student) changes the filter policy on the server instead, which arrives
//   as a new {type:"filter"} message (filter.js).
//
// DEBUGGING: approvedSites in the worker console; chrome.storage.session.get("decisions") for the answers the block
// page shows; approved sites are session rules with ids from 5000 (see installRules in background.js).

let approvedSites = []; // whole sites a teacher opened for this lesson
chrome.storage.session.get("approved").then(({ approved }) => { if (Array.isArray(approved)) approvedSites = approved; });

/** Does a teacher's yes open this address? (Never one on the Always blocked list.) */
function approvedOpens(url) {
  return approvedSites.length > 0 && matchesEntries(url, approvedSites) && !alwaysBlocks(url);
}

/** The approved sites as Chrome rules (session rules, so they can't outlive the class). */
function approvedRules(startId) {
  const whole = cleanEntries(approvedSites).filter((e) => !e.includes("/"));
  if (!whole.length) return [];
  return [{ id: startId, priority: FP.TEACHER, action: { type: "allow" }, condition: { requestDomains: whole, resourceTypes: ["main_frame", "sub_frame"] } }];
}

/** {type:"approved", sites} from the server. */
async function setApproved(sites) {
  approvedSites = cleanEntries(sites);
  await chrome.storage.session.set({ approved: approvedSites });
  await installRules();
  if (filterState) await sweepForFilter(); // a site that is no longer approved is closed again
  await sweepOpenTabs();
}

// Requests from the block page, answered by the server ({type:"unblockResult", id, ok, to, error}).
const pendingRequests = new Map();
let requestSeq = 0;
// Sends {type:"unblockRequest"} and waits up to 10 seconds for the server's {type:"unblockResult"} with the same id.
// Requests for Always blocked sites are refused here already (the server checks again).
function sendUnblockRequest(url, reason) {
  return new Promise((resolve) => {
    if (alwaysBlocks(url)) return resolve({ ok: false, error: "This site is blocked for everyone at school and can't be unblocked." });
    if (!ws || ws.readyState !== WebSocket.OPEN) return resolve({ ok: false, error: "Not connected to the classroom server right now. Try again in a moment." });
    const id = ++requestSeq;
    pendingRequests.set(id, resolve);
    ws.send(JSON.stringify({ type: "unblockRequest", id, url: String(url).slice(0, 1000), reason: String(reason ?? "").slice(0, 300) }));
    setTimeout(() => { if (pendingRequests.delete(id)) resolve({ ok: false, error: "The server didn't answer. It may need an update first." }); }, 10_000);
  });
}
function onUnblockResult(msg) {
  pendingRequests.get(msg.id)?.(msg);
  pendingRequests.delete(msg.id);
}

/**
 * {type:"unblockDecision", host, url, approved, by, scope, note}: the answer to a request. A block page showing that
 * site updates itself; if none is open, the student gets a message pop-up instead.
 */
async function onUnblockDecision(msg) {
  const host = String(msg.host ?? "").toLowerCase();
  const d = { host, url: String(msg.url ?? ""), approved: msg.approved === true, by: String(msg.by ?? "").slice(0, 100),
    scope: String(msg.scope ?? ""), note: String(msg.note ?? "").slice(0, 300), at: Date.now() };
  const { decisions = {} } = await chrome.storage.session.get("decisions");
  decisions[host] = d;
  await chrome.storage.session.set({ decisions });
  const tabs = await chrome.tabs.query({});
  const showing = tabs.some((t) => {
    const u = t.url || t.pendingUrl || "";
    if (!u.startsWith(BLOCKED_PAGE)) return false;
    try { return hostMatches(new URL(decodeURI(u.split("#")[1] || "")).hostname, host); } catch { return false; }
  });
  // The block page reads it from storage and says so itself. While the screen is locked a pop-up would fight the lock
  // for focus, so the answer waits for the block page.
  if (showing || lockState) return;
  const what = d.approved
    ? (d.scope === "school" ? `${host} is now unblocked for the school.` : d.scope === "student" ? `${host} is now unblocked for you.` : `You can open ${host} for the rest of this class.`)
    : `Your request to open ${host} was declined.`;
  showAnnouncement({ message: what + (d.note ? ` "${d.note}"` : ""), by: d.by, className: "" });
}

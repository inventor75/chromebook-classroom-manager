// blocked.js: the script of blocked.html, the page a student sees instead of a site that is not allowed.
//
// HOW A STUDENT GETS HERE: a Chrome network rule redirects the tab to blocked.html#<the blocked address>. Class mode
// rules are built in buildRules (background.js); school filter rules in buildFilterRules (filter.js), which add
// "?by=filter". Tabs already open on a blocked site are moved here by sweepOpenTabs / sweepForFilter.
// WHAT IT DOES: shows which site was blocked and why, tells the background worker ({type:"blocked"}) so the teacher or
// the Filters page sees the attempt, and offers "Request to unblock site" (see unblock.js for the whole trip of a request).
// DEBUGGING: open the page's own DevTools (right-click > Inspect); the decision arrives through
// chrome.storage.session "decisions", which you can watch from the background worker's console.
//
// The address that was blocked comes after the "#" (see buildRules in background.js). "?by=filter" means the school's
// web filter blocked it (filter.js) rather than the class's mode.
const byFilter = new URLSearchParams(location.search).get("by") === "filter";
if (byFilter) {
  document.getElementById("who").textContent = "Your school blocks this site. If you need it for schoolwork, ask to have it unblocked.";
  document.getElementById("modeline").remove();
}
let blockedUrl = location.hash.slice(1);
try {
  blockedUrl = decodeURI(blockedUrl);
} catch {}
let host = "";
try {
  host = new URL(blockedUrl).hostname.replace(/^www\./, "");
} catch {}
if (blockedUrl.startsWith("data:")) document.getElementById("site").textContent = "This page";
else if (host) {
  document.getElementById("site").textContent = host;
  // Let the teacher know someone tried this site (the background worker sends it to the class server).
  chrome.runtime.sendMessage({ type: "blocked", url: blockedUrl, filter: byFilter }).catch(() => {});
}
// The name of the mode the class is in, when the teacher's mode has one.
chrome.storage.session.get("rules").then(({ rules }) => {
  if (byFilter || !rules?.name) return;
  document.getElementById("mode").textContent = rules.name;
  document.getElementById("modeline").hidden = false;
}).catch(() => {});

document.getElementById("back").onclick = () => {
  if (history.length > 1) history.back();
  else window.close();
};

// ---------- asking to unblock (see unblock.js) ----------
// In class the request goes to the teacher; otherwise to the school's admins. Not offered for sites on the school's
// Always blocked list, which nobody can open.
const $ = (id) => document.getElementById(id);
const say = (text, cls = "") => { $("askstate").textContent = text; $("askstate").className = cls; $("askstate").hidden = !text; };
if (host) {
  chrome.runtime.sendMessage({ type: "canRequest", url: blockedUrl }).then((r) => { if (r?.can) $("ask").hidden = false; }).catch(() => {});
  $("ask").onclick = () => { $("ask").hidden = true; $("askbox").hidden = false; $("reason").focus(); };
  $("send").onclick = async () => {
    $("send").disabled = true;
    const r = await chrome.runtime.sendMessage({ type: "unblockRequest", url: blockedUrl, reason: $("reason").value }).catch(() => null);
    $("send").disabled = false;
    if (!r?.ok) return say(r?.error || "The request couldn't be sent. Try again.", "no");
    $("askbox").hidden = true;
    const who = r.to === "teacher" ? "your teacher" : "the school's admins";
    say(r.again ? `You already asked ${who}. You'll see the answer here.` : `Sent to ${who}. You'll see the answer here.`);
  };
  // The answer, when it comes (also if it came while this page was closed).
  const showDecision = (d) => {
    if (!d || d.at < Date.now() - 3 * 3600_000) return;
    $("ask").hidden = true;
    $("askbox").hidden = true;
    if (!d.approved) return say(`${d.by ? d.by + " said" : "The answer is"} no${d.note ? `: "${d.note}"` : "."}`, "no");
    const where = d.scope === "school" ? "for the school" : d.scope === "student" ? "for you" : "for the rest of this class";
    say(`${d.by ? d.by + " said" : "The answer is"} yes: ${host} is unblocked ${where}.`, "ok");
    $("open").hidden = false;
    $("open").onclick = () => location.replace(blockedUrl);
    if (d.scope === "student" || d.scope === "class") setTimeout(() => location.replace(blockedUrl), 1500); // the class's rules are already in
  };
  const mine = (all) => Object.entries(all || {}).find(([h]) => host === h || host.endsWith("." + h))?.[1];
  chrome.storage.session.get("decisions").then(({ decisions }) => showDecision(mine(decisions))).catch(() => {});
  chrome.storage.onChanged.addListener((c, area) => { if (area === "session" && c.decisions) showDecision(mine(c.decisions.newValue)); });
}

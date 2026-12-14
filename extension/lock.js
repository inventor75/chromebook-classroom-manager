// lock.js: the script of lock.html, the full-screen page that covers the Chromebook while a teacher locks it.
// Keeping it on top (refocusing, reopening, closing other tabs) and releasing it is done by the "screen lock"
// section of background.js.
//
// Shows the lock stored by background.js: the teacher's message big, "Your screen is locked" under it (unless the
// message already says so), then who and which class in small text. With no message, "Your screen is locked" is the
// main line.
function render(lock) {
  const msg = String(lock?.message ?? "").trim();
  document.getElementById("msg").textContent = msg || "Your screen is locked";
  document.getElementById("sub").hidden = !msg || /\blocked\b/i.test(msg);
  document.getElementById("who").textContent = [lock?.by, lock?.className].filter(Boolean).join(" · ");
}
chrome.storage.session.get("lock").then(({ lock }) => render(lock));
chrome.storage.onChanged.addListener((c, area) => area === "session" && c.lock && render(c.lock.newValue));

// ---------- "Request to unlock site" ----------
// The student types a site and why they need it. It goes the same way as the block page's request (unblock.js):
// in class to the teacher, who can say yes for this student or the class, no, or send it to the admins; out of class
// straight to the admins. The answer arrives in chrome.storage.session "decisions" (by site), and is shown here.
// The site asked for from this page is remembered in "lockAsked" so the answer still shows if the page reopens.
const $ = (id) => document.getElementById(id);
const say = (text, cls = "") => { $("reqstate").textContent = text; $("reqstate").className = cls; $("reqstate").hidden = !text; };
let asked = null; // { host, at }

/** "kidshealth.org/topic" -> "https://kidshealth.org/topic"; null if it isn't a web address. */
function siteUrl(raw) {
  let s = String(raw ?? "").trim();
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) s = "https://" + s;
  try {
    const u = new URL(s);
    return u.hostname.includes(".") ? u : null;
  } catch {
    return null;
  }
}

$("reqbtn").onclick = () => { $("reqbtn").hidden = true; $("reqbox").hidden = false; say(""); $("reqsite").focus(); };
$("reqcancel").onclick = () => { $("reqbox").hidden = true; $("reqbtn").hidden = false; };
$("reqsite").onkeydown = (e) => { if (e.key === "Enter") $("reqreason").focus(); };
$("reqsend").onclick = async () => {
  const u = siteUrl($("reqsite").value);
  if (!u) return say("Type a web address, like kidshealth.org.", "no");
  $("reqsend").disabled = true;
  const r = await chrome.runtime.sendMessage({ type: "unblockRequest", url: u.toString(), reason: $("reqreason").value }).catch(() => null);
  $("reqsend").disabled = false;
  if (!r?.ok) return say(r?.error || "The request couldn't be sent. Try again.", "no");
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  asked = { host, at: Date.now() };
  await chrome.storage.session.set({ lockAsked: asked });
  $("reqbox").hidden = true;
  $("reqbtn").hidden = false;
  $("reqsite").value = "";
  $("reqreason").value = "";
  const who = r.to === "teacher" ? "your teacher" : "the school's admins";
  say(r.again ? `You already asked ${who} for ${host}. You'll see the answer here.` : `Sent to ${who}: ${host}. You'll see the answer here.`);
};

// The answer to the request made here, when it comes.
function showDecision(decisions) {
  if (!asked) return;
  const d = Object.entries(decisions || {}).find(([h]) => asked.host === h || asked.host.endsWith("." + h))?.[1];
  if (!d || d.at < asked.at) return;
  const who = d.by ? d.by + " said" : "The answer is";
  if (!d.approved) return say(`${who} no to ${asked.host}${d.note ? `: "${d.note}"` : "."}`, "no");
  const where = d.scope === "school" ? "for the school" : d.scope === "student" ? "for you" : "for the rest of this class";
  say(`${who} yes: ${asked.host} is unblocked ${where}. You can open it when your screen is unlocked.`, "ok");
}
chrome.storage.session.get(["lockAsked", "decisions"]).then(({ lockAsked, decisions }) => {
  if (lockAsked && lockAsked.at > Date.now() - 3 * 3600_000) {
    asked = lockAsked;
    say(`You asked for ${asked.host}. You'll see the answer here.`);
    showDecision(decisions);
  }
}).catch(() => {});
chrome.storage.onChanged.addListener((c, area) => { if (area === "session" && c.decisions) showDecision(c.decisions.newValue); });

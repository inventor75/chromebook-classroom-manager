// The address that was blocked comes after the "#" (see buildRules in background.js). "?by=filter" means the school's
// web filter blocked it (filter.js) rather than the class's mode.
const byFilter = new URLSearchParams(location.search).get("by") === "filter";
if (byFilter) {
  document.getElementById("who").textContent = "Your school blocks this site. If you need it for schoolwork, ask your teacher.";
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

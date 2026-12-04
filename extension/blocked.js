// The address that was blocked comes after the "#" (see buildRules in background.js).
let blockedUrl = location.hash.slice(1);
try {
  blockedUrl = decodeURI(blockedUrl);
} catch {}
let host = "";
try {
  host = new URL(blockedUrl).hostname.replace(/^www\./, "");
} catch {}
if (host) {
  document.getElementById("site").textContent = host;
  // Let the teacher know someone tried this site (the background worker sends it to the class server).
  chrome.runtime.sendMessage({ type: "blocked", url: blockedUrl }).catch(() => {});
}
// The name of the mode the class is in, when the teacher's mode has one.
chrome.storage.session.get("rules").then(({ rules }) => {
  if (!rules?.name) return;
  document.getElementById("mode").textContent = rules.name;
  document.getElementById("modeline").hidden = false;
}).catch(() => {});

document.getElementById("back").onclick = () => {
  if (history.length > 1) history.back();
  else window.close();
};

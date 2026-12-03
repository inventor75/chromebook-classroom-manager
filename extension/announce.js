// Shows the latest message a teacher sent (stored by background.js). A newer message replaces it in place.
function render(a) {
  document.getElementById("msg").textContent = a?.message ?? "";
  document.getElementById("by").textContent = a?.by
    ? `${a.by} · ${new Date(a.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`
    : "";
}
chrome.storage.session.get("announce").then(({ announce }) => render(announce));
chrome.storage.onChanged.addListener((c, area) => area === "session" && c.announce?.newValue && render(c.announce.newValue));
document.getElementById("ok").onclick = () => window.close();

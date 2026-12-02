function render(lock) {
  document.getElementById("msg").textContent = lock?.message ?? "";
  document.getElementById("by").textContent = lock?.by ? `Locked by ${lock.by}` : "";
}
chrome.storage.session.get("lock").then(({ lock }) => render(lock));
chrome.storage.onChanged.addListener((c, area) => area === "session" && c.lock && render(c.lock.newValue));

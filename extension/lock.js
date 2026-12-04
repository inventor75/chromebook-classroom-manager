// Shows the lock stored by background.js: the teacher's message big, "Your screen is locked" under it, then who and
// which class in small text. With no message, "Your screen is locked" is the main line.
function render(lock) {
  const msg = String(lock?.message ?? "").trim();
  document.getElementById("msg").textContent = msg || "Your screen is locked";
  document.getElementById("sub").hidden = !msg;
  document.getElementById("who").textContent = [lock?.by, lock?.className].filter(Boolean).join(" · ");
}
chrome.storage.session.get("lock").then(({ lock }) => render(lock));
chrome.storage.onChanged.addListener((c, area) => area === "session" && c.lock && render(c.lock.newValue));

// lock.js: the script of lock.html, the full-screen page that covers the Chromebook while a teacher locks it.
// It only displays; keeping it on top (refocusing, reopening, closing other tabs) and releasing it is done by the
// "screen lock" section of background.js.
//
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

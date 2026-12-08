// options.js: the development settings page (options.html). Saves the server address, shared key and an email
// override in chrome.storage.local. getConfig() in background.js ignores these whenever a Google Admin policy sets
// serverUrl, so students can't use this page to repoint a school Chromebook. Saving reconnects at once (background.js
// listens for storage changes).
const fields = ["serverUrl", "studentKey", "emailOverride"];
chrome.storage.local.get(fields).then((v) => fields.forEach((f) => (document.getElementById(f).value = v[f] ?? "")));
document.getElementById("save").onclick = async () => {
  await chrome.storage.local.set(Object.fromEntries(fields.map((f) => [f, document.getElementById(f).value.trim()])));
  document.getElementById("ok").textContent = "Saved";
};

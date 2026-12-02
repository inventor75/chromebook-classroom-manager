const fields = ["serverUrl", "studentKey", "emailOverride"];
chrome.storage.local.get(fields).then((v) => fields.forEach((f) => (document.getElementById(f).value = v[f] ?? "")));
document.getElementById("save").onclick = async () => {
  await chrome.storage.local.set(Object.fromEntries(fields.map((f) => [f, document.getElementById(f).value.trim()])));
  document.getElementById("ok").textContent = "Saved";
};

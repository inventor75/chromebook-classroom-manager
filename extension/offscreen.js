// Hidden helper page: reads the battery for the extension's background worker (which can't).
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type !== "battery") return;
  navigator.getBattery().then((b) => sendResponse({ level: b.level, charging: b.charging })).catch(() => sendResponse(null));
  return true; // answer comes later
});

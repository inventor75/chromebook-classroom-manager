// Hidden helper page. The extension's background worker can't read the battery or play audio, so it asks this page.
let audio = null, cutoff = null;
const stop = () => { clearTimeout(cutoff); if (audio) { audio.pause(); audio = null; } };
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === "battery") {
    navigator.getBattery().then((b) => sendResponse({ level: b.level, charging: b.charging })).catch(() => sendResponse(null));
    return true; // answer comes later
  }
  if (msg.type === "playSound") {
    stop();
    audio = new Audio(msg.url);
    audio.volume = msg.volume;
    audio.onended = stop;
    audio.play().catch(() => stop());
    cutoff = setTimeout(stop, Math.min(20_000, msg.maxMs || 20_000)); // never longer than 20 seconds
  } else if (msg.type === "stopSound") stop();
});

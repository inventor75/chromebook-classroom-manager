// Shows a small, always-visible notice on the page while a teacher is viewing this student's screen.
(() => {
  if (window.top !== window) return;
  const host = document.createElement("div");
  host.style.cssText = "all:initial;position:fixed;right:12px;bottom:12px;z-index:2147483647;pointer-events:none;display:none";
  const root = host.attachShadow({ mode: "closed" });
  const pill = document.createElement("div");
  pill.textContent = "● Your teacher can see this screen";
  pill.style.cssText =
    "font:13px system-ui,sans-serif;color:#fff;background:#d93025;padding:6px 12px;border-radius:99px;box-shadow:0 2px 8px rgba(0,0,0,.3)";
  root.append(pill);
  document.documentElement.append(host);

  const apply = (mode) => (host.style.display = mode && mode !== "off" ? "block" : "none");
  chrome.runtime.sendMessage({ type: "getMode" }).then((r) => apply(r?.mode)).catch(() => {});
  chrome.runtime.onMessage.addListener((m) => m.type === "mode" && apply(m.mode));
})();

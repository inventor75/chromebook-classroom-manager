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
  const rec = document.createElement("div");
  rec.textContent = "● The pages you visit in this class are recorded until class ends";
  rec.style.cssText = pill.style.cssText + ";background:#5f6368;margin-top:6px;display:none";
  root.append(pill, rec);
  document.documentElement.append(host);

  let viewed = false, recording = false;
  const show = () => {
    pill.style.display = viewed ? "block" : "none";
    rec.style.display = recording ? "block" : "none";
    host.style.display = viewed || recording ? "block" : "none";
  };
  chrome.runtime.sendMessage({ type: "getMode" }).then((r) => { viewed = !!r?.mode && r.mode !== "off"; recording = !!r?.recording; show(); }).catch(() => {});
  chrome.runtime.onMessage.addListener((m) => {
    if (m.type === "mode") { viewed = !!m.mode && m.mode !== "off"; show(); }
    else if (m.type === "recording") { recording = m.on === true; show(); }
  });
})();

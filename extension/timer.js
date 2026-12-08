// timer.js: a content script (listed in manifest.json) that runs on web pages; see setTimer in background.js.
//
// The countdown a teacher starts for the class. Runs on ordinary web pages and draws a small pill in the top-right
// corner while a timer is running; it cannot be clicked, so it never gets in the way. The time itself lives in
// chrome.storage.session (put there by background.js); nothing here talks to the server or reads the page.
(() => {
  if (window !== window.top) return; // only the main page, not frames inside it
  let host = null, label = null, tick = null, timer = null;

  const fmt = (ms) => {
    const s = Math.max(0, Math.ceil(ms / 1000));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
    return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(r).padStart(2, "0");
  };

  function show() {
    if (host) return;
    host = document.createElement("div");
    host.setAttribute("style", "all:initial;position:fixed;top:12px;right:12px;z-index:2147483647;pointer-events:none;");
    const root = host.attachShadow({ mode: "closed" });
    root.innerHTML = `<style>
      .pill{font:600 15px/1.2 system-ui,sans-serif;color:#fff;background:#2a1a55;border-radius:999px;padding:.45em .9em;box-shadow:0 2px 10px rgba(0,0,0,.35);display:flex;gap:.55em;align-items:baseline;opacity:.95}
      .pill.low{background:#c8102e;animation:p 1s infinite}
      .pill.done{background:#c8102e}
      .t{font-variant-numeric:tabular-nums;font-size:17px}.l{font-weight:500;font-size:13px;opacity:.85;max-width:16em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      @keyframes p{50%{opacity:.6}}
    </style><div class="pill"><span class="t"></span><span class="l"></span></div>`;
    label = { pill: root.querySelector(".pill"), t: root.querySelector(".t"), l: root.querySelector(".l") };
    (document.documentElement || document.body).append(host);
  }
  function hide() {
    clearInterval(tick); tick = null;
    host?.remove(); host = null; label = null;
  }
  function render() {
    if (!timer) return hide();
    const left = timer.endsAt - Date.now();
    if (left < -15_000) return hide(); // "Time's up" stays for 15 seconds
    show();
    label.pill.classList.toggle("low", left > 0 && left <= 60_000);
    label.pill.classList.toggle("done", left <= 0);
    label.t.textContent = left > 0 ? fmt(left) : "Time's up";
    label.l.textContent = timer.label || "";
  }
  function apply(t) {
    timer = t && typeof t.endsAt === "number" ? t : null;
    clearInterval(tick); tick = null;
    if (!timer) return hide();
    render();
    tick = setInterval(render, 500);
  }

  chrome.storage.session.get("timer").then(({ timer: t }) => apply(t)).catch(() => {});
  chrome.storage.onChanged.addListener((c, area) => { if (area === "session" && c.timer) apply(c.timer.newValue); });
})();

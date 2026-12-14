// nocopy.js: a content script (manifest.json) that runs in every frame of every web page, as early as possible.
//
// When the class mode has "Block copy and paste" on (an "Essay" mode), it stops copy, cut, paste and drag-and-drop on
// the page, including Google Docs (whose typing happens in a hidden same-origin frame, which is why this runs in all
// frames). The menu items that use the clipboard API (Docs' Edit -> Paste, right-click -> Paste) are handled by
// nocopy-main.js, which runs in the page's own world; this script tells it when blocking is on with a "cm-nocopy"
// event. Each try shows the student a short note (in the top frame, via background.js), and a paste or drop also
// makes their tile flash on the teacher's live view. The mode itself lives in chrome.storage.session ("rules", put
// there by background.js setRules); nothing here reads the page.
//
// Known limits, on purpose: chrome:// pages, other apps, and retyping aren't covered.
(() => {
  let on = false;
  const tell = () => document.dispatchEvent(new CustomEvent("cm-nocopy", { detail: on }));
  const apply = (r) => {
    on = !!(r && r.noCopyPaste === true);
    tell();
  };
  chrome.storage.session.get("rules").then(({ rules }) => apply(rules)).catch(() => {});
  chrome.storage.onChanged.addListener((c, area) => { if (area === "session" && c.rules) apply(c.rules.newValue); });

  let lastTry = 0;
  const tried = (paste) => {
    const now = Date.now();
    if (now - lastTry < 800) return; // one key press can fire several events (keydown, beforeinput, paste)
    lastTry = now;
    try { chrome.runtime.sendMessage({ type: "noCopyTry", paste }).catch(() => {}); } catch { /* extension reloaded */ }
  };
  const INPUT_TYPES = /^(insertFromPaste|insertFromPasteAsQuotation|insertFromDrop|deleteByCut|deleteByDrag|insertFromYank)$/;
  const block = (e) => {
    if (!on) return;
    if (e.type === "beforeinput" && !INPUT_TYPES.test(e.inputType || "")) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.type !== "beforeinput") tried(e.type === "paste" || e.type === "drop");
  };
  const onTry = (e) => { if (on) tried(e.detail === "paste"); }; // a try through the clipboard API (nocopy-main.js)
  const attach = () => {
    // Capturing on window, added before any page script runs, so this sees each event before the page does.
    for (const t of ["copy", "cut", "paste", "dragstart", "drop", "beforeinput"]) window.addEventListener(t, block, true);
    document.addEventListener("cm-nocopy-ask", tell); // nocopy-main.js asks when it starts, in case it missed the news
    document.addEventListener("cm-nocopy-try", onTry);
  };
  attach();
  // document.open() wipes every listener on the window and document. Pages use it to fill a frame they made, and Google
  // Docs' hidden typing frame is one of those, so put them back when the document is rewritten. (Adding the same
  // listener twice does nothing.)
  new MutationObserver(() => { attach(); tell(); }).observe(document, { childList: true });

  // The note itself, shown only in the top frame (the hidden Docs frame has nowhere to show it).
  if (window !== window.top) return;
  let host = null, hideAt = 0;
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type !== "noCopyNote") return;
    if (!host) {
      host = document.createElement("div");
      host.setAttribute("style", "all:initial;position:fixed;left:50%;bottom:28px;transform:translateX(-50%);z-index:2147483647;pointer-events:none;");
      const root = host.attachShadow({ mode: "closed" });
      root.innerHTML = `<style>
        .n{font:500 15px/1.3 system-ui,sans-serif;color:#fff;background:#2a1a55;border-radius:10px;padding:.6em 1em;box-shadow:0 2px 12px rgba(0,0,0,.35);animation:f .15s ease-out}
        @keyframes f{from{opacity:0;transform:translateY(6px)}}
      </style><div class="n">Copy and paste are turned off in this class.</div>`;
    }
    if (!host.isConnected) (document.body || document.documentElement).append(host);
    hideAt = Date.now() + 2500;
    setTimeout(() => { if (Date.now() >= hideAt) host?.remove(); }, 2600);
  });
})();

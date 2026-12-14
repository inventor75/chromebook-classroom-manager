// nocopy-main.js: runs in the page's own world (manifest.json "world": "MAIN"), in every frame, before page scripts.
//
// The other half of nocopy.js: while blocking is on, the page's clipboard API (navigator.clipboard read/write and
// document.execCommand copy/cut/paste) refuses, so menu items like Google Docs' Edit -> Paste can't get around the
// blocked keyboard shortcuts. It can't read the extension's storage, so nocopy.js tells it with "cm-nocopy" events
// and it reports tries back with "cm-nocopy-try". Nothing else from the page is read or sent anywhere.
(() => {
  let on = false;
  const listen = (e) => { on = e.detail === true; };
  document.addEventListener("cm-nocopy", listen);
  document.dispatchEvent(new CustomEvent("cm-nocopy-ask"));
  // document.open() wipes the listener (see nocopy.js); nocopy.js re-sends the state after a rewrite.
  new MutationObserver(() => {
    document.addEventListener("cm-nocopy", listen);
    document.dispatchEvent(new CustomEvent("cm-nocopy-ask"));
  }).observe(document, { childList: true });
  const refuse = (kind) => {
    document.dispatchEvent(new CustomEvent("cm-nocopy-try", { detail: kind }));
    return Promise.reject(new DOMException("Copy and paste are turned off in this class.", "NotAllowedError"));
  };
  const C = window.Clipboard?.prototype;
  if (C) {
    for (const [name, kind] of [["read", "paste"], ["readText", "paste"], ["write", "copy"], ["writeText", "copy"]]) {
      const orig = C[name];
      if (typeof orig !== "function") continue;
      Object.defineProperty(C, name, {
        configurable: true, writable: true,
        value: function (...args) { return on ? refuse(kind) : orig.apply(this, args); },
      });
    }
  }
  const exec = Document.prototype.execCommand;
  if (typeof exec === "function") {
    Object.defineProperty(Document.prototype, "execCommand", {
      configurable: true, writable: true,
      value: function (cmd, ...rest) {
        const c = String(cmd).toLowerCase();
        if (on && (c === "copy" || c === "cut" || c === "paste")) {
          document.dispatchEvent(new CustomEvent("cm-nocopy-try", { detail: c === "paste" ? "paste" : "copy" }));
          return false;
        }
        return exec.call(this, cmd, ...rest);
      },
    });
  }
})();

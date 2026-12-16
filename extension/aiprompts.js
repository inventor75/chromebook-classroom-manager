// aiprompts.js: a content script (manifest.json) that runs only on AI chat sites (ChatGPT, Claude, Gemini, Copilot...).
//
// OFF unless the school's admin turned on Settings -> Safety alerts -> AI chatbot prompts (server/src/prompts.ts),
// which the school may only do after telling students and parents. background.js keeps that switch in
// chrome.storage.session ("aiPrompts").
//
// When it is on, this reads the message box at the moment the student SENDS a message (Enter without Shift, or a click
// on the send button) and passes that one message to background.js, which sends it to the school's server for the
// safety-alert checks. It does not log keystrokes, never sees text the student deleted or didn't send, and never
// reads the chatbot's answers or anything else on the page.
(() => {
  let on = false;
  chrome.storage.session.get("aiPrompts").then(({ aiPrompts }) => { on = aiPrompts === true; }).catch(() => {});
  chrome.storage.onChanged.addListener((c, area) => { if (area === "session" && c.aiPrompts) on = c.aiPrompts.newValue === true; });

  const BOX = 'textarea, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]';
  const boxOf = (node) => (node && node.nodeType === 1 ? node : node?.parentElement)?.closest?.(BOX) || null;
  let lastBox = null; // the message box the student last typed in
  document.addEventListener("focusin", (e) => { const b = boxOf(e.target); if (b) lastBox = b; }, true);
  const textOf = (b) => (b ? String(b.tagName === "TEXTAREA" ? b.value : b.innerText || b.textContent || "").trim() : "");

  let lastText = "", lastAt = 0;
  const sendText = (text) => {
    if (!on || text.length < 2) return;
    const now = Date.now();
    if (text === lastText && now - lastAt < 5000) return; // Enter and the button's click for the same message
    lastText = text; lastAt = now;
    try { chrome.runtime.sendMessage({ type: "aiPrompt", text: text.slice(0, 4000) }).catch(() => {}); } catch { /* extension reloaded */ }
  };

  // Enter (not Shift+Enter, and not while an input method is composing a character) sends on these sites. Listening on
  // window in the capture phase sees the key before the page clears the box.
  window.addEventListener("keydown", (e) => {
    if (!on || e.key !== "Enter" || e.shiftKey || e.isComposing || e.altKey) return;
    const b = boxOf(e.target);
    if (b) sendText(textOf(b));
  }, true);

  // The send button: a button labelled "Send", "Submit" or similar, or a form's submit button.
  const SEND = /\b(send|submit)\b/i;
  const isSendButton = (btn) => {
    if (!btn || btn.disabled) return false;
    const label = [btn.getAttribute("aria-label"), btn.getAttribute("data-testid"), btn.getAttribute("title"), btn.id, btn.textContent].join(" ");
    return SEND.test(label.replace(/[-_]/g, " ")) || (btn.type === "submit" && !!btn.form?.querySelector(BOX));
  };
  window.addEventListener("click", (e) => {
    if (!on) return;
    const btn = e.target?.closest?.('button, [role="button"]');
    if (!isSendButton(btn)) return;
    const box = btn.form?.querySelector(BOX) || (lastBox && lastBox.isConnected ? lastBox : null) || document.querySelector(BOX);
    sendText(textOf(box));
  }, true);
})();

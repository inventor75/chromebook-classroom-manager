// chatview.js: draws the student's conversation with their teacher(s) as speech bubbles. Used by popup.html and
// announce.html. The conversation lives in chrome.storage.session "chat" (kept up to date by background.js from the
// server, current class only); this redraws whenever it changes.
function showChat(box, emptyText) {
  const hhmm = (t) => new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const draw = (list) => {
    const msgs = Array.isArray(list) ? list : [];
    box.replaceChildren();
    if (!msgs.length) {
      const p = document.createElement("p");
      p.className = "chatempty";
      p.textContent = emptyText;
      box.append(p);
      return;
    }
    for (const m of msgs) {
      const b = document.createElement("div");
      b.className = "bub " + (m.from === "teacher" ? "teacher" : "me");
      const t = document.createElement("span");
      t.textContent = m.text;
      const s = document.createElement("small");
      s.textContent = (m.from === "teacher" ? (m.by || "Teacher") + " · " : "You · ") + hhmm(m.at);
      b.append(t, s);
      box.append(b);
    }
    box.scrollTop = box.scrollHeight;
  };
  chrome.storage.session.get("chat").then(({ chat }) => draw(chat));
  chrome.storage.onChanged.addListener((c, area) => { if (area === "session" && c.chat) draw(c.chat.newValue); });
  chrome.runtime.sendMessage({ type: "chatRefresh" }).catch(() => {});
}

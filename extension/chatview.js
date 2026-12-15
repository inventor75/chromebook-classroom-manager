// chatview.js: draws the student's conversation with their teacher(s) as speech bubbles. Used by popup.html and
// announce.html. The conversation lives in chrome.storage.session "chat" (kept up to date by background.js from the
// server, current class only); this redraws whenever it changes.
// Whether the student may write to a teacher right now: cb({allowed, once}), now and whenever it changes. Sent by the
// server ({type:"chatState"}); with nothing stored yet (an older server) it counts as allowed. With student chat off a
// student can't start a message; a teacher's one-to-one message lets them send ONE reply (once = this is it).
const CHAT_OFF_NOTE = "Your teacher has chat turned off. You can reply once when your teacher messages you.";
const CHAT_ONCE_NOTE = "Your teacher has chat turned off. You can send one reply.";
function onChatState(cb) {
  const norm = (s) => ({ allowed: s?.allowed !== false, once: s?.once === true });
  chrome.storage.session.get("chatState").then(({ chatState }) => cb(norm(chatState))).catch(() => cb(norm(null)));
  chrome.storage.onChanged.addListener((c, area) => { if (area === "session" && c.chatState) cb(norm(c.chatState.newValue)); });
}
/** Shows the chat-off note in `note` (an element) for this state, or hides it. */
function showChatNote(note, st) {
  note.textContent = !st.allowed ? CHAT_OFF_NOTE : st.once ? CHAT_ONCE_NOTE : "";
  note.hidden = !note.textContent;
}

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

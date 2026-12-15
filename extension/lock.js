// lock.js: the script of lock.html, the full-screen page that covers the Chromebook while a teacher locks it.
// Keeping it on top (refocusing, reopening, closing other tabs) and releasing it is done by the "screen lock"
// section of background.js.
//
// Shows the lock stored by background.js: the teacher's message big, "Your screen is locked" under it (unless the
// message already says so), then who and which class in small text. With no message, "Your screen is locked" is the
// main line. A locked student can:
//   - "Request to unlock": the student's tile on the teacher's live view glows until the teacher unlocks them or
//     clears it (a teacher may simply have forgotten). Sent as {type:"unlockAsk"} through background.js.
//   - "Message my teacher": the same chat as the toolbar popup, shown only while the student may write: chat on, or
//     chat off with a teacher's message waiting for its one reply (lock.chat, sent by the server with the lock).
const $ = (id) => document.getElementById(id);

function render(lock) {
  const msg = String(lock?.message ?? "").trim();
  $("msg").textContent = msg || "Your screen is locked";
  $("sub").hidden = !msg || /\blocked\b/i.test(msg);
  $("who").textContent = [lock?.by, lock?.className].filter(Boolean).join(" · ");
  // chat (from the server): student chat is on, or it's off and the teacher's message is waiting for its one reply.
  // Off: no button; a chat box that is open stays open (so the reply just sent shows) but loses its send box.
  const chat = lock?.chat !== false;
  $("chatbtn").hidden = !chat;
  $("chatform").hidden = !chat;
}
// The note under the box: "chat turned off..." / "you can send one reply".
onChatState((st) => showChatNote($("chatnote"), st));
chrome.storage.session.get("lock").then(({ lock }) => render(lock));
chrome.storage.onChanged.addListener((c, area) => area === "session" && c.lock && render(c.lock.newValue));

// ---------- Request to unlock ----------
const sayAsk = (text, cls = "") => { $("askstate").textContent = text; $("askstate").className = cls; $("askstate").hidden = !text; };
const showAsked = () => {
  $("askbtn").textContent = "Unlock requested";
  $("askbtn").classList.add("asked");
  sayAsk("Your teacher can see that you asked to be unlocked.");
};
$("askbtn").onclick = async () => {
  $("askbtn").disabled = true;
  const r = await chrome.runtime.sendMessage({ type: "unlockAsk" }).catch(() => null);
  $("askbtn").disabled = false;
  if (!r?.ok) return sayAsk(r?.error || "The request couldn't be sent. Try again.", "no");
  await chrome.storage.session.set({ unlockAsked: Date.now() });
  showAsked();
};
// Asked already during this lock (the page can be reopened while locked)? The flag is cleared with the lock.
chrome.storage.session.get(["unlockAsked", "lock"]).then(({ unlockAsked, lock }) => {
  if (unlockAsked && lock && unlockAsked > Date.now() - 3600_000) showAsked();
}).catch(() => {});

// ---------- Message my teacher ----------
let chatShown = false;
$("chatbtn").onclick = () => {
  $("chatbox").hidden = !$("chatbox").hidden;
  if (!$("chatbox").hidden) {
    if (!chatShown) showChat($("chatlog"), "Write to your teacher. They'll answer here.");
    chatShown = true;
    $("chattext").focus();
  }
};
$("chatform").onsubmit = async (e) => {
  e.preventDefault();
  const text = $("chattext").value.trim();
  if (!text) return;
  $("chatsend").disabled = true;
  $("chatresult").className = "";
  $("chatresult").textContent = "Sending…";
  const r = await chrome.runtime.sendMessage({ type: "chat", text }).catch(() => null);
  $("chatsend").disabled = false;
  if (r?.ok) {
    $("chatresult").textContent = r.delivered ? "" : "Your teacher will see it when they open your class.";
    $("chattext").value = "";
  } else {
    $("chatresult").className = "err";
    $("chatresult").textContent = r?.error || "Couldn't send. Try again.";
  }
};
$("chattext").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $("chatform").requestSubmit(); } });

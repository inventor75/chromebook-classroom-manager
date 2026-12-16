// popup.js: the script of popup.html, the window that opens from the extension's toolbar icon.
//
// Asks the background worker for {type:"status"} (answered in the "messages from the extension's own pages" section
// of background.js) and shows whether it is connected (with the reason the server turned it away, if any). Kept short
// on purpose: what the teacher is doing shows on the screen itself (lock page, timer, block page). Also sends {type:"join"}
// for a join code and {type:"chat"} for "Message my teacher". The popup has no connection of its own.
//
// Toolbar popup: shows whether this Chromebook is connected, and lets a student type a join code.
// The background worker does the talking to the server (see joinClass in background.js).
const $ = (id) => document.getElementById(id);

function loadStatus() {
  return chrome.runtime.sendMessage({ type: "status" }).then((s) => {
    if (!s) return;
    $("status").classList.toggle("on", s.connected);
    $("statustext").textContent = s.connected ? `Connected as ${s.email}` : s.problem || "Not connected to the classroom server";
    $("ver").textContent = `Version ${s.version}.`;
    $("ainote").hidden = s.aiPrompts !== true; // the school turned on the safety check of AI chatbot prompts
  }).catch(() => {});
}
loadStatus();

$("f").onsubmit = async (e) => {
  e.preventDefault();
  const code = $("code").value.trim();
  if (!code) return;
  const btn = $("f").querySelector("button");
  btn.disabled = true;
  $("result").className = "";
  $("result").textContent = "Joining…";
  try {
    const r = await chrome.runtime.sendMessage({ type: "join", code });
    if (r && r.ok) {
      $("result").className = "ok";
      $("result").textContent =
        r.kind === "devices"
          ? r.already
            ? `This Chromebook is already part of ${r.className}.`
            : `Done! This Chromebook${r.device ? ` (${r.device})` : ""} is now part of ${r.className}.`
          : r.already
            ? `You're already in ${r.className}.`
            : `You joined ${r.className}.`;
      $("code").value = "";
    } else {
      $("result").className = "err";
      $("result").textContent = (r && r.error) || "Something went wrong. Try again.";
    }
  } catch {
    $("result").className = "err";
    $("result").textContent = "Something went wrong. Try again.";
  } finally {
    btn.disabled = false;
  }
};

// Message my teacher: goes to the teacher(s) watching the class, who answer in a small window on this screen.
$("chatform").onsubmit = async (e) => {
  e.preventDefault();
  const text = $("chattext").value.trim();
  if (!text) return;
  $("chatsend").disabled = true;
  $("chatresult").className = "";
  $("chatresult").textContent = "Sending…";
  try {
    const r = await chrome.runtime.sendMessage({ type: "chat", text });
    if (r && r.ok) {
      // The message shows up as a bubble above; only say something when the teacher isn't looking right now.
      $("chatresult").className = "ok";
      $("chatresult").textContent = r.delivered ? "" : "Your teacher will see it when they open your class.";
      $("chattext").value = "";
    } else {
      $("chatresult").className = "err";
      $("chatresult").textContent = (r && r.error) || "Couldn't send. Try again.";
    }
  } catch {
    $("chatresult").className = "err";
    $("chatresult").textContent = "Couldn't send. Try again.";
  } finally {
    $("chatsend").disabled = false;
  }
};
showChat($("chatlog"), ""); // hidden while empty (popup.html CSS)
// Chat off: no send box (the server refuses anyway), just a note; one reply after the teacher writes.
onChatState((st) => {
  $("chatform").hidden = !st.allowed;
  showChatNote($("chatnote"), st);
  if (!st.allowed && $("chatresult").className !== "err") $("chatresult").textContent = "";
});
$("chattext").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $("chatform").requestSubmit(); } });

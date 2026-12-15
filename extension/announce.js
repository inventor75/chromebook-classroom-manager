// announce.js: the script of announce.html, the pop-up window with a teacher's message.
// background.js (showAnnouncementNow) stores the message in chrome.storage.session "announce" and opens this window;
// the window re-renders when storage changes, so a newer message replaces the old one in place.
//
// Shows the whole conversation for this class as bubbles (chatview.js, from chrome.storage.session "chat"); the title
// and class line come from the latest teacher message (chrome.storage.session "announce").
// Replies ("Got it", "I need help", a short typed reply) go to background.js as {type:"reply"}, which sends them to
// the server; the server treats them like a student chat message (onStudentChat in server/src/index.ts, stored by
// server/src/chat.ts) and shows them to the student's teachers.
const $ = (id) => document.getElementById(id);
let current = null;
function render(a) {
  current = a;
  $("title").textContent = a?.by ? `Message from ${a.by}` : "Message from your teacher";
  const time = a?.at ? new Date(a.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "";
  $("meta").textContent = [a?.className, time].filter(Boolean).join(" · ");
  $("sent").hidden = true; // a new message from the teacher starts fresh
  for (const b of document.querySelectorAll("button.quick, #replyform button")) b.disabled = false;
}
async function reply(text) {
  text = text.trim().slice(0, 140);
  if (!text) return;
  const buttons = document.querySelectorAll("button.quick, #replyform button");
  for (const b of buttons) b.disabled = true;
  let r = null;
  try { r = await chrome.runtime.sendMessage({ type: "reply", text, at: current?.at }); } catch {}
  // Always re-enable, so a student can answer again and again.
  for (const b of buttons) b.disabled = false;
  const ok = !!(r && r.ok);
  // A sent reply shows up as a bubble (the server sends it back); only a problem needs words here.
  $("sent").textContent = ok ? "" : (r && r.error) || "Couldn't send. Try again.";
  $("sent").hidden = ok;
  if (ok) $("replytext").value = "";
  $("replytext").focus();
}
showChat($("log"), "Your teacher's messages show here.");
chrome.storage.session.get("announce").then(({ announce }) => render(announce));
chrome.storage.onChanged.addListener((c, area) => area === "session" && c.announce?.newValue && render(c.announce.newValue));
for (const b of document.querySelectorAll("button.quick")) b.onclick = () => reply(b.dataset.reply);
$("replyform").onsubmit = (e) => { e.preventDefault(); reply($("replytext").value); };
$("ok").onclick = () => window.close();
// Chat off: the reply buttons and box only show while the student may answer (one reply after a teacher's message).
onChatState((st) => {
  $("quickrow").hidden = !st.allowed;
  $("replyform").hidden = !st.allowed;
  showChatNote($("chatnote"), st);
});

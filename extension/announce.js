// announce.js: the script of announce.html, the pop-up window with a teacher's message.
// background.js (showAnnouncementNow) stores the message in chrome.storage.session "announce" and opens this window;
// the window re-renders when storage changes, so a newer message replaces the old one in place.
//
// Shows the latest message a teacher sent (stored by background.js). A newer message replaces it in place.
// Replies ("Got it", "I need help", a short typed reply) go to background.js as {type:"reply"}, which sends them to
// the server; the server treats them like a student chat message (onStudentChat in server/src/index.ts, stored by
// server/src/chat.ts) and shows them to the student's teachers.
const $ = (id) => document.getElementById(id);
let current = null;
function render(a) {
  current = a;
  $("title").textContent = a?.by ? `Message from ${a.by}` : "Message from your teacher";
  $("msg").textContent = a?.message ?? "";
  const time = a?.at ? new Date(a.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "";
  $("meta").textContent = [a?.className, time].filter(Boolean).join(" · ");
  $("sent").hidden = true;
  for (const b of document.querySelectorAll("button.quick, #replyform button")) b.disabled = false;
}
async function reply(text) {
  text = text.trim().slice(0, 140);
  if (!text) return;
  for (const b of document.querySelectorAll("button.quick, #replyform button")) b.disabled = true;
  await chrome.runtime.sendMessage({ type: "reply", text, at: current?.at }).catch(() => {});
  $("sent").textContent = `Sent: “${text}”`;
  $("sent").hidden = false;
  $("replytext").value = "";
}
chrome.storage.session.get("announce").then(({ announce }) => render(announce));
chrome.storage.onChanged.addListener((c, area) => area === "session" && c.announce?.newValue && render(c.announce.newValue));
for (const b of document.querySelectorAll("button.quick")) b.onclick = () => reply(b.dataset.reply);
$("replyform").onsubmit = (e) => { e.preventDefault(); reply($("replytext").value); };
$("ok").onclick = () => window.close();

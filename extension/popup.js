// Toolbar popup: shows whether this Chromebook is connected, and lets a student type a join code.
// The background worker does the talking to the server (see joinClass in background.js).
const $ = (id) => document.getElementById(id);

function item(list, text, cls) {
  const li = document.createElement("li");
  li.textContent = text;
  if (cls) li.className = cls;
  list.append(li);
}
function loadStatus() {
  return chrome.runtime.sendMessage({ type: "status" }).then((s) => {
    if (!s) return;
    $("status").classList.toggle("on", s.connected);
    $("statustext").textContent = s.connected ? `Connected as ${s.email}` : s.problem || "Not connected to the classroom server";
    const now = $("now");
    now.replaceChildren();
    if (s.locked) item(now, "Your screen is locked by your teacher", "watch");
    if (s.mode && s.mode !== "off") item(now, "Your teacher can see your screen", "watch");
    if (s.rules) {
      const what = s.rules.mode === "allow" ? "only some sites allowed" : s.rules.mode === "block" ? "some sites blocked" : "";
      item(now, [s.rules.name ? `Mode: ${s.rules.name}` : "A class mode is on", what].filter(Boolean).join(" · "));
    }
    if (s.recording) item(now, "The pages you visit are recorded until class ends");
    if (!now.children.length) item(now, "Nothing right now", "none");
    const classes = Array.isArray(s.classes) ? s.classes : [];
    $("classes").replaceChildren();
    for (const c of classes) item($("classes"), c);
    $("classessec").hidden = !classes.length;
    $("ver").textContent = `Version ${s.version}`;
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
      setTimeout(loadStatus, 800); // the new class shows up once the server sends the list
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

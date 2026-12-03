// Toolbar popup: shows whether this Chromebook is connected, and lets a student type a join code.
// The background worker does the talking to the server (see joinClass in background.js).
const $ = (id) => document.getElementById(id);

chrome.runtime.sendMessage({ type: "status" }).then((s) => {
  if (!s) return;
  $("status").classList.toggle("on", s.connected);
  $("statustext").textContent = s.connected ? `Connected as ${s.email}` : s.problem || "Not connected to the classroom server";
  $("viewed").hidden = s.mode === "off";
  $("recording").hidden = !s.recording;
  $("ver").textContent = `Version ${s.version}`;
}).catch(() => {});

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

// identify.js: the script of identify.html.
// Writing typedEmail to chrome.storage.local makes background.js connect at once (its storage.onChanged listener).
// To test it again, clear it from the worker console: chrome.storage.local.remove("typedEmail").
//
// Shown only when Chrome has no signed-in account to read the student's email from (see background.js).
// The typed email is kept on this device and sent to the classroom server when the extension connects.
document.getElementById("f").addEventListener("submit", async (e) => {
  e.preventDefault();
  const email = document.getElementById("email").value.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    document.getElementById("err").textContent = "That doesn't look like an email address.";
    return;
  }
  await chrome.storage.local.set({ typedEmail: email });
  document.body.innerHTML = "<h1>Thanks!</h1><p>You can close this tab.</p>";
});

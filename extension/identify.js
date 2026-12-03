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

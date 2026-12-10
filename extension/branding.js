// branding.js: puts the school's logo (uploaded in the dashboard's Settings > School, served by the class server at
// /school-logo) at the top of the block and lock pages. If there is no logo, or the server can't be reached, the
// page just keeps its usual look. The server allows this picture to be shown by other origins (this page's origin
// is chrome-extension://) and caches it for 5 minutes.
(async () => {
  try {
    const managed = await chrome.storage.managed.get("serverUrl").catch(() => ({}));
    const url = managed.serverUrl || (await chrome.storage.local.get("serverUrl")).serverUrl;
    if (!url) return;
    const base = url.replace(/^ws/, "http").replace(/\/+$/, "");
    const img = document.createElement("img");
    img.className = "schoollogo";
    img.alt = "";
    img.onload = () => document.getElementById("schoollogo")?.replaceChildren(img);
    img.src = base + "/school-logo";
  } catch {}
})();

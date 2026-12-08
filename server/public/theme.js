// theme.js: loaded in the <head> of index.html (before app.css draws anything). Sets data-theme="light" or "dark" on
// <html>; app.css has a colour set for each. localStorage keys: "look" (this browser's own choice: light, dark or
// auto) and "schoolLook" (the school default, copied there by app.js). Clear them to start over.
//
// Runs before the page draws, so it doesn't flash the wrong colours. The look is chosen per browser with the header
// toggle ("auto" follows the computer); until someone picks one, the school's default from Settings is used
// (app.js remembers it here after it loads /api/config).
(function () {
  var pick = localStorage.getItem("look") || localStorage.getItem("schoolLook") || "light";
  var dark = pick === "dark" || (pick === "auto" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
})();

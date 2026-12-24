// Runs before first paint: pick the theme so the page never flashes the wrong one.
// Order: ?theme=light|dark, then the remembered choice, then the system setting.
// Also records ?still=1 (or the reduced-motion preference) as data-still on <html>.
(function () {
  "use strict";
  var root = document.documentElement;
  var q = new URLSearchParams(window.location.search);
  var KEY = "bvl-theme";
  var theme = q.get("theme");
  var source = "url";
  if (theme !== "light" && theme !== "dark") {
    source = "stored";
    try {
      theme = window.localStorage.getItem(KEY);
    } catch (e) {
      theme = null;
    }
    if (theme !== "light" && theme !== "dark") {
      source = "system";
      theme = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    }
  }
  root.setAttribute("data-theme", theme);
  root.setAttribute("data-theme-source", source);
  var reduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (q.get("still") === "1" || reduced) root.setAttribute("data-still", "1");
  var y = parseInt(q.get("y") || "", 10);
  if (y > 0 && "scrollRestoration" in window.history) window.history.scrollRestoration = "manual";
})();

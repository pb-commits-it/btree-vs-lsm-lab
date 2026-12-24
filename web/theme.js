// Runs before first paint: pick the theme so the page never flashes the wrong one.
// Order: ?theme=light|dark, then the remembered choice, then the system setting.
// Also records ?still=1 (or the reduced-motion preference) as data-still on <html>.
// Over http(s) it also preloads the bundled fonts, and it holds the first paint until they load.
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
  // Preload the bundled fonts over http(s). A file:// page cannot make the CORS-mode font
  // preload requests, so there the stylesheet loads them on its own.
  if (window.location.protocol !== "file:") {
    var fonts = [
      "instrument-serif-latin-400-normal", "instrument-serif-latin-400-italic",
      "inter-tight-latin-400-normal", "inter-tight-latin-500-normal", "inter-tight-latin-600-normal",
      "ibm-plex-mono-latin-400-normal", "ibm-plex-mono-latin-500-normal", "ibm-plex-mono-latin-600-normal"
    ];
    for (var i = 0; i < fonts.length; i++) {
      var l = document.createElement("link");
      l.rel = "preload";
      l.as = "font";
      l.type = "font/woff2";
      l.crossOrigin = "anonymous";
      l.href = "./fonts/" + fonts[i] + ".woff2";
      document.head.appendChild(l);
    }
  }
  // Keep the page unpainted until its fonts are in, at most 3 s (the block period of
  // font-display: block), so no text reflows and nothing shifts after the first paint.
  // The stylesheet is already loaded here, so document.fonts knows every face.
  if (document.fonts && typeof document.fonts.load === "function" && typeof Promise === "function") {
    root.setAttribute("data-fonts", "wait");
    var show = function () {
      root.removeAttribute("data-fonts");
    };
    var faces = [
      '400 16px "Instrument Serif"', 'italic 400 16px "Instrument Serif"',
      '400 16px "Inter Tight"', '500 16px "Inter Tight"', '600 16px "Inter Tight"',
      '400 16px "IBM Plex Mono"', '500 16px "IBM Plex Mono"', '600 16px "IBM Plex Mono"'
    ];
    var loads = [];
    for (var j = 0; j < faces.length; j++) loads.push(document.fonts.load(faces[j]));
    Promise.all(loads).then(show, show);
    window.setTimeout(show, 3000);
  }
  var y = parseInt(q.get("y") || "", 10);
  if (y > 0 && "scrollRestoration" in window.history) window.history.scrollRestoration = "manual";
})();

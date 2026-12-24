#!/usr/bin/env node
// Twelve-state browser gate for the built page plus the README plates, in headless Chrome.
//
// Page states: 1024x768, 1170x800, 1280x720, 1440x900, 1920x1080 and 390x844, each in the light
// and the dark theme. Per state: axe-core 0 violations, 0px horizontal overflow, 0 console
// errors, 0 requests other than the page's own files, < 1,500 DOM elements and the 3 bundled
// font families loaded. The hero chart position is recorded at every size and must sit inside
// the first viewport at 1440x900 and 390x844.
//
// Control sizes: every visible control must be >= 44x44 px on the page as loaded, with each of
// the 4 inspector tabs open, with the Method dialog open and (where the button is shown, below
// 761 px) with the Controls dialog open; axe and overflow are checked in each of those views
// too. Chart markers: each has an invisible 44 px hit circle, but neighbours' circles overlap
// and a click goes to the nearest marker centre among the circles it falls in, so a marker can
// only be selected by pointer inside its *own region*: its hit circle minus the parts nearer to
// a neighbour whose circle also covers them (a Voronoi cell clipped to the circle). The gate
// computes that region for every marker, clipped to the chart's <svg> box, as the set of whole
// CSS pixel positions it owns (mouse events report integer clientX/clientY at device scale 1,
// so these are exactly the distinct click positions), records its area in px and as a share of
// the hit circle, and the largest circle centred on the marker inside it (diameter
// min(hit diameter, distance to the nearest other centre)). It then clicks with the real mouse
// at each marker's centre and at the farthest owned pixel in each of 8 directions, requiring
// every click to select that marker, and requires every marker to own at least one pixel.
//
// Plates (assets/architecture-{light,dark}.svg): opened as documents; the 3 embedded font
// families must load from data: URLs (no other request), and every <text> must leave >= 8%
// spare width and height inside its data-box, with the box inside its data-in rectangle.
//
// Usage: node tools/verify_ui_cdp.mjs <out-dir> [web/dist]
// Writes <out-dir>/ui-verify.json and screenshots ui-{theme}-{w}x{h}.png, plate-{theme}.png.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchChrome, startStaticServer } from "./cdp_helper.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
if (!process.argv[2]) {
  console.error("usage: node tools/verify_ui_cdp.mjs <out-dir> [web/dist]");
  process.exit(2);
}
const OUT = path.resolve(process.argv[2]);
const DIST = path.resolve(process.argv[3] ?? path.join(ROOT, "web", "dist"));
const ASSETS = path.join(ROOT, "assets");
const AXE = path.join(ROOT, "web", "node_modules", "axe-core", "axe.min.js");
const STATES = [[1024, 768], [1170, 800], [1280, 720], [1440, 900], [1920, 1080], [390, 844]];
const FOLD_REQUIRED = new Set(["1440x900", "390x844"]);
const FAMILIES = ["IBM Plex Mono", "Instrument Serif", "Inter Tight"];
const PLATES = ["light", "dark"];
const HEADROOM = 0.08;
const READY_MS = 180000;

const failures = [];
let checks = 0;
function check(cond, label) {
  checks += 1;
  if (!cond) {
    failures.push(label);
    console.error(`  FAIL: ${label}`);
  }
  return cond;
}

fs.mkdirSync(OUT, { recursive: true });
const report = {
  tool: "verify_ui_cdp",
  host: { cpu: os.cpus()[0]?.model ?? "unknown", threads: os.cpus().length, loadavg1m: Math.round(os.loadavg()[0] * 100) / 100 },
  states: [],
  plates: [],
  ok: false,
};

for (const [f, why] of [[path.join(DIST, "index.html"), "run npm --prefix web run build"], [AXE, "run npm --prefix web ci"]]) {
  if (!fs.existsSync(f)) {
    console.error(`FAIL: missing ${path.relative(ROOT, f)} (${why})`);
    process.exit(1);
  }
}
for (const m of PLATES) check(fs.existsSync(path.join(ASSETS, `architecture-${m}.svg`)), `plate assets/architecture-${m}.svg exists`);

const OWN_FILE = /^\/(|index\.html|styles\.css|theme\.js|app\.js|lab_worker\.js|favicon\.svg|fonts\/[a-z0-9-]+\.woff2)$/;
const server = await startStaticServer(DIST);
const chrome = await launchChrome();
const { page, evaluate } = chrome;

let consoleErrors = [];
let foreign = [];
let allowedOrigin = server.baseUrl;
let ownFile = OWN_FILE;
page.on("Runtime.consoleAPICalled", (p) => {
  if (p.type === "error" || p.type === "assert") consoleErrors.push(p.args?.map((a) => a.value ?? a.description).join(" "));
});
page.on("Runtime.exceptionThrown", (p) => consoleErrors.push(p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text));
// Chrome asks for /favicon.ico by itself when a bare SVG is the top-level document; that
// request does not come from the plate, so it is not counted.
const browserFavicon = (u) => /\/favicon\.ico$/.test(u ?? "");
page.on("Log.entryAdded", (p) => {
  if (p.entry.level === "error" && !browserFavicon(p.entry.url)) consoleErrors.push(`${p.entry.source}: ${p.entry.text}`);
});
page.on("Network.requestWillBeSent", (p) => {
  const u = p.request.url;
  if (u === "about:blank" || u.startsWith("data:")) return;
  if (browserFavicon(u) && p.type === "Other") return;
  if (!u.startsWith(allowedOrigin)) {
    foreign.push(u.slice(0, 120));
    return;
  }
  const rel = new URL(u).pathname;
  if (!ownFile.test(rel)) foreign.push(rel);
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(expr, label, ms = READY_MS) {
  const ok = await evaluate(
    `new Promise((resolve) => {
      const end = Date.now() + ${ms};
      const poll = () => {
        let v = false;
        try { v = Boolean(${expr}); } catch (e) { v = false; }
        if (v) return resolve(true);
        if (Date.now() > end) return resolve(false);
        setTimeout(poll, 50);
      };
      poll();
    })`,
    { timeoutMs: ms + 10000 },
  );
  check(ok, `wait: ${label}`);
  return ok;
}

const MEASURE = `(() => {
  const vis = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    if (el.closest("dialog:not([open])")) return false;
    const cs = getComputedStyle(el);
    if (cs.visibility === "hidden" || cs.display === "none") return false;
    return r.right > 0 && r.bottom > 0 && r.left < innerWidth;
  };
  const hero = document.getElementById("hero-chart").getBoundingClientRect();
  const controls = [...document.querySelectorAll("a[href], button, select, input, textarea, [tabindex]:not([tabindex='-1'])")]
    .filter((el) => !el.closest("#hero-chart") && vis(el));
  const sizes = controls.map((el) => { const r = el.getBoundingClientRect(); return { id: el.id || el.className || el.tagName, w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10 }; });
  const fams = [...document.fonts].filter((f) => f.status === "loaded").map((f) => f.family.replace(/["']/g, ""));
  return {
    theme: document.documentElement.getAttribute("data-theme"),
    compute: document.body.getAttribute("data-compute"),
    heroTop: Math.round(hero.top * 10) / 10,
    heroBottom: Math.round(hero.bottom * 10) / 10,
    innerHeight,
    overflowPx: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
    controls: sizes.length,
    minControlPx: sizes.length ? Math.min(...sizes.map((s) => Math.min(s.w, s.h))) : 0,
    small: sizes.filter((s) => s.w < 44 || s.h < 44),
    dom: document.getElementsByTagName("*").length,
    families: [...new Set(fams)].sort(),
    markers: document.querySelectorAll("#hero-chart .pt").length,
  };
})()`;

const axeSource = fs.readFileSync(AXE, "utf8");
async function runAxe() {
  const has = await evaluate("typeof window.axe === 'object'");
  if (!has) await page.send("Runtime.evaluate", { expression: axeSource, returnByValue: true });
  return evaluate(`axe.run(document, { resultTypes: ["violations"] }).then((r) => r.violations.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.length, target: v.nodes[0] && v.nodes[0].target.join(" ") })))`);
}

// Hit circles of the chart markers, and each marker's centre and hit radius in viewport px.
const POINT_TARGETS = `(() => {
  const pts = [...document.querySelectorAll("#hero-chart .pt")];
  const box = document.querySelector("#hero-chart .pt").ownerSVGElement.getBoundingClientRect();
  return pts.map((p) => {
    const hit = p.querySelector(".pt-hit").getBoundingClientRect();
    return { key: p.getAttribute("data-key"), w: Math.round(hit.width * 10) / 10, h: Math.round(hit.height * 10) / 10, x: hit.left + hit.width / 2, y: hit.top + hit.height / 2, r: Math.min(hit.width, hit.height) / 2, box: { l: box.left, t: box.top, r: box.right, b: box.bottom } };
  });
})()`;

// Marker selection rule of web/src/pareto_svg.ts (pointAt): among the hit circles containing
// the point, the nearest centre wins (the first in order on an exact tie). Points outside the
// chart's <svg> box reach no marker.
function ownerAt(targets, x, y) {
  const b = targets[0]?.box;
  if (!b || x < b.l || x >= b.r || y < b.t || y >= b.b) return -1;
  let best = -1;
  let bestD = Infinity;
  targets.forEach((t, j) => {
    const d = Math.hypot(t.x - x, t.y - y);
    if (d <= t.r && d < bestD) {
      best = j;
      bestD = d;
    }
  });
  return best;
}

const DIRS = 8;

// Own region of marker `i`: the whole pixel positions it owns (count = area in px^2), the
// diameter of the largest circle centred on the marker inside the region, and click probes at
// the farthest owned pixel in each of DIRS directions.
function ownRegion(targets, i) {
  const t = targets[i];
  let cells = 0;
  for (let gy = Math.floor(t.y - t.r); gy <= Math.ceil(t.y + t.r); gy++) {
    for (let gx = Math.floor(t.x - t.r); gx <= Math.ceil(t.x + t.r); gx++) {
      if (ownerAt(targets, gx, gy) === i) cells += 1;
    }
  }
  const nearest = Math.min(Infinity, ...targets.filter((_, j) => j !== i).map((o) => Math.hypot(o.x - t.x, o.y - t.y)));
  const probes = [];
  for (let k = 0; k < DIRS; k++) {
    const a = (2 * Math.PI * k) / DIRS + Math.PI / DIRS;
    // Walk out along the ray; keep the farthest whole pixel owned by this marker.
    let best = null;
    for (let d = 0; d <= t.r + 1; d += 0.25) {
      const x = Math.round(t.x + d * Math.cos(a));
      const y = Math.round(t.y + d * Math.sin(a));
      if (ownerAt(targets, x, y) === i) best = { x, y, d: Math.round(Math.hypot(x - t.x, y - t.y) * 10) / 10 };
    }
    if (best) probes.push(best);
  }
  return {
    areaPx2: cells,
    circleAreaPx2: Math.PI * t.r * t.r,
    ownDiameterPx: Math.min(2 * t.r, nearest),
    overlapped: nearest < 2 * t.r,
    probes,
  };
}

async function clickAt(x, y) {
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
    await page.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
  }
  await sleep(40);
}

// Measure one view (a tab or a dialog open): controls >= 44 px, overflow, axe.
async function measureView(t, view, rows) {
  await evaluate("document.fonts.ready.then(() => true)");
  await sleep(120);
  const m = await evaluate(MEASURE);
  const axe = await runAxe();
  rows.push({ view, controls: m.controls, minControlPx: m.minControlPx, overflowPx: m.overflowPx, axe: axe.length, dom: m.dom, small: m.small });
  check(m.small.length === 0, `${t} ${view}: controls >= 44px (small: ${JSON.stringify(m.small).slice(0, 300)})`);
  check(m.overflowPx === 0, `${t} ${view}: horizontal overflow ${m.overflowPx}px`);
  check(axe.length === 0, `${t} ${view}: axe violations ${JSON.stringify(axe)}`);
  check(m.dom < 1500, `${t} ${view}: DOM ${m.dom} < 1500`);
  return m;
}

const PLATE_MEASURE = `(() => {
  const fams = [...document.fonts].filter((f) => f.status === "loaded").map((f) => f.family.replace(/["']/g, ""));
  const texts = [...document.querySelectorAll("text")];
  const bad = [];
  let minW = Infinity;
  let minH = Infinity;
  let worst = "";
  for (const t of texts) {
    const box = (t.getAttribute("data-box") || "").split(" ").map(Number);
    if (box.length !== 4 || box.some((v) => !Number.isFinite(v))) { bad.push({ text: t.textContent.slice(0, 60), why: "no data-box" }); continue; }
    const [x, y, w, h] = box;
    const b = t.getBBox();
    const hw = 1 - b.width / w;
    const hh = 1 - b.height / h;
    if (hw < minW) { minW = hw; worst = t.textContent.slice(0, 60); }
    minH = Math.min(minH, hh);
    const inside = b.x >= x - 0.5 && b.x + b.width <= x + w + 0.5 && b.y >= y - 0.5 && b.y + b.height <= y + h + 0.5;
    let inRect = true;
    const rid = t.getAttribute("data-in");
    if (rid) {
      const el = document.getElementById(rid);
      const r = el ? el.getBBox() : null;
      inRect = Boolean(r) && x >= r.x - 0.01 && x + w <= r.x + r.width + 0.01 && y >= r.y - 0.01 && y + h <= r.y + r.height + 0.01;
    }
    if (hw < ${HEADROOM} || hh < ${HEADROOM} || !inside || !inRect) bad.push({ text: t.textContent.slice(0, 60), headroomW: Math.round(hw * 1000) / 1000, headroomH: Math.round(hh * 1000) / 1000, inside, inRect });
  }
  return { families: [...new Set(fams)].sort(), texts: texts.length, minHeadroomW: Math.round(minW * 1000) / 1000, minHeadroomH: Math.round(minH * 1000) / 1000, worst, bad };
})()`;

try {
  await page.send("Page.enable");
  await page.send("Runtime.enable");
  await page.send("Network.enable");
  await page.send("Log.enable");

  for (const [w, h] of STATES) {
    for (const theme of ["light", "dark"]) {
      const tag = `${w}x${h}`;
      console.log(`==> ${tag} ${theme}`);
      consoleErrors = [];
      foreign = [];
      await page.send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: w < 600 });
      await page.send("Emulation.setTouchEmulationEnabled", { enabled: w < 600 });
      await page.send("Page.navigate", { url: `${server.baseUrl}/?theme=${theme}&still=1` });
      await sleep(200);
      await waitFor(`document.readyState === "complete" && document.body.getAttribute("data-ready") === "1" && document.body.getAttribute("data-state") === "ready"`, `${tag} ${theme}: WASM run rendered`);
      await evaluate("document.fonts.ready.then(() => true)");
      await sleep(200);
      const m = await evaluate(MEASURE);
      const axe = await runAxe();
      const shot = `ui-${theme}-${w}x${h}.png`;
      await chrome.screenshot(path.join(OUT, shot));
      const t = `${tag} ${theme}`;

      // Chart markers: 44 px hit circles; each marker's own region is measured and clicked.
      await evaluate(`document.getElementById("hero-chart").scrollIntoView({ block: "center" })`);
      await sleep(150);
      const targets = await evaluate(POINT_TARGETS);
      const smallTargets = targets.filter((p) => p.w < 44 || p.h < 44);
      const regions = targets.map((_, i) => ownRegion(targets, i));
      const selectedKey = () => evaluate(`document.querySelector('#hero-chart .pt[aria-selected="true"]')?.getAttribute("data-key") ?? null`);
      // Centre first, then each direction in turn across all markers, so consecutive clicks
      // aim at different markers and a click that selects nothing cannot pass unnoticed.
      const missed = [];
      let clicks = 0;
      for (let k = -1; k < DIRS; k++) {
        for (let i = 0; i < targets.length; i++) {
          const p = k < 0 ? { x: targets[i].x, y: targets[i].y } : regions[i].probes[k];
          if (!p) continue;
          await clickAt(p.x, p.y);
          clicks += 1;
          const sel = await selectedKey();
          if (sel !== targets[i].key) missed.push({ key: targets[i].key, dir: k < 0 ? "centre" : k, got: sel });
        }
      }
      const unowned = targets.filter((_, i) => regions[i].areaPx2 === 0).map((p) => p.key);
      check(targets.length > 0 && smallTargets.length === 0, `${t}: chart marker hit circles >= 44px (${targets.length} markers; small: ${JSON.stringify(smallTargets).slice(0, 200)})`);
      check(unowned.length === 0, `${t}: every marker owns some pixels (none: ${JSON.stringify(unowned).slice(0, 200)})`);
      check(missed.length === 0, `${t}: clicks across each marker's own region select it (missed: ${JSON.stringify(missed).slice(0, 300)})`);
      const minTargetPx = targets.length ? Math.min(...targets.map((p) => Math.min(p.w, p.h))) : 0;
      const r1 = (v) => Math.round(v * 10) / 10;
      const markerRegions = {
        overlapped: regions.filter((g) => g.overlapped).length,
        minOwnAreaPx2: r1(Math.min(...regions.map((g) => g.areaPx2))),
        minOwnAreaShare: Math.round(Math.min(...regions.map((g) => g.areaPx2 / g.circleAreaPx2)) * 1000) / 1000,
        minOwnDiameterPx: r1(Math.min(...regions.map((g) => g.ownDiameterPx))),
        clicks,
        clicksSelectingTheirMarker: clicks - missed.length,
        missed,
      };

      // Each inspector tab, then the dialogs.
      const views = [];
      for (const tab of ["pages", "filter", "mixer", "ledger"]) {
        await evaluate(`document.getElementById("tab-${tab}").click()`);
        await sleep(100);
        if (tab === "filter") await waitFor(`document.querySelectorAll("#fl-body tr").length === 13`, `${t}: filter lab measured`);
        await evaluate(`document.getElementById("tab-${tab}").scrollIntoView({ block: "start" })`);
        await measureView(t, `tab ${tab}`, views);
      }
      await evaluate(`window.scrollTo(0, 0)`);
      await evaluate(`document.getElementById("method-open").click()`);
      await sleep(200);
      check(await evaluate(`document.getElementById("method-dialog").open`), `${t}: Method dialog opened`);
      await measureView(t, "Method dialog", views);
      await evaluate(`document.getElementById("method-close").click()`);
      await sleep(150);
      const ctlShown = await evaluate(`getComputedStyle(document.getElementById("ctl-open")).display !== "none"`);
      if (ctlShown) {
        await evaluate(`document.getElementById("ctl-open").click()`);
        await sleep(200);
        check(await evaluate(`document.getElementById("ctl-dialog").open`), `${t}: Controls dialog opened`);
        await measureView(t, "Controls dialog", views);
        await evaluate(`document.getElementById("ctl-close").click()`);
        await sleep(150);
      }
      check(consoleErrors.length === 0, `${t}: console errors after the tabs and dialogs ${JSON.stringify(consoleErrors).slice(0, 400)}`);
      check(foreign.length === 0, `${t}: non-self requests after the tabs and dialogs ${JSON.stringify(foreign).slice(0, 400)}`);
      const heroInFold = m.heroTop >= 0 && m.heroBottom <= m.innerHeight;
      const row = {
        viewport: tag,
        theme,
        axe: axe.length,
        axeViolations: axe,
        overflowPx: m.overflowPx,
        consoleErrors: consoleErrors.length,
        nonSelfRequests: foreign.length,
        controls: m.controls,
        minControlPx: m.minControlPx,
        dom: m.dom,
        families: m.families,
        heroTop: m.heroTop,
        heroBottom: m.heroBottom,
        innerHeight: m.innerHeight,
        heroInFirstViewport: heroInFold,
        compute: m.compute,
        markers: m.markers,
        minPointTargetPx: minTargetPx,
        markerRegions,
        views: views.map(({ small, ...v }) => v),
        viewsMinControlPx: views.length ? Math.min(...views.map((v) => v.minControlPx)) : 0,
        screenshot: shot,
      };
      report.states.push(row);
      check(m.theme === theme, `${t}: data-theme ${m.theme}`);
      check(axe.length === 0, `${t}: axe violations ${JSON.stringify(axe)}`);
      check(m.overflowPx === 0, `${t}: horizontal overflow ${m.overflowPx}px`);
      check(consoleErrors.length === 0, `${t}: console errors ${JSON.stringify(consoleErrors).slice(0, 400)}`);
      check(foreign.length === 0, `${t}: non-self requests ${JSON.stringify(foreign).slice(0, 400)}`);
      check(m.small.length === 0, `${t}: controls >= 44px (small: ${JSON.stringify(m.small).slice(0, 300)})`);
      check(m.dom < 1500, `${t}: DOM ${m.dom} < 1500`);
      for (const fam of FAMILIES) check(m.families.includes(fam), `${t}: font ${fam} loaded (${m.families.join(", ")})`);
      check(m.markers > 0, `${t}: chart drew ${m.markers} markers`);
      if (FOLD_REQUIRED.has(tag)) check(heroInFold, `${t}: hero chart in first viewport (top ${m.heroTop}, bottom ${m.heroBottom}, innerHeight ${m.innerHeight})`);
    }
  }

  // Plates: served from assets/ only; any request beyond the plate itself is a failure.
  const plateServer = await startStaticServer(ASSETS);
  try {
    allowedOrigin = plateServer.baseUrl;
    ownFile = /^\/architecture-(light|dark)\.svg$/;
    for (const mode of PLATES) {
      const file = path.join(ASSETS, `architecture-${mode}.svg`);
      if (!fs.existsSync(file)) continue;
      console.log(`==> plate ${mode}`);
      const src = fs.readFileSync(file, "utf8");
      const vb = src.match(/viewBox="0 0 (\d+) (\d+)"/);
      const pw = vb ? Number(vb[1]) : 1280;
      const ph = vb ? Number(vb[2]) : 900;
      const urls = [...src.matchAll(/url\(([^)]*)\)/g)].map((u) => u[1]).filter((u) => !u.startsWith("data:font/woff2;base64,") && !/^#[\w-]+$/.test(u));
      const hrefs = [...src.matchAll(/\bhref="([^"]*)"/g)].map((u) => u[1]).filter((u) => !u.startsWith("#"));
      const embedded = [...src.matchAll(/font-family:"([^"]+)";[^}]*src:url\(data:font\/woff2;base64,/g)].map((x) => x[1]);
      consoleErrors = [];
      foreign = [];
      await page.send("Emulation.setDeviceMetricsOverride", { width: pw, height: ph, deviceScaleFactor: 1, mobile: false });
      await page.send("Emulation.setTouchEmulationEnabled", { enabled: false });
      await page.send("Page.navigate", { url: `${plateServer.baseUrl}/architecture-${mode}.svg` });
      await sleep(300);
      await waitFor(`document.readyState === "complete"`, `plate ${mode} loaded`, 60000);
      await evaluate("document.fonts.ready.then(() => true)");
      await sleep(200);
      const pm = await evaluate(PLATE_MEASURE);
      const shot = `plate-${mode}.png`;
      await chrome.screenshot(path.join(OUT, shot));
      report.plates.push({ plate: `assets/architecture-${mode}.svg`, bytes: Buffer.byteLength(src), embeddedFamilies: [...new Set(embedded)].sort(), loadedFamilies: pm.families, texts: pm.texts, minHeadroomW: pm.minHeadroomW, minHeadroomH: pm.minHeadroomH, tightest: pm.worst, bad: pm.bad, externalRefs: [...urls, ...hrefs], nonSelfRequests: foreign.length, consoleErrors: consoleErrors.length, screenshot: shot });
      const t = `plate ${mode}`;
      check(urls.length === 0 && hrefs.length === 0, `${t}: no external references (${JSON.stringify([...urls, ...hrefs]).slice(0, 200)})`);
      for (const fam of FAMILIES) {
        check(embedded.includes(fam), `${t}: ${fam} embedded as WOFF2`);
        check(pm.families.includes(fam), `${t}: ${fam} loaded (${pm.families.join(", ")})`);
      }
      check(pm.texts > 0 && pm.bad.length === 0, `${t}: every text has >= ${HEADROOM * 100}% headroom in its box (${pm.texts} texts, min width headroom ${pm.minHeadroomW}, min height headroom ${pm.minHeadroomH}; bad: ${JSON.stringify(pm.bad).slice(0, 400)})`);
      check(foreign.length === 0, `${t}: no requests beyond the plate (${JSON.stringify(foreign).slice(0, 200)})`);
      check(consoleErrors.length === 0, `${t}: console errors ${JSON.stringify(consoleErrors).slice(0, 200)}`);
    }
  } finally {
    await plateServer.close();
  }
} catch (e) {
  check(false, `harness error: ${e && e.stack}`);
} finally {
  await chrome.close();
  await server.close();
}

// The README's statement of the markers' own selectable regions must hold as measured: its
// area and centred-circle figures are lower bounds over all 12 states.
if (report.states.length === STATES.length * 2) {
  const all = report.states.map((r) => r.markerRegions);
  const minArea = Math.min(...all.map((m) => m.minOwnAreaPx2));
  const minShare = Math.min(...all.map((m) => m.minOwnAreaShare));
  const minDiam = Math.min(...all.map((m) => m.minOwnDiameterPx));
  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8").replace(/\s+/g, " ");
  const area = readme.match(/a marker can be selected from alone is at least ([\d,]+) px² \(([\d.]+)% of its hit circle\)/);
  const diam = readme.match(/the largest circle centred on a marker that it owns alone is ([\d.]+) px across/);
  if (check(area && diam, "README states each marker's own selectable area and centred circle")) {
    const claimedArea = Number(area[1].replace(/,/g, ""));
    check(minArea >= claimedArea && minShare * 100 >= Number(area[2]) - 0.05, `README marker area claim ${claimedArea} px² (${area[2]}%) holds (measured ${minArea} px², ${(minShare * 100).toFixed(1)}%)`);
    check(minDiam >= Number(diam[1]), `README marker centred-circle claim ${diam[1]} px holds (measured ${minDiam} px)`);
  }
  check(!/pointer target at least 44 px across/.test(readme), "README does not call the overlapping hit circles 44 px pointer targets");
}

report.checks = checks;
report.failures = failures;
report.ok = failures.length === 0;
fs.writeFileSync(path.join(OUT, "ui-verify.json"), JSON.stringify(report, null, 2) + "\n");

console.log("  state            axe overflow console nonself minCtl  dom  fonts heroTop heroBottom inFold compute | views minCtl | markers minHit overlap minOwnArea share ownDiam clicks");
for (const r of report.states) {
  console.log(`  ${`${r.viewport} ${r.theme}`.padEnd(16)} ${String(r.axe).padStart(3)} ${String(r.overflowPx).padStart(6)}px ${String(r.consoleErrors).padStart(7)} ${String(r.nonSelfRequests).padStart(7)} ${String(r.minControlPx).padStart(5)}px ${String(r.dom).padStart(4)} ${String(r.families.length).padStart(4)}/3 ${String(r.heroTop).padStart(7)} ${String(r.heroBottom).padStart(10)} ${String(r.heroInFirstViewport).padStart(6)} ${r.compute} | ${String(r.views.length).padStart(5)} ${String(r.viewsMinControlPx).padStart(5)}px | ${String(r.markers).padStart(7)} ${String(r.minPointTargetPx).padStart(5)}px ${String(r.markerRegions.overlapped).padStart(7)} ${String(r.markerRegions.minOwnAreaPx2).padStart(8)}px2 ${r.markerRegions.minOwnAreaShare.toFixed(3)} ${String(r.markerRegions.minOwnDiameterPx).padStart(5)}px ${r.markerRegions.clicksSelectingTheirMarker}/${r.markerRegions.clicks}`);
}
{
  const all = report.states.map((r) => r.markerRegions);
  const min = (k) => Math.min(...all.map((m) => m[k]));
  console.log(`  marker own regions over all states: min area ${min("minOwnAreaPx2")} px2 (${(min("minOwnAreaShare") * 100).toFixed(1)}% of a hit circle), min own centred circle ${min("minOwnDiameterPx")} px, ${all.reduce((a, m) => a + m.clicksSelectingTheirMarker, 0)}/${all.reduce((a, m) => a + m.clicks, 0)} clicks selected their marker`);
}
const maxDom = Math.max(...report.states.flatMap((r) => [r.dom, ...r.views.map((v) => v.dom ?? 0)]));
console.log(`  views per state: ${[...new Set(report.states.map((r) => r.views.map((v) => v.view).join(", ")))].join(" | ")}; max DOM ${maxDom}`);
for (const p of report.plates) {
  console.log(`  ${p.plate}: ${p.texts} texts, min headroom width ${(p.minHeadroomW * 100).toFixed(1)}% height ${(p.minHeadroomH * 100).toFixed(1)}%, fonts ${p.loadedFamilies.length}/3 loaded, ${p.bytes} B`);
}
if (!report.ok) {
  console.error(`verify_ui_cdp: FAIL (${failures.length} of ${checks} checks failed; report ${path.join(OUT, "ui-verify.json")})`);
  process.exit(1);
}
console.log(`verify_ui_cdp: PASS (${checks} checks, ${report.states.length} states, ${report.plates.length} plates)`);

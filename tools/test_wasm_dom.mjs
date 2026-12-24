#!/usr/bin/env node
// Live browser gate for the built page (web/dist) under its real CSP, in headless Chrome.
//
// States: 1440x900 and 390x844, light and dark. Per state it asserts that the WASM run
// rendered (3 active engine markers, all 13 sweep configs represented, numeric accessible
// names), 0px horizontal overflow, the hero chart inside the first viewport, every visible
// control >= 44x44 px, < 1500 DOM elements, the 3 bundled font families loaded and axe-core
// reports 0 violations. Across all states: 0 console errors, 0 CSP violations and no request
// other than the page's own files. It also drives the keyboard, projection, log, RAF, preset,
// URL, error, scrubber and phone-drawer behaviour. Over http the engines must run in the worker
// (lab_worker.js, which carries the module; app.js must not); opened from disk (file://) the
// page must fall back to lab_page.js on the page thread with the same run and no console errors.
// Over http with a worker that fails after readiness, or one that never reports readiness (both
// served in place of lab_worker.js through CDP request interception), the page must move to the
// page thread, finish the request in flight, say so in the status line and give the same digests.
//
// Usage: node tools/test_wasm_dom.mjs [web/dist] [screenshot-dir]
//        (or set BVL_SHOT_DIR); screenshots are only written when a directory is given.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { launchChrome, startStaticServer } from "./cdp_helper.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST = path.resolve(process.argv[2] ?? path.join(ROOT, "web", "dist"));
const SHOT_DIR = process.argv[3] ?? process.env.BVL_SHOT_DIR ?? null;
const AXE = path.join(ROOT, "web", "node_modules", "axe-core", "axe.min.js");
const WASM = path.join(ROOT, "dist", "btree_lsm_lab.wasm");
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

if (!fs.existsSync(path.join(DIST, "index.html"))) {
  console.error(`FAIL: no built page at ${path.relative(ROOT, DIST) || DIST}/index.html (run npm --prefix web run build)`);
  process.exit(1);
}
if (!fs.existsSync(AXE)) {
  console.error("FAIL: axe-core missing; run npm --prefix web ci");
  process.exit(1);
}
if (SHOT_DIR) fs.mkdirSync(SHOT_DIR, { recursive: true });

// Independent reference: the same module in Node, for frontier parity.
function nodeLab() {
  const x = new WebAssembly.Instance(new WebAssembly.Module(fs.readFileSync(WASM)), {}).exports;
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const take = (p) => {
    const ptr = Number(p >> 32n);
    const len = Number(p & 0xffffffffn);
    const t = dec.decode(new Uint8Array(x.memory.buffer, ptr, len).slice());
    x.dealloc(ptr, len);
    return JSON.parse(t);
  };
  const call = (fn, s) => {
    const d = enc.encode(s);
    const ptr = x.alloc(d.length);
    new Uint8Array(x.memory.buffer, ptr, d.length).set(d);
    try {
      return take(fn(ptr, d.length));
    } finally {
      x.dealloc(ptr, d.length);
    }
  };
  const presets = take(x.lab_list_presets()).data;
  return { presets, pareto: (cfg) => call(x.lab_run_pareto, JSON.stringify(cfg)).data };
}
const ref = nodeLab();

const OWN_FILE = /^\/(|index\.html|styles\.css|theme\.js|app\.js|lab_worker\.js|lab_page\.js|favicon\.svg|fonts\/[a-z0-9-]+\.woff2)$/;

const server = await startStaticServer(DIST);
const DIST_FILE_URL = pathToFileURL(DIST).href;
const chrome = await launchChrome();
const { page, evaluate } = chrome;
const consoleErrors = [];
const cspViolations = [];
const foreignRequests = [];
page.on("Runtime.consoleAPICalled", (p) => {
  if (p.type === "error" || p.type === "assert") consoleErrors.push(p.args?.map((a) => a.value ?? a.description).join(" "));
});
page.on("Runtime.exceptionThrown", (p) => consoleErrors.push(p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text));
page.on("Log.entryAdded", (p) => {
  const e = p.entry;
  if (/Content Security Policy/i.test(e.text)) cspViolations.push(e.text);
  else if (e.level === "error") consoleErrors.push(`${e.source}: ${e.text} ${e.url ?? ""}`);
});
page.on("Network.requestWillBeSent", (p) => {
  const u = p.request.url;
  if (u === "about:blank") return;
  // The file:// check below opens web/dist straight from disk.
  if (u.startsWith(`${DIST_FILE_URL}/`) && OWN_FILE.test(`/${u.slice(DIST_FILE_URL.length + 1).split(/[?#]/)[0]}`)) return;
  if (!u.startsWith(server.baseUrl)) {
    foreignRequests.push(u.slice(0, 120));
    return;
  }
  const rel = new URL(u).pathname;
  if (!OWN_FILE.test(rel)) foreignRequests.push(rel);
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function key(k, code, keyCode, extra = {}) {
  const base = { key: k, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, ...extra };
  await page.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base });
  if (k === "Enter") await page.send("Input.dispatchKeyEvent", { type: "char", text: "\r", ...base });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  await sleep(60);
}
const TAB = () => key("Tab", "Tab", 9);
const RIGHT = () => key("ArrowRight", "ArrowRight", 39);
const LEFT = () => key("ArrowLeft", "ArrowLeft", 37);
const ENTER = () => key("Enter", "Enter", 13);
const ESC = () => key("Escape", "Escape", 27);

async function waitFor(expr, label, ms = READY_MS) {
  const ok = await evaluate(`new Promise((resolve) => {
    const end = Date.now() + ${ms};
    const poll = () => {
      let v = false;
      try { v = Boolean(${expr}); } catch (e) { v = false; }
      if (v) return resolve(true);
      if (Date.now() > end) return resolve(false);
      setTimeout(poll, 50);
    };
    poll();
  })`, { timeoutMs: ms + 10000 });
  check(ok, `wait: ${label}`);
  return ok;
}

const READY = `document.body.getAttribute("data-ready") === "1" && document.body.getAttribute("data-state") === "ready"`;

async function open(w, h, theme, query = "") {
  await page.send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: w < 600 });
  await page.send("Emulation.setTouchEmulationEnabled", { enabled: w < 600 });
  await page.send("Page.navigate", { url: `${server.baseUrl}/?theme=${theme}&still=1${query}` });
  await sleep(200);
  await waitFor(`document.readyState === "complete" && ${READY}`, `${w}x${h} ${theme}: WASM run rendered`);
  await evaluate("document.fonts.ready.then(() => true)");
  await sleep(150);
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
  const pts = [...document.querySelectorAll("#hero-chart .pt")];
  const idx = new Set();
  for (const p of pts) for (const i of (p.getAttribute("data-idx") || "").split(",")) if (i !== "") idx.add(Number(i));
  const actives = pts.filter((p) => p.getAttribute("data-source") === "active");
  const sweepShown = pts.filter((p) => p.getAttribute("data-source") === "sweep").length;
  const sweepIdx = [...idx].filter((i) => i < 13).length;
  const names = pts.map((p) => p.getAttribute("aria-label") || "");
  const hero = document.getElementById("hero-chart").getBoundingClientRect();
  const controls = [...document.querySelectorAll("a[href], button, select, input, textarea, [tabindex]:not([tabindex='-1'])")]
    .filter((el) => !el.closest("#hero-chart") && vis(el));
  const sizes = controls.map((el) => { const r = el.getBoundingClientRect(); return { id: el.id || el.className || el.tagName, text: (el.textContent || "").trim().slice(0, 20), w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10 }; });
  const small = sizes.filter((s) => s.w < 44 || s.h < 44);
  const hit = [...document.querySelectorAll("#hero-chart .pt-hit")].map((c) => c.getBoundingClientRect()).map((r) => Math.min(r.width, r.height));
  const fams = [...document.fonts].filter((f) => f.status === "loaded").map((f) => f.family.replace(/["']/g, ""));
  return {
    actives: actives.length,
    activeEngines: [...new Set(actives.map((a) => a.getAttribute("data-engine")))].sort().join(","),
    markers: pts.length,
    sweepShown,
    sweepIdx,
    allIdx: idx.size,
    namesNumeric: names.every((n) => /\\d+\\.\\d{2}/.test(n)),
    heroTop: Math.round(hero.top * 10) / 10,
    heroBottom: Math.round(hero.bottom * 10) / 10,
    innerHeight,
    overflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
    minControl: sizes.length ? Math.min(...sizes.map((s) => Math.min(s.w, s.h))) : 0,
    controls: sizes.length,
    small,
    minPointTarget: hit.length ? Math.round(Math.min(...hit) * 10) / 10 : 0,
    dom: document.getElementsByTagName("*").length,
    fonts: [...new Set(fams)].sort(),
    frontier: document.body.getAttribute("data-frontier"),
    proj: document.body.getAttribute("data-view-proj"),
    xLabel: document.getElementById("axis-x-label")?.textContent || "",
    yLabel: document.getElementById("axis-y-label")?.textContent || "",
    caption: document.getElementById("hero-caption").textContent,
    mscoreVisible: getComputedStyle(document.getElementById("mscore")).display !== "none",
    scoreInDialog: Boolean(document.getElementById("score").closest("dialog")),
    titleBlockVisible: [...document.querySelectorAll(".tb-opt")].every((e) => getComputedStyle(e).display !== "none"),
  };
})()`;

const axeSource = fs.readFileSync(AXE, "utf8");
async function runAxe() {
  const has = await evaluate("typeof window.axe === 'object'");
  if (!has) await page.send("Runtime.evaluate", { expression: axeSource, returnByValue: true });
  return evaluate(`axe.run(document, { resultTypes: ["violations"] }).then((r) => r.violations.map((v) => ({ id: v.id, impact: v.impact, n: v.nodes.length, target: v.nodes.slice(0, 3).map((x) => x.target.join(" ")) })))`);
}

const results = [];
try {
  await page.send("Page.enable");
  await page.send("Runtime.enable");
  await page.send("Network.enable");
  await page.send("Log.enable");

  for (const [w, h] of [[1440, 900], [390, 844]]) {
    for (const theme of ["light", "dark"]) {
      const tag = `${w}x${h} ${theme}`;
      console.log(`==> ${tag}`);
      await open(w, h, theme);
      const m = await evaluate(MEASURE);
      const themeOk = await evaluate(`document.documentElement.getAttribute("data-theme")`);
      check(themeOk === theme, `${tag}: data-theme ${themeOk}`);
      check(m.actives === 3 && m.activeEngines === "btree,leveled,tiered", `${tag}: 3 active engine markers (${m.actives}: ${m.activeEngines})`);
      check(m.sweepIdx === 13 && m.allIdx === 16, `${tag}: all 13 sweep configs + 3 active represented (${m.sweepIdx} sweep, ${m.allIdx} total)`);
      check(m.namesNumeric, `${tag}: every point has a numeric accessible name`);
      check(m.overflow === 0, `${tag}: horizontal overflow ${m.overflow}px`);
      check(m.heroTop >= 0 && m.heroBottom <= m.innerHeight, `${tag}: hero chart in first viewport (top ${m.heroTop}, bottom ${m.heroBottom}, innerHeight ${m.innerHeight})`);
      check(m.small.length === 0, `${tag}: controls >= 44px (min ${m.minControl}; small: ${JSON.stringify(m.small)})`);
      check(m.minPointTarget >= 44, `${tag}: chart point pointer targets >= 44px (${m.minPointTarget})`);
      check(m.dom < 1500, `${tag}: DOM elements ${m.dom} < 1500`);
      for (const f of ["IBM Plex Mono", "Instrument Serif", "Inter Tight"]) check(m.fonts.includes(f), `${tag}: font ${f} loaded (${m.fonts.join(", ")})`);
      check(/WAF data-only|WAF incl\. WAL/.test(m.caption) && /n = 4,000 ops/.test(m.caption) && /seed \d+/.test(m.caption), `${tag}: caption has n, preset, seed, WAF footnote`);
      if (w === 1440) {
        check(m.titleBlockVisible, `${tag}: drawing-sheet title block visible on desktop`);
        check(!m.mscoreVisible && !m.scoreInDialog, `${tag}: full scorecard in the side column`);
      } else {
        check(!m.titleBlockVisible, `${tag}: title block fields hidden on phone`);
        check(m.mscoreVisible && m.scoreInDialog, `${tag}: compact score line under chart, full table in the drawer`);
      }
      const violations = await runAxe();
      check(violations.length === 0, `${tag}: axe violations ${JSON.stringify(violations)}`);
      if (SHOT_DIR) await chrome.screenshot(path.join(SHOT_DIR, `ui-${theme}-${w}x${h}.png`));
      results.push({ state: tag, heroTop: m.heroTop, heroBottom: m.heroBottom, overflow: m.overflow, axe: violations.length, minControl: m.minControl, controls: m.controls, minPointTarget: m.minPointTarget, dom: m.dom, markers: m.markers, fonts: m.fonts.length });

      if (w === 1440 && theme === "light") {
        // Frontier parity with an independent run of the same module in Node.
        const preset = ref.presets.find((p) => p.slug === "range-scan-analytics");
        const wasmFrontier = ref.pareto(preset.config).frontier_waf_raf.join(",");
        check(m.proj === "wr" && m.frontier === wasmFrontier, `default view WAF×RAF frontier ${m.frontier} == module ${wasmFrontier}`);
        check(/^RAF · scan/.test(m.yLabel) && /pages per SCAN/.test(m.yLabel), `RAF axis names the measure: "${m.yLabel}"`);
        const rafBtns = await evaluate(`[...document.querySelectorAll("[data-raf]")].map((b) => b.getAttribute("data-raf") + ":" + b.disabled + ":" + b.getAttribute("aria-pressed")).join(" ")`);
        check(rafBtns === "point:true:false scan:false:true", `scan preset: point RAF disabled, scan pressed (${rafBtns})`);

        // Keyboard: Tab from the last control before the chart lands on a point; arrows move.
        await evaluate(`document.getElementById("replay").focus()`);
        await TAB();
        const f1 = await evaluate(`(() => { const a = document.activeElement; return a && a.classList.contains("pt") ? a.getAttribute("data-key") : null; })()`);
        const f1where = await evaluate(`(() => { const a = document.activeElement; return a ? a.tagName + "#" + a.id + "." + (a.getAttribute("class") || "") : "none"; })()`);
        check(f1 !== null, `Tab moves focus into the chart (${f1}; focused ${f1where})`);
        await RIGHT();
        const f2 = await evaluate(`(() => { const a = document.activeElement; return a && a.classList.contains("pt") ? a.getAttribute("data-key") : null; })()`);
        check(f2 !== null && f2 !== f1, `ArrowRight moves focus to another point (${f1} -> ${f2})`);
        await LEFT();
        const f3 = await evaluate(`document.activeElement.getAttribute("data-key")`);
        check(f3 === f1, "ArrowLeft moves back");
        const tabStops = await evaluate(`document.querySelectorAll('#hero-chart .pt[tabindex="0"]').length`);
        check(tabStops === 1, `roving tabindex: exactly one tab stop in the chart (${tabStops})`);
        await ENTER();
        await sleep(120);
        const sel = await evaluate(`({ sel: document.activeElement.getAttribute("aria-selected"), tip: !document.getElementById("pt-tip").hidden, tipText: document.getElementById("pt-tip").textContent, live: document.getElementById("announcer").textContent })`);
        check(sel.sel === "true" && sel.tip && /WAF/.test(sel.tipText), `Enter selects the point and opens the inspector (${JSON.stringify(sel).slice(0, 160)})`);
        check(/^Selected\./.test(sel.live), `selection announced (${sel.live.slice(0, 80)})`);
        await ESC();
        const cleared = await evaluate(`document.querySelectorAll('#hero-chart .pt[aria-selected="true"]').length`);
        check(cleared === 0, "Escape clears the selection");

        // Coincident points: one marker with a ×k badge listing every config.
        const dup = await evaluate(`(() => { const p = [...document.querySelectorAll("#hero-chart .pt")].find((x) => Number(x.getAttribute("data-count")) > 1); return p ? { n: p.getAttribute("data-count"), badge: p.querySelector(".t-badge")?.textContent, name: p.getAttribute("aria-label") } : null; })()`);
        check(dup && dup.badge === `×${dup.n}` && (dup.name.match(/T=|fill=/g) ?? []).length >= Number(dup.n), `duplicate points share one marker with a ×k badge and list all configs (${JSON.stringify(dup)?.slice(0, 200)})`);

        // Projection switch changes the axes.
        await evaluate(`document.querySelector('[data-proj="ws"]').click()`);
        await sleep(100);
        const ws = await evaluate(MEASURE);
        check(ws.proj === "ws" && /^WAF/.test(ws.xLabel) && /^SAF/.test(ws.yLabel), `projection WAF×SAF relabels axes (${ws.xLabel} | ${ws.yLabel})`);
        await evaluate(`document.querySelector('[data-proj="rs"]').click()`);
        await sleep(100);
        const rs = await evaluate(MEASURE);
        check(/^RAF · scan/.test(rs.xLabel) && /^SAF/.test(rs.yLabel), `projection RAF×SAF relabels axes (${rs.xLabel} | ${rs.yLabel})`);
        await evaluate(`document.querySelector('[data-proj="wr"]').click()`);

        // Log toggle relabels the axes.
        await evaluate(`document.getElementById("log-toggle").click()`);
        await sleep(100);
        const lg = await evaluate(MEASURE);
        check(/\blog\b/.test(lg.xLabel) && /\blog\b/.test(lg.yLabel) && /Log axes/.test(lg.caption), `log toggle relabels axes (${lg.xLabel} | ${lg.yLabel})`);
        check(lg.overflow === 0 && lg.heroBottom <= lg.innerHeight, "log view still fits");
        await evaluate(`document.getElementById("log-toggle").click()`);
        await sleep(100);
        const lin = await evaluate(MEASURE);
        check(!/\blog\b/.test(lin.xLabel) && /Axes from zero/.test(lin.caption), "linear axes restored");

        // Scrubber: input and keyboard move the cursor and the readouts.
        await evaluate(`(() => { const s = document.getElementById("scrub"); s.value = "10"; s.dispatchEvent(new Event("input", { bubbles: true })); })()`);
        const fr = await evaluate(`({ label: document.getElementById("frame-label").textContent, cursor: document.querySelector("#spark .cursor")?.getAttribute("x1"), read: document.getElementById("readout").textContent })`);
        check(/^frame 11\/48/.test(fr.label), `scrubber moves to frame 11 (${fr.label})`);
        await evaluate(`document.getElementById("scrub").focus()`);
        await LEFT();
        const fr2 = await evaluate(`({ label: document.getElementById("frame-label").textContent, cursor: document.querySelector("#spark .cursor")?.getAttribute("x1"), read: document.getElementById("readout").textContent })`);
        check(/^frame 10\/48/.test(fr2.label) && fr2.cursor !== fr.cursor && fr2.read !== fr.read, `ArrowLeft on the scrubber moves cursor and readouts (${fr2.label})`);
        const scrubH = await evaluate(`document.getElementById("scrub").getBoundingClientRect().height`);
        check(scrubH >= 44, `scrubber hit area ${scrubH}px >= 44`);
        await evaluate(`document.getElementById("replay").click()`);
        const replayed = await evaluate(`document.getElementById("frame-label").textContent`);
        check(/^frame 48\/48/.test(replayed), `Replay with ?still=1 shows the final frame without animation (${replayed})`);

        // Tombstone preset opens on WAF × SAF; URL carries the encoded config.
        await evaluate(`(() => { const s = document.getElementById("preset"); s.value = "tombstone-delete-churn"; s.dispatchEvent(new Event("change", { bubbles: true })); })()`);
        await waitFor(`document.body.getAttribute("data-preset") === "tombstone-delete-churn" && ${READY}`, "tombstone preset run");
        const tb = await evaluate(`({ proj: document.body.getAttribute("data-view-proj"), label: document.getElementById("proj-label").textContent, url: location.search, live: document.getElementById("announcer").textContent })`);
        check(tb.proj === "ws" && tb.label === "WAF × SAF", `tombstone preset defaults to WAF × SAF (${tb.proj}, ${tb.label})`);
        check(/[?&]v=1&p=tombstone-delete-churn&s=709&/.test(tb.url), `URL synced through the codec (${tb.url.slice(0, 80)})`);
        await sleep(100);
        const tbLive = await evaluate(`document.getElementById("announcer").textContent`);
        check(/Tombstone/.test(tbLive), `run announced (${tbLive.slice(0, 80)})`);
        const tbm = await evaluate(MEASURE);
        check(tbm.overflow === 0 && tbm.heroBottom <= tbm.innerHeight && tbm.actives === 3, "tombstone view fits and renders 3 engines");

        // Reload the synced URL: same workload and view.
        await page.send("Page.navigate", { url: `${server.baseUrl}/${tb.url}` });
        await sleep(200);
        await waitFor(`document.readyState === "complete" && ${READY}`, "reload synced URL");
        const rl = await evaluate(`({ preset: document.body.getAttribute("data-preset"), proj: document.body.getAttribute("data-view-proj"), sel: document.getElementById("preset").value })`);
        check(rl.preset === "tombstone-delete-churn" && rl.sel === "tombstone-delete-churn" && rl.proj === "ws", `URL reload restores workload and view (${JSON.stringify(rl)})`);

        // Point-read preset defaults RAF to point.
        await evaluate(`(() => { const s = document.getElementById("preset"); s.value = "zipfian-point-reads"; s.dispatchEvent(new Event("change", { bubbles: true })); })()`);
        await waitFor(`document.body.getAttribute("data-preset") === "zipfian-point-reads" && ${READY}`, "zipfian preset run");
        const zp = await evaluate(MEASURE);
        check(zp.proj === "wr" && /^RAF · point/.test(zp.yLabel) && /per GET/.test(zp.yLabel), `point-read preset uses point RAF (${zp.yLabel})`);

        // Structured error: a bad config in the URL is reported in a vermilion box.
        await open(1440, 900, "light", "&v=1&zz=1");
        const er = await evaluate(`({ hidden: document.getElementById("notice").hidden, text: document.getElementById("notice").textContent, preset: document.body.getAttribute("data-preset") })`);
        check(!er.hidden && /URL_UNKNOWN_KEY/.test(er.text) && er.preset === "range-scan-analytics", `bad seed URL shows a structured error and falls back (${er.text.slice(0, 90)})`);
        const erAxe = await runAxe();
        check(erAxe.length === 0, `error state axe violations ${JSON.stringify(erAxe)}`);
        if (SHOT_DIR) await chrome.screenshot(path.join(SHOT_DIR, "ui-light-1440x900-url-error.png"));
      }

      if (w === 390 && theme === "light") {
        // Every workload: compact score line stays on one line; chart stays in the first viewport.
        for (const slug of ref.presets.map((p) => p.slug)) {
          await evaluate(`(() => { const s = document.getElementById("preset"); s.value = "${slug}"; s.dispatchEvent(new Event("change", { bubbles: true })); })()`);
          await waitFor(`document.body.getAttribute("data-preset") === "${slug}" && ${READY}`, `${slug} run (phone)`);
          const pm = await evaluate(`(() => { const p = document.getElementById("mscore"); const lh = parseFloat(getComputedStyle(p).fontSize) * 1.45; const tops = { size: Math.round(p.getBoundingClientRect().height / lh) }; const hero = document.getElementById("hero-chart").getBoundingClientRect(); return { lines: tops.size, bottom: hero.bottom, overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth }; })()`);
          check(pm.lines === 1 && pm.bottom <= 844 && pm.overflow === 0, `${slug} at 390: one-line score (${pm.lines} lines), hero bottom ${pm.bottom}, overflow ${pm.overflow}`);
        }
        await open(w, h, theme);
        // Phone drawer: a modal dialog; Esc closes and focus returns to the opener.
        await evaluate(`document.getElementById("ctl-open").focus()`);
        await ENTER();
        await sleep(150);
        const d = await evaluate(`({ open: document.getElementById("ctl-dialog").open, inside: document.getElementById("ctl-dialog").contains(document.activeElement), expanded: document.getElementById("ctl-open").getAttribute("aria-expanded") })`);
        check(d.open && d.inside && d.expanded === "true", `Controls opens a dialog and moves focus into it (${JSON.stringify(d)})`);
        const dm = await evaluate(MEASURE);
        check(dm.small.length === 0 && dm.overflow === 0, `drawer controls >= 44px, no overflow (${JSON.stringify(dm.small)})`);
        const dAxe = await runAxe();
        check(dAxe.length === 0, `drawer open axe violations ${JSON.stringify(dAxe)}`);
        if (SHOT_DIR) await chrome.screenshot(path.join(SHOT_DIR, "ui-light-390x844-drawer.png"));
        await evaluate(`document.querySelector('#ctl-dialog [data-proj="ws"]').click()`);
        await sleep(100);
        const mp = await evaluate(`document.body.getAttribute("data-view-proj")`);
        check(mp === "ws", "projection switch works from the drawer");
        await ESC();
        await sleep(150);
        const c = await evaluate(`({ open: document.getElementById("ctl-dialog").open, focus: document.activeElement.id })`);
        check(!c.open && c.focus === "ctl-open", `Esc closes the drawer and returns focus (${JSON.stringify(c)})`);
      }
    }
  }

  // Opened from disk (file://) no worker can start, so the page loads lab_page.js and runs the
  // module on the page thread: same run, no console errors (checked with the others below).
  await open(1440, 900, "light");
  const httpRun = await evaluate(`({ compute: document.body.getAttribute("data-compute"), digest: document.body.getAttribute("data-digest"), pageScript: [...document.scripts].some((s) => /lab_page\\.js$/.test(s.src)) })`);
  check(httpRun.compute === "worker" && !httpRun.pageScript, `over http the engines run in the worker and lab_page.js is not loaded (${JSON.stringify(httpRun)})`);
  await page.send("Page.navigate", { url: `${DIST_FILE_URL}/index.html?theme=dark&still=1` });
  await sleep(200);
  await waitFor(`document.readyState === "complete" && ${READY}`, "file:// page: WASM run rendered");
  const fileRun = await evaluate(`({ compute: document.body.getAttribute("data-compute"), digest: document.body.getAttribute("data-digest"), pageScript: [...document.scripts].some((s) => /lab_page\\.js$/.test(s.src)), markers: document.querySelectorAll("#hero-chart .pt").length })`);
  check(fileRun.compute === "page" && fileRun.pageScript, `file:// page falls back to lab_page.js on the page thread (${JSON.stringify(fileRun)})`);
  check(fileRun.digest === httpRun.digest && fileRun.markers > 0, `file:// run matches the worker run (digest ${fileRun.digest}, ${fileRun.markers} markers)`);

  // Worker failures. The page has no test hook: the harness intercepts the request for
  // lab_worker.js over CDP and serves a changed worker. (a) A worker that throws an uncaught
  // error while answering its second run, after it reported readiness; (b) a worker that never
  // reports readiness. Either way the page must stop using the worker, move the engines to the
  // page thread (lab_page.js), finish the request that was in flight there, say so in the
  // status line, and produce the same results; no console errors (checked below).
  const workerJs = fs.readFileSync(path.join(DIST, "lab_worker.js"), "utf8");
  let workerBody = null;
  page.on("Fetch.requestPaused", (p) => {
    const served = workerBody !== null && new URL(p.request.url).pathname === "/lab_worker.js";
    const reply = served
      ? page.send("Fetch.fulfillRequest", {
          requestId: p.requestId,
          responseCode: 200,
          responseHeaders: [{ name: "Content-Type", value: "text/javascript; charset=utf-8" }, { name: "Cache-Control", value: "no-store" }],
          body: Buffer.from(workerBody).toString("base64"),
        })
      : page.send("Fetch.continueRequest", { requestId: p.requestId });
    reply.catch(() => {});
  });
  await page.send("Fetch.enable", { patterns: [{ urlPattern: "*/lab_worker.js*" }] });
  const pickPreset = (slug) => evaluate(`(() => { const s = document.getElementById("preset"); s.value = "${slug}"; s.dispatchEvent(new Event("change", { bubbles: true })); })()`);
  const STATE = `({ compute: document.body.getAttribute("data-compute"), digest: document.body.getAttribute("data-digest"), state: document.body.getAttribute("data-state"), preset: document.body.getAttribute("data-preset"), notice: document.getElementById("notice").hidden ? null : document.getElementById("notice").textContent, pageScript: [...document.scripts].some((s) => /lab_page\\.js$/.test(s.src)) })`;
  const FAILOVER_MS = 60000;

  // Reference digest of the second workload from the unchanged worker.
  await open(1440, 900, "light");
  await pickPreset("zipfian-point-reads");
  await waitFor(`document.body.getAttribute("data-preset") === "zipfian-point-reads" && ${READY}`, "reference zipfian run in the worker");
  const zipRef = await evaluate(STATE);

  // (a) Failure after readiness, while a run is in flight.
  workerBody = `${workerJs}\n;(() => { const answer = self.onmessage; let runs = 0; self.onmessage = (ev) => { if (ev.data && ev.data.op === "run" && ++runs === 2) { setTimeout(() => { throw new Error("worker failure injected by the test"); }, 0); return; } answer(ev); }; })();\n`;
  await open(1440, 900, "light");
  const a0 = await evaluate(STATE);
  check(a0.compute === "worker" && a0.digest === httpRun.digest && !a0.pageScript, `(a) first run in the changed worker (${JSON.stringify(a0)})`);
  await pickPreset("zipfian-point-reads");
  const a1ok = await waitFor(`document.body.getAttribute("data-preset") === "zipfian-point-reads" && ${READY}`, "(a) run in flight when the worker fails completes", FAILOVER_MS);
  const a1 = await evaluate(STATE);
  check(a1ok && a1.compute === "page" && a1.pageScript && a1.digest === zipRef.digest, `(a) after the worker fails the run finishes on the page thread with the same digest (${JSON.stringify(a1)}, worker ${zipRef.digest})`);
  check(typeof a1.notice === "string" && /page thread/.test(a1.notice), `(a) the status line says the engines moved to the page thread (${a1.notice})`);
  await pickPreset("range-scan-analytics");
  const a2ok = await waitFor(`document.body.getAttribute("data-preset") === "range-scan-analytics" && ${READY}`, "(a) next run after the failure completes", FAILOVER_MS);
  const a2 = await evaluate(STATE);
  check(a2ok && a2.compute === "page" && a2.digest === httpRun.digest, `(a) the next run completes on the page thread with the same digest (${JSON.stringify(a2)})`);

  // (b) A worker that never reports readiness: the page gives up on it after a bounded wait.
  workerBody = "// never reports readiness\n";
  await page.send("Page.navigate", { url: `${server.baseUrl}/?theme=light&still=1` });
  const t0 = Date.now();
  const b0ok = await waitFor(`document.readyState === "complete" && ${READY}`, "(b) page runs although the worker never starts", FAILOVER_MS);
  const bMs = Date.now() - t0;
  const b0 = await evaluate(STATE);
  check(b0ok && b0.compute === "page" && b0.pageScript && b0.digest === httpRun.digest, `(b) without a ready worker the run completes on the page thread with the same digest (${JSON.stringify(b0)})`);
  check(typeof b0.notice === "string" && /page thread/.test(b0.notice), `(b) the status line says the engines run on the page thread (${b0.notice})`);
  check(bMs >= 9000, `(b) the page waited for the worker before giving up (${bMs} ms)`);
  await pickPreset("zipfian-point-reads");
  const b1ok = await waitFor(`document.body.getAttribute("data-preset") === "zipfian-point-reads" && ${READY}`, "(b) next run completes", FAILOVER_MS);
  const b1 = await evaluate(STATE);
  check(b1ok && b1.compute === "page" && b1.digest === zipRef.digest, `(b) the next run completes on the page thread with the same digest (${JSON.stringify(b1)})`);
  workerBody = null;
  await page.send("Fetch.disable");
} catch (e) {
  check(false, `harness error: ${e && e.stack}`);
} finally {
  await chrome.close();
  await server.close();
}

check(consoleErrors.length === 0, `console errors: ${JSON.stringify(consoleErrors).slice(0, 600)}`);
check(cspViolations.length === 0, `CSP violations: ${JSON.stringify(cspViolations).slice(0, 600)}`);
check(foreignRequests.length === 0, `requests other than the page's own files: ${JSON.stringify(foreignRequests).slice(0, 600)}`);
check(server.requests.some((r) => r === "/lab_worker.js") && !server.requests.some((r) => r.endsWith(".wasm")), "WASM came embedded in lab_worker.js (no .wasm fetch)");
const appJs = fs.readFileSync(path.join(DIST, "app.js"));
check(appJs.length < 128 * 1024 && !appJs.includes(fs.readFileSync(WASM).subarray(0, 48).toString("base64")), `app.js carries no module bytes (${appJs.length} B)`);

for (const r of results) {
  console.log(`  ${r.state.padEnd(15)} heroTop=${r.heroTop} heroBottom=${r.heroBottom} overflow=${r.overflow}px axe=${r.axe} minControl=${r.minControl}px (${r.controls} controls) minPointTarget=${r.minPointTarget}px dom=${r.dom} markers=${r.markers} fonts=${r.fonts}/3`);
}
console.log(`  console errors=${consoleErrors.length} csp violations=${cspViolations.length} foreign requests=${foreignRequests.length}`);
if (failures.length > 0) {
  console.error(`test_wasm_dom: FAIL (${failures.length} of ${checks} checks failed)`);
  process.exit(1);
}
console.log(`test_wasm_dom: PASS (${checks} checks, 4 states)`);

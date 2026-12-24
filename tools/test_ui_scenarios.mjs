#!/usr/bin/env node
// User scenarios for the built page (web/dist) in headless Chrome under the real CSP.
//
//   * all 6 workloads render, and each page digest equals the native x86_64 `lab_hash` digest
//   * "×k" duplicate badges are never crossed by a label leader line (every workload/projection)
//   * scrubber (input + keyboard)
//   * the 4 inspector tabs via keyboard (arrows, Home, End) with correct tablist ARIA
//   * page map: keyboard and click selection with the exact page / SSTable fields
//   * filter lab: 13-point FPR sweep, single-key probe (present, false positive, rejected key)
//   * mixer: a custom run changes the result, the copied seed URL reloads to the same digest
//     (clipboard and fallback field), and a rejected value shows a structured error
//   * a delete-to-empty trace shows SAF as — and plots no SAF projection
//   * seeds: 2^53 - 1 runs and re-encodes exactly; URL and mixer seeds above it are rejected
//   * ledger: written vs dirtied pages and the WAF numerators, engine filter, paging, Export JSON
//     produces valid JSON with the same digest
//   * method drawer: dialog focus handling, WAL switch re-runs and flips the chart footnote
//   * at 1440x900 and 390x844 in both themes, with each tab open and with the drawer open:
//     axe-core 0 violations, 0px horizontal overflow, controls >= 44px, < 1,500 DOM elements
//   * 0 console errors, 0 CSP violations, no requests other than the page's own files
//
// Usage: node tools/test_ui_scenarios.mjs [web/dist] [screenshot-dir]  (or BVL_SHOT_DIR)
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchChrome, startStaticServer } from "./cdp_helper.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST = path.resolve(process.argv[2] ?? path.join(ROOT, "web", "dist"));
const SHOT_DIR = process.argv[3] ?? process.env.BVL_SHOT_DIR ?? null;
const AXE = path.join(ROOT, "web", "node_modules", "axe-core", "axe.min.js");
const WASM = path.join(ROOT, "dist", "btree_lsm_lab.wasm");
const READY_MS = 180000;
const TABS = ["pages", "filter", "mixer", "ledger"];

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

for (const [f, hint] of [[path.join(DIST, "index.html"), "run npm --prefix web run build"], [AXE, "run npm --prefix web ci"], [WASM, "run scripts/build_wasm.sh"]]) {
  if (!fs.existsSync(f)) {
    console.error(`FAIL: missing ${path.relative(ROOT, f)} (${hint})`);
    process.exit(1);
  }
}
if (SHOT_DIR) fs.mkdirSync(SHOT_DIR, { recursive: true });

// ---------------------------------------------------------------- references outside the page

console.log("==> native oracle: cargo run --release --locked --bin lab_hash");
const native = new Map();
try {
  const out = execFileSync("cargo", ["run", "--quiet", "--release", "--locked", "--bin", "lab_hash"], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  for (const line of out.trim().split("\n")) {
    const [slug, digest] = line.trim().split(/\s+/);
    if (slug && digest) native.set(slug, digest);
  }
} catch (e) {
  check(false, `native lab_hash failed: ${String(e.message).split("\n")[0]}`);
}
check(native.size === 6, `lab_hash printed 6 digests (${native.size})`);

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
  return {
    presets: take(x.lab_list_presets()).data,
    run: (cfg) => call(x.lab_run_three, JSON.stringify(cfg)).data,
    probe: (n, q, b, s) => take(x.lab_probe_filter(n, q, b, s)).data,
    encode: (cfg) => call(x.lab_encode_url, JSON.stringify(cfg)).data,
  };
}
const ref = nodeLab();

// ---------------------------------------------------------------- browser

const OWN_FILE = /^\/(|index\.html|styles\.css|theme\.js|app\.js|lab_worker\.js|favicon\.svg|fonts\/[a-z0-9-]+\.woff2)$/;
const server = await startStaticServer(DIST);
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
  if (u === "about:blank" || u.startsWith("blob:")) return;
  if (!u.startsWith(server.baseUrl)) {
    foreignRequests.push(u.slice(0, 120));
    return;
  }
  const rel = new URL(u).pathname;
  if (!OWN_FILE.test(rel)) foreignRequests.push(rel);
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function key(k, code, keyCode) {
  const base = { key: k, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode };
  await page.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base });
  if (k === "Enter") await page.send("Input.dispatchKeyEvent", { type: "char", text: "\r", ...base });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  await sleep(60);
}
const RIGHT = () => key("ArrowRight", "ArrowRight", 39);
const LEFT = () => key("ArrowLeft", "ArrowLeft", 37);
const DOWN = () => key("ArrowDown", "ArrowDown", 40);
const HOME = () => key("Home", "Home", 36);
const END = () => key("End", "End", 35);
const PGDN = () => key("PageDown", "PageDown", 34);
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
const digest = () => evaluate(`document.body.getAttribute("data-digest")`);

async function open(w, h, theme, query = "") {
  await page.send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: w < 600 });
  await page.send("Emulation.setTouchEmulationEnabled", { enabled: w < 600 });
  await page.send("Page.navigate", { url: `${server.baseUrl}/?theme=${theme}&still=1${query}` });
  await sleep(200);
  await waitFor(`document.readyState === "complete" && ${READY}`, `${w}x${h} ${theme}${query}: run rendered`);
  await evaluate("document.fonts.ready.then(() => true)");
  await sleep(120);
}

async function navigate(url, label) {
  await page.send("Page.navigate", { url });
  await sleep(200);
  return waitFor(`document.readyState === "complete" && ${READY}`, label);
}

async function choosePreset(slug) {
  await evaluate(`(() => { const s = document.getElementById("preset"); s.value = ${JSON.stringify(slug)}; s.dispatchEvent(new Event("change", { bubbles: true })); })()`);
  await waitFor(`document.body.getAttribute("data-preset") === ${JSON.stringify(slug)} && ${READY} && document.getElementById("preset").value === ${JSON.stringify(slug)}`, `${slug} run`);
}

async function setField(id, value) {
  await evaluate(`(() => { const e = document.getElementById(${JSON.stringify(id)}); e.value = ${JSON.stringify(String(value))}; e.dispatchEvent(new Event("input", { bubbles: true })); e.dispatchEvent(new Event("change", { bubbles: true })); })()`);
}

async function clickAt(x, y) {
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
    await page.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
  }
  await sleep(80);
}

async function openTab(tab) {
  await evaluate(`document.getElementById("tab-${tab}").click()`);
  await sleep(100);
  await evaluate(`document.getElementById("tab-${tab}").scrollIntoView({ block: "start" })`);
  await sleep(80);
}

const MEASURE = `(() => {
  const vis = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const dlg = el.closest("dialog");
    if (dlg && !dlg.open) return false;
    const cs = getComputedStyle(el);
    if (cs.visibility === "hidden" || cs.display === "none") return false;
    return r.right > 0 && r.bottom > 0 && r.left < innerWidth;
  };
  const controls = [...document.querySelectorAll("a[href], button, select, input, textarea, [tabindex]:not([tabindex='-1'])")]
    .filter((el) => !el.closest("#hero-chart") && vis(el));
  const sizes = controls.map((el) => { const r = el.getBoundingClientRect(); return { id: el.id || el.className || el.tagName, w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10 }; });
  const hero = document.getElementById("hero-chart").getBoundingClientRect();
  return {
    overflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
    small: sizes.filter((s) => s.w < 44 || s.h < 44),
    controls: sizes.length,
    dom: document.getElementsByTagName("*").length,
    heroTop: hero.top + scrollY,
    heroBottom: hero.bottom + scrollY,
  };
})()`;

const axeSource = fs.readFileSync(AXE, "utf8");
async function runAxe() {
  const has = await evaluate("typeof window.axe === 'object'");
  if (!has) await page.send("Runtime.evaluate", { expression: axeSource, returnByValue: true });
  return evaluate(`axe.run(document, { resultTypes: ["violations"] }).then((r) => r.violations.map((v) => ({ id: v.id, impact: v.impact, n: v.nodes.length, target: v.nodes.slice(0, 3).map((x) => x.target.join(" ")) })))`);
}

// Leader lines must not cross any "×k" badge (segment vs rectangle, in SVG user units).
const BADGE_CROSSINGS = `(() => {
  const hits = (s, b) => {
    let t0 = 0, t1 = 1;
    const dx = s.x2 - s.x1, dy = s.y2 - s.y1;
    for (const [p, q] of [[-dx, s.x1 - b.x], [dx, b.x + b.w - s.x1], [-dy, s.y1 - b.y], [dy, b.y + b.h - s.y1]]) {
      if (p === 0) { if (q < 0) return false; } else { const t = q / p; if (p < 0) t0 = Math.max(t0, t); else t1 = Math.min(t1, t); if (t0 > t1) return false; }
    }
    return true;
  };
  const badges = [...document.querySelectorAll("#hero-chart .badge-bg")].map((r) => ({ x: +r.getAttribute("x"), y: +r.getAttribute("y"), w: +r.getAttribute("width"), h: +r.getAttribute("height") }));
  const leaders = [...document.querySelectorAll("#hero-chart .leader")].map((l) => ({ x1: +l.getAttribute("x1"), y1: +l.getAttribute("y1"), x2: +l.getAttribute("x2"), y2: +l.getAttribute("y2") }));
  const labels = [...document.querySelectorAll("#hero-chart .label-bg")].map((r) => ({ x: +r.getAttribute("x"), y: +r.getAttribute("y"), w: +r.getAttribute("width"), h: +r.getAttribute("height") }));
  const ov = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  let crossed = 0, covered = 0;
  badges.forEach((b, i) => { for (const o of badges.slice(i + 1)) if (ov(b, o)) covered++; });
  for (const b of badges) {
    for (const l of leaders) if (hits(l, b)) crossed++;
    for (const l of labels) if (ov(l, b)) covered++;
  }
  return { badges: badges.length, leaders: leaders.length, crossed, covered };
})()`;

const results = [];
const downloadDir = fs.mkdtempSync(path.join(os.tmpdir(), "bvl-dl-"));
try {
  await page.send("Page.enable");
  await page.send("Runtime.enable");
  await page.send("Network.enable");
  await page.send("Log.enable");

  // ============================================================== scenarios at 1440x900 light
  console.log("==> scenarios (1440x900 light)");
  await open(1440, 900, "light");

  // --- 6 workloads: digest parity with the native build; badge placement.
  const badgeStats = [];
  for (const p of ref.presets) {
    await choosePreset(p.slug);
    const d = await digest();
    check(d === native.get(p.slug), `${p.slug}: page digest ${d?.slice(0, 16)} == native lab_hash ${native.get(p.slug)?.slice(0, 16)}`);
    const actives = await evaluate(`document.querySelectorAll('#hero-chart .pt[data-source="active"]').length`);
    check(actives === 3, `${p.slug}: 3 active engines drawn`);
    for (const proj of ["wr", "ws", "rs"]) {
      await evaluate(`document.querySelector('[data-proj="${proj}"]').click()`);
      await sleep(60);
      const bc = await evaluate(BADGE_CROSSINGS);
      badgeStats.push(bc.badges);
      check(bc.crossed === 0 && bc.covered === 0, `${p.slug} ${proj}: no leader line crosses a ×k badge and no label or badge covers one (${JSON.stringify(bc)})`);
    }
  }
  check(badgeStats.some((n) => n > 0), `×k badges were present in the checked views (${badgeStats.join(",")})`);

  await choosePreset("range-scan-analytics");
  const baseDigest = await digest();

  // --- scrubber
  await evaluate(`(() => { const s = document.getElementById("scrub"); s.value = "20"; s.dispatchEvent(new Event("input", { bubbles: true })); })()`);
  const fr1 = await evaluate(`document.getElementById("frame-label").textContent`);
  check(/^frame 21\/48/.test(fr1), `scrubber input moves to frame 21 (${fr1})`);
  await evaluate(`document.getElementById("scrub").focus()`);
  await RIGHT();
  const fr2 = await evaluate(`({ l: document.getElementById("frame-label").textContent, v: document.getElementById("scrub").getAttribute("aria-valuetext") })`);
  check(/^frame 22\/48/.test(fr2.l) && /frame 22 of 48/.test(fr2.v), `ArrowRight on the scrubber steps a frame (${fr2.l})`);

  // --- tablist ARIA and keyboard
  const TABSTATE = `(() => {
    const tabs = [...document.querySelectorAll('#insp-tabs [role="tab"]')];
    return {
      role: document.getElementById("insp-tabs")?.getAttribute("role"),
      n: tabs.length,
      sel: tabs.filter((t) => t.getAttribute("aria-selected") === "true").map((t) => t.id),
      stops: tabs.filter((t) => t.tabIndex === 0).map((t) => t.id),
      focus: document.activeElement?.id,
      controls: tabs.every((t) => { const p = document.getElementById(t.getAttribute("aria-controls")); return p && p.getAttribute("role") === "tabpanel" && p.getAttribute("aria-labelledby") === t.id; }),
      visible: [...document.querySelectorAll('[role="tabpanel"]')].filter((p) => !p.hidden).map((p) => p.id),
    };
  })()`;
  const t0 = await evaluate(TABSTATE);
  check(t0.role === "tablist" && t0.n === 4 && t0.controls, `4 tabs in a tablist, each aria-controls its labelled tabpanel (${JSON.stringify(t0)})`);
  await evaluate(`document.getElementById("tab-pages").focus()`);
  const seq = [
    [RIGHT, "filter"],
    [RIGHT, "mixer"],
    [RIGHT, "ledger"],
    [RIGHT, "pages"],
    [LEFT, "ledger"],
    [HOME, "pages"],
    [END, "ledger"],
    [LEFT, "mixer"],
  ];
  for (const [fn, want] of seq) {
    await fn();
    await sleep(60);
    const t = await evaluate(TABSTATE);
    check(
      t.focus === `tab-${want}` && t.sel.join() === `tab-${want}` && t.stops.join() === `tab-${want}` && t.visible.join() === `panel-${want}`,
      `keyboard to ${want}: focus, aria-selected, single tab stop and visible panel (${JSON.stringify(t)})`,
    );
  }

  // --- page map: keyboard and click selection
  await openTab("pages");
  const hm0 = await evaluate(`({ role: document.getElementById("hm-map").getAttribute("role"), ad: document.getElementById("hm-map").getAttribute("aria-activedescendant"), opt: document.getElementById("hm-opt").textContent, set: document.getElementById("hm-opt").getAttribute("aria-setsize"), pos: document.getElementById("hm-opt").getAttribute("aria-posinset"), sel: document.body.getAttribute("data-hm-sel"), svgNodes: document.getElementById("hm-svg").getElementsByTagName("*").length, rows: [...document.querySelectorAll("#hm-body th")].map((t) => t.textContent) })`);
  const run0 = ref.run(ref.presets.find((p) => p.slug === "range-scan-analytics").config);
  const nItems = run0.btree.btree_pages.length + run0.leveled.sstables.length + run0.tiered.sstables.length;
  check(hm0.role === "listbox" && hm0.ad === "hm-opt" && Number(hm0.set) === nItems && hm0.pos === "1", `page map is one listbox over ${nItems} pages and SSTables (${JSON.stringify(hm0).slice(0, 200)})`);
  check(hm0.svgNodes < 60, `page map draws ${nItems} items with ${hm0.svgNodes} SVG nodes (aggregated paths)`);
  check(["Slots", "Live bytes", "Dead bytes", "Free bytes", "Key range"].every((k) => hm0.rows.includes(k)), `B+Tree page fields shown (${hm0.rows.join("|")})`);
  await evaluate(`document.getElementById("hm-map").focus()`);
  await RIGHT();
  const hm1 = await evaluate(`({ pos: document.getElementById("hm-opt").getAttribute("aria-posinset"), sel: document.body.getAttribute("data-hm-sel"), live: document.getElementById("announcer").textContent })`);
  check(hm1.pos === "2" && hm1.sel !== hm0.sel, `ArrowRight selects the next page (${JSON.stringify(hm1).slice(0, 160)})`);
  await DOWN();
  await DOWN();
  const hm2 = await evaluate(`document.getElementById("hm-opt").getAttribute("aria-posinset")`);
  check(Number(hm2) > 3, `ArrowDown moves to a lower row (item ${hm2})`);
  await PGDN();
  const hm3 = await evaluate(`({ sel: document.body.getAttribute("data-hm-sel"), title: document.getElementById("hm-title").textContent, rows: [...document.querySelectorAll("#hm-body th")].map((t) => t.textContent), vals: document.getElementById("hm-body").textContent })`);
  check(/^sst:/.test(hm3.sel) && /^Leveled SSTable #/.test(hm3.title), `Page Down jumps to the Leveled LSM (${hm3.sel}, ${hm3.title})`);
  check(["Pages", "Entries", "Live bytes", "Tombstone bytes", "Key range", "Fence sample", "Filter", "Probes"].every((k) => hm3.rows.includes(k)) && /ribbon · \d+ B/.test(hm3.vals), `SSTable fields shown, incl. filter kind/bytes/FPR (${hm3.rows.join("|")})`);
  await sleep(120);
  const live = await evaluate(`document.getElementById("announcer").textContent`);
  check(/SSTable #\d+/.test(live), `selection announced (${live.slice(0, 80)})`);
  // Click: the first index-page square belongs to the first Leveled SSTable.
  const pt = await evaluate(`(() => { const d = document.querySelector("#hm-svg .hm-index").getAttribute("d"); const m = d.match(/M([\\d.]+),([\\d.]+)/); const r = document.getElementById("hm-svg").getBoundingClientRect(); return { x: r.left + Number(m[1]) + 1, y: r.top + Number(m[2]) + 1 }; })()`);
  await evaluate(`document.getElementById("hm-map").blur()`);
  await clickAt(pt.x, pt.y);
  const hm4 = await evaluate(`({ sel: document.body.getAttribute("data-hm-sel"), focus: document.activeElement.id })`);
  check(/^sst:/.test(hm4.sel) && hm4.focus === "hm-map", `click on a square selects its SSTable and focuses the map (${JSON.stringify(hm4)})`);

  // --- filter lab
  await openTab("filter");
  await waitFor(`document.querySelectorAll("#fl-body tr").length === 13 && /seed/.test(document.getElementById("fl-meta").textContent)`, "filter lab measured 13 settings");
  const fl = await evaluate(`({ meta: document.getElementById("fl-meta").textContent, row10: [...document.querySelectorAll("#fl-body tr")].find((r) => r.firstChild.textContent === "10")?.textContent, paths: document.querySelectorAll("#fl-svg path").length, desc: document.getElementById("fl-desc").textContent })`);
  const seed = ref.presets.find((p) => p.slug === "range-scan-analytics").config.seed;
  const want10 = ref.probe(1000, 50000, 10, seed);
  check(/n = 1,000 keys · 50,000 absent probes per point · seed \d+/.test(fl.meta), `filter lab states n keys and n probes (${fl.meta})`);
  check(fl.row10 && fl.row10.includes(want10.filters[1].false_positives.toLocaleString("en-US")) && fl.row10.includes(want10.filters[2].false_positives.toLocaleString("en-US")), `10 bits/key row matches the module (${fl.row10})`);
  check(fl.paths >= 6 && /Bloom .* Ribbon/.test(fl.desc), `FPR chart drawn with measured and theory curves (${fl.paths} paths)`);
  await setField("fp-key", "42");
  await evaluate(`document.getElementById("fp-run").click()`);
  await sleep(100);
  const p1 = await evaluate(`({ key: document.getElementById("fp-key").value, inSet: document.getElementById("fp-out").getAttribute("data-in-set"), fp: document.getElementById("fp-out").getAttribute("data-fp"), text: document.getElementById("fp-out").textContent })`);
  check(p1.key === "k000000000000042" && p1.inSet === "true" && p1.fp === "none" && /Bloom.*maybe/.test(p1.text), `present key: every filter says maybe, no false positive (${JSON.stringify(p1).slice(0, 160)})`);
  const exBtn = await evaluate(`document.querySelectorAll("#fp-ex button").length`);
  check(exBtn >= 2, `example false-positive keys offered (${exBtn})`);
  await evaluate(`document.querySelector("#fp-ex button").click()`);
  await sleep(100);
  const p2 = await evaluate(`({ inSet: document.getElementById("fp-out").getAttribute("data-in-set"), fp: document.getElementById("fp-out").getAttribute("data-fp"), tag: document.querySelector("#fp-out .fp-tag")?.textContent, live: document.getElementById("announcer").textContent })`);
  check(p2.inSet === "false" && /bloom/.test(p2.fp) && /false positive/.test(p2.tag ?? ""), `absent key flagged as a Bloom false positive (${JSON.stringify(p2).slice(0, 160)})`);
  await setField("fp-key", "");
  await evaluate(`document.getElementById("fp-run").click()`);
  await sleep(80);
  const p3 = await evaluate(`({ t: document.getElementById("fp-out").textContent, inv: document.getElementById("fp-key").getAttribute("aria-invalid") })`);
  check(/INVALID_PROBE_KEY/.test(p3.t) && p3.inv === "true", `empty key rejected by the module (${p3.t.slice(0, 80)})`);

  // --- mixer: validation errors
  await openTab("mixer");
  const mx0 = await evaluate(`({ ops: document.getElementById("mx-ops").value, put: document.getElementById("mx-put_weight").value, range: document.getElementById("mx-ops-r").type, sel: document.getElementById("mx-distribution").value })`);
  check(mx0.ops === "4000" && mx0.put === "55" && mx0.range === "range" && mx0.sel === "uniform", `mixer shows the current run (${JSON.stringify(mx0)})`);
  await setField("mx-ops", "20000");
  await evaluate(`document.getElementById("mx-run").click()`);
  await sleep(150);
  const e1 = await evaluate(`({ hidden: document.getElementById("mx-err").hidden, text: document.getElementById("mx-err").textContent, inv: document.getElementById("mx-ops").getAttribute("aria-invalid"), border: getComputedStyle(document.getElementById("mx-err")).borderTopColor, verm: getComputedStyle(document.documentElement).getPropertyValue("--verm").trim(), digest: document.body.getAttribute("data-digest") })`);
  check(!e1.hidden && /INVALID_OPS/.test(e1.text) && /Operations/.test(e1.text) && e1.inv === "true", `ops 20000 rejected with a structured error naming the field (${e1.text.slice(0, 120)})`);
  check(e1.border === "rgb(216, 67, 42)" && e1.digest === baseDigest, `error is a vermilion annotation and nothing ran (${e1.border})`);
  if (SHOT_DIR) {
    await evaluate(`document.getElementById("mx-err").scrollIntoView({ block: "center" })`);
    await chrome.screenshot(path.join(SHOT_DIR, "ui-light-1440x900-mixer-error.png"));
  }
  const eAxe = await runAxe();
  check(eAxe.length === 0, `mixer error state axe violations ${JSON.stringify(eAxe)}`);
  await setField("mx-ops", "4000");
  await setField("mx-key_space", "");
  await evaluate(`document.getElementById("mx-run").click()`);
  await sleep(150);
  const e2 = await evaluate(`({ text: document.getElementById("mx-err").textContent, inv: document.getElementById("mx-key_space").getAttribute("aria-invalid") })`);
  check(/BAD_JSON/.test(e2.text) && e2.inv === "true", `empty key space rejected (${e2.text.slice(0, 100)})`);

  // --- mixer: custom run
  const base = ref.presets.find((p) => p.slug === "range-scan-analytics").config;
  const custom = { ...base, ops: 3000, key_space: 2048, put_weight: 0.6, get_weight: 0.3, scan_weight: 0.1, fill_factor: 75, size_ratio: 6, filter_kind: "bloom" };
  for (const [id, v] of [["mx-ops", 3000], ["mx-key_space", 2048], ["mx-put_weight", 60], ["mx-get_weight", 30], ["mx-scan_weight", 10], ["mx-fill_factor-r", 75], ["mx-size_ratio", 6], ["mx-filter_kind", "bloom"]]) await setField(id, v);
  const rangeSync = await evaluate(`document.getElementById("mx-fill_factor").value`);
  check(rangeSync === "75", `slider updates its number field (${rangeSync})`);
  await evaluate(`document.getElementById("mx-run").click()`);
  await waitFor(`${READY} && document.body.getAttribute("data-digest") !== ${JSON.stringify(baseDigest)}`, "custom mix ran");
  const cDigest = await digest();
  const wantCustom = ref.run(custom).digest_sha256;
  const cs = await evaluate(`({ sel: document.getElementById("preset").value, selText: document.getElementById("preset").selectedOptions[0].textContent, cap: document.getElementById("hero-caption").textContent, err: document.getElementById("mx-err").hidden, status: document.getElementById("mx-status").textContent })`);
  check(cDigest !== baseDigest && cDigest === wantCustom, `custom mix changes the result; digest equals the module run of the same config (${cDigest?.slice(0, 16)} vs ${wantCustom.slice(0, 16)})`);
  check(cs.sel === "custom" && /Custom mix/.test(cs.selText) && /n = 3,000 ops/.test(cs.cap) && cs.err, `workload menu shows the custom mix and the chart caption n = 3,000 (${cs.selText})`);

  // --- seed URL: clipboard path
  const origin = new URL(server.baseUrl).origin;
  let clipUrl = null;
  try {
    await chrome.page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await chromeBrowserGrant(origin);
    await evaluate(`document.getElementById("mx-copy").click()`);
    await sleep(300);
    clipUrl = await evaluate(`navigator.clipboard.readText().catch(() => null)`);
  } catch {
    clipUrl = null;
  }
  const fieldUrl = await evaluate(`document.getElementById("mx-url").value`);
  const seedUrl = clipUrl && /v=1/.test(clipUrl) ? clipUrl : fieldUrl;
  console.log(`  seed URL via ${clipUrl && /v=1/.test(clipUrl) ? "clipboard" : "fallback field"}`);
  check(/^http:\/\/127\.0\.0\.1:\d+\/\?v=1&p=range-scan-analytics&s=\d+&n=3000&/.test(seedUrl), `copied seed URL (${clipUrl ? "clipboard" : "fallback field"}): ${seedUrl.slice(0, 90)}`);
  // --- seed URL: fallback field when the clipboard is unavailable
  await evaluate(`Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true })`);
  await evaluate(`document.getElementById("mx-copy").click()`);
  await sleep(150);
  const fb = await evaluate(`({ hidden: document.getElementById("mx-url-box").hidden, v: document.getElementById("mx-url").value, focus: document.activeElement.id, selected: document.getElementById("mx-url").selectionEnd - document.getElementById("mx-url").selectionStart })`);
  check(!fb.hidden && fb.v === seedUrl && fb.focus === "mx-url" && fb.selected === fb.v.length, `no clipboard: visible, selected fallback field with the same URL (${JSON.stringify({ ...fb, v: fb.v.slice(0, 40) })})`);
  const fbAxe = await runAxe();
  check(fbAxe.length === 0, `fallback field axe violations ${JSON.stringify(fbAxe)}`);
  // --- reload the seed URL: same digest
  await navigate(seedUrl, "reload seed URL");
  const rDigest = await digest();
  const rs = await evaluate(`({ sel: document.getElementById("preset").value, ops: document.getElementById("mx-ops").value, f: document.getElementById("mx-filter_kind").value })`);
  check(rDigest === cDigest, `reloading the seed URL reproduces the digest (${rDigest?.slice(0, 16)} == ${cDigest?.slice(0, 16)})`);
  check(rs.sel === "custom" && rs.ops === "3000" && rs.f === "bloom", `reloaded page restores the mix in the form (${JSON.stringify(rs)})`);

  // --- seeds: 2^53 - 1 round-trips exactly; larger seeds are rejected, never rounded
  const MAX_SEED = "9007199254740991";
  await navigate(seedUrl.replace(/&s=\d+&/, `&s=${MAX_SEED}&`), "seed 2^53 - 1");
  const wantMax = ref.run({ ...custom, seed: Number(MAX_SEED) }).digest_sha256;
  await openTab("mixer");
  await evaluate(`document.getElementById("mx-copy").click()`);
  await sleep(150);
  const sm = await evaluate(`({ seed: document.getElementById("mx-seed").value, notice: document.getElementById("notice").hidden, url: document.getElementById("mx-url").value, dig: document.getElementById("mx-digest").textContent })`);
  const dMax = await digest();
  check(sm.seed === MAX_SEED && sm.notice && dMax === wantMax && sm.url.includes(`&s=${MAX_SEED}&`) && sm.dig.includes(`seed ${MAX_SEED}`), `seed 2^53 - 1 runs, shows and re-encodes exactly (${sm.seed}; ${dMax?.slice(0, 16)} == ${wantMax.slice(0, 16)})`);
  for (const big of ["9007199254740992", "9007199254740993", "18446744073709551615"]) {
    await navigate(seedUrl.replace(/&s=\d+&/, `&s=${big}&`), `seed ${big}`);
    const sn = await evaluate(`({ hidden: document.getElementById("notice").hidden, text: document.getElementById("notice").textContent, preset: document.body.getAttribute("data-preset"), d: document.body.getAttribute("data-digest") })`);
    check(!sn.hidden && /^INVALID_SEED · /.test(sn.text) && /2\^53 - 1/.test(sn.text) && sn.d === native.get(sn.preset), `URL seed ${big} is rejected with a structured error, not rounded (${sn.text.slice(0, 90)})`);
  }
  await openTab("mixer");
  await setField("mx-seed", "9007199254740993");
  const dBefore = await digest();
  await evaluate(`document.getElementById("mx-run").click()`);
  await sleep(150);
  const se = await evaluate(`({ code: document.body.getAttribute("data-mix-error"), text: document.getElementById("mx-err").textContent, inv: document.getElementById("mx-seed").getAttribute("aria-invalid"), d: document.body.getAttribute("data-digest") })`);
  check(se.code === "INVALID_SEED" && /Seed/.test(se.text) && se.inv === "true" && se.d === dBefore, `mixer seed 9007199254740993 is rejected with a structured error and nothing ran (${se.text.slice(0, 90)})`);

  // --- SAF undefined: a trace that deletes everything it wrote shows "—", not a ratio
  const emptyCfg = { ...ref.presets.find((p) => p.slug === "tombstone-delete-churn").config, preset_slug: "custom", ops: 2000, put_weight: 0, get_weight: 0.2, scan_weight: 0, delete_weight: 0.8, warmup_puts: 600 };
  await navigate(`${server.baseUrl}/?${ref.encode(emptyCfg)}&still=1`, "delete-to-empty trace");
  const SAF_ROW = `[...document.querySelectorAll("#score-body tr")].find((r) => r.querySelector("th").textContent.startsWith("SAF"))`;
  const sv = await evaluate(`({ cells: [...${SAF_ROW}.querySelectorAll("td")].map((t) => t.textContent), cap: document.getElementById("hero-caption").textContent, ms: document.getElementById("mscore").textContent })`);
  check(sv.cells.length === 3 && sv.cells.every((c) => c === "—") && /SAF is undefined because no live data remains/.test(sv.cap) && /0 non-dominated in 3D/.test(sv.cap), `delete-to-empty: SAF shows — for every engine and the caption says why (${sv.cells.join("|")})`);
  await evaluate(`document.querySelector('#ctl-extra [data-proj="ws"]').click()`);
  await sleep(100);
  const ws = await evaluate(`({ f: document.body.getAttribute("data-frontier"), cap: document.getElementById("hero-caption").textContent })`);
  check(ws.f === "" && /16 configurations have no SAF on this trace and are not plotted/.test(ws.cap), `delete-to-empty: WAF × SAF plots nothing and says so (${ws.cap.slice(0, 160)})`);
  await evaluate(`document.querySelector('#ctl-extra [data-proj="wr"]').click()`);
  await sleep(100);
  const wr = await evaluate(`document.body.getAttribute("data-frontier")`);
  check(wr !== null && wr.split(",").filter(Boolean).length > 0, `delete-to-empty: WAF × RAF keeps its frontier (${wr})`);

  // --- ledger
  await open(1440, 900, "light");
  await openTab("ledger");
  const lg0 = await evaluate(`({ rows: document.querySelectorAll("#lg-body tr").length, pos: document.getElementById("lg-pos").textContent, n: document.body.getAttribute("data-ledger-rows"), prev: document.getElementById("lg-prev").disabled, head: [...document.querySelectorAll("#lg-table thead th")].map((t) => t.textContent) })`);
  check(lg0.rows === 20 && lg0.pos === `1–20 of ${run0.events.length}` && lg0.prev, `ledger shows 20 of ${run0.events.length} events (${lg0.pos})`);
  check(["Op", "Engine", "Event", "Levels", "Pages read", "Pages written", "Pages dirtied", "Tombst. dropped"].every((k) => lg0.head.includes(k)), `ledger columns (${lg0.head.join("|")})`);
  const lgNote = await evaluate(`document.getElementById("lg-note").textContent`);
  const nf = (n) => n.toLocaleString("en-US");
  const wantTotals = `B+Tree ${nf(run0.btree.stats.physical_pages_written)}, Leveled ${nf(run0.leveled.stats.physical_pages_written)}, Tiered ${nf(run0.tiered.stats.physical_pages_written)}`;
  const sumW = run0.events.reduce((a, e) => a + e.pages_written, 0);
  const sumD = run0.events.reduce((a, e) => a + e.pages_dirtied, 0);
  check(lgNote.includes(`${nf(sumW)} pages written while the events ran, ${nf(sumD)} pages dirtied`) && lgNote.includes(`(the WAF data-only numerator): ${wantTotals}.`), `ledger note separates written from dirtied pages and gives the WAF numerators (${lgNote.slice(0, 220)})`);
  check(run0.events.filter((e) => e.kind.endsWith("_split")).every((e) => e.pages_dirtied === 2 && e.pages_written <= 2) && run0.events.filter((e) => e.engine !== "slotted_btree").every((e) => e.pages_dirtied === 0), "split events dirty 2 pages; flushes and compactions dirty none");
  await evaluate(`document.getElementById("lg-next").click()`);
  const lg1 = await evaluate(`document.getElementById("lg-pos").textContent`);
  check(lg1 === `21–40 of ${run0.events.length}`, `Next pages the ledger (${lg1})`);
  await setField("lg-eng", "leveled");
  await sleep(80);
  const nLev = run0.events.filter((e) => e.engine === "leveled_lsm").length;
  const lg2 = await evaluate(`({ n: document.body.getAttribute("data-ledger-rows"), engines: [...new Set([...document.querySelectorAll("#lg-body td.lg-eng")].map((t) => t.textContent))], pos: document.getElementById("lg-pos").textContent, cap: document.getElementById("lg-cap").textContent })`);
  check(Number(lg2.n) === nLev && lg2.engines.join() === "Leveled" && lg2.pos.startsWith("1–"), `engine filter keeps only Leveled events (${lg2.n} == ${nLev}; ${lg2.engines})`);
  // Export JSON
  await page.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloadDir, eventsEnabled: true }).catch(() => page.send("Page.setDownloadBehavior", { behavior: "allow", downloadPath: downloadDir }));
  await evaluate(`document.getElementById("lg-export").click()`);
  let file = null;
  for (let i = 0; i < 100 && !file; i++) {
    await sleep(100);
    file = fs.readdirSync(downloadDir).find((f) => f.endsWith(".json"));
  }
  check(file !== null && file !== undefined, `Export JSON downloaded a file (${file})`);
  if (file) {
    let doc = null;
    try {
      doc = JSON.parse(fs.readFileSync(path.join(downloadDir, file), "utf8"));
    } catch (e) {
      check(false, `export is valid JSON (${e.message})`);
    }
    if (doc) {
      check(doc.digest_sha256 === native.get("range-scan-analytics") && doc.run.digest_sha256 === doc.digest_sha256, `export carries the run digest (${doc.digest_sha256?.slice(0, 16)})`);
      check(doc.run.events.length === run0.events.length && doc.run.btree.btree_pages.length === run0.btree.btree_pages.length && doc.config.preset_slug === "range-scan-analytics" && /^v=1&/.test(doc.seed_query), "export holds the full run result, config and seed query");
      check(JSON.stringify(doc.run) === JSON.stringify(run0), "exported run equals the module's run of the same config");
    }
  }

  // --- method drawer + WAL
  const d0 = await digest();
  const cap0 = await evaluate(`document.getElementById("hero-caption").textContent`);
  check(/WAF data-only/.test(cap0), "footnote starts as WAF data-only");
  await evaluate(`window.scrollTo(0, 0)`);
  await evaluate(`document.getElementById("method-open").click()`);
  await sleep(150);
  const md = await evaluate(`({ open: document.getElementById("method-dialog").open, inside: document.getElementById("method-dialog").contains(document.activeElement), exp: document.getElementById("method-open").getAttribute("aria-expanded"), digest: document.getElementById("m-digest").textContent, sw: document.getElementById("wal-toggle").getAttribute("role") + ":" + document.getElementById("wal-toggle").getAttribute("aria-checked"), text: document.getElementById("method-dialog").textContent })`);
  check(md.open && md.inside && md.exp === "true", `Method opens a dialog with focus inside (${JSON.stringify({ open: md.open, inside: md.inside, exp: md.exp })})`);
  check(md.digest === d0 && md.sw === "switch:false" && /4 KiB|4,096-byte/.test(md.text) && /WAF/.test(md.text) && /RAF/.test(md.text) && /SAF/.test(md.text) && /Oracle/.test(md.text) && /SHA-256/.test(md.text), "drawer explains pages, WAF/RAF/SAF, oracle, determinism and shows this run's digest");
  await evaluate(`document.getElementById("wal-toggle").click()`);
  await waitFor(`${READY} && document.body.getAttribute("data-wal") === "1"`, "WAL on re-ran");
  const w1 = await evaluate(`({ cap: document.getElementById("hero-caption").textContent, st: document.getElementById("wal-state").textContent, sw: document.getElementById("wal-toggle").getAttribute("aria-checked"), url: location.search, open: document.getElementById("method-dialog").open })`);
  const d1 = await digest();
  check(/WAF incl\. WAL/.test(w1.cap) && /WAF incl\. WAL/.test(w1.st) && w1.sw === "true" && /wal=1/.test(w1.url) && d1 !== d0 && w1.open, `WAL switch re-runs and flips the footnote to "WAF incl. WAL" (${w1.st}; ${d1?.slice(0, 12)})`);
  await evaluate(`document.getElementById("wal-toggle").click()`);
  await waitFor(`${READY} && document.body.getAttribute("data-wal") === "0"`, "WAL off re-ran");
  const w2 = await evaluate(`document.getElementById("hero-caption").textContent`);
  check(/WAF data-only/.test(w2) && (await digest()) === d0, "WAL off restores the footnote and the original digest");
  await ESC();
  await sleep(150);
  const mc = await evaluate(`({ open: document.getElementById("method-dialog").open, focus: document.activeElement.id, exp: document.getElementById("method-open").getAttribute("aria-expanded") })`);
  check(!mc.open && mc.focus === "method-open" && mc.exp === "false", `Escape closes the drawer and returns focus (${JSON.stringify(mc)})`);

  // ============================================================== layout + axe per state
  for (const [w, h] of [[1440, 900], [390, 844]]) {
    for (const theme of ["light", "dark"]) {
      const tag = `${w}x${h} ${theme}`;
      console.log(`==> ${tag}`);
      await open(w, h, theme);
      if (w === 390 && theme === "light") {
        for (const p of ref.presets) {
          await choosePreset(p.slug);
          for (const proj of ["wr", "ws", "rs"]) {
            await evaluate(`document.querySelector('#ctl-extra [data-proj="${proj}"]').click()`);
            await sleep(60);
            const bc = await evaluate(BADGE_CROSSINGS);
            check(bc.crossed === 0 && bc.covered === 0, `${tag} ${p.slug} ${proj}: no leader line crosses a ×k badge (${JSON.stringify(bc)})`);
          }
        }
        await open(w, h, theme);
      }
      const top = await evaluate(MEASURE);
      check(top.heroTop >= 0 && top.heroBottom <= h, `${tag}: hero chart still in the first viewport (${top.heroTop}..${top.heroBottom})`);
      for (const tab of TABS) {
        await openTab(tab);
        if (tab === "filter") await waitFor(`document.querySelectorAll("#fl-body tr").length === 13`, `${tag}: filter lab measured`);
        if (tab === "filter") {
          await setField("fp-key", "1");
          await evaluate(`document.getElementById("fp-run").click()`);
          await sleep(80);
        }
        await sleep(120);
        const m = await evaluate(MEASURE);
        const ax = await runAxe();
        check(m.overflow === 0, `${tag} ${tab}: horizontal overflow ${m.overflow}px`);
        check(m.small.length === 0, `${tag} ${tab}: controls >= 44px (${JSON.stringify(m.small)})`);
        check(m.dom < 1500, `${tag} ${tab}: DOM ${m.dom} < 1500`);
        check(ax.length === 0, `${tag} ${tab}: axe violations ${JSON.stringify(ax)}`);
        results.push({ state: `${tag} ${tab}`, dom: m.dom, controls: m.controls, overflow: m.overflow, axe: ax.length });
        if (SHOT_DIR) await chrome.screenshot(path.join(SHOT_DIR, `ui-${theme}-${w}x${h}-${tab}.png`));
      }
      await evaluate(`window.scrollTo(0, 0)`);
      await evaluate(`document.getElementById("method-open").click()`);
      await sleep(200);
      const m = await evaluate(MEASURE);
      const ax = await runAxe();
      const inView = await evaluate(`(() => { const r = document.getElementById("method-dialog").getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth + 0.5 && r.bottom <= innerHeight + 0.5; })()`);
      check(inView && m.overflow === 0 && m.small.length === 0, `${tag} drawer: inside the viewport, no overflow, controls >= 44px (${JSON.stringify(m.small)})`);
      check(ax.length === 0, `${tag} drawer: axe violations ${JSON.stringify(ax)}`);
      results.push({ state: `${tag} drawer`, dom: m.dom, controls: m.controls, overflow: m.overflow, axe: ax.length });
      if (SHOT_DIR) await chrome.screenshot(path.join(SHOT_DIR, `ui-${theme}-${w}x${h}-method.png`));
      await ESC();
    }
  }
} catch (e) {
  check(false, `harness error: ${e && e.stack}`);
} finally {
  await chrome.close();
  await server.close();
  fs.rmSync(downloadDir, { recursive: true, force: true });
}

async function chromeBrowserGrant(origin) {
  // Browser-level command on the page session is accepted by Chrome for permissions.
  await page.send("Browser.grantPermissions", { origin, permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"] });
}

check(consoleErrors.length === 0, `console errors: ${JSON.stringify(consoleErrors).slice(0, 600)}`);
check(cspViolations.length === 0, `CSP violations: ${JSON.stringify(cspViolations).slice(0, 600)}`);
check(foreignRequests.length === 0, `requests other than the page's own files: ${JSON.stringify(foreignRequests).slice(0, 600)}`);

for (const r of results) console.log(`  ${r.state.padEnd(24)} dom=${r.dom} controls=${r.controls} overflow=${r.overflow}px axe=${r.axe}`);
console.log(`  console errors=${consoleErrors.length} csp violations=${cspViolations.length} foreign requests=${foreignRequests.length}`);
if (failures.length > 0) {
  console.error(`test_ui_scenarios: FAIL (${failures.length} of ${checks} checks failed)`);
  process.exit(1);
}
console.log(`test_ui_scenarios: PASS (${checks} checks)`);

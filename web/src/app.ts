// Page orchestrator: loads the WASM engines, runs the selected workload, and keeps the chart,
// scorecard, trace, URL and screen-reader announcements in step.

import { LabCallError, errorBody } from "./lab_error.js";
import { openLab } from "./lab_client.js";
import type { Lab } from "./lab_api.js";
import { int } from "./format.js";
import { MNAME, PROJ, ParetoChart, fmt, metricName, rafValue, type PointGroup } from "./pareto_svg.js";
import { drawTrace } from "./trace_svg.js";
import { Inspectors, TABS, type TabName } from "./inspectors.js";
import {
  ENGINES,
  ENGINE_KEYS,
  type EngineKey,
  type EngineResult,
  type LabConfig,
  type PresetMeta,
  type Projection,
  type RafKind,
  type RunBundle,
} from "./types.js";

const DEFAULT_PRESET = "range-scan-analytics";
/** Page-level URL keys; every other key belongs to the config codec in storage-core. */
const PAGE_KEYS = new Set(["theme", "still", "y", "preset", "view", "log", "raf", "tab"]);
const THEME_KEY = "bvl-theme";
const FRAME_MS = 55;

function $(id: string): HTMLElement {
  const e = document.getElementById(id);
  if (!e) throw new Error(`missing #${id}`);
  return e;
}

function h<K extends keyof HTMLElementTagNameMap>(parent: Element | null, tag: K, cls?: string | null, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  if (parent) parent.appendChild(e);
  return e;
}

const yieldTask = () => new Promise<void>((r) => setTimeout(r, 0));
const nextPaint = () => new Promise<void>((r) => requestAnimationFrame(() => setTimeout(r, 0)));

interface State {
  lab: Lab | null;
  presets: PresetMeta[];
  preset: PresetMeta | null;
  config: LabConfig | null;
  bundle: RunBundle | null;
  proj: Projection;
  raf: RafKind;
  log: boolean;
  size: boolean;
  hi: EngineKey | null;
  selectedKey: string | null;
  frame: number;
  timer: number | null;
  rafAvail: { point: boolean; scan: boolean };
  custom: boolean;
}

const root = document.documentElement;
const still = () => root.getAttribute("data-still") === "1";
const mobileMq = window.matchMedia("(max-width: 760px)");

const st: State = {
  lab: null,
  presets: [],
  preset: null,
  config: null,
  bundle: null,
  proj: "wr",
  raf: "all",
  log: false,
  size: true,
  hi: null,
  selectedKey: null,
  frame: 47,
  timer: null,
  rafAvail: { point: false, scan: false },
  custom: false,
};

let chart: ParetoChart;
let runSeq = 0;
let insp: Inspectors | null = null;

function announce(msg: string): void {
  const a = $("announcer");
  a.textContent = "";
  window.setTimeout(() => {
    a.textContent = msg;
  }, 30);
}

function setState(s: "loading" | "busy" | "ready" | "error"): void {
  document.body.setAttribute("data-state", s);
}

const errorParts = (e: unknown) => errorBody(e);

function showFatal(e: unknown): void {
  const { code, message } = errorParts(e);
  setState("error");
  const msg = $("chart-msg");
  msg.hidden = false;
  msg.textContent = "";
  const box = h(msg, "div", "err-box");
  h(box, "b", null, `Engine error · ${code}`);
  h(box, "span", null, message);
  const rs = $("run-status");
  rs.className = "run-status annot";
  rs.textContent = "error";
  announce(`Engine error ${code}: ${message}`);
}

function showNotice(text: string | null, code?: string): void {
  const n = $("notice");
  n.textContent = "";
  if (!text) {
    n.hidden = true;
    return;
  }
  if (code) h(n, "b", null, `${code} · `);
  n.appendChild(document.createTextNode(text));
  n.hidden = false;
}

// ------------------------------------------------------------------ URL

function codecQuery(params: URLSearchParams): string {
  const parts: string[] = [];
  for (const [k, v] of params) if (!PAGE_KEYS.has(k)) parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
  return parts.join("&");
}

function writeUrl(): void {
  const b = st.bundle;
  if (!b || !st.config) return;
  const cur = new URLSearchParams(window.location.search);
  const out: string[] = [];
  for (const k of ["theme", "still"]) {
    const v = cur.get(k);
    if (v !== null) out.push(`${k}=${encodeURIComponent(v)}`);
  }
  if (st.proj !== defaultProj(st.config)) out.push(`view=${st.proj}`);
  if (st.log) out.push("log=1");
  if (st.raf !== defaultRaf()) out.push(`raf=${st.raf}`);
  if (insp && insp.activeTab !== "pages") out.push(`tab=${insp.activeTab}`);
  if (b.query !== null) out.push(b.query);
  else if (b.queryError) showNotice(`This configuration could not be written to the address bar: ${b.queryError.message}`, b.queryError.code);
  window.history.replaceState(null, "", `?${out.join("&")}`);
}

// ------------------------------------------------------------------ defaults per workload

function defaultProj(cfg: LabConfig): Projection {
  return cfg.preset_slug === "tombstone-delete-churn" ? "ws" : "wr";
}

function defaultRaf(): RafKind {
  if (st.rafAvail.point) return "point";
  if (st.rafAvail.scan) return "scan";
  return "all";
}

// ------------------------------------------------------------------ rendering

function engineCfg(key: EngineKey, c: LabConfig): string {
  if (key === "btree") return c.buffer_pool_pages === 32 ? `fill ${c.fill_factor}` : `fill ${c.fill_factor} bp${c.buffer_pool_pages}`;
  return `T${c.size_ratio} ${c.filter_kind}`;
}

function engineRaf(r: EngineResult, kind: RafKind): number | null {
  return rafValue(r, kind);
}

function renderScore(b: RunBundle): void {
  const body = $("score-body");
  body.textContent = "";
  const e = ENGINE_KEYS.map((k) => b.run[k]);
  for (const k of ENGINE_KEYS) {
    const s = document.querySelector(`.eng-cfg[data-cfg="${k}"]`);
    if (s) s.textContent = engineCfg(k, b.config);
  }
  type Cell = number | string | null;
  const row = (label: string, unit: string | null, vals: Cell[], o: { rum?: boolean; best?: boolean; fmt?: (x: number) => string; cls?: string } = {}) => {
    const tr = h(body, "tr", o.rum ? "rum" : null);
    const th = h(tr, "th", null, label);
    th.setAttribute("scope", "row");
    if (unit) h(th, "small", null, unit);
    const nums = vals.filter((x): x is number => typeof x === "number");
    const min = o.best && nums.length > 0 ? Math.min(...nums) : null;
    for (const x of vals) {
      const text = x === null ? "—" : typeof x === "number" ? (o.fmt ? o.fmt(x) : String(x)) : x;
      const td = h(tr, "td", null, text);
      if (x === null) td.className = "na";
      else if (o.best && x === min) td.className = "best";
      else if (o.cls) td.className = o.cls;
    }
  };
  const rafUnit = st.raf === "point" ? "pg/get" : st.raf === "scan" ? "pg/scan" : "pg/read";
  row("WAF", "×", e.map((d) => d.waf), { rum: true, best: true, fmt });
  row("RAF", rafUnit, e.map((d) => engineRaf(d, st.raf)), { rum: true, best: true, fmt });
  row("SAF", "×", e.map((d) => d.saf), { rum: true, best: true, fmt });
  row("Filter FPR", null, e.map((d) => d.filter_fpr), { fmt: (x) => `${(x * 100).toFixed(3)}%` });
  row("Height", "levels", e.map((d) => d.tree_height));
  row("Pages/level", null, e.map((d) => d.level_pages.join("·")), { cls: "lvl" });
  row("Splits | comp.", null, [e[0]?.stats.splits ?? null, e[1]?.stats.compactions ?? null, e[2]?.stats.compactions ?? null], { fmt: int });
  row("SSTables", null, [null, b.run.leveled.sstables.length, b.run.tiered.sstables.length]);
  row("Tombst. scanned", null, [null, b.run.leveled.stats.tombstones_scanned, b.run.tiered.stats.tombstones_scanned], { fmt: int });
  row("Tombst. dropped", null, [null, b.run.leveled.stats.tombstones_reclaimed, b.run.tiered.stats.tombstones_reclaimed], { fmt: int });
  const o = $("oracle");
  o.textContent = "";
  const a = h(o, "span", null, "Oracle ");
  h(a, "b", null, `${int(b.run.oracle_checks)} checks · ${b.run.oracle_mismatches} mismatches`);
  h(o, "span", null, "tinted = lowest");
  for (const btn of document.querySelectorAll<HTMLButtonElement>(".eng-btn")) {
    btn.setAttribute("aria-pressed", String(st.hi === btn.getAttribute("data-eng")));
  }
}

function renderMobileScore(b: RunBundle): void {
  const p = $("mscore");
  p.textContent = "";
  h(p, "span", "sr", `Final values in engine order B+Tree / Leveled / Tiered; RAF is ${metricName(1, st.raf)}; lowest marked.`);
  const e = ENGINE_KEYS.map((k) => b.run[k]);
  const metrics: [string, (r: EngineResult) => number | null][] = [
    ["WAF", (r) => r.waf],
    ["RAF", (r) => engineRaf(r, st.raf)],
    ["SAF", (r) => r.saf],
  ];
  const short = (v: number | null) => (v === null ? "—" : v >= 10 ? v.toFixed(1) : v < 0.1 ? v.toFixed(3) : v.toFixed(2));
  for (const [name, get] of metrics) {
    const vals = e.map(get);
    const nums = vals.filter((x): x is number => x !== null);
    const min = nums.length ? Math.min(...nums) : null;
    const m = h(p, "span", "ms-m", name);
    vals.forEach((v, i) => {
      if (i > 0) h(m, "i", "ms-sep", "/");
      const s = h(m, "span", v !== null && v === min ? "best" : null, short(v));
      if (v !== null && v === min) h(s, "span", "sr", ` lowest, ${ENGINES[ENGINE_KEYS[i] ?? "btree"].name}`);
    });
  }
}

function renderCaption(b: RunBundle, frontierN: number, plotted: number, excluded: number, missing: string[], nd3: number): void {
  const cap = $("hero-caption");
  cap.textContent = "";
  const c = b.config;
  h(cap, "b", null, `n = ${int(b.run.ops_executed)} ops · ${c.preset_slug} · seed ${c.seed}.`);
  const axes = st.log ? "Log axes." : "Axes from zero.";
  const ex = excluded > 0 ? ` ${excluded} configurations have no ${missing.join(" or ")} on this trace and are not plotted.` : "";
  const safNote = b.pareto.live_logical_bytes === 0 ? " SAF is undefined because no live data remains, so no configuration is ranked in 3D." : "";
  cap.appendChild(
    document.createTextNode(
      ` 3 active engines (preset config) + 13 sweep configs, every read checked against a reference map. ${axes} ` +
        `${frontierN} of ${plotted} points on the 2D frontier, ${nd3} non-dominated in 3D (tinted); shaded area is dominated.${ex}${safNote} ` +
        `Page-accurate simulation: 4 KiB pages, ${c.buffer_pool_pages}-page LRU buffer per engine, `,
    ),
  );
  h(cap, "b", null, b.pareto.wal_enabled ? "WAF incl. WAL" : "WAF data-only");
  cap.appendChild(document.createTextNode(b.pareto.wal_enabled ? " (write-ahead log on)." : " (write-ahead log off)."));
}

function renderFrame(): void {
  const b = st.bundle;
  if (!b) return;
  const frames = b.run.frames;
  const k = Math.max(0, Math.min(frames.length - 1, st.frame));
  const f = frames[k];
  if (!f) return;
  drawTrace($("spark") as unknown as SVGSVGElement, $("spark-wrap"), frames, b.run.ops_executed, k);
  $("frame-label").textContent = `frame ${k + 1}/${frames.length} · op ${int(f.op_idx)}`;
  const r = $("readout");
  r.textContent = "";
  for (const key of ENGINE_KEYS) {
    const s = h(r, "span", null, ENGINES[key].name);
    h(s, "b", null, f[key].waf.toFixed(2));
  }
  const scrub = $("scrub") as HTMLInputElement;
  scrub.max = String(frames.length - 1);
  scrub.value = String(k);
  scrub.setAttribute(
    "aria-valuetext",
    `frame ${k + 1} of ${frames.length}, op ${int(f.op_idx)}: WAF ${ENGINE_KEYS.map((key) => `${ENGINES[key].name} ${f[key].waf.toFixed(2)}`).join(", ")}`,
  );
  $("spark-desc").textContent = `At op ${int(f.op_idx)}: ${ENGINE_KEYS.map((key) => `${ENGINES[key].name} WAF ${f[key].waf.toFixed(2)}`).join(", ")}.`;
}

function renderControls(): void {
  for (const btn of document.querySelectorAll<HTMLButtonElement>("button[data-proj]")) {
    btn.setAttribute("aria-pressed", String(btn.getAttribute("data-proj") === st.proj));
  }
  for (const btn of document.querySelectorAll<HTMLButtonElement>("button[data-raf]")) {
    const k = btn.getAttribute("data-raf") as "point" | "scan";
    btn.disabled = !st.rafAvail[k];
    btn.setAttribute("aria-pressed", String(st.raf === k));
    btn.title = st.rafAvail[k] ? "" : k === "point" ? "This workload has no GETs" : "This workload has no SCANs";
  }
  $("log-toggle").setAttribute("aria-pressed", String(st.log));
  $("size-toggle").setAttribute("aria-pressed", String(st.size));
  const sm = PROJ[st.proj][2];
  $("size-metric").textContent = MNAME[sm] ?? "";
  $("legend-size").textContent = st.size ? `marker area ∝ ${MNAME[sm]}` : "fixed marker size";
}

function renderChart(): void {
  const b = st.bundle;
  if (!b) return;
  const sum = chart.render(b, { proj: st.proj, log: st.log, size: st.size, raf: st.raf, hi: st.hi, selectedKey: st.selectedKey });
  if (!chart.selectedGroup) st.selectedKey = null;
  $("proj-label").textContent = `${sum.xName} × ${sum.yName}`;
  const desc = `${sum.xName} against ${sum.yName} for ${b.preset.name}. ` +
    ENGINE_KEYS.map((k) => {
      const r = b.run[k];
      return `${ENGINES[k].name} WAF ${fmt(r.waf)}, ${metricName(1, st.raf)} ${fmt(engineRaf(r, st.raf))}, SAF ${fmt(r.saf)}`;
    }).join("; ") +
    `. ${sum.frontier.length} of ${sum.plotted} points are on the 2D frontier.`;
  $("hero-chart-desc").textContent = desc;
  renderCaption(b, sum.frontier.length, sum.plotted, sum.excluded, sum.missing, sum.nd3);
  document.body.setAttribute("data-frontier", sum.frontier.join(","));
  document.body.setAttribute("data-view-proj", st.proj);
  document.body.setAttribute("data-view-raf", st.raf);
  document.body.setAttribute("data-view-log", st.log ? "1" : "0");
}

function renderAll(): void {
  const b = st.bundle;
  if (!b) return;
  renderControls();
  renderChart();
  renderScore(b);
  renderMobileScore(b);
  renderFrame();
}

// ------------------------------------------------------------------ running

async function run(cfg: LabConfig, preset: PresetMeta, opts: { keepView: boolean }): Promise<boolean> {
  const lab = st.lab;
  if (!lab) return false;
  stopReplay();
  setState(st.bundle ? "busy" : "loading");
  const rs = $("run-status");
  rs.className = "run-status";
  rs.textContent = "running…";
  await nextPaint();
  const mySeq = ++runSeq;
  let bundle: RunBundle;
  try {
    const r = await lab.runBoth(cfg);
    // The seed query for the address bar, the seed URL and the export, encoded once per run.
    let query: string | null = null;
    let queryError: { code: string; message: string } | null = null;
    try {
      query = await lab.encodeUrl(cfg);
    } catch (e) {
      queryError = errorParts(e);
    }
    bundle = { preset, config: cfg, run: r.run, pareto: r.pareto, runMs: r.runMs, sweepMs: r.sweepMs, query, queryError };
    document.body.setAttribute("data-compute", r.where);
  } catch (e) {
    if (mySeq !== runSeq) return false;
    showFatal(e);
    return false;
  }
  // A newer run started while this one was computing: drop this result.
  if (mySeq !== runSeq) return false;
  st.bundle = bundle;
  st.config = cfg;
  st.preset = preset;
  st.frame = bundle.run.frames.length - 1;
  st.selectedKey = null;
  st.rafAvail = { point: bundle.run.btree.point_raf !== null, scan: bundle.run.btree.scan_raf !== null };
  if (!opts.keepView) {
    st.proj = defaultProj(cfg);
    st.raf = defaultRaf();
  } else if ((st.raf === "point" && !st.rafAvail.point) || (st.raf === "scan" && !st.rafAvail.scan) || (st.raf === "all" && (st.rafAvail.point || st.rafAvail.scan))) {
    st.raf = defaultRaf();
  }
  $("chart-msg").hidden = true;
  (($("scrub") as HTMLInputElement).disabled = false);
  rs.textContent = "";
  rs.appendChild(document.createTextNode("run "));
  h(rs, "b", null, `${Math.round(bundle.runMs)} ms`);
  rs.appendChild(document.createTextNode(" · sweep "));
  h(rs, "b", null, `${Math.round(bundle.sweepMs)} ms`);
  const meta = $("run-meta");
  meta.textContent = "";
  h(meta, "b", null, `n ${int(bundle.run.ops_executed)}`);
  meta.appendChild(document.createTextNode(` · seed ${cfg.seed} · ${int(bundle.pareto.live_keys)} live keys`));
  // Render in short tasks so no single one blocks input: the frontier and scorecard first, then
  // the trace, then the inspectors below the fold. A newer run started in between wins.
  renderControls();
  renderChart();
  renderScore(bundle);
  renderMobileScore(bundle);
  syncPresetSelect(cfg, preset);
  await yieldTask();
  if (mySeq !== runSeq) return false;
  renderFrame();
  await yieldTask();
  if (mySeq !== runSeq) return false;
  insp?.update(bundle);
  writeUrl();
  setState("ready");
  document.body.setAttribute("data-digest", bundle.run.digest_sha256);
  document.body.setAttribute("data-wal", cfg.wal_enabled ? "1" : "0");
  document.body.setAttribute("data-preset", cfg.preset_slug);
  document.body.setAttribute("data-ready", "1");
  const lows = (["waf", "raf", "saf"] as const).map((m) => {
    let best: EngineKey | null = null;
    let bv = Infinity;
    for (const k of ENGINE_KEYS) {
      const r = bundle.run[k];
      const v = m === "raf" ? engineRaf(r, st.raf) : r[m];
      if (v !== null && v < bv) {
        bv = v;
        best = k;
      }
    }
    return best ? `lowest ${m.toUpperCase()} ${ENGINES[best].name} ${fmt(bv)}` : "";
  });
  const fN = document.body.getAttribute("data-frontier")?.split(",").filter(Boolean).length ?? 0;
  announce(`${preset.name}${st.custom ? " (custom mix)" : ""}: ${bundle.pareto.points.length} configurations, ${fN} on the ${$("proj-label").textContent} frontier; ${lows.filter(Boolean).join(", ")}.`);
  return true;
}

/** Show "Custom mix" in the workload menu when the run differs from its preset. */
function syncPresetSelect(cfg: LabConfig, preset: PresetMeta): void {
  const select = $("preset") as HTMLSelectElement;
  st.custom = JSON.stringify(cfg) !== JSON.stringify(preset.config);
  let opt = select.querySelector<HTMLOptionElement>('option[value="custom"]');
  if (st.custom) {
    if (!opt) {
      opt = h(select, "option", null, "");
      opt.value = "custom";
    }
    opt.textContent = `Custom mix · ${preset.name}`;
    select.value = "custom";
  } else {
    opt?.remove();
    select.value = preset.slug;
  }
}

// ------------------------------------------------------------------ replay

function stopReplay(): void {
  if (st.timer !== null) {
    window.clearTimeout(st.timer);
    st.timer = null;
    $("replay").removeAttribute("aria-busy");
  }
}

function replay(): void {
  const b = st.bundle;
  if (!b) return;
  stopReplay();
  const last = b.run.frames.length - 1;
  if (still()) {
    st.frame = last;
    renderFrame();
    announce(`Motion is off, so the trace shows its final frame, ${last + 1} of ${last + 1}. Use the trace frame slider to step through it.`);
    return;
  }
  st.frame = 0;
  renderFrame();
  $("replay").setAttribute("aria-busy", "true");
  announce("Replaying the trace.");
  const step = () => {
    if (st.frame >= last) {
      st.timer = null;
      $("replay").removeAttribute("aria-busy");
      announce(`Trace replayed to frame ${last + 1} of ${last + 1}.`);
      return;
    }
    st.frame += 1;
    renderFrame();
    st.timer = window.setTimeout(step, FRAME_MS);
  };
  st.timer = window.setTimeout(step, FRAME_MS);
}

// ------------------------------------------------------------------ layout: phone drawer

function placeControls(): void {
  const extra = $("ctl-extra");
  const score = $("score-home");
  const dialog = $("ctl-dialog") as HTMLDialogElement;
  if (mobileMq.matches) {
    const body = $("drawer-body");
    if (extra.parentElement !== body) body.append(extra, score);
  } else {
    if (dialog.open) dialog.close();
    const row = document.querySelector(".ctl-row");
    if (row && extra.parentElement !== row) row.appendChild(extra);
    const side = document.querySelector(".plate-side");
    if (side && score.parentElement !== side) side.prepend(score);
  }
}

// ------------------------------------------------------------------ theme

function syncThemeButton(): void {
  const dark = root.getAttribute("data-theme") === "dark";
  $("theme-label").textContent = dark ? "Day" : "Night";
  $("theme-toggle").setAttribute("aria-label", dark ? "Switch to day theme" : "Switch to night theme");
}

function wireTheme(): void {
  syncThemeButton();
  $("theme-toggle").addEventListener("click", () => {
    const next = root.getAttribute("data-theme") === "dark" ? "light" : "dark";
    root.setAttribute("data-theme", next);
    root.setAttribute("data-theme-source", "stored");
    try {
      window.localStorage.setItem(THEME_KEY, next);
    } catch {
      /* storage unavailable: the choice lasts for this page view */
    }
    syncThemeButton();
    announce(next === "dark" ? "Night theme" : "Day theme");
  });
  const mq = window.matchMedia("(prefers-color-scheme: dark)");
  mq.addEventListener("change", () => {
    if (root.getAttribute("data-theme-source") !== "system") return;
    root.setAttribute("data-theme", mq.matches ? "dark" : "light");
    syncThemeButton();
  });
}

// ------------------------------------------------------------------ wiring

function wireControls(): void {
  const select = $("preset") as HTMLSelectElement;
  select.addEventListener("change", () => {
    if (select.value === "custom") return;
    const p = st.presets.find((x) => x.slug === select.value);
    if (p) {
      showNotice(null);
      void run(p.config, p, { keepView: false });
    }
  });
  for (const btn of document.querySelectorAll<HTMLButtonElement>("button[data-proj]")) {
    btn.addEventListener("click", () => {
      st.proj = btn.getAttribute("data-proj") as Projection;
      st.selectedKey = null;
      renderControls();
      renderChart();
      writeUrl();
      announce(`Projection ${$("proj-label").textContent}.`);
    });
  }
  for (const btn of document.querySelectorAll<HTMLButtonElement>("button[data-raf]")) {
    btn.addEventListener("click", () => {
      const k = btn.getAttribute("data-raf") as "point" | "scan";
      if (!st.rafAvail[k]) return;
      st.raf = k;
      st.selectedKey = null;
      renderAll();
      writeUrl();
      announce(`Read amplification per ${k === "point" ? "GET" : "SCAN"}.`);
    });
  }
  $("log-toggle").addEventListener("click", () => {
    st.log = !st.log;
    renderControls();
    renderChart();
    writeUrl();
    announce(st.log ? "Logarithmic axes." : "Linear axes from zero.");
  });
  $("size-toggle").addEventListener("click", () => {
    st.size = !st.size;
    renderControls();
    renderChart();
  });
  for (const btn of document.querySelectorAll<HTMLButtonElement>(".eng-btn")) {
    btn.addEventListener("click", () => {
      const k = btn.getAttribute("data-eng") as EngineKey;
      st.hi = st.hi === k ? null : k;
      if (st.bundle) {
        renderChart();
        renderScore(st.bundle);
      }
      announce(st.hi ? `${ENGINES[k].family} sweep variants highlighted.` : "Highlight cleared.");
    });
  }
  $("replay").addEventListener("click", replay);
  const scrub = $("scrub") as HTMLInputElement;
  scrub.addEventListener("input", () => {
    stopReplay();
    st.frame = Number(scrub.value);
    renderFrame();
  });

  const dialog = $("ctl-dialog") as HTMLDialogElement;
  const opener = $("ctl-open");
  opener.addEventListener("click", () => {
    placeControls();
    dialog.showModal();
    opener.setAttribute("aria-expanded", "true");
    const first = dialog.querySelector<HTMLElement>("[data-proj][aria-pressed='true']");
    first?.focus();
  });
  $("ctl-close").addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => {
    opener.setAttribute("aria-expanded", "false");
    if (mobileMq.matches) opener.focus();
  });
  dialog.addEventListener("click", (e) => {
    if (e.target === dialog) dialog.close();
  });
  opener.setAttribute("aria-expanded", "false");
  mobileMq.addEventListener("change", () => {
    placeControls();
    scheduleRender();
  });

  let pending = false;
  const ro = new ResizeObserver(() => scheduleRender());
  function scheduleRender(): void {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      renderChart();
      renderFrame();
    });
  }
  ro.observe($("chart-wrap"));
  ro.observe($("spark-wrap"));
}

function onSelect(g: PointGroup | null): void {
  st.selectedKey = g ? g.key : null;
  document.body.setAttribute("data-selected", g ? g.members.map((p) => p.index).join(",") : "");
  announce(g ? `Selected. ${g.name}` : "Selection cleared.");
}

async function main(): Promise<void> {
  // Start the worker first: it decodes and compiles the module while the page wires itself up.
  const opening = openLab({ onFallback: (why) => showNotice(why === "stopped" ? "The background worker stopped, so the engines now run on the page thread." : "The background worker did not start, so the engines run on the page thread.") });
  wireTheme();
  chart = new ParetoChart($("hero-chart") as unknown as SVGSVGElement, $("chart-wrap"), $("pt-tip"), onSelect);
  placeControls();
  wireControls();
  let lab: Lab;
  try {
    lab = await opening;
    st.lab = lab;
    st.presets = await lab.listPresets();
  } catch (e) {
    showFatal(e);
    return;
  }
  const select = $("preset") as HTMLSelectElement;
  select.textContent = "";
  for (const p of st.presets) {
    const o = h(select, "option", null, p.name);
    o.value = p.slug;
  }
  select.disabled = false;

  const params = new URLSearchParams(window.location.search);
  let preset = st.presets.find((p) => p.slug === (params.get("preset") ?? DEFAULT_PRESET)) ?? st.presets[0];
  if (!preset) {
    showFatal(new LabCallError({ code: "NO_PRESETS", message: "the module returned no workloads" }));
    return;
  }
  let cfg = preset.config;
  if (params.has("v")) {
    try {
      const decoded = await lab.decodeUrl(codecQuery(params));
      cfg = decoded;
      preset = st.presets.find((p) => p.slug === decoded.preset_slug) ?? preset;
    } catch (e) {
      const { code, message } = errorParts(e);
      showNotice(`The configuration in the address was rejected (${message}). Showing ${preset.name} instead.`, code);
      cfg = preset.config;
    }
  }
  select.value = preset.slug;
  insp = new Inspectors({
    lab: () => st.lab,
    bundle: () => st.bundle,
    run: (c) => run(c, st.presets.find((p) => p.slug === c.preset_slug) ?? st.preset ?? preset, { keepView: true }),
    announce,
    onTab: () => writeUrl(),
  });
  const tab = params.get("tab");
  if (tab && (TABS as readonly string[]).includes(tab)) insp.select(tab as TabName, false);
  const view = params.get("view");
  const keepView = view === "wr" || view === "ws" || view === "rs" || params.has("raf") || params.get("log") === "1";
  st.log = params.get("log") === "1";
  if (keepView) {
    st.proj = view === "wr" || view === "ws" || view === "rs" ? view : defaultProj(cfg);
    const r = params.get("raf");
    st.raf = r === "point" || r === "scan" ? r : "all";
  }
  await run(cfg, preset, { keepView });
  const y = parseInt(params.get("y") ?? "", 10);
  if (y > 0) window.scrollTo(0, y);
}

void main();

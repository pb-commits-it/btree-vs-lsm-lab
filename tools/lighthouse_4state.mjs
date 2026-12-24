#!/usr/bin/env node
// Lighthouse (performance, accessibility, best practices) for the built page in 4 states:
// desktop and mobile form factors, light and dark theme. web/dist is served with brotli by the
// same local static server the browser tests use (tools/cdp_helper.mjs, 127.0.0.1, random port).
// Each state is run 5 times (round-robin over the states, so a change in host load spreads over
// all of them) and the state's result is its median run, picked the way Lighthouse's own
// computeMedianRun does (core/lib/median-run.js): the run closest to the median first contentful
// paint and the median time to interactive, ties broken by the lower time to interactive. The
// summary keeps every run's scores and load averages as well.
//
// Usage: node tools/lighthouse_4state.mjs <out-dir>        e.g. node tools/lighthouse_4state.mjs target/lighthouse
//   Runs `npx --yes lighthouse@13.9.1` unless LIGHTHOUSE_CLI points at a lighthouse cli/index.js.
//   Uses the browser tools/cdp_helper.mjs finds (CHROME_BIN or a standard install).
// Writes <out-dir>/lh-<form>-<theme>-<run>.json (full reports) and <out-dir>/summary.json (median
// and per-run scores, FCP/LCP/TBT/CLS/TTI, load averages, CPU model and thread count, Chrome and
// Lighthouse versions, and the git commit and tree hash measured; no hostname, username or path).
// The module and web/dist are rebuilt from the working tree first (LIGHTHOUSE_NO_BUILD=1 serves
// the existing build, and the summary says so); the summary records the SHA-256 of every served
// file and a manifest hash (hashed before and after the runs), plus the build commands and tool
// versions. tools/check_artifacts.mjs re-derives the hashes from a fresh build and compares.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WASM_BUILD_COMMAND, WEB_BUILD_COMMAND, buildWasm, buildWeb, gitInfo, treeArtifact, wasmArtifact, wasmToolVersions, webToolVersions } from "./artifacts.mjs";
import { findChrome, startStaticServer } from "./cdp_helper.mjs";

const LH_VERSION = "13.9.1";
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
if (!process.argv[2]) {
  console.error("usage: node tools/lighthouse_4state.mjs <out-dir>");
  process.exit(2);
}
const OUT = path.resolve(process.argv[2]);
const DIST = path.join(ROOT, "web", "dist");
const STATES = ["desktop-light", "desktop-dark", "mobile-light", "mobile-dark"];
const RUNS = 5;
fs.mkdirSync(OUT, { recursive: true });
// Output paths are recorded relative to the repository; anything outside it as "<out-dir>".
const repoRelative = (p) => {
  const r = path.relative(ROOT, p).split(path.sep).join("/");
  return r.startsWith("..") || path.isAbsolute(r) ? "<out-dir>" : r;
};

const chrome = findChrome();
const cli = process.env.LIGHTHOUSE_CLI;
const [cmd, pre] = cli ? [process.execPath, [cli]] : ["npx", ["--yes", `lighthouse@${LH_VERSION}`]];

function lighthouse(args) {
  return new Promise((resolve, reject) => {
    const c = spawn(cmd, [...pre, ...args], { stdio: "inherit", env: { ...process.env, CHROME_PATH: chrome } });
    const t = setTimeout(() => c.kill("SIGKILL"), 300000);
    c.on("exit", (code) => {
      clearTimeout(t);
      if (code === 0) resolve();
      else reject(new Error(`lighthouse exit ${code}`));
    });
  });
}

const builtInRun = process.env.LIGHTHOUSE_NO_BUILD !== "1";
if (builtInRun) {
  buildWasm();
  buildWeb();
}
const gitAtStart = gitInfo();
const wasmBefore = wasmArtifact();
const servedBefore = treeArtifact(DIST);

const server = await startStaticServer(DIST);
// Warm the server's compression cache (a static host would serve precompressed files).
const files = ["/", "/styles.css", "/theme.js", "/app.js", "/lab_worker.js", "/lab_page.js", "/favicon.svg", ...fs.readdirSync(path.join(DIST, "fonts")).filter((f) => f.endsWith(".woff2")).map((f) => `/fonts/${f}`)];
for (const f of files) {
  for (const enc of ["br", "gzip", "identity"]) await fetch(server.baseUrl + f, { headers: { "accept-encoding": enc } }).then((r) => r.arrayBuffer());
}

const load3 = () => os.loadavg().map((x) => Math.round(x * 100) / 100);
const getNum = (j, id) => j.audits[id]?.numericValue ?? NaN;
const median = (xs) => {
  const s = xs.slice().sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
/** Index of the median run: Lighthouse's computeMedianRun selection (FCP and TTI). */
function medianRunIndex(reports) {
  const fcp = median(reports.map((j) => getNum(j, "first-contentful-paint")));
  const tti = median(reports.map((j) => getNum(j, "interactive")));
  const d = (j) => (fcp - getNum(j, "first-contentful-paint")) ** 2 + (tti - getNum(j, "interactive")) ** 2;
  return reports
    .map((j, i) => i)
    .sort((a, b) => d(reports[a]) - d(reports[b]) || getNum(reports[a], "interactive") - getNum(reports[b], "interactive"))[0];
}

function runRecord(j, run, before, after, out) {
  const a = j.audits;
  const notPerfect = Object.keys(j.categories).flatMap((cat) =>
    j.categories[cat].auditRefs.filter((r) => r.weight > 0 && a[r.id].score !== null && a[r.id].score < 1).map((r) => `${r.id}=${a[r.id].score}`),
  );
  return {
    run,
    report: repoRelative(out),
    performance: j.categories.performance.score,
    accessibility: j.categories.accessibility.score,
    best_practices: j.categories["best-practices"].score,
    fcp: a["first-contentful-paint"].displayValue,
    fcp_ms: Math.round(a["first-contentful-paint"].numericValue),
    lcp: a["largest-contentful-paint"].displayValue,
    lcp_ms: Math.round(a["largest-contentful-paint"].numericValue),
    speed_index: a["speed-index"].displayValue,
    tbt: a["total-blocking-time"].displayValue,
    tbt_ms: Math.round(a["total-blocking-time"].numericValue),
    tti_ms: Math.round(a["interactive"].numericValue),
    cls: Math.round(a["cumulative-layout-shift"].numericValue * 1000) / 1000,
    loadavg_1m_before: before,
    loadavg_1m_after: after,
    not_perfect: notPerfect,
  };
}

const loadAtStart = load3();
const perState = new Map(STATES.map((s) => [s, { reports: [], runs: [] }]));
try {
  for (let run = 1; run <= RUNS; run++) {
    for (const s of STATES) {
      const [form, theme] = s.split("-");
      const url = `${server.baseUrl}/?theme=${theme}`;
      const out = path.join(OUT, `lh-${form}-${theme}-${run}.json`);
      const args = [url, "--quiet", "--output=json", `--output-path=${out}`, "--only-categories=performance,accessibility,best-practices", "--chrome-flags=--headless=new --no-sandbox --disable-gpu --disable-dev-shm-usage", "--max-wait-for-load=90000"];
      if (form === "desktop") args.push("--preset=desktop");
      const before = load3()[0];
      await lighthouse(args);
      const j = JSON.parse(fs.readFileSync(out, "utf8"));
      const rec = runRecord(j, run, before, load3()[0], out);
      console.log(JSON.stringify({ state: s, ...rec, not_perfect: undefined }));
      const st = perState.get(s);
      st.reports.push({ audits: { "first-contentful-paint": { numericValue: getNum(j, "first-contentful-paint") }, interactive: { numericValue: getNum(j, "interactive") } }, lighthouseVersion: j.lighthouseVersion });
      st.runs.push(rec);
    }
  }
} finally {
  await server.close();
}
const loadAtEnd = load3();

const results = STATES.map((s) => {
  const [form, theme] = s.split("-");
  const { reports, runs } = perState.get(s);
  const m = medianRunIndex(reports);
  const med = runs[m];
  return {
    form,
    theme,
    lighthouse_version: reports[m].lighthouseVersion,
    median_run: med.run,
    ...Object.fromEntries(Object.entries(med).filter(([k]) => k !== "run" && k !== "report")),
    runs,
  };
});
for (const r of results) console.log(`${r.form} ${r.theme}: median run ${r.median_run} performance ${r.performance} (runs ${r.runs.map((x) => x.performance).join(" ")}), accessibility ${r.accessibility}, best practices ${r.best_practices}, TBT ${r.tbt}`);

const servedAfter = treeArtifact(DIST);
if (servedAfter.manifest_sha256 !== servedBefore.manifest_sha256) throw new Error("web/dist changed during the runs");

// The targets apply to each state's median run.
const ok = results.length === STATES.length && results.every((r) => r.runs.length === RUNS && r.performance >= 0.95 && r.accessibility === 1 && r.best_practices === 1);
const summary = {
  schema: "btree-vs-lsm-lab/lighthouse/v2",
  recorded_at_utc: new Date().toISOString(),
  command: `node tools/lighthouse_4state.mjs ${repoRelative(OUT)}`,
  lighthouse: `lighthouse@${LH_VERSION} --only-categories=performance,accessibility,best-practices --chrome-flags="--headless=new --no-sandbox --disable-gpu --disable-dev-shm-usage" --max-wait-for-load=90000 [--preset=desktop]`,
  runs_per_state: RUNS,
  run_order: "round-robin: run 1 of every state, then run 2, ...",
  median_run: "per state, the run closest to the median first-contentful-paint and the median interactive (time to interactive), ties broken by the lower interactive; the selection of Lighthouse's computeMedianRun (core/lib/median-run.js). The state's scores are that run's.",
  loadavg_at_start: { "1m": loadAtStart[0], "5m": loadAtStart[1], "15m": loadAtStart[2] },
  loadavg_at_end: { "1m": loadAtEnd[0], "5m": loadAtEnd[1], "15m": loadAtEnd[2] },
  served: "web/dist over http://127.0.0.1:<port> with brotli (tools/cdp_helper.mjs startStaticServer)",
  git: gitAtStart,
  build: {
    built_in_this_run: builtInRun,
    wasm_command: WASM_BUILD_COMMAND,
    web_command: WEB_BUILD_COMMAND,
    tools: { ...wasmToolVersions(), ...webToolVersions() },
  },
  wasm: wasmBefore,
  served_files: servedBefore,
  chrome: execFileSync(chrome, ["--version"], { encoding: "utf8" }).trim(),
  node: process.version,
  host: { cpu_model: os.cpus()[0]?.model ?? "unknown", cpu_count: os.cpus().length },
  gpu: "not measured",
  ok,
  targets: { performance: ">= 0.95", accessibility: "1.00", best_practices: "1.00", applies_to: "the median run of each state" },
  results,
};
fs.writeFileSync(path.join(OUT, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
console.log(ok ? "lighthouse_4state: targets met" : "lighthouse_4state: targets NOT met");
if (!ok) process.exit(1);

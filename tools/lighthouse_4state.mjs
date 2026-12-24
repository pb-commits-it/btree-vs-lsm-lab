#!/usr/bin/env node
// Lighthouse (performance, accessibility, best practices) for the built page in 4 states:
// desktop and mobile form factors, light and dark theme. web/dist is served with brotli by the
// same local static server the browser tests use (tools/cdp_helper.mjs, 127.0.0.1, random port).
//
// Usage: node tools/lighthouse_4state.mjs <out-dir>        e.g. node tools/lighthouse_4state.mjs target/lighthouse
//   Runs `npx --yes lighthouse@13.9.1` unless LIGHTHOUSE_CLI points at a lighthouse cli/index.js.
//   Uses the browser tools/cdp_helper.mjs finds (CHROME_BIN or a standard install).
// Writes <out-dir>/lh-<form>-<theme>.json (full reports) and <out-dir>/summary.json (scores,
// LCP/TBT/CLS, load averages, CPU model and thread count, Chrome and Lighthouse versions, and
// the git commit and tree hash measured; no hostname, username or path).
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
fs.mkdirSync(OUT, { recursive: true });
// Output paths are recorded relative to the repository; anything outside it as "<out-dir>".
const repoRelative = (p) => {
  const r = path.relative(ROOT, p).split(path.sep).join("/");
  return r.startsWith("..") || path.isAbsolute(r) ? "<out-dir>" : r;
};

const chrome = findChrome();
const cli = process.env.LIGHTHOUSE_CLI;
const [cmd, pre] = cli ? [process.execPath, [cli]] : ["npx", ["--yes", `lighthouse@${LH_VERSION}`]];

function run(args) {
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
const files = ["/", "/styles.css", "/theme.js", "/app.js", "/lab_worker.js", "/favicon.svg", ...fs.readdirSync(path.join(DIST, "fonts")).filter((f) => f.endsWith(".woff2")).map((f) => `/fonts/${f}`)];
for (const f of files) {
  for (const enc of ["br", "gzip", "identity"]) await fetch(server.baseUrl + f, { headers: { "accept-encoding": enc } }).then((r) => r.arrayBuffer());
}

const results = [];
try {
  for (const s of STATES) {
    const [form, theme] = s.split("-");
    const url = `${server.baseUrl}/?theme=${theme}`;
    const out = path.join(OUT, `lh-${form}-${theme}.json`);
    const args = [url, "--quiet", "--output=json", `--output-path=${out}`, "--only-categories=performance,accessibility,best-practices", "--chrome-flags=--headless=new --no-sandbox --disable-gpu --disable-dev-shm-usage", "--max-wait-for-load=90000"];
    if (form === "desktop") args.push("--preset=desktop");
    const before = os.loadavg()[0];
    await run(args);
    const j = JSON.parse(fs.readFileSync(out, "utf8"));
    const a = j.audits;
    const notPerfect = Object.keys(j.categories).flatMap((cat) =>
      j.categories[cat].auditRefs.filter((r) => r.weight > 0 && a[r.id].score !== null && a[r.id].score < 1).map((r) => `${r.id}=${a[r.id].score}`),
    );
    const r = {
      form,
      theme,
      lighthouse_version: j.lighthouseVersion,
      performance: j.categories.performance.score,
      accessibility: j.categories.accessibility.score,
      best_practices: j.categories["best-practices"].score,
      fcp: a["first-contentful-paint"].displayValue,
      lcp: a["largest-contentful-paint"].displayValue,
      lcp_ms: Math.round(a["largest-contentful-paint"].numericValue),
      speed_index: a["speed-index"].displayValue,
      tbt: a["total-blocking-time"].displayValue,
      tbt_ms: Math.round(a["total-blocking-time"].numericValue),
      cls: Math.round(a["cumulative-layout-shift"].numericValue * 1000) / 1000,
      loadavg_1m_before: Math.round(before * 100) / 100,
      loadavg_1m_after: Math.round(os.loadavg()[0] * 100) / 100,
      not_perfect: notPerfect,
    };
    console.log(JSON.stringify(r));
    results.push(r);
  }
} finally {
  await server.close();
}

const servedAfter = treeArtifact(DIST);
if (servedAfter.manifest_sha256 !== servedBefore.manifest_sha256) throw new Error("web/dist changed during the runs");

const ok = results.length === STATES.length && results.every((r) => r.performance >= 0.95 && r.accessibility === 1 && r.best_practices === 1);
const summary = {
  schema: "btree-vs-lsm-lab/lighthouse/v1",
  recorded_at_utc: new Date().toISOString(),
  command: `node tools/lighthouse_4state.mjs ${repoRelative(OUT)}`,
  lighthouse: `lighthouse@${LH_VERSION} --only-categories=performance,accessibility,best-practices --chrome-flags="--headless=new --no-sandbox --disable-gpu --disable-dev-shm-usage" --max-wait-for-load=90000 [--preset=desktop]`,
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
  targets: { performance: ">= 0.95", accessibility: "1.00", best_practices: "1.00" },
  results,
};
fs.writeFileSync(path.join(OUT, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
console.log(ok ? "lighthouse_4state: targets met" : "lighthouse_4state: targets NOT met");
if (!ok) process.exit(1);

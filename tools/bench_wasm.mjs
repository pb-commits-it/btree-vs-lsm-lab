#!/usr/bin/env node
// CPU microbenchmarks for dist/btree_lsm_lab.wasm (Node >= 22, no npm dependencies).
// Usage: node tools/bench_wasm.mjs <output.json>
// GPU: not measured.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, statSync } from "node:fs";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WASM = join(ROOT, "dist", "btree_lsm_lab.wasm");
const outPath = process.argv[2];
if (!outPath) {
  console.error("usage: node tools/bench_wasm.mjs <output.json>");
  process.exit(2);
}

const N_INSTANTIATE = Number(process.env.BENCH_N_INSTANTIATE || 40);
const N_THREE = Number(process.env.BENCH_N_THREE || 60);
const N_PARETO = Number(process.env.BENCH_N_PARETO || 30);
const WARMUP = 3;

const enc = new TextEncoder();
const dec = new TextDecoder();

function quantile(sorted, q) {
  // Nearest-rank quantile.
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[idx];
}

function summarize(samples) {
  const s = [...samples].sort((a, b) => a - b);
  const r = (v) => Math.round(v * 1000) / 1000;
  return {
    n: s.length,
    p50_ms: r(quantile(s, 0.5)),
    p95_ms: r(quantile(s, 0.95)),
    min_ms: r(s[0]),
    max_ms: r(s[s.length - 1]),
    mean_ms: r(s.reduce((a, b) => a + b, 0) / s.length),
  };
}

function gitInfo() {
  const run = (args) => {
    try {
      return execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();
    } catch {
      return null;
    }
  };
  const status = run(["status", "--porcelain"]);
  return { sha: run(["rev-parse", "HEAD"]), dirty: status === null ? null : status.length > 0 };
}

const bytes = readFileSync(WASM);

function bridge(instance) {
  const x = instance.exports;
  const take = (packed) => {
    const ptr = Number(packed >> 32n);
    const len = Number(packed & 0xffffffffn);
    const text = dec.decode(new Uint8Array(x.memory.buffer, ptr, len));
    x.dealloc(ptr, len);
    return text;
  };
  const call = (fn, str) => {
    const b = enc.encode(str);
    const ptr = x.alloc(b.length);
    new Uint8Array(x.memory.buffer, ptr, b.length).set(b);
    const out = take(fn(ptr, b.length));
    x.dealloc(ptr, b.length);
    return out;
  };
  return { x, take, call };
}

// Wall-clock is the primary metric. Process CPU time (user + system, from process.cpuUsage) is
// recorded alongside it because wall time inflates when the host is oversubscribed.
function timed(fn) {
  const c0 = process.cpuUsage();
  const t0 = performance.now();
  const out = fn();
  const wall = performance.now() - t0;
  const c = process.cpuUsage(c0);
  return { out, wall, cpu: (c.user + c.system) / 1000 };
}

const loadStart = os.loadavg();

// 1. Cold WebAssembly.instantiate from bytes (compile + instantiate each time).
const instSamples = [];
const instCpu = [];
for (let i = 0; i < N_INSTANTIATE + WARMUP; i++) {
  const c0 = process.cpuUsage();
  const t = performance.now();
  await WebAssembly.instantiate(bytes, {});
  const dt = performance.now() - t;
  const c = process.cpuUsage(c0);
  if (i >= WARMUP) {
    instSamples.push(dt);
    instCpu.push((c.user + c.system) / 1000);
  }
}

const { instance } = await WebAssembly.instantiate(bytes, {});
const { x, take, call } = bridge(instance);
const presets = JSON.parse(take(x.lab_list_presets())).data;
const cfgJson = presets.map((p) => JSON.stringify(p.config));

// 2. Three-engine lockstep preset run (oracle + 48-frame recorder on, digest, JSON out),
//    cycling through all 6 presets (4,000 ops each).
const threeSamples = [];
const threeCpu = [];
const threePerPreset = Object.fromEntries(presets.map((p) => [p.slug, []]));
for (let i = 0; i < WARMUP * presets.length; i++) call(x.lab_run_three, cfgJson[i % presets.length]);
for (let i = 0; i < N_THREE; i++) {
  const k = i % presets.length;
  const { out, wall: dt, cpu } = timed(() => call(x.lab_run_three, cfgJson[k]));
  if (!out.startsWith('{"ok":true')) throw new Error(`run_three failed: ${out.slice(0, 200)}`);
  threeSamples.push(dt);
  threeCpu.push(cpu);
  threePerPreset[presets[k].slug].push(dt);
}

// 3. Pinned 13-point Pareto sweep (+3 active points; oracle & recorder off), cycling presets.
const paretoSamples = [];
const paretoCpu = [];
const paretoPerPreset = Object.fromEntries(presets.map((p) => [p.slug, []]));
for (let i = 0; i < WARMUP; i++) call(x.lab_run_pareto, cfgJson[i % presets.length]);
for (let i = 0; i < N_PARETO; i++) {
  const k = i % presets.length;
  const { out, wall: dt, cpu } = timed(() => call(x.lab_run_pareto, cfgJson[k]));
  if (!out.startsWith('{"ok":true')) throw new Error(`pareto failed: ${out.slice(0, 200)}`);
  paretoSamples.push(dt);
  paretoCpu.push(cpu);
  paretoPerPreset[presets[k].slug].push(dt);
}

const loadEnd = os.loadavg();
const cpus = os.cpus();
const perPreset = (m) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, summarize(v)]));

const result = {
  schema: "btree-vs-lsm-lab/bench/v1",
  timestamp_utc: new Date().toISOString(),
  command: `node tools/bench_wasm.mjs ${process.argv[2]}`,
  git: gitInfo(),
  wasm: { path: "dist/btree_lsm_lab.wasm", bytes: statSync(WASM).size },
  host: {
    platform: os.platform(),
    arch: os.arch(),
    release: os.release(),
    cpu_model: cpus[0]?.model ?? "unknown",
    cpu_count: cpus.length,
    total_mem_bytes: os.totalmem(),
    node: process.version,
    v8: process.versions.v8,
    loadavg_start: loadStart,
    loadavg_end: loadEnd,
  },
  gpu: "not measured",
  metrics: {
    cold_instantiate: { ...summarize(instSamples), process_cpu: summarize(instCpu) },
    run_three_preset_4000_ops: {
      ...summarize(threeSamples),
      process_cpu: summarize(threeCpu),
      per_preset: perPreset(threePerPreset),
    },
    pareto_sweep_13_plus_3: {
      ...summarize(paretoSamples),
      process_cpu: summarize(paretoCpu),
      per_preset: perPreset(paretoPerPreset),
    },
  },
  notes: "targets_met is evaluated on wall-clock p50/p95; process_cpu is informational only",
  targets_c5: {
    cold_instantiate_p50_ms: 10,
    run_three_p50_ms: 15,
    run_three_p95_ms: 35,
    pareto_p50_ms: 45,
    pareto_p95_ms: 90,
  },
};
result.targets_met = {
  cold_instantiate_p50: result.metrics.cold_instantiate.p50_ms < 10,
  run_three_p50: result.metrics.run_three_preset_4000_ops.p50_ms < 15,
  run_three_p95: result.metrics.run_three_preset_4000_ops.p95_ms < 35,
  pareto_p50: result.metrics.pareto_sweep_13_plus_3.p50_ms < 45,
  pareto_p95: result.metrics.pareto_sweep_13_plus_3.p95_ms < 90,
};

writeFileSync(resolve(outPath), `${JSON.stringify(result, null, 2)}\n`);
const m = result.metrics;
console.log(`host: ${result.host.cpu_model} x${result.host.cpu_count}; load ${loadStart.map((v) => v.toFixed(2)).join(" ")} -> ${loadEnd.map((v) => v.toFixed(2)).join(" ")}`);
console.log(`git ${result.git.sha}${result.git.dirty ? " (dirty)" : ""}; wasm ${result.wasm.bytes} bytes; GPU: not measured`);
for (const [name, s] of Object.entries(m)) {
  console.log(
    `${name.padEnd(28)} n=${String(s.n).padStart(3)} wall p50=${s.p50_ms.toFixed(2)} ms p95=${s.p95_ms.toFixed(2)} ms | ` +
      `process CPU p50=${s.process_cpu.p50_ms.toFixed(2)} ms p95=${s.process_cpu.p95_ms.toFixed(2)} ms`,
  );
}
console.log(`targets met: ${JSON.stringify(result.targets_met)}`);
console.log(`wrote ${resolve(outPath)}`);

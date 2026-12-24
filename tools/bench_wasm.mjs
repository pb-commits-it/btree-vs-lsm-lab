#!/usr/bin/env node
// CPU microbenchmarks for dist/btree_lsm_lab.wasm (Node >= 22, no npm dependencies).
// Usage: node tools/bench_wasm.mjs <output.json>      e.g. node tools/bench_wasm.mjs bench/bench_wasm.json
//
//   * cold_compile_instantiate: one fresh `node` process per sample, so nothing compiled is
//     reused; times WebAssembly.compile(bytes) + WebAssembly.instantiate(module) (the path the
//     page takes), with the file already read. No warmup samples are discarded.
//   * cold_first_run_three: in the same fresh process, the first three-engine run of the first
//     preset (includes the lazy compilation of the functions it calls).
//   * warm_reinstantiate: WebAssembly.instantiate(bytes) repeated in this process (the engine
//     may reuse compiled code across iterations; 3 warmups discarded).
//   * run_three / pareto: one long-lived instance, 3 warmups discarded.
//
// The module is rebuilt from the working tree first (scripts/build_wasm.sh; BENCH_NO_BUILD=1
// measures the existing file instead, and the report says so). The JSON records the SHA-256 and
// size of the measured module (hashed before and after the run), the build command and tool
// versions, the CPU model, thread count, load averages, Node/V8 versions and the git commit and
// tree hash; no hostname, username or path. GPU: not measured.
// tools/check_artifacts.mjs re-derives the module hash from a fresh build and compares.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WASM_BUILD_COMMAND, buildWasm, gitInfo, wasmArtifact, wasmToolVersions } from "./artifacts.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WASM = join(ROOT, "dist", "btree_lsm_lab.wasm");
const outPath = process.argv[2];
if (!outPath) {
  console.error("usage: node tools/bench_wasm.mjs <output.json>");
  process.exit(2);
}

// Output paths are recorded relative to the repository; anything outside it as "<output.json>".
const repoRelative = (p) => {
  const r = relative(ROOT, p).split("\\").join("/");
  return r.startsWith("..") || isAbsolute(r) ? "<output.json>" : r;
};

const N_COLD = Number(process.env.BENCH_N_COLD || 40);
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

const builtInRun = process.env.BENCH_NO_BUILD !== "1";
if (builtInRun) buildWasm();
const artifactBefore = wasmArtifact(WASM);
const bytes = readFileSync(WASM);
if (wasmArtifact(WASM).sha256 !== artifactBefore.sha256) throw new Error("module changed while reading");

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

// 0. Cold start: a fresh process per sample (no compiled code can be reused).
const COLD_CHILD = `
import { readFileSync } from "node:fs";
const bytes = readFileSync(process.argv[1]);
const t0 = performance.now();
const module = await WebAssembly.compile(bytes);
const t1 = performance.now();
const instance = await WebAssembly.instantiate(module, {});
const t2 = performance.now();
const x = instance.exports;
// First three-engine run in this process (V8 compiles wasm functions lazily, on first call).
const cfg = new TextEncoder().encode(process.argv[2]);
const t3 = performance.now();
const ptr = x.alloc(cfg.length);
new Uint8Array(x.memory.buffer, ptr, cfg.length).set(cfg);
const packed = x.lab_run_three(ptr, cfg.length);
const t4 = performance.now();
const len = Number(packed & 0xffffffffn);
const ok = new TextDecoder().decode(new Uint8Array(x.memory.buffer, Number(packed >> 32n), 11)) === '{"ok":true,';
x.dealloc(Number(packed >> 32n), len);
x.dealloc(ptr, cfg.length);
if (!ok) throw new Error("first run failed");
process.stdout.write(JSON.stringify({ compile: t1 - t0, instantiate: t2 - t1, total: t2 - t0, firstRun: t4 - t3 }));
`;
const coldTotal = [];
const coldCompile = [];
const coldInst = [];
const coldFirstRun = [];
const firstPreset = (() => {
  const { instance } = { instance: new WebAssembly.Instance(new WebAssembly.Module(bytes), {}) };
  return JSON.stringify(JSON.parse(bridge(instance).take(instance.exports.lab_list_presets())).data[0].config);
})();
for (let i = 0; i < N_COLD; i++) {
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", COLD_CHILD, WASM, firstPreset], { encoding: "utf8" });
  const s = JSON.parse(out);
  coldTotal.push(s.total);
  coldCompile.push(s.compile);
  coldInst.push(s.instantiate);
  coldFirstRun.push(s.firstRun);
}

// 1. Warm re-instantiation from bytes in this process (compile + instantiate each time; the
//    engine may reuse compiled code, so this is not a cold start).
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
const artifactAfter = wasmArtifact(WASM);
if (artifactAfter.sha256 !== artifactBefore.sha256) throw new Error("dist/btree_lsm_lab.wasm changed during the run");
const cpus = os.cpus();
const perPreset = (m) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, summarize(v)]));

const result = {
  schema: "btree-vs-lsm-lab/bench/v1",
  timestamp_utc: new Date().toISOString(),
  command: `node tools/bench_wasm.mjs ${repoRelative(resolve(outPath))}`,
  git: gitInfo(),
  wasm: artifactBefore,
  wasm_build: {
    built_in_this_run: builtInRun,
    command: WASM_BUILD_COMMAND,
    tools: wasmToolVersions(),
  },
  host: {
    platform: os.platform(),
    arch: os.arch(),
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
    cold_compile_instantiate: {
      ...summarize(coldTotal),
      fresh_process_per_sample: true,
      compile: summarize(coldCompile),
      instantiate: summarize(coldInst),
    },
    cold_first_run_three: { ...summarize(coldFirstRun), fresh_process_per_sample: true, preset: JSON.parse(firstPreset).preset_slug },
    warm_reinstantiate: { ...summarize(instSamples), process_cpu: summarize(instCpu) },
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
    cold_compile_instantiate_p50_ms: 10,
    run_three_p50_ms: 15,
    run_three_p95_ms: 35,
    pareto_p50_ms: 45,
    pareto_p95_ms: 90,
  },
};
result.targets_met = {
  cold_compile_instantiate_p50: result.metrics.cold_compile_instantiate.p50_ms < 10,
  run_three_p50: result.metrics.run_three_preset_4000_ops.p50_ms < 15,
  run_three_p95: result.metrics.run_three_preset_4000_ops.p95_ms < 35,
  pareto_p50: result.metrics.pareto_sweep_13_plus_3.p50_ms < 45,
  pareto_p95: result.metrics.pareto_sweep_13_plus_3.p95_ms < 90,
};

mkdirSync(dirname(resolve(outPath)), { recursive: true });
writeFileSync(resolve(outPath), `${JSON.stringify(result, null, 2)}\n`);
const m = result.metrics;
console.log(`host: ${result.host.cpu_model} x${result.host.cpu_count}; load ${loadStart.map((v) => v.toFixed(2)).join(" ")} -> ${loadEnd.map((v) => v.toFixed(2)).join(" ")}`);
console.log(`git ${result.git.sha}${result.git.dirty ? " (dirty)" : ""}; wasm ${result.wasm.bytes} bytes sha256 ${result.wasm.sha256}${builtInRun ? " (built in this run)" : ""}; GPU: not measured`);
for (const [name, s] of Object.entries(m)) {
  console.log(
    `${name.padEnd(28)} n=${String(s.n).padStart(3)} wall p50=${s.p50_ms.toFixed(2)} ms p95=${s.p95_ms.toFixed(2)} ms` +
      (s.process_cpu ? ` | process CPU p50=${s.process_cpu.p50_ms.toFixed(2)} ms p95=${s.process_cpu.p95_ms.toFixed(2)} ms` : " | fresh process per sample"),
  );
}
console.log(`targets met: ${JSON.stringify(result.targets_met)}`);
console.log(`wrote ${resolve(outPath)}`);

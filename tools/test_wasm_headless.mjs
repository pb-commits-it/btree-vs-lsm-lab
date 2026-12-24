#!/usr/bin/env node
// Headless wasm32 gate (Node >= 22, no npm dependencies):
//   * 0 host imports
//   * 6/6 preset digests identical to the native x86_64 `lab_hash` oracle
//   * Pareto / Filter Lab / URL decode happy paths
//   * bounds + DoS fuzzing expecting structured errors and no traps
//   * host-input and unfreed-response caps (count and bytes) refuse instead of trapping
//   * 3 full stress passes: linear memory <= 32 MiB and flat after pass 1, 0 live buffers
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WASM = join(ROOT, "dist", "btree_lsm_lab.wasm");
const MAX_MEMORY = 32 * 1024 * 1024;
const ONE_MIB = 1 << 20;

const major = Number(process.versions.node.split(".")[0]);
if (major < 22) {
  console.error(`FAIL: Node >= 22 required (found ${process.versions.node})`);
  process.exit(1);
}

let checks = 0;
const failures = [];
function check(cond, label) {
  checks += 1;
  if (!cond) {
    failures.push(label);
    console.error(`  FAIL: ${label}`);
  }
}

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });

const bytes = readFileSync(WASM);
const module = new WebAssembly.Module(bytes);
const imports = WebAssembly.Module.imports(module);
check(imports.length === 0, `module must have 0 imports (found ${imports.length})`);
const instance = new WebAssembly.Instance(module, {});
const x = instance.exports;
for (const name of [
  "memory",
  "alloc",
  "dealloc",
  "lab_list_presets",
  "lab_run_three",
  "lab_run_pareto",
  "lab_probe_filter",
  "lab_probe_key",
  "lab_decode_url",
  "lab_live_allocations",
]) {
  check(name in x, `export ${name} present`);
}
if (failures.length > 0) {
  console.error(`FAIL: ${failures.length} of ${checks} checks failed (module lacks the lab ABI)`);
  process.exit(1);
}

const memBytes = () => x.memory.buffer.byteLength;

function unpack(packed) {
  if (typeof packed !== "bigint" || packed === 0n) throw new Error("null response");
  return [Number(packed >> 32n), Number(packed & 0xffffffffn)];
}

// Read + free a response buffer and parse its JSON envelope.
function take(packed) {
  const [ptr, len] = unpack(packed);
  const text = dec.decode(new Uint8Array(x.memory.buffer, ptr, len).slice());
  const rc = x.dealloc(ptr, len);
  if (rc !== 0) throw new Error(`dealloc of response failed rc=${rc}`);
  const env = JSON.parse(text);
  if (typeof env.ok !== "boolean") throw new Error("response lacks ok flag");
  return env;
}

// Copy raw bytes into a fresh alloc, call `fn(ptr,len)`, free the input, return the envelope.
function callBytes(fn, data) {
  if (data.length === 0) return take(fn(0, 0));
  const ptr = x.alloc(data.length);
  if (ptr === 0) throw new Error(`alloc(${data.length}) refused`);
  new Uint8Array(x.memory.buffer, ptr, data.length).set(data);
  try {
    return take(fn(ptr, data.length));
  } finally {
    const rc = x.dealloc(ptr, data.length);
    if (rc !== 0) throw new Error(`dealloc of input failed rc=${rc}`);
  }
}
const callJson = (fn, obj) => callBytes(fn, enc.encode(typeof obj === "string" ? obj : JSON.stringify(obj)));

// Run `body`; any trap or thrown error is a failure, never a crash of the harness.
function noTrap(label, body) {
  try {
    return body();
  } catch (e) {
    check(false, `${label}: unexpected trap/exception: ${e && e.message}`);
    return undefined;
  }
}

function expectError(label, env, code) {
  check(env && env.ok === false, `${label}: expected ok=false`);
  if (env && env.ok === false) {
    check(typeof env.error?.code === "string" && typeof env.error?.message === "string",
      `${label}: structured error envelope`);
    if (code) check(env.error.code === code, `${label}: code ${env.error.code} == ${code}`);
  }
}

// ---------------------------------------------------------------- native parity oracle
console.log("==> native oracle: cargo run --release --locked --bin lab_hash");
const native = new Map();
try {
  const out = execFileSync("cargo", ["run", "--quiet", "--release", "--locked", "--bin", "lab_hash"], {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    maxBuffer: 1 << 20,
  });
  for (const line of out.trim().split("\n")) {
    const [slug, digest] = line.trim().split(/\s+/);
    native.set(slug, digest);
  }
} catch (e) {
  check(false, `native lab_hash oracle failed: ${e.message.split("\n")[0]}`);
}
check(native.size === 6, `lab_hash printed 6 presets (got ${native.size})`);

// ---------------------------------------------------------------- presets + parity
const presetsEnv = take(x.lab_list_presets());
check(presetsEnv.ok && presetsEnv.data.length === 6, "lab_list_presets returns 6 presets");
const presets = presetsEnv.data;

console.log("==> parity: wasm32 lab_run_three vs native x86_64 lab_hash");
let parity = 0;
for (const p of presets) {
  const env = noTrap(`run_three ${p.slug}`, () => callJson(x.lab_run_three, p.config));
  if (!env) continue;
  check(env.ok, `run_three ${p.slug} ok`);
  if (!env.ok) continue;
  const r = env.data;
  check(r.oracle_mismatches === 0, `${p.slug}: 0 oracle mismatches`);
  const same = r.digest_sha256 === native.get(p.slug) && /^[0-9a-f]{64}$/.test(r.digest_sha256);
  if (same) parity += 1;
  check(same, `${p.slug}: wasm ${r.digest_sha256} == native ${native.get(p.slug)}`);
  console.log(`  ${same ? "match" : "MISMATCH"} ${p.slug} ${r.digest_sha256}`);
}
console.log(`  parity ${parity}/6`);

// ---------------------------------------------------------------- happy paths
console.log("==> happy paths: pareto, filter probe, URL decode");
{
  const env = noTrap("pareto", () => callJson(x.lab_run_pareto, presets[0].config));
  check(env?.ok, "lab_run_pareto ok");
  if (env?.ok) {
    const d = env.data;
    check(d.points.length === 16, "16 Pareto points (13 sweep + 3 active)");
    check(d.points.filter((p) => p.source === "sweep").length === 13, "13 sweep points");
    check(d.pareto_3d.length >= 1, "non-empty 3D set");
    check(d.frontier_waf_saf.length >= 1, "non-empty WAF x SAF frontier");
    console.log(`  pareto_3d=[${d.pareto_3d}] waf_saf=[${d.frontier_waf_saf}]`);
  }
  const probe = noTrap("probe", () => take(x.lab_probe_filter(1000, 100000, 10, 42)));
  check(probe?.ok, "lab_probe_filter ok");
  if (probe?.ok) {
    const [none, bloom, ribbon] = probe.data.filters;
    check(none.kind === "none" && bloom.kind === "bloom" && ribbon.kind === "ribbon", "filter order");
    check(!ribbon.ribbon_solve_failed && ribbon.ribbon_r_bits > 0, `Ribbon solved (r = ${ribbon.ribbon_r_bits})`);
    check(bloom.false_negatives === 0 && ribbon.false_negatives === 0, "0 false negatives");
    check(probe.data.bloom_over_ribbon >= 2.0, `Ribbon >= 2x lower FPR (${probe.data.bloom_over_ribbon})`);
    console.log(`  bloom fpr=${bloom.empirical_fpr} ribbon fpr=${ribbon.empirical_fpr}`);
  }
  const enc1 = noTrap("encode url", () => callJson(x.lab_encode_url, presets[3].config));
  check(enc1?.ok && enc1.data.length <= 2048, "lab_encode_url ok");
  if (enc1?.ok) {
    const back = noTrap("decode url", () => callBytes(x.lab_decode_url, enc.encode(`?${enc1.data}`)));
    check(back?.ok, "lab_decode_url ok");
    check(back?.ok && JSON.stringify(back.data) === JSON.stringify(presets[3].config), "URL round-trip equals preset");
  }
}

// ---------------------------------------------------------------- fuzz / DoS
function fuzzPass(verbose) {
  const base = presets[0].config;
  const log = (s) => verbose && console.log(`  ${s}`);
  // Allocation bounds.
  check(x.alloc(0) === 0, "alloc(0) refused");
  check(x.alloc(ONE_MIB + 1) === 0, "alloc(1 MiB + 1) refused");
  check(x.alloc(0xffffffff) === 0, "alloc(u32::MAX) refused");
  const big = x.alloc(ONE_MIB);
  check(big !== 0, "alloc(1 MiB) accepted");
  if (big !== 0) {
    check(x.dealloc(big, ONE_MIB - 1) === 2, "dealloc wrong length -> 2");
    check(x.dealloc(big, ONE_MIB) === 0, "dealloc -> 0");
    check(x.dealloc(big, ONE_MIB) === 1, "double dealloc -> 1");
  }
  check(x.dealloc(0, 0) === 1, "dealloc(0,0) -> 1");
  check(x.dealloc(8, 16) === 1, "dealloc arbitrary pointer -> 1");
  check(x.dealloc(0xfffffff0, 16) === 1, "dealloc out-of-range pointer -> 1");
  // Outstanding-allocation cap: hoarding 1 MiB buffers is refused before memory runs out.
  const held = [];
  for (let i = 0; i < 64; i++) {
    const p = x.alloc(ONE_MIB);
    if (p === 0) break;
    held.push(p);
  }
  check(held.length >= 1 && held.length < 32, `outstanding host alloc cap enforced (${held.length} x 1 MiB)`);
  for (const p of held) check(x.dealloc(p, ONE_MIB) === 0, "free hoarded buffer");
  // Host buffer count cap, independent of the byte cap: 64 small buffers, then 0.
  const small = [];
  for (let i = 0; i < 80; i++) {
    const p = x.alloc(16);
    if (p === 0) break;
    small.push(p);
  }
  check(small.length === 64, `outstanding host alloc count capped at 64 (${small.length} x 16 B)`);
  check(x.alloc(1) === 0, "alloc refused at the host count cap");
  for (const p of small) check(x.dealloc(p, 16) === 0, "free small hoarded buffer");
  log(`alloc bounds ok (cap ${held.length} MiB outstanding, ${small.length} buffers)`);

  // Outstanding-response count cap: checked before any work, so at 16 held responses every
  // entry point returns 0 and allocates nothing.
  const live0 = x.lab_live_allocations();
  const responses = [];
  for (let i = 0; i < 64; i++) {
    const r = noTrap("hoard presets response", () => x.lab_list_presets());
    if (r === 0n || r === undefined) break;
    responses.push(unpack(r));
  }
  check(responses.length === 16, `outstanding response count capped at 16 (${responses.length})`);
  check(noTrap("probe at the cap", () => x.lab_probe_filter(10, 10, 10, 1)) === 0n, "lab_probe_filter refused at the response cap");
  const cfgBytes = enc.encode(JSON.stringify({ ops: 100 }));
  const cp = x.alloc(cfgBytes.length);
  new Uint8Array(x.memory.buffer, cp, cfgBytes.length).set(cfgBytes);
  check(noTrap("run at the cap", () => x.lab_run_three(cp, cfgBytes.length)) === 0n, "lab_run_three refused at the response cap");
  check(x.lab_live_allocations() === live0 + 17, `refused calls allocate nothing (${x.lab_live_allocations() - live0} live)`);
  for (const [p, l] of responses) check(x.dealloc(p, l) === 0, "free hoarded response");
  const after = noTrap("call after freeing", () => take(x.lab_list_presets()));
  check(after?.ok === true, "calls succeed again once responses are freed");
  // Byte cap: checked once a response has been built (its size is known only then). A response
  // that would take the held bytes over 4 MiB is dropped (the run did its work) and 0 returned;
  // nothing is retained, and a smaller response still fits. ~0.5 MiB three-engine responses
  // stop at 4 MiB, before the count cap.
  const bigCfg = enc.encode(JSON.stringify({ ops: 3000, key_bytes: 64, value_bytes: 1024, key_space: 65536 }));
  const bp = x.alloc(bigCfg.length);
  new Uint8Array(x.memory.buffer, bp, bigCfg.length).set(bigCfg);
  const bigs = [];
  for (let i = 0; i < 16; i++) {
    const r = noTrap("hoard run response", () => x.lab_run_three(bp, bigCfg.length));
    if (r === 0n || r === undefined) break;
    bigs.push(unpack(r));
  }
  const each = bigs[0]?.[1] ?? 0;
  const total = bigs.reduce((a, [, l]) => a + l, 0);
  check(bigs.length > 1 && bigs.length < 16 && total <= 4 * ONE_MIB && total + each > 4 * ONE_MIB, `outstanding response bytes capped at 4 MiB (${bigs.length} x ${each} B held)`);
  const liveAtByteCap = x.lab_live_allocations();
  const bytesAtByteCap = x.lab_live_bytes();
  check(noTrap("run at the byte cap", () => x.lab_run_three(bp, bigCfg.length)) === 0n, "lab_run_three refused at the response byte cap");
  check(x.lab_live_allocations() === liveAtByteCap && x.lab_live_bytes() === bytesAtByteCap, `a response refused at the byte cap is not retained (${x.lab_live_allocations() - liveAtByteCap} buffers, ${x.lab_live_bytes() - bytesAtByteCap} B)`);
  const smallAtByteCap = noTrap("small response at the byte cap", () => x.lab_list_presets());
  const smallPair = smallAtByteCap ? unpack(smallAtByteCap) : null;
  check(smallPair !== null && smallPair[1] > 0 && total + smallPair[1] <= 4 * ONE_MIB, `a smaller response still fits under the byte cap (${smallPair?.[1]} B)`);
  if (smallPair) check(x.dealloc(smallPair[0], smallPair[1]) === 0, "free small response");
  for (const [p, l] of bigs) check(x.dealloc(p, l) === 0, "free hoarded run response");
  check(x.dealloc(bp, bigCfg.length) === 0 && x.dealloc(cp, cfgBytes.length) === 0, "free run inputs");
  check(x.lab_live_allocations() === live0, `no buffers left after the response-cap test (${x.lab_live_allocations() - live0})`);
  log(`response caps ok (16 responses, ${bigs.length} x ${each} B under 4 MiB)`);

  // Bad pointers into lab_* exports.
  for (const [label, fn] of [["run_three", x.lab_run_three], ["pareto", x.lab_run_pareto], ["decode", x.lab_decode_url]]) {
    expectError(`${label} untracked ptr`, noTrap(label, () => take(fn(16, 32))), "BAD_POINTER");
    expectError(`${label} huge len`, noTrap(label, () => take(fn(16, 0xffffffff))), "INPUT_TOO_LARGE");
    const p = x.alloc(8);
    expectError(`${label} overrun`, noTrap(label, () => take(fn(p, 9))), "BAD_POINTER");
    x.dealloc(p, 8);
    expectError(`${label} freed ptr`, noTrap(label, () => take(fn(p, 8))), "BAD_POINTER");
  }

  // Garbage, invalid UTF-8, wrong shapes, out-of-range fields.
  const cases = [
    ["empty input", new Uint8Array(0), "BAD_JSON"],
    ["garbage JSON", enc.encode("{\"ops\": 4000,,}"), "BAD_JSON"],
    ["truncated JSON", enc.encode(JSON.stringify(base).slice(0, 50)), "BAD_JSON"],
    ["array JSON", enc.encode("[1,2,3]"), "BAD_JSON"],
    ["null JSON", enc.encode("null"), "BAD_JSON"],
    ["invalid UTF-8", new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]), "BAD_UTF8"],
    ["lone surrogate", new Uint8Array([0x7b, 0x22, 0xed, 0xa0, 0x80, 0x22, 0x7d]), "BAD_UTF8"],
    ["unknown field", enc.encode(JSON.stringify({ ...base, opz: 1 })), "BAD_JSON"],
    ["wrong type", enc.encode(JSON.stringify({ ...base, ops: "many" })), "BAD_JSON"],
    ["negative ops", enc.encode(JSON.stringify({ ...base, ops: -1 })), "BAD_JSON"],
    ["u32 overflow", enc.encode(JSON.stringify({ ...base, ops: 2 ** 40 })), "BAD_JSON"],
    ["ops > 12000", enc.encode(JSON.stringify({ ...base, ops: 12001 })), "INVALID_OPS"],
    ["ops < 100", enc.encode(JSON.stringify({ ...base, ops: 99 })), "INVALID_OPS"],
    ["key_space", enc.encode(JSON.stringify({ ...base, key_space: 65537 })), "INVALID_KEY_SPACE"],
    ["value_bytes", enc.encode(JSON.stringify({ ...base, value_bytes: 2048 })), "INVALID_VALUE_BYTES"],
    ["trace budget", enc.encode(JSON.stringify({ ...base, ops: 12000, value_bytes: 1024 })), "INVALID_TRACE_BUDGET"],
    ["fill_factor", enc.encode(JSON.stringify({ ...base, fill_factor: 101 })), "INVALID_FILL_FACTOR"],
    ["buffer pool", enc.encode(JSON.stringify({ ...base, buffer_pool_pages: 513 })), "INVALID_BUFFER_POOL"],
    ["size_ratio", enc.encode(JSON.stringify({ ...base, size_ratio: 13 })), "INVALID_SIZE_RATIO"],
    ["bits_per_key", enc.encode(JSON.stringify({ ...base, bits_per_key: 17 })), "INVALID_BPK"],
    ["zipf NaN-ish", enc.encode(JSON.stringify({ ...base, zipf_theta: 1e309 })), "BAD_JSON"],
    ["zipf range", enc.encode(JSON.stringify({ ...base, zipf_theta: 1.6 })), "INVALID_ZIPF"],
    ["weights zero", enc.encode(JSON.stringify({ ...base, put_weight: 0, get_weight: 0 })), "INVALID_WEIGHT_SUM"],
    ["slug too long", enc.encode(JSON.stringify({ ...base, preset_slug: "x".repeat(65) })), "INVALID_SLUG"],
    ["deep nesting", enc.encode("[".repeat(5000) + "]".repeat(5000)), "BAD_JSON"],
    ["1 MiB junk", new Uint8Array(ONE_MIB).fill(0x20), "BAD_JSON"],
  ];
  for (const [label, data, code] of cases) {
    expectError(`run_three ${label}`, noTrap(label, () => callBytes(x.lab_run_three, data)), code);
    expectError(`pareto ${label}`, noTrap(label, () => callBytes(x.lab_run_pareto, data)), code);
  }
  log(`${cases.length} malformed config cases x 2 exports -> structured errors`);

  // Filter Lab caps.
  for (const [args, code] of [
    [[0, 10, 10, 1], "INVALID_PROBE_KEYS"],
    [[10001, 10, 10, 1], "INVALID_PROBE_KEYS"],
    [[10, 0, 10, 1], "INVALID_PROBE_QUERIES"],
    [[10, 100001, 10, 1], "INVALID_PROBE_QUERIES"],
    [[10, 10, 0, 1], "INVALID_BPK"],
    [[10, 10, 17, 1], "INVALID_BPK"],
    [[0xffffffff, 0xffffffff, 0xffffffff, 0xffffffff], "INVALID_PROBE_KEYS"],
  ]) {
    expectError(`probe ${args}`, noTrap("probe", () => take(x.lab_probe_filter(...args))), code);
  }
  // Single-key probe: bad pointers and caps give structured errors; a present key is "maybe".
  expectError("probe_key untracked ptr", noTrap("probe_key", () => take(x.lab_probe_key(1000, 100, 10, 1, 16, 16))), "BAD_POINTER");
  expectError("probe_key empty key", noTrap("probe_key", () => take(x.lab_probe_key(1000, 100, 10, 1, 0, 0))), "INVALID_PROBE_KEY");
  {
    const kp = x.alloc(16);
    new Uint8Array(x.memory.buffer, kp, 16).set(enc.encode("k000000000000042"));
    expectError("probe_key bpk", noTrap("probe_key", () => take(x.lab_probe_key(1000, 100, 17, 1, kp, 16))), "INVALID_BPK");
    expectError("probe_key overrun", noTrap("probe_key", () => take(x.lab_probe_key(1000, 100, 10, 1, kp, 17))), "BAD_POINTER");
    const pk = noTrap("probe_key", () => take(x.lab_probe_key(1000, 100000, 10, 42, kp, 16)));
    check(pk?.ok && pk.data.in_set && pk.data.verdicts.every((v) => v.maybe && !v.false_positive), "probe_key: inserted key is maybe for every filter");
    check(pk?.ok && pk.data.bloom_fp_examples.length === 3 && pk.data.ribbon_fp_examples.length === 3, "probe_key: 3 example false positives per filter");
    x.dealloc(kp, 16);
  }
  const maxProbe = noTrap("probe max", () => take(x.lab_probe_filter(10000, 100000, 16, 0xffffffff)));
  check(maxProbe?.ok, "probe at caps (10,000 keys / 100,000 probes) ok");

  // URL decode rejections.
  for (const [q, code] of [
    ["v=1&zz=1", "URL_UNKNOWN_KEY"],
    ["v=1&n=1&n=2", "URL_DUPLICATE_KEY"],
    ["v=1&n=12001", "INVALID_OPS"],
    ["v=1&zt=NaN", "URL_BAD_FLOAT"],
    ["v=1&zt=inf", "URL_BAD_FLOAT"],
    ["v=1&p=%ZZ", "URL_BAD_ESCAPE"],
    ["n=4000", "URL_VERSION"],
    [`v=1&p=${"a".repeat(2100)}`, "URL_TOO_LONG"],
  ]) {
    expectError(`decode ${q.slice(0, 24)}`, noTrap("decode", () => callBytes(x.lab_decode_url, enc.encode(q))), code);
  }
  expectError("decode invalid UTF-8", noTrap("decode", () => callBytes(x.lab_decode_url, new Uint8Array([0x76, 0x3d, 0xc3]))), "BAD_UTF8");
}

console.log("==> bounds / DoS fuzzing");
noTrap("fuzz", () => fuzzPass(true));
check(x.lab_live_allocations() === 0, `0 live buffers after fuzzing (found ${x.lab_live_allocations()})`);

// ---------------------------------------------------------------- 3x stress passes
function stressPass() {
  for (const p of presets) {
    const env = callJson(x.lab_run_three, p.config);
    check(env.ok && env.data.digest_sha256 === native.get(p.slug), `stress ${p.slug} digest stable`);
  }
  for (const p of [presets[0], presets[3], presets[4]]) {
    check(callJson(x.lab_run_pareto, p.config).ok, `stress pareto ${p.slug}`);
  }
  // Largest admitted traces (max ops at default sizes; max value size at the payload budget).
  const heavy = [
    { ...presets[5].config, ops: 12000, key_space: 65536, put_weight: 1, get_weight: 0 },
    { ...presets[0].config, ops: 3000, key_space: 65536, key_bytes: 64, value_bytes: 1024 },
  ];
  for (const cfg of heavy) {
    check(callJson(x.lab_run_three, cfg).ok, `stress heavy run_three ops=${cfg.ops}`);
    check(callJson(x.lab_run_pareto, cfg).ok, `stress heavy pareto ops=${cfg.ops}`);
  }
  check(take(x.lab_probe_filter(10000, 100000, 10, 7)).ok, "stress probe at caps");
  fuzzPass(false);
}

console.log("==> 3 consecutive full stress passes");
const memAfter = [];
for (let i = 0; i < 3; i++) {
  const t0 = performance.now();
  noTrap(`stress pass ${i + 1}`, stressPass);
  memAfter.push(memBytes());
  const live = x.lab_live_allocations();
  console.log(`  pass ${i + 1}: memory=${(memBytes() / ONE_MIB).toFixed(2)} MiB live_buffers=${live} (${((performance.now() - t0) / 1000).toFixed(1)} s)`);
  check(live === 0, `pass ${i + 1}: 0 live buffers (leak check)`);
  check(memBytes() <= MAX_MEMORY, `pass ${i + 1}: memory ${memBytes()} <= 32 MiB`);
}
check(memAfter[1] === memAfter[0] && memAfter[2] === memAfter[0],
  `memory flat after pass 1 (${memAfter.map((b) => (b / ONE_MIB).toFixed(2)).join(" / ")} MiB)`);

// ---------------------------------------------------------------- summary
if (failures.length > 0) {
  console.error(`FAIL: ${failures.length} of ${checks} checks failed`);
  process.exit(1);
}
console.log(
  `PASS: ${checks} checks; imports=0; parity ${parity}/6; memory ${memAfter.map((b) => (b / ONE_MIB).toFixed(2)).join(" / ")} MiB (cap 32 MiB, flat); live buffers 0`,
);

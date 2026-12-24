#!/usr/bin/env node
// Check that the committed benchmark and Lighthouse reports describe the bytes a build of the
// recorded source produces.
//
// Usage: node tools/check_artifacts.mjs [--clean-build] [--strict] [--lighthouse-summary <path>]
//
// For bench/bench_wasm.json (the WASM module) and bench/lighthouse-summary.json (every served
// file of web/dist, and its manifest hash):
//   * the report must record artifact hashes and a clean, reachable measured commit;
//   * the Lighthouse report's served-file manifest hash and file count must follow from its
//     individual file entries (checked even when the report is stale);
//   * when the artifact's inputs (tools/artifacts.mjs WASM_INPUTS / WEB_INPUTS) are unchanged
//     between the measured commit and HEAD and the recorded tool versions are the ones
//     installed, the freshly built artifacts must hash to the recorded values, and every
//     recorded served file must exist in the build with the recorded size and hash, with no
//     extra files (FAIL otherwise);
//   * when inputs or tool versions differ the hashes cannot be re-derived here: the report is
//     reported as STALE (a failure only with --strict).
// Default: compares against dist/ and web/dist/ as built in this checkout (verify.sh runs it
// right after building them). --clean-build instead exports the measured commit with
// `git archive` into a temporary directory and builds it there from scratch (fresh cargo target
// directory, `npm ci`), so nothing from this checkout's build can leak in.
// --lighthouse-summary reads that report from another path (tools/test_check_artifacts.mjs
// uses it for altered copies).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ROOT, WASM_INPUTS, WEB_INPUTS, servedFileProblems, treeArtifact, wasmArtifact, wasmToolVersions, webToolVersions } from "./artifacts.mjs";

const args = process.argv.slice(2);
const CLEAN = args.includes("--clean-build");
const STRICT = args.includes("--strict");
const at = args.indexOf("--lighthouse-summary");
const LIGHTHOUSE = at >= 0 ? path.resolve(args[at + 1] ?? "") : path.join(ROOT, "bench", "lighthouse-summary.json");

const git = (a) => execFileSync("git", ["-C", ROOT, ...a], { encoding: "utf8" }).trim();
const gitOk = (a) => {
  try {
    execFileSync("git", ["-C", ROOT, ...a], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};
const read = (rel) => JSON.parse(fs.readFileSync(path.resolve(ROOT, rel), "utf8"));

let failed = false;
const fail = (m) => {
  failed = true;
  console.error(`FAIL: ${m}`);
};

function measuredCommit(rel, rep) {
  const g = rep.git;
  if (!g || !g.sha || !g.tree) return fail(`${rel}: no measured commit/tree recorded`), null;
  if (g.dirty !== false) return fail(`${rel}: measured working tree was not clean`), null;
  if (!gitOk(["cat-file", "-e", `${g.sha}^{commit}`])) return fail(`${rel}: measured commit ${g.sha} is not in this repository`), null;
  if (git(["rev-parse", `${g.sha}^{tree}`]) !== g.tree) return fail(`${rel}: recorded tree does not match commit ${g.sha}`), null;
  return g.sha;
}

const sameTools = (recorded, current) => Object.keys(recorded).every((k) => recorded[k] === current[k]);

function inputsUnchanged(sha, inputs) {
  return gitOk(["diff", "--quiet", sha, "HEAD", "--", ...inputs]);
}

let cleanDir = null;
function cleanBuild(sha) {
  // One export + build per measured commit; both reports usually name the same one.
  if (cleanDir && cleanDir.sha === sha) return cleanDir.dir;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lab-clean-build-"));
  process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
  console.log(`clean build of ${sha} in a temporary directory`);
  execFileSync("sh", ["-c", `git -C "$1" archive "$2" | tar -x -C "$3"`, "sh", ROOT, sha, dir], { stdio: "inherit" });
  // Reuse the hash-pinned tool downloads (install_toolchain.sh re-verifies them).
  if (fs.existsSync(path.join(ROOT, ".toolchain"))) fs.symlinkSync(path.join(ROOT, ".toolchain"), path.join(dir, ".toolchain"));
  const env = { ...process.env, CARGO_TARGET_DIR: path.join(dir, "target") };
  delete env.NODE_ENV;
  const o = { cwd: dir, env, stdio: ["ignore", process.stderr, process.stderr] };
  execFileSync(path.join(dir, "scripts", "build_wasm.sh"), [], o);
  execFileSync("npm", ["--prefix", path.join(dir, "web"), "ci", "--include=dev", "--ignore-scripts", "--no-audit", "--no-fund"], o);
  execFileSync("npm", ["--prefix", path.join(dir, "web"), "run", "build"], o);
  cleanDir = { sha, dir };
  return dir;
}

function report(rel, inputs, recordedTools, currentTools, compare, selfCheck = () => true) {
  const rep = read(rel);
  if (!selfCheck(rep)) return;
  const sha = measuredCommit(rel, rep);
  if (!sha) return;
  const tools = recordedTools(rep);
  if (!tools) return fail(`${rel}: no build tool versions recorded`);
  if (!inputsUnchanged(sha, inputs) || !sameTools(tools, currentTools())) {
    const m = `${rel}: inputs or tool versions differ from measured commit ${sha.slice(0, 12)}; hashes cannot be re-derived here (re-run the measurement)`;
    if (STRICT) fail(m);
    else console.log(`STALE: ${m}`);
    return;
  }
  const base = CLEAN ? cleanBuild(sha) : ROOT;
  compare(rep, base);
}

report(
  "bench/bench_wasm.json",
  WASM_INPUTS,
  (r) => r.wasm_build?.tools,
  wasmToolVersions,
  (r, base) => {
    if (!r.wasm?.sha256) return fail("bench/bench_wasm.json: no wasm.sha256 recorded");
    const got = wasmArtifact(path.join(base, "dist", "btree_lsm_lab.wasm"));
    if (got.sha256 !== r.wasm.sha256 || got.bytes !== r.wasm.bytes) {
      fail(`bench/bench_wasm.json: recorded wasm ${r.wasm.sha256} (${r.wasm.bytes} B), built ${got.sha256} (${got.bytes} B)`);
    } else {
      console.log(`OK: bench/bench_wasm.json wasm sha256 ${got.sha256} re-derived${CLEAN ? " from a clean build" : ""}`);
    }
  },
);

const LH = path.relative(ROOT, LIGHTHOUSE).startsWith("..") ? LIGHTHOUSE : path.relative(ROOT, LIGHTHOUSE).split(path.sep).join("/");
report(
  LH,
  WEB_INPUTS,
  (r) => r.build?.tools,
  () => ({ ...wasmToolVersions(), ...webToolVersions() }),
  (r, base) => {
    const rec = r.served_files;
    const got = treeArtifact(path.join(base, "web", "dist"));
    const wasm = wasmArtifact(path.join(base, "dist", "btree_lsm_lab.wasm"));
    if (wasm.sha256 !== r.wasm.sha256) fail(`${LH}: recorded wasm ${r.wasm.sha256}, built ${wasm.sha256}`);
    const problems = servedFileProblems(rec, got);
    for (const p of problems) fail(`${LH}: served files: ${p}`);
    if (problems.length === 0 && wasm.sha256 === r.wasm.sha256) {
      console.log(`OK: ${LH} ${got.file_count} served files (sizes, hashes, manifest ${got.manifest_sha256}) re-derived${CLEAN ? " from a clean build" : ""}`);
    }
  },
  // The recorded entries must agree with the recorded count and manifest, stale or not.
  (r) => {
    if (!r.served_files?.manifest_sha256 || !r.wasm?.sha256) return fail(`${LH}: no served-file hashes recorded`), false;
    const problems = servedFileProblems(r.served_files);
    for (const p of problems) fail(`${LH}: served files: ${p}`);
    return problems.length === 0;
  },
);

if (failed) process.exit(1);
console.log("check_artifacts: OK");

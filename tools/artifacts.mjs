// Identify built artifacts by content hash, and record how they were built.
//
// Both build outputs (dist/btree_lsm_lab.wasm and web/dist/) are ignored by git, so a commit
// and tree hash alone do not say which bytes were measured. The benchmark and Lighthouse
// reports therefore record the SHA-256 of each measured file, the build commands and the tool
// versions; tools/check_artifacts.mjs re-derives the hashes from a fresh build and compares.
//
// No dependencies (Node >= 22). Paths are recorded relative to the repository.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
export const WASM_PATH = path.join(ROOT, "dist", "btree_lsm_lab.wasm");
export const WEB_DIST = path.join(ROOT, "web", "dist");

/** Commands that produce the artifacts (run from the repository root). */
export const WASM_BUILD_COMMAND = "scripts/build_wasm.sh";
export const WEB_BUILD_COMMAND = "npm --prefix web ci --include=dev --ignore-scripts && npm --prefix web run build";

/** Tracked paths whose content determines each artifact (besides the tool versions). */
export const WASM_INPUTS = ["Cargo.toml", "Cargo.lock", ".cargo", "crates", "scripts/build_wasm.sh", "scripts/install_toolchain.sh"];
export const WEB_INPUTS = [
  ...WASM_INPUTS,
  "web/build.mjs",
  "web/package.json",
  "web/package-lock.json",
  "web/tsconfig.json",
  "web/index.html",
  "web/styles.css",
  "web/theme.js",
  "web/favicon.svg",
  "web/fonts",
  "web/src",
];

export function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

export function sha256File(p) {
  return sha256(fs.readFileSync(p));
}

/** The measured WASM module: repository-relative path, size and SHA-256. */
export function wasmArtifact(p = WASM_PATH) {
  const b = fs.readFileSync(p);
  return { path: path.relative(ROOT, p).split(path.sep).join("/"), bytes: b.length, sha256: sha256(b) };
}

/**
 * Every file under `dir` (sorted by relative path) with size and SHA-256, plus a manifest hash:
 * the SHA-256 of the lines `<sha256>  <relative path>\n` in that order (`sha256sum` format).
 */
export function treeArtifact(dir = WEB_DIST) {
  const rels = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) rels.push(path.relative(dir, full).split(path.sep).join("/"));
    }
  };
  walk(dir);
  rels.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const files = {};
  let manifest = "";
  for (const r of rels) {
    const b = fs.readFileSync(path.join(dir, r));
    const h = sha256(b);
    files[r] = { bytes: b.length, sha256: h };
    manifest += `${h}  ${r}\n`;
  }
  return { path: path.relative(ROOT, dir).split(path.sep).join("/"), file_count: rels.length, manifest_sha256: sha256(manifest), files };
}

const tryRun = (cmd, args) => {
  try {
    return execFileSync(cmd, args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
};

/** Toolchain versions that, with the input files, determine the WASM bytes. */
export function wasmToolVersions() {
  const toolchain = process.env.WASM_TOOLCHAIN || "+stable";
  return {
    rustc: tryRun("rustc", [toolchain, "-V"]),
    wasm_opt: tryRun(path.join(ROOT, ".toolchain", "binaryen", "bin", "wasm-opt"), ["--version"]),
  };
}

/** Versions of the pinned web build tools actually installed under web/node_modules. */
export function webToolVersions() {
  const v = (pkg) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(ROOT, "web", "node_modules", pkg, "package.json"), "utf8")).version;
    } catch {
      return null;
    }
  };
  return { node: process.version, esbuild: v("esbuild"), typescript: v("typescript") };
}

/** Git commit and tree of the repository, and whether tracked or untracked files differ. */
export function gitInfo() {
  const status = tryRun("git", ["status", "--porcelain"]);
  return { sha: tryRun("git", ["rev-parse", "HEAD"]), tree: tryRun("git", ["rev-parse", "HEAD^{tree}"]), dirty: status === null ? null : status.length > 0 };
}

/** Run a build step from the repository root, streaming its output to stderr. */
export function runBuild(cmd, args) {
  const env = { ...process.env };
  delete env.NODE_ENV;
  execFileSync(cmd, args, { cwd: ROOT, stdio: ["ignore", process.stderr, process.stderr], env });
}

/** Rebuild dist/btree_lsm_lab.wasm from the working tree. */
export function buildWasm() {
  runBuild(path.join(ROOT, "scripts", "build_wasm.sh"), []);
}

/** Rebuild web/dist from the working tree (after buildWasm). */
export function buildWeb() {
  runBuild("npm", ["--prefix", path.join(ROOT, "web"), "ci", "--include=dev", "--ignore-scripts", "--no-audit", "--no-fund"]);
  runBuild("npm", ["--prefix", path.join(ROOT, "web"), "run", "build"]);
}

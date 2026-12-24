#!/usr/bin/env node
// The artifact checker validates each recorded served file, not only the manifest hash.
//
// 1. servedFileProblems (tools/artifacts.mjs) on a small built tree: an exact record passes;
//    a record with one entry's hash, size or presence changed, or a wrong file count, fails,
//    both with the recorded manifest kept (it no longer follows from the entries) and with a
//    manifest recomputed to match the altered entries (it no longer matches the build); an
//    extra built file fails too.
// 2. tools/check_artifacts.mjs on a copy of bench/lighthouse-summary.json with one entry's
//    hash changed and the manifest kept, or with a wrong file count, must exit non-zero, stale
//    or not; the unchanged copy must give the same result as the committed report.
//
// Usage: node tools/test_check_artifacts.mjs
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ROOT, manifestOf, servedFileProblems, treeArtifact } from "./artifacts.mjs";

let failures = 0;
let checks = 0;
function check(cond, label) {
  checks += 1;
  if (!cond) {
    failures += 1;
    console.error(`  FAIL: ${label}`);
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lab-check-artifacts-"));
process.on("exit", () => fs.rmSync(tmp, { recursive: true, force: true }));

// ------------------------------------------------------------- 1. servedFileProblems
const tree = path.join(tmp, "dist");
fs.mkdirSync(path.join(tree, "fonts"), { recursive: true });
fs.writeFileSync(path.join(tree, "app.js"), "console.log(1);\n");
fs.writeFileSync(path.join(tree, "index.html"), "<!doctype html>\n");
fs.writeFileSync(path.join(tree, "fonts", "a.woff2"), Buffer.from([1, 2, 3, 4]));
const built = treeArtifact(tree);
const copy = () => JSON.parse(JSON.stringify(built));
const zero = "0".repeat(64);

check(built.file_count === 3 && manifestOf(built.files) === built.manifest_sha256, "manifestOf agrees with treeArtifact");
check(servedFileProblems(copy()).length === 0, "exact record is consistent");
check(servedFileProblems(copy(), built).length === 0, "exact record matches the build");

const alter = {
  "one hash": (r) => (r.files["app.js"].sha256 = zero),
  "one size": (r) => (r.files["app.js"].bytes += 1),
  "one entry removed": (r) => delete r.files["index.html"],
  "one entry added": (r) => (r.files["extra.js"] = { bytes: 1, sha256: zero }),
};
for (const [what, f] of Object.entries(alter)) {
  const kept = copy();
  f(kept);
  const keptProblems = [...servedFileProblems(kept), ...servedFileProblems(kept, built)];
  // A size is not part of the manifest, so only the build comparison can catch a changed size.
  if (what !== "one size") check(servedFileProblems(kept).length > 0, `${what}, manifest kept: record is inconsistent`);
  check(keptProblems.length > 0, `${what}, manifest kept: fails (${keptProblems.length} problems)`);
  const rehashed = copy();
  f(rehashed);
  rehashed.file_count = Object.keys(rehashed.files).length;
  rehashed.manifest_sha256 = manifestOf(rehashed.files);
  check(servedFileProblems(rehashed).length === 0, `${what}, manifest recomputed: record is consistent`);
  const p = servedFileProblems(rehashed, built);
  check(p.length > 0, `${what}, manifest recomputed: differs from the build (${p.join("; ")})`);
}
const count = copy();
count.file_count = 4;
check(servedFileProblems(count).some((p) => /file_count/.test(p)), "wrong file count fails");
const badEntry = copy();
badEntry.files["app.js"] = { sha256: built.files["app.js"].sha256 };
check(servedFileProblems(badEntry).length > 0, "entry without a size fails");
fs.writeFileSync(path.join(tree, "late.js"), "1");
check(servedFileProblems(copy(), treeArtifact(tree)).some((p) => /built but not recorded/.test(p)), "extra built file fails");

// ------------------------------------------------------------- 2. check_artifacts.mjs
const summary = JSON.parse(fs.readFileSync(path.join(ROOT, "bench", "lighthouse-summary.json"), "utf8"));
const runCheck = (rep) => {
  const p = path.join(tmp, "summary.json");
  fs.writeFileSync(p, JSON.stringify(rep));
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, "tools", "check_artifacts.mjs"), "--lighthouse-summary", p], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
  }
};
const lhFailures = (out) => out.split("\n").filter((l) => /^FAIL: .*summary\.json/.test(l));
const strip = (out) => lhFailures(out).map((l) => l.replace(/^FAIL: \S+summary\.json/, ""));
const base = runCheck(summary);
let committed;
try {
  committed = { code: 0, out: execFileSync(process.execPath, [path.join(ROOT, "tools", "check_artifacts.mjs")], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
} catch (e) {
  committed = { code: e.status, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
}
check(base.code === committed.code && JSON.stringify(strip(base.out)) === JSON.stringify(strip(committed.out)), `unchanged report copy checks like the committed report (exit ${base.code} vs ${committed.code})`);
const name = Object.keys(summary.served_files.files).sort()[0];
const tampered = JSON.parse(JSON.stringify(summary));
tampered.served_files.files[name].sha256 = zero;
const t = runCheck(tampered);
check(t.code !== 0 && lhFailures(t.out).some((l) => /served files: recorded manifest \S+ does not follow from the recorded entries/.test(l)), `report with ${name} hash changed and manifest kept fails (exit ${t.code}: ${t.out.trim().split("\n").slice(-2).join(" | ")})`);
const fewer = JSON.parse(JSON.stringify(summary));
fewer.served_files.file_count += 1;
const c = runCheck(fewer);
check(c.code !== 0 && lhFailures(c.out).some((l) => /file_count/.test(l)), `report with a wrong file count fails (exit ${c.code})`);

if (failures > 0) {
  console.error(`test_check_artifacts: FAIL (${failures} of ${checks} checks failed)`);
  process.exit(1);
}
console.log(`test_check_artifacts: PASS (${checks} checks)`);

// Build the static page into web/dist/:
//   1. type-check with tsc (strict, no emit)
//   2. bundle src/app.ts with esbuild; the optimized ../dist/btree_lsm_lab.wasm is inlined as a
//      base64 string so the page makes no fetch (CSP connect-src 'none')
//   3. bundle src/lab_worker.ts (background runs; receives the compiled module from the page)
//   4. copy index.html, styles.css, theme.js, favicon.svg and fonts/
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const WEB = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(WEB, "..");
const OUT = path.join(WEB, "dist");
const WASM = path.join(ROOT, "dist", "btree_lsm_lab.wasm");

if (!fs.existsSync(WASM)) {
  console.error(`build: missing ${path.relative(ROOT, WASM)}; run scripts/build_wasm.sh first`);
  process.exit(1);
}

console.log("build: tsc --noEmit");
execFileSync(process.execPath, [path.join(WEB, "node_modules", "typescript", "bin", "tsc"), "--noEmit", "-p", path.join(WEB, "tsconfig.json")], {
  cwd: WEB,
  stdio: "inherit",
});

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(path.join(OUT, "fonts"), { recursive: true });

const wasmBytes = fs.readFileSync(WASM);
const wasmModulePlugin = {
  name: "wasm-base64",
  setup(build) {
    build.onResolve({ filter: /^virtual:wasm-base64$/ }, (args) => ({ path: args.path, namespace: "wasm-base64" }));
    build.onLoad({ filter: /.*/, namespace: "wasm-base64" }, () => ({
      contents: `export default ${JSON.stringify(wasmBytes.toString("base64"))};`,
      loader: "js",
    }));
  },
};

await esbuild.build({
  entryPoints: [path.join(WEB, "src", "app.ts")],
  outfile: path.join(OUT, "app.js"),
  bundle: true,
  minify: true,
  format: "iife",
  target: ["es2022"],
  legalComments: "none",
  charset: "utf8",
  plugins: [wasmModulePlugin],
  logLevel: "warning",
});

// The worker gets the compiled module from the page, so its bundle carries no WASM bytes.
await esbuild.build({
  entryPoints: [path.join(WEB, "src", "lab_worker.ts")],
  outfile: path.join(OUT, "lab_worker.js"),
  bundle: true,
  minify: true,
  format: "iife",
  target: ["es2022"],
  legalComments: "none",
  charset: "utf8",
  logLevel: "warning",
});

for (const f of ["index.html", "styles.css", "theme.js", "favicon.svg"]) {
  fs.copyFileSync(path.join(WEB, f), path.join(OUT, f));
}
for (const f of fs.readdirSync(path.join(WEB, "fonts"))) {
  if (f.endsWith(".woff2") || f.endsWith(".txt")) fs.copyFileSync(path.join(WEB, "fonts", f), path.join(OUT, "fonts", f));
}

const sizes = {};
for (const f of ["app.js", "lab_worker.js", "styles.css", "index.html", "theme.js"]) {
  const b = fs.readFileSync(path.join(OUT, f));
  sizes[f] = { raw: b.length, gzip: zlib.gzipSync(b, { level: 9 }).length };
}
sizes.wasm = { raw: wasmBytes.length, gzip: zlib.gzipSync(wasmBytes, { level: 9 }).length };
fs.writeFileSync(path.join(OUT, "bundle-sizes.json"), JSON.stringify(sizes, null, 2) + "\n");
console.log(`build: web/dist ready (app.js ${sizes["app.js"].raw} B, gzip ${sizes["app.js"].gzip} B)`);

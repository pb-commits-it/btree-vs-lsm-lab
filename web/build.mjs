// Build the static page into web/dist/:
//   1. type-check with tsc (strict, no emit)
//   2. bundle src/app.ts with esbuild: the page code, without the module
//   3. bundle src/lab_worker.ts, the background worker that decodes, compiles and runs the
//      module; the optimized ../dist/btree_lsm_lab.wasm is inlined in it as a base64 string so
//      nothing is fetched (CSP connect-src 'none')
//   4. bundle src/lab_page.ts, the same module for the page thread, which the page loads only
//      when it cannot start a worker (for example on a file:// page)
//   5. copy index.html, styles.css, theme.js, favicon.svg and fonts/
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

const bundle = (entry, out, plugins) =>
  esbuild.build({
    entryPoints: [path.join(WEB, "src", entry)],
    outfile: path.join(OUT, out),
    bundle: true,
    minify: true,
    format: "iife",
    target: ["es2022"],
    legalComments: "none",
    charset: "utf8",
    plugins,
    logLevel: "warning",
  });

// The page bundle has no WASM plugin, so an import of the module bytes there fails the build.
await bundle("app.ts", "app.js", []);
await bundle("lab_worker.ts", "lab_worker.js", [wasmModulePlugin]);
await bundle("lab_page.ts", "lab_page.js", [wasmModulePlugin]);
const appJs = fs.readFileSync(path.join(OUT, "app.js"), "utf8");
if (appJs.includes(wasmBytes.subarray(0, 48).toString("base64"))) {
  console.error("build: app.js contains the module bytes; they belong in lab_worker.js and lab_page.js only");
  process.exit(1);
}

for (const f of ["index.html", "styles.css", "theme.js", "favicon.svg"]) {
  fs.copyFileSync(path.join(WEB, f), path.join(OUT, f));
}
for (const f of fs.readdirSync(path.join(WEB, "fonts"))) {
  if (f.endsWith(".woff2") || f.endsWith(".txt")) fs.copyFileSync(path.join(WEB, "fonts", f), path.join(OUT, "fonts", f));
}

const sizes = {};
for (const f of ["app.js", "lab_worker.js", "lab_page.js", "styles.css", "index.html", "theme.js"]) {
  const b = fs.readFileSync(path.join(OUT, f));
  sizes[f] = { raw: b.length, gzip: zlib.gzipSync(b, { level: 9 }).length };
}
sizes.wasm = { raw: wasmBytes.length, gzip: zlib.gzipSync(wasmBytes, { level: 9 }).length };
fs.writeFileSync(path.join(OUT, "bundle-sizes.json"), JSON.stringify(sizes, null, 2) + "\n");
console.log(`build: web/dist ready (app.js ${sizes["app.js"].raw} B, gzip ${sizes["app.js"].gzip} B)`);

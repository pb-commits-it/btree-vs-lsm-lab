# btree-vs-lsm-lab

Runs one deterministic workload through a slotted-page B+Tree, a Leveled LSM and a Size-Tiered LSM in your browser and counts every 4 KiB page each engine reads and writes.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/architecture-dark.svg">
  <img alt="One workload trace feeds three engine lanes (B+Tree, Leveled LSM, Size-Tiered LSM) and an ordered reference map; below, the measured WAF, RAF and SAF for six presets and the WAF by scan RAF frontier of 16 configurations." src="assets/architecture-light.svg">
</picture>

The engines are written in Rust and compiled to a WebAssembly module with no imports. The page puts the three engines and 13 alternative configurations on one write × read × space amplification (RUM) chart, marks the Pareto frontier, and lets you scrub the 48-frame trace, inspect pages and SSTables, measure Bloom and Ribbon filters, mix your own workload and share it as a URL. The plate above is drawn by `tools/generate_plates.mjs` from a run of the same module.

## Run it

You need Rust (rustup), Node 22 or newer, and Chrome or Chromium for the browser checks. The browser tools and `scripts/verify.sh` use `CHROME_BIN` if it is set, otherwise the first of `/usr/bin/google-chrome`, `/usr/bin/google-chrome-stable`, `/usr/bin/chromium` and `/usr/bin/chromium-browser` that exists (`node tools/cdp_helper.mjs --chrome-path` prints the one it picks).

```sh
scripts/build_wasm.sh                          # dist/btree_lsm_lab.wasm: wasm-opt -Oz, <= 320 KiB, 0 imports
npm --prefix web ci --include=dev --ignore-scripts
npm --prefix web run build                     # web/dist/ (the module is embedded in lab_worker.js)
```

Then open `web/dist/index.html` straight from disk. The page makes no network requests: the fonts, the module and the code are all in `web/dist/`. When the page is served over http(s) by any static file server, the module lives in a worker: `lab_worker.js` carries it, decodes and compiles it and runs every engine call, so the page thread (`app.js`, which holds no module bytes) only draws. A `file://` page cannot start a worker, so there the page loads `lab_page.js`, a second bundle with the same module, and runs it on the page thread. The page does the same over http(s) if the worker does not report that its module is ready within 10 s, or if it fails later (an `error` or `messageerror` event, or no reply to a request within 30 s): it terminates the worker, never posts to it again, repeats on the page thread every request the worker had not answered, and says so in a notice under the chart.

URL options: `?preset=<slug>`, `?theme=light|dark` (otherwise the system setting, then your last choice), `?still=1` (no motion), `?y=<px>` (scroll position). The **Copy seed URL** button in the mixer encodes a full configuration.

## Measured results

All numbers below come from runs on one machine: AMD Ryzen 7 9700X, 16 threads, Node v24.8.0, Chrome 159. The machine was shared with other work, so the 1-minute load average is given with each timing. GPU: not measured.

The timing numbers were measured on commit `d4c1b0c781c42ae8a8a413a272398d1d26cb6af0` (git tree `b1409207acb371691b0e263d2acebf046dfb61df`); the Lighthouse numbers were measured on commit `186d4af3a390ffdf746c203e8178c1a9e268dd14` (git tree `a48d19739939044481b292268a47e2f9526778d9`), whose build inputs and tools produce the same WebAssembly module; the other numbers come from `scripts/verify.sh` and the tests on those commits. The timing and Lighthouse results are committed as JSON in [`bench/`](bench/): `bench/bench_wasm.json` and `bench/lighthouse-summary.json` record the command, the git commit and tree hash, the CPU model, the thread count and the load averages.

The build outputs are not in git, so the reports also name the bytes measured. Both tools rebuild from the working tree before measuring. `bench_wasm.json` records the SHA-256 of `dist/btree_lsm_lab.wasm` (`530e5933d3c9032344d69497767d986ea4ef0e7999de522664209b1c8bc4e490`, 296,075 B); `lighthouse-summary.json` records the SHA-256 of each of the 17 files served from `web/dist` and a manifest hash over them (`560488f9b8fa6ca800d2ae801585f934be64357c561203cbe441f1fc0147ebd9`, the SHA-256 of `sha256sum`-style lines sorted bytewise by path). Both record the build commands and the versions of rustc (1.100.1), wasm-opt (123), Node, esbuild and TypeScript, and hash the files again after the run. With the recorded tool versions the build is reproducible on this machine: `node tools/check_artifacts.mjs --clean-build` exports the measured commit with `git archive` into an empty directory, builds it there with a fresh cargo target directory and `npm ci`, and gets the recorded module hash and all 17 served-file hashes. `scripts/verify.sh` runs the same comparison against its own build; when the build inputs or tool versions differ from the measured commit's, it reports the results as stale instead of comparing. Either way the checker first recomputes the manifest hash and the file count from the recorded entries and fails if they disagree with the recorded ones; when it compares, every recorded file must exist in the build with the recorded size and hash, and the build must have no other files (`tools/test_check_artifacts.mjs`, run by `scripts/verify.sh`, alters single entries to check this).

### C1: every read checked against a reference map

An ordered map (`BTreeMap`) runs the same trace next to the engines. Every GET and SCAN result of every engine is compared with it, and the whole key space is compared once more at the end.

| Run | Ops | Oracle checks | Mismatches |
|---|---:|---:|---:|
| 6 presets, 3 engines, in the wasm module | 24,000 | 6,358 | 0 |
| 100 random workloads (`oracle_fuzz_tests`), 3 engines | 205,000 | 69,293 | 0 |

Per preset: Random Write Storm 724, Zipfian Skewed Mixed 1,959, Negative-Lookup Filter Stress 1,666, Range-Scan Analytics 1,167, Tombstone Queue & Delete Churn 413, Sequential Monotonic Ingest 429 checks.

### C2: amplification per preset (4,000 ops each)

WAF is bytes written to 4 KiB pages divided by the logical bytes the workload wrote (key plus value bytes of each PUT, key bytes of each DELETE). RAF is pages read per GET (point) or per SCAN (scan), whichever the preset issues. SAF is bytes on disk at the end (data, index and filter pages; not the write-ahead log) divided by the live logical bytes; when no live data remains it is undefined, reported as `null` and shown as —. The lowest WAF, RAF and SAF in each row are in **bold**.

| Preset (seed) | RAF | B+Tree WAF / RAF / SAF | Leveled WAF / RAF / SAF | Tiered WAF / RAF / SAF |
|---|---|---|---|---|
| Random Write Storm (42) | point | 11.82 / 0.76 / 1.66 | 6.01 / 0.55 / **1.40** | **3.02** / **0.40** / 1.42 |
| Zipfian Skewed Mixed, YCSB-B (107) | point | 9.45 / 0.62 / 1.72 | 4.20 / 0.17 / 1.32 | **2.88** / **0.13** / **1.10** |
| Negative-Lookup Filter Stress (313) | point | 11.27 / 0.80 / 1.70 | 5.48 / 0.03 / 1.32 | **3.21** / **0.02** / **1.21** |
| Range-Scan Analytics (519) | scan | 11.76 / **3.64** / 1.64 | 5.52 / 4.54 / 1.44 | **3.03** / 4.55 / **1.42** |
| Tombstone Queue & Delete Churn (709) | scan | **1.99** / **0.22** / 2.26 | 4.65 / 0.28 / **1.60** | 3.10 / 0.26 / 1.79 |
| Sequential Monotonic Ingest (907) | point | **1.39** / **0.69** / 1.27 | 4.68 / 1.18 / 1.34 | 3.70 / 0.86 / **1.10** |

The orderings the presets are built to show:

- Random Write Storm: WAF Tiered 3.02 < Leveled 6.01 < B+Tree 11.82; the B+Tree writes 3.9× as much as Tiered.
- Range-Scan Analytics: scan RAF B+Tree 3.64 < Leveled 4.54 < Tiered 4.55. Leveled and Tiered differ by only 0.01 pages per scan on this trace.
- Tombstone Queue & Delete Churn: scans step over tombstones (Leveled 57,785, Tiered 64,256) and compactions drop them (Leveled 833, Tiered 393).
- Sequential Monotonic Ingest: with the 90/10 right-edge split, B+Tree WAF 1.39 is below Leveled 4.68.

On Range-Scan Analytics, 8 of the 16 configurations are on the WAF × scan RAF frontier and 8 are non-dominated in all three measures.

### C3: Ribbon and Bloom filters at 10 bits per key

1,000 keys inserted, 100,000 keys probed that are not in the set.

| Filter | Size | False positives | Rate | False negatives |
|---|---:|---:|---:|---:|
| Bloom (`filter_tests`) | 1,266 B | 738 | 0.738% | 0 |
| Ribbon, w = 64, r = 9 (`filter_tests`) | 1,266 B | 183 | 0.183% | 0 |
| Bloom (Filter lab, seed 1) | 1,266 B | 821 | 0.821% | 0 |
| Ribbon (Filter lab, seed 1) | 1,266 B | 202 | 0.202% | 0 |

Ribbon's rate is 4.0× lower than Bloom's at the same size in both runs. The textbook Bloom rate for these parameters is 0.819%.

### C4: same results in native code and in WebAssembly

The SHA-256 of each preset's full result is the same from the native x86_64 build (`lab_hash`) and from the wasm32 module in Node: 6 of 6.

| Preset | Digest (first 16 hex) |
|---|---|
| random-write-heavy | f4d32c9cedbb73a5 |
| zipfian-point-reads | 278865d82166fc2d |
| negative-lookup-storm | c043ca88f8c2d3e0 |
| range-scan-analytics | a91bd033135d0d3d |
| tombstone-delete-churn | f7a3864b5914b78c |
| sequential-bulk-ingest | 886ef731c17d55ae |

Over three back-to-back stress passes the module's memory stayed at 18.38 MiB (cap 32 MiB) with 0 live buffers after each pass. The headless harness ran 1,574 checks, including 26 malformed-config cases on two entry points and the limits on unfreed buffers, which are separate. Host input buffers: `alloc` returns 0 for a request over 1 MiB, or once 64 buffers or 2 MiB of them are outstanding. Responses: while 16 responses are held, every entry point returns 0 before doing any work. The 4 MiB limit on held response bytes can only be checked once a response has been built, so a call that would go over it does its work, drops the response and returns 0, retaining nothing; a smaller response still fits.

### C5: size and CPU time

`node tools/bench_wasm.mjs <output.json>` (written outside the repository and copied to `bench/bench_wasm.json`), 1-minute load average 7.19 at the start and 6.93 at the end. Timings are nearest-rank wall-clock milliseconds (`n` samples per row). The two cold rows start a fresh `node` process for every sample (`n` = 40, `random-write-heavy` for the first run), so no compiled code is reused, and discard no samples; warm re-instantiation calls `WebAssembly.instantiate` in one process (`n` = 40, after 3 warmup runs); the preset (`n` = 60, 10 per preset across the 6 presets, after 3 warmup passes per preset) and sweep (`n` = 30, 5 per preset across the 6 presets, after 3 warmup runs) rows reuse one instance.

| Measure | n | p50 | p95 | Target | Met |
|---|---:|---:|---:|---|---|
| `dist/btree_lsm_lab.wasm` | – | 296,075 B (132,315 B gzip) | – | ≤ 320 KiB, 0 imports | yes |
| Cold start: compile + instantiate, fresh process | 40 | 0.94 ms | 4.38 ms | p50 < 10 ms | yes |
| First three-engine run in that fresh process | 40 | 28.85 ms | 40.38 ms | – | – |
| Warm re-instantiation, same process | 40 | 0.42 ms | 0.47 ms | – | – |
| Three engines, 4,000-op preset | 60 | 12.39 ms | 23.32 ms | p50 < 15 ms, p95 < 35 ms | yes |
| 13-config sweep plus 3 active | 30 | 18.62 ms | 49.50 ms | p50 < 45 ms, p95 < 90 ms | yes |

V8 compiles WebAssembly functions lazily, so the compile + instantiate row is small and the first run in a fresh process pays for compiling the functions it calls; that first run and warm re-instantiation are reported without a target. At a 1-minute load of 7.19 to 6.93 on 16 threads, the module size and import gate and all five timing targets in `bench/bench_wasm.json` are met, with sweep wall p95 49.497 ms across 30 samples (49.50 ms rounded, max 50.08 ms); process CPU time, recorded alongside, was 1.38 ms p50 / 1.50 ms p95 for warm re-instantiation, 12.47 ms p50 / 25.08 ms p95 for three engines (12.385 ms wall p50 in `bench_wasm.json`) and 19.23 ms p50 / 49.83 ms p95 for the sweep. On an earlier run of the byte-identical module (same 296,075 B and SHA-256, commit `186d4af3a390ffdf746c203e8178c1a9e268dd14`, with no code or build changes between the runs) at a 1-minute load of 18.5 to 18.8, four of the five timing targets were met and the sweep's p95 missed at 101.51 ms (101.506 ms) against the 90 ms target. GPU: not measured.

Page bundle: `app.js` 68,819 B (24,540 B gzip; no module bytes), `lab_worker.js` 398,072 B (174,159 B gzip; the module as base64 plus the worker code), `lab_page.js` 397,680 B (loaded only when no worker is available: a `file://` page, or after the worker fails), `theme.js` 3,093 B, `styles.css` 37,587 B, `index.html` 25,904 B, eight WOFF2 files 155,592 B.

### Browser checks

`tools/verify_ui_cdp.mjs` loads the built page in headless Chrome at 1024×768, 1170×800, 1280×720, 1440×900, 1920×1080 and 390×844, in both themes. In each of the 12 states it checks the page as loaded, then opens each of the four inspector tabs, the Method dialog and, at 390×844 where its button is shown, the Controls dialog. It found:

- 0 axe-core violations and 0 px horizontal overflow in every one of those views.
- Every visible control at least 44 × 44 px in every one of those views.
- Every chart marker has an invisible hit circle at least 44 px across (11 markers per state). Where hit circles overlap (6 of the 11 markers in every state), a click goes to the nearest marker centre, so the area a marker can be selected from alone is at least 390 px² (25.6% of its hit circle), and the largest circle centred on a marker that it owns alone is 2.6 px across for the closest pair (centres 2.6 px apart at 390×844). Clicks at each marker's centre and at the farthest pixel it owns in each of 8 directions, 1,188 clicks in all, each selected that marker. The arrow keys also step focus from marker to marker.
- 0 console errors and 0 requests other than the page's own files.
- At most 836 DOM elements as loaded and at most 1,011 with a tab or dialog open.
- All 3 font families loaded.

The hero chart is inside the first viewport at every size: at 1440×900 it ends at y = 771 and at 390×844 at y = 700.

The same tool opens both plates. All three embedded font families load, and the tightest of the 169 text elements still has 8.5% spare width and 9.7% spare height inside its box. The same tool, with all of the checks above, passed inside a clean `ubuntu:24.04` container whose only system fonts were DejaVu, on commit `d25010c2f7266691aa6c3130bc9ea119689c1abd` (exported with `git archive` and built there), with the same results for the chart markers and the plates; the later commits change only the worker failover code and the measurement records, not the layout, styles or plates.

`node tools/lighthouse_4state.mjs target/lh-r5` (Lighthouse 13.9.1 with its default throttling, `--only-categories=performance,accessibility,best-practices`, `--preset=desktop` for the desktop rows; served with brotli from the local static server in `tools/cdp_helper.mjs`), on commit `186d4af3a390ffdf746c203e8178c1a9e268dd14`. Each state ran 5 times, round-robin over the four states, and each row is that state's median run, picked as Lighthouse's own `computeMedianRun` does: the run closest to the median first contentful paint and the median time to interactive. The last column gives the performance score of all five runs. 1-minute load average 20.3 at the start and 22.6 at the end; the summary records it before and after every run.

| Form | Theme | Median run | Performance | Accessibility | Best practices | LCP | TBT | CLS | Performance, runs 1–5 |
|---|---|---:|---:|---:|---:|---:|---:|---:|---|
| desktop | light | 1 | 1.00 | 1.00 | 1.00 | 0.5 s | 0 ms | 0.000 | 1.00, 1.00, 1.00, 1.00, 1.00 |
| desktop | dark | 5 | 1.00 | 1.00 | 1.00 | 0.5 s | 0 ms | 0.000 | 1.00, 1.00, 1.00, 1.00, 1.00 |
| mobile | light | 2 | 1.00 | 1.00 | 1.00 | 0.9 s | 0 ms | 0.001 | 1.00, 1.00, 1.00, 1.00, 1.00 |
| mobile | dark | 1 | 1.00 | 1.00 | 1.00 | 0.9 s | 0 ms | 0.001 | 1.00, 0.99, 1.00, 1.00, 1.00 |

All four median runs meet the targets (performance at least 0.95, accessibility and best practices 1.00; the summary records `"ok": true`). Accessibility and best practices were 1.00 in all 20 runs, and the highest total blocking time of any run was 102 ms (mobile dark, run 2, CLS 0.001). An earlier measurement, one run per state on commit `4dec37c`, scored 0.69 (desktop dark, 2,100 ms TBT) and 0.86 (mobile light, 490 ms TBT) at a similar 1-minute load of 26.5 to 21.3.

## Reproduce

```sh
cargo test --workspace --locked                                         # C1, C2, C3 claims as tests
cargo test --release --locked -p storage-core --test oracle_fuzz_tests --test filter_tests -- --nocapture
                                                                        # prints the C1 fuzz totals and C3 rates
scripts/build_wasm.sh && node tools/test_wasm_headless.mjs              # C4 parity, bounds and memory
node tools/bench_wasm.mjs bench/bench_wasm.json                         # C5 (records commit, tree, CPU and load)
npm --prefix web run build && node tools/verify_ui_cdp.mjs target/ui-verify   # 12 states, their tabs and dialogs, the plates
node tools/lighthouse_4state.mjs target/lighthouse                      # Lighthouse, 4 states x 5 runs, median run (npx lighthouse@13.9.1)
node tools/check_artifacts.mjs --clean-build                            # rebuild the measured commit; compare hashes
node tools/generate_plates.mjs                                          # redraw assets/*.svg from the module
```

`tools/generate_plates.mjs --check` fails if the committed plates differ from what the module produces now. The six-preset table above is the same data the plate shows.

## Method and caveats

- This is a simulation of storage engines, not a database. Nothing is written to a disk. Each engine keeps its pages in memory and counts a page read when the page is not in its own LRU buffer (32 pages by default). It counts a page write when a dirty page is written back (on eviction, every checkpoint interval and at the end), when a MemTable is flushed and when a compaction writes a new SSTable. A B+Tree split only dirties its two pages; the ledger lists those as pages dirtied and its pages written column holds only the writes issued while an event ran. Real systems add a filesystem, a device and its own write amplification, caches and concurrency, none of which are modelled.
- An SSTable's fence index is split into 4 KiB index pages, with the first key of each index page kept in the table handle (a partitioned index), so a point lookup reads the one index page holding the fence pointer it lands on. A scan starts on the index page that resident first key points to; if its start key falls after that page's last block and before the next page's first block, it reads the next index page as well, and it reads each further index page as it crosses into it. A filter probe reads the filter pages holding the bits it inspects: a Bloom probe stops at its first zero bit, and a Ribbon query reads one page, or two when its band straddles a page boundary. In the six presets every index and filter fits in one page.
- SAF is undefined when no live data remains at the end (an empty or deleted-to-empty trace). Such configurations are left out of the 3D non-dominated set and the WAF × SAF and RAF × SAF frontiers and stay in WAF × RAF; configurations without GETs or SCANs have no RAF and rank last on RAF in 3D.
- The workload generator issues exactly the configured warmup PUTs and then draws each operation type with its weight; a type with weight 0 never appears. Missing GETs read keys that are never inserted. A DELETE drawn when there is nothing to delete is a blind DELETE of an absent key.
- Seeds are limited to 0 … 2^53 − 1, the integers a JSON number holds exactly in a browser; larger seeds are rejected, not rounded.
- The counts are in whole 4 KiB pages. A partly filled page costs the same as a full one.
- The scale is small: 4,000 operations over a key space of at most 4,096 keys, so trees are 3 or 4 levels and LSMs have a few levels or tiers. Orderings can change at other sizes and with other parameters. The sweep shows how much they move within the 13 configurations it covers.
- WAF excludes the write-ahead log by default. The method drawer can include it, and the chart footnote says which is on.
- RAF counts foreground reads only. Reads done by compactions and by the write path are counted separately.
- The trace comes from a seeded SplitMix64 generator. The engines use no clock and no hash-map iteration order, so one configuration always gives the same digest.

## Local CI

There is no hosted CI. Run the checks locally:

- `scripts/verify.sh`: hygiene checks (no `unsafe` in `storage-core`, no forbidden DOM sinks), then on Rust 1.85.0 and stable: fmt, clippy `-D warnings`, the workspace tests and a wasm32 build. It then runs the wasm size and import gates, the plate freshness check, the headless parity harness, the engine-client lifecycle test (`test_lab_client`), the artifact checks (`check_artifacts`, `test_check_artifacts`) and the browser tests (`test_wasm_dom`, `test_ui_scenarios`, `verify_ui_cdp`), with the browser found as described under [Run it](#run-it).
- `scripts/security.sh`: gitleaks over the tree and the history, `cargo audit --deny warnings`, and `npm audit` for the web build tools. The web page has no runtime dependencies.

The page runs under a strict Content Security Policy: no inline scripts or styles, `connect-src 'none'`, and only `'wasm-unsafe-eval'` added for the module.

## License

MIT, see [LICENSE](LICENSE). The bundled fonts (Instrument Serif, Inter Tight, IBM Plex Mono) are under the SIL Open Font License 1.1, see `web/fonts/OFL-LICENSE.txt`.

# btree-vs-lsm-lab

Runs one deterministic workload through a slotted-page B+Tree, a Leveled LSM and a Size-Tiered LSM in your browser and counts every 4 KiB page each engine reads and writes.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/architecture-dark.svg">
  <img alt="One workload trace feeds three engine lanes (B+Tree, Leveled LSM, Size-Tiered LSM) and an ordered reference map; below, the measured WAF, RAF and SAF for six presets and the WAF by scan RAF frontier of 16 configurations." src="assets/architecture-light.svg">
</picture>

The engines are written in Rust and compiled to a WebAssembly module with no imports. The page puts the three engines and 13 alternative configurations on one write × read × space amplification (RUM) chart, marks the Pareto frontier, and lets you scrub the 48-frame trace, inspect pages and SSTables, measure Bloom and Ribbon filters, mix your own workload and share it as a URL. The plate above is drawn by `tools/generate_plates.mjs` from a run of the same module.

## Run it

You need Rust (rustup), Node 22 or newer, and Chrome or Chromium for the browser checks.

```sh
scripts/build_wasm.sh                          # dist/btree_lsm_lab.wasm: wasm-opt -Oz, <= 320 KiB, 0 imports
npm --prefix web ci --include=dev --ignore-scripts
npm --prefix web run build                     # web/dist/ (the module is embedded in app.js)
```

Then open `web/dist/index.html` straight from disk. The page makes no network requests: the fonts, the module and the code are all in `web/dist/`. When the page is served over http(s) by any static file server, the two long calls (three-engine run and sweep) run in a worker. When it is opened as a `file://` page they run on the page thread.

URL options: `?preset=<slug>`, `?theme=light|dark` (otherwise the system setting, then your last choice), `?still=1` (no motion), `?y=<px>` (scroll position). The **Copy seed URL** button in the mixer encodes a full configuration.

## Measured results

All numbers below come from runs on one machine: AMD Ryzen 7 9700X, 16 threads, Node v24.8.0, Chrome 159. The machine was shared with other work, so the 1-minute load average is given with each timing. GPU: not measured.

### C1: every read checked against a reference map

An ordered map (`BTreeMap`) runs the same trace next to the engines. Every GET and SCAN result of every engine is compared with it, and the whole key space is compared once more at the end.

| Run | Ops | Oracle checks | Mismatches |
|---|---:|---:|---:|
| 6 presets, 3 engines, in the wasm module | 24,000 | 6,358 | 0 |
| 100 random workloads (`oracle_fuzz_tests`), 3 engines | 205,000 | 69,293 | 0 |

Per preset: Random Write Storm 724, Zipfian Skewed Mixed 1,959, Negative-Lookup Filter Stress 1,666, Range-Scan Analytics 1,167, Tombstone Queue & Delete Churn 413, Sequential Monotonic Ingest 429 checks.

### C2: amplification per preset (4,000 ops each)

WAF is bytes written to 4 KiB pages divided by the logical bytes the workload wrote. RAF is pages read per GET (point) or per SCAN (scan), whichever the preset issues. SAF is bytes on disk at the end divided by the live logical bytes. The lowest WAF, RAF and SAF in each row are in **bold**.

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
| random-write-heavy | c3e904c1c29e3bb0 |
| zipfian-point-reads | 821bff4c842a0f0c |
| negative-lookup-storm | d33dfe5ecaaff7cd |
| range-scan-analytics | fdbf6e8313e1170b |
| tombstone-delete-churn | 4051e807253ef0f2 |
| sequential-bulk-ingest | 31a507a9a53278e1 |

Over three back-to-back stress passes the module's memory stayed at 18.44 MiB (cap 32 MiB) with 0 live buffers after each pass. The headless harness ran 1,165 checks, including 26 malformed-config cases on two entry points.

### C5: size and CPU time

Commit ad645c9, `node tools/bench_wasm.mjs`, load average 16.4 at the start and 16.0 at the end.

| Measure | n | p50 | p95 | Target | Met |
|---|---:|---:|---:|---|---|
| `dist/btree_lsm_lab.wasm` | – | 292,586 B (130,712 B gzip) | – | ≤ 320 KiB, 0 imports | yes |
| Cold instantiate | 40 | 0.53 ms | 0.58 ms | p50 < 10 ms | yes |
| Three engines, 4,000-op preset | 60 | 10.74 ms | 22.70 ms | p50 < 15 ms, p95 < 35 ms | yes |
| 13-config sweep plus 3 active | 30 | 35.27 ms | 119.54 ms | p50 < 45 ms, p95 < 90 ms | p50 yes, p95 no |

The sweep's p95 misses its target at this load. An earlier run at commit aabd4f8 and load 18 measured the sweep at 20.95 ms p50 and 58.60 ms p95; since then the sweep has also reported scan RAF for every point. A run at commit 0b1f0a5 and load 35 to 38 was slower on every timed row: three engines 43.3 ms p50, sweep 144.2 ms p50. Wall time on a shared machine tracks the load. GPU: not measured.

Page bundle: `app.js` 456,344 B (195,762 B gzip, module included), `lab_worker.js` 2,631 B, `styles.css` 36,507 B, `index.html` 25,431 B, eight WOFF2 files 155,592 B.

### Browser checks

`tools/verify_ui_cdp.mjs` loads the built page in headless Chrome at 1024×768, 1170×800, 1280×720, 1440×900, 1920×1080 and 390×844, in both themes. In all 12 states it found:

- 0 axe-core violations.
- 0 px horizontal overflow.
- 0 console errors.
- 0 requests other than the page's own files.
- Every control at least 44 × 44 px.
- At most 834 DOM elements.
- All 3 font families loaded.

The hero chart is inside the first viewport at every size: at 1440×900 it ends at y = 771 and at 390×844 at y = 700.

The same tool opens both plates. All three embedded font families load, and the tightest of the 169 text elements still has 8.5% spare width and 9.7% spare height inside its box. It passed again inside a clean `ubuntu:24.04` container whose only system fonts were DejaVu.

Lighthouse 13.9.1 (commit ad645c9, served with brotli from a local static server, load average about 15):

| Form | Theme | Performance | Accessibility | Best practices | LCP | TBT | CLS |
|---|---|---:|---:|---:|---:|---:|---:|
| desktop | light | 1.00 | 1.00 | 1.00 | 0.7 s | 0 ms | 0.000 |
| desktop | dark | 1.00 | 1.00 | 1.00 | 0.7 s | 0 ms | 0.000 |
| mobile | light | 1.00 | 1.00 | 1.00 | 0.9 s | 10 ms | 0.001 |
| mobile | dark | 1.00 | 1.00 | 1.00 | 0.9 s | 0 ms | 0.001 |

## Reproduce

```sh
cargo test --workspace --locked                                         # C1, C2, C3 claims as tests
cargo test --release --locked -p storage-core --test oracle_fuzz_tests --test filter_tests -- --nocapture
                                                                        # prints the C1 fuzz totals and C3 rates
scripts/build_wasm.sh && node tools/test_wasm_headless.mjs              # C4 parity, bounds and memory
node tools/bench_wasm.mjs bench.json                                    # C5 (records commit, host and load)
npm --prefix web run build && node tools/verify_ui_cdp.mjs target/ui-verify   # 12 states and the plates
node tools/generate_plates.mjs                                          # redraw assets/*.svg from the module
```

`tools/generate_plates.mjs --check` fails if the committed plates differ from what the module produces now. The six-preset table above is the same data the plate shows.

## Method and caveats

- This is a simulation of storage engines, not a database. Nothing is written to a disk. Each engine keeps its pages in memory and counts a page read when the page is not in its own LRU buffer (32 pages by default). It counts a page write when a dirty page is written back, a page splits, a MemTable is flushed or a compaction writes a new SSTable. Real systems add a filesystem, a device and its own write amplification, caches and concurrency, none of which are modelled.
- The counts are in whole 4 KiB pages. A partly filled page costs the same as a full one.
- The scale is small: 4,000 operations over a key space of at most 4,096 keys, so trees are 3 or 4 levels and LSMs have a few levels or tiers. Orderings can change at other sizes and with other parameters. The sweep shows how much they move within the 13 configurations it covers.
- WAF excludes the write-ahead log by default. The method drawer can include it, and the chart footnote says which is on.
- RAF counts foreground reads only. Reads done by compactions and by the write path are counted separately.
- The trace comes from a seeded SplitMix64 generator. The engines use no clock and no hash-map iteration order, so one configuration always gives the same digest.

## Local CI

There is no hosted CI. Run the checks locally:

- `scripts/verify.sh`: hygiene checks (no `unsafe` in `storage-core`, no forbidden DOM sinks), then on Rust 1.85.0 and stable: fmt, clippy `-D warnings`, the workspace tests and a wasm32 build. It then runs the wasm size and import gates, the plate freshness check, the headless parity harness and the browser tests (`test_wasm_dom`, `test_ui_scenarios`, `verify_ui_cdp`).
- `scripts/security.sh`: gitleaks over the tree and the history, `cargo audit --deny warnings`, and `npm audit` for the web build tools. The web page has no runtime dependencies.

The page runs under a strict Content Security Policy: no inline scripts or styles, `connect-src 'none'`, and only `'wasm-unsafe-eval'` added for the module.

## License

MIT, see [LICENSE](LICENSE). The bundled fonts (Instrument Serif, Inter Tight, IBM Plex Mono) are under the SIL Open Font License 1.1, see `web/fonts/OFL-LICENSE.txt`.

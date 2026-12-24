#!/usr/bin/env node
// Draw the README plates assets/architecture-{light,dark}.svg from a live run of the built
// module (dist/btree_lsm_lab.wasm): the six presets through all three engines, plus the
// 13-config sweep of Range-Scan Analytics. Every number on a plate comes from that run.
//
// The bundled WOFF2 fonts are embedded as base64 @font-face rules, so a plate renders the
// same with or without those fonts installed. Every <text> carries data-box="x y w h": the
// space it may use. tools/verify_ui_cdp.mjs measures each text in Chrome and requires >= 8%
// spare width and height inside that box (and the box inside its data-in rectangle).
//
// Output is deterministic: no clock, no randomness, fixed number formatting.
//
// Usage: node tools/generate_plates.mjs           write both plates
//        node tools/generate_plates.mjs --check   exit 1 if the committed plates are stale
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const WASM = path.join(ROOT, "dist", "btree_lsm_lab.wasm");
const FONTS = path.join(ROOT, "web", "fonts");
const ASSETS = path.join(ROOT, "assets");
const CHECK = process.argv.includes("--check");

// Drawing-sheet fields. Fixed so the output does not depend on the day it was generated.
const DWG = "BL-02";
const REV = "A";
const DATE = "2026-12-24";

if (!fs.existsSync(WASM)) {
  console.error("generate_plates: missing dist/btree_lsm_lab.wasm; run scripts/build_wasm.sh first");
  process.exit(1);
}

// ------------------------------------------------------------------ live data from the module

function lab() {
  const x = new WebAssembly.Instance(new WebAssembly.Module(fs.readFileSync(WASM)), {}).exports;
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const take = (p) => {
    const ptr = Number(p >> 32n);
    const len = Number(p & 0xffffffffn);
    const t = dec.decode(new Uint8Array(x.memory.buffer, ptr, len).slice());
    x.dealloc(ptr, len);
    const env = JSON.parse(t);
    if (!env.ok) throw new Error(`${env.error.code}: ${env.error.message}`);
    return env.data;
  };
  const call = (fn, s) => {
    const d = enc.encode(s);
    const ptr = x.alloc(d.length);
    new Uint8Array(x.memory.buffer, ptr, d.length).set(d);
    try {
      return take(fn(ptr, d.length));
    } finally {
      x.dealloc(ptr, d.length);
    }
  };
  return {
    presets: () => take(x.lab_list_presets()),
    runThree: (cfg) => call(x.lab_run_three, JSON.stringify(cfg)),
    pareto: (cfg) => call(x.lab_run_pareto, JSON.stringify(cfg)),
  };
}

const L = lab();
const presets = L.presets();
const ENG = ["btree", "leveled", "tiered"];
const rows = presets.map((p) => {
  const r = L.runThree(p.config);
  const scan = r.btree.point_raf === null;
  return {
    slug: p.slug,
    name: p.name,
    ops: r.ops_executed,
    checks: r.oracle_checks,
    mismatches: r.oracle_mismatches,
    digest: r.digest_sha256,
    rafKind: scan ? "scan" : "point",
    e: ENG.map((k) => ({ waf: r[k].waf, raf: scan ? r[k].scan_raf : r[k].point_raf, saf: r[k].saf })),
  };
});
const HERO = presets.find((p) => p.slug === "range-scan-analytics");
const heroRun = L.runThree(HERO.config);
const heroPareto = L.pareto(HERO.config);
const totalChecks = rows.reduce((a, r) => a + r.checks, 0);
const totalMismatch = rows.reduce((a, r) => a + r.mismatches, 0);
const totalOps = rows.reduce((a, r) => a + r.ops, 0);
const C = HERO.config;

// ------------------------------------------------------------------ inks and fonts

const INK = {
  light: {
    paper: "#EDEBE6", paperHi: "#F4F2EE", paperLo: "#E3E1DB",
    ink: "#1B1B22", ink2: "#3D3D47", ink3: "#52525C",
    cy: "#1F3FA8", cyInk: "#1F3FA8", cySoft: "rgba(31, 63, 168, 0.10)", cyMid: "rgba(31, 63, 168, 0.55)",
    verm: "#D8432A", vermInk: "#A82B16", vermSoft: "rgba(216, 67, 42, 0.11)",
    rule: "rgba(27, 27, 34, 0.26)", ruleSoft: "rgba(27, 27, 34, 0.13)", dot: "rgba(27, 27, 34, 0.08)",
  },
  dark: {
    paper: "#0A1834", paperHi: "#10224A", paperLo: "#07122A",
    ink: "#E9E6DD", ink2: "#C4C7D1", ink3: "#9FA8BC",
    cy: "#88AEFF", cyInk: "#88AEFF", cySoft: "rgba(136, 174, 255, 0.16)", cyMid: "rgba(136, 174, 255, 0.6)",
    verm: "#EE5C40", vermInk: "#FF9680", vermSoft: "rgba(238, 92, 64, 0.17)",
    rule: "rgba(233, 230, 221, 0.28)", ruleSoft: "rgba(233, 230, 221, 0.15)", dot: "rgba(233, 230, 221, 0.07)",
  },
};

const FACES = [
  ["Instrument Serif", 400, "instrument-serif-latin-400-normal.woff2"],
  ["Inter Tight", 400, "inter-tight-latin-400-normal.woff2"],
  ["Inter Tight", 600, "inter-tight-latin-600-normal.woff2"],
  ["IBM Plex Mono", 400, "ibm-plex-mono-latin-400-normal.woff2"],
  ["IBM Plex Mono", 600, "ibm-plex-mono-latin-600-normal.woff2"],
];
const FONT_CSS = FACES.map(([fam, w, file]) => {
  const b64 = fs.readFileSync(path.join(FONTS, file)).toString("base64");
  return `@font-face{font-family:"${fam}";font-style:normal;font-weight:${w};font-display:block;src:url(data:font/woff2;base64,${b64}) format("woff2")}`;
}).join("\n");

// ------------------------------------------------------------------ drawing helpers

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const f2 = (v) => (v === null || v === undefined ? "—" : v.toFixed(2));
const int = (n) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const r1 = (n) => Math.round(n * 10) / 10;

const FAM = { serif: "serif", sans: "sans", mono: "mono" };

/**
 * One text element with its allotted box. `w` is the width it may use; the box is placed by
 * the anchor (start: [x, x+w], middle: centred, end: [x-w, x]). Vertically the box runs from
 * 1.1 em above the baseline to 0.42 em below it.
 */
function T(x, y, str, { f = "sans", s = 12, wt = 400, fill, anchor = "start", w, inRect = null, ls = 0 }) {
  const bx = anchor === "start" ? x : anchor === "middle" ? x - w / 2 : x - w;
  const by = y - 1.1 * s;
  const bh = 1.52 * s;
  const attrs = [
    `x="${r1(x)}"`,
    `y="${r1(y)}"`,
    `class="${FAM[f]}"`,
    `font-size="${s}"`,
    wt !== 400 ? `font-weight="${wt}"` : "",
    ls ? `letter-spacing="${ls}"` : "",
    anchor !== "start" ? `text-anchor="${anchor}"` : "",
    `fill="${fill}"`,
    `data-box="${r1(bx)} ${r1(by)} ${r1(w)} ${r1(bh)}"`,
    inRect ? `data-in="${inRect}"` : "",
  ].filter(Boolean);
  return `<text ${attrs.join(" ")}>${esc(str)}</text>`;
}

function rect(x, y, w, h, { fill = "none", stroke = "none", sw = 1, id = null, dash = null } = {}) {
  return `<rect${id ? ` id="${id}"` : ""} x="${r1(x)}" y="${r1(y)}" width="${r1(w)}" height="${r1(h)}" fill="${fill}" stroke="${stroke}" stroke-width="${sw}"${dash ? ` stroke-dasharray="${dash}"` : ""}/>`;
}
const line = (x1, y1, x2, y2, stroke, sw = 1, extra = "") => `<line x1="${r1(x1)}" y1="${r1(y1)}" x2="${r1(x2)}" y2="${r1(y2)}" stroke="${stroke}" stroke-width="${sw}"${extra}/>`;

// ------------------------------------------------------------------ the plate

const W = 1280;
const H = 866;

function plate(mode) {
  const c = INK[mode];
  const out = [];
  const add = (s) => out.push(s);
  const arrow = `url(#arr-${mode})`;

  add(rect(0, 0, W, H, { fill: c.paper }));
  add(`<rect width="${W}" height="${H}" fill="url(#dots-${mode})"/>`);
  add(rect(20, 20, W - 40, H - 40, { stroke: c.ink, sw: 1.5, id: `frame-${mode}` }));
  const FR = `frame-${mode}`;

  // Header and title block
  add(T(40, 66, "btree-vs-lsm-lab", { f: "serif", s: 36, fill: c.ink, w: 330, inRect: FR }));
  add(T(380, 54, "One deterministic trace through a slotted-page B+Tree, a Leveled LSM and a Size-Tiered LSM.", { s: 12.5, fill: c.ink2, w: 552, inRect: FR }));
  add(T(380, 74, "Every 4 KiB page each engine reads and writes is counted; an ordered map checks every read.", { s: 12.5, fill: c.ink2, w: 552, inRect: FR }));
  add(rect(940, 34, 300, 52, { fill: c.paperHi, stroke: c.rule, id: `tb-${mode}` }));
  add(line(1040, 34, 1040, 86, c.rule));
  add(line(1110, 34, 1110, 86, c.rule));
  const TB = `tb-${mode}`;
  for (const [x, k, v, w] of [[952, "DWG", DWG, 80], [1052, "REV", REV, 50], [1122, "DATE", DATE, 108]]) {
    add(T(x, 52, k, { f: "mono", s: 9, fill: c.ink3, w, ls: 0.6, inRect: TB }));
    add(T(x, 74, v, { f: "mono", s: 12, wt: 600, fill: c.ink, w, inRect: TB }));
  }
  add(line(20, 100, W - 20, 100, c.ink, 1.2));

  // ---------------------------------------------------------------- 01 system
  add(T(40, 128, "01 · ONE TRACE, THREE ENGINES, ONE REFERENCE MAP", { f: "mono", s: 11, wt: 600, fill: c.cyInk, w: 520, ls: 0.4, inRect: FR }));
  add(T(1240, 128, `lane figures: Range-Scan Analytics, seed ${C.seed}, ${int(C.ops)} ops`, { f: "mono", s: 10.5, fill: c.ink3, anchor: "end", w: 460, inRect: FR }));

  // Trace generator
  const gx = 40, gy = 146, gw = 214, gh = 312;
  add(rect(gx, gy, gw, gh, { fill: c.paperHi, stroke: c.ink, sw: 1.2, id: `gen-${mode}` }));
  add(rect(gx, gy, gw, 30, { fill: c.cySoft, stroke: c.cy }));
  const GEN = `gen-${mode}`;
  add(T(gx + 12, gy + 20, "WORKLOAD TRACE", { f: "mono", s: 11, wt: 600, fill: c.cyInk, w: 190, inRect: GEN }));
  const genLines = [
    ["sans", 13, 600, c.ink, "Seeded generator"],
    ["mono", 10.5, 400, c.ink2, "6 presets + custom mix"],
    ["mono", 10.5, 400, c.ink2, `${int(C.ops)} ops per run`],
    ["mono", 10.5, 400, c.ink2, "PUT · GET · SCAN · DELETE"],
    ["mono", 10.5, 400, c.ink2, `key ${C.key_bytes} B · value ${C.value_bytes} B`],
    ["mono", 10.5, 400, c.ink2, "uniform · zipf · sequential"],
    ["mono", 10.5, 400, c.ink2, "rolling-queue deletes"],
    ["mono", 10, 400, c.ink3, "SplitMix64, no clock,"],
    ["mono", 10, 400, c.ink3, "no hash-map order"],
  ];
  genLines.forEach(([f, s, wt, fill, str], i) => add(T(gx + 12, gy + 60 + i * 26 + (i > 0 ? 6 : 0), str, { f, s, wt, fill, w: 190, inRect: GEN })));

  // Engine lanes
  const lx = 290, lw = 700, lh = 96, lgap = 12;
  const lanes = [
    {
      key: "btree",
      name: "Slotted-page B+Tree",
      cfg: `fill ${C.fill_factor}% · ${C.buffer_pool_pages}-page LRU`,
      write: ["PUT", `${C.buffer_pool_pages}-page LRU`, "4 KiB leaf", "split", `write back /${C.checkpoint_interval}`],
      read: "GET: root → inner → leaf · SCAN: leaf sibling chain · 90/10 edge split",
    },
    {
      key: "leveled",
      name: "Leveled LSM",
      cfg: `T = ${C.size_ratio} · ${C.filter_kind} ${C.bits_per_key} bits/key`,
      write: ["PUT", `MemTable ${C.memtable_pages * 4} KiB`, "L0 run", `L0 → L1 at ${C.l0_trigger}`, "1 run / level"],
      read: "GET: MemTable → L0 runs → 1 run per level, filter first · SCAN: level merge",
    },
    {
      key: "tiered",
      name: "Size-Tiered LSM",
      cfg: `T = ${C.size_ratio} · ${C.filter_kind} ${C.bits_per_key} bits/key`,
      write: ["PUT", `MemTable ${C.memtable_pages * 4} KiB`, "tier-0 run", `merge ${C.size_ratio} runs`, "drop tombstones"],
      read: "GET: every run of every tier, filter first · SCAN: k-way merge of all runs",
    },
  ];
  const hero = Object.fromEntries(ENG.map((k) => [k, heroRun[k]]));
  lanes.forEach((ln, i) => {
    const y = gy + i * (lh + lgap);
    const id = `lane-${ln.key}-${mode}`;
    add(rect(lx, y, lw, lh, { fill: c.paperHi, stroke: c.ink, sw: 1.2, id }));
    add(rect(lx, y, 196, lh, { fill: c.cySoft, stroke: "none" }));
    add(line(lx + 196, y, lx + 196, y + lh, c.rule));
    add(T(lx + 12, y + 24, ln.name, { s: 13.5, wt: 600, fill: c.ink, w: 176, inRect: id }));
    add(T(lx + 12, y + 44, ln.cfg, { f: "mono", s: 10, fill: c.ink2, w: 176, inRect: id }));
    const e = hero[ln.key];
    add(T(lx + 12, y + 68, `WAF ${f2(e.waf)}  SAF ${f2(e.saf)}`, { f: "mono", s: 10.5, wt: 600, fill: c.cyInk, w: 176, inRect: id }));
    add(T(lx + 12, y + 84, `scan RAF ${f2(e.scan_raf)} pages`, { f: "mono", s: 10, fill: c.ink3, w: 176, inRect: id }));
    // write path chain
    const cx0 = lx + 212;
    // IBM Plex Mono advances 0.6 em per glyph; size each box for its label plus padding.
    const widths = ln.write.map((step) => Math.ceil((step.length * 0.6 * 9.5) / 0.86) + 10);
    let cx = cx0;
    add(T(cx0, y + 18, "WRITE PATH", { f: "mono", s: 9, fill: c.ink3, w: 120, ls: 0.6, inRect: id }));
    ln.write.forEach((step, j) => {
      const bw = widths[j];
      const bid = `w-${ln.key}-${j}-${mode}`;
      add(rect(cx, y + 26, bw, 26, { fill: j === 0 ? c.paperLo : c.paper, stroke: j === 0 ? c.ink2 : c.cyMid, id: bid }));
      add(T(cx + bw / 2, y + 43, step, { f: "mono", s: 9.5, wt: j === 0 ? 600 : 400, fill: c.ink, anchor: "middle", w: bw - 8, inRect: bid }));
      if (j < ln.write.length - 1) add(line(cx + bw + 1, y + 39, cx + bw + 12, y + 39, c.cy, 1.3, ` marker-end="${arrow}"`));
      cx += bw + 14;
    });
    add(T(cx0, y + 70, "READ PATH", { f: "mono", s: 9, fill: c.ink3, w: 120, ls: 0.6, inRect: id }));
    add(T(cx0, y + 87, ln.read, { f: "mono", s: 9.5, fill: c.ink2, w: lx + lw - 12 - cx0, inRect: id }));
    // generator → lane
    add(line(gx + gw, y + lh / 2, lx - 3, y + lh / 2, c.cy, 1.4, ` marker-end="${arrow}"`));
    // lane → oracle
    add(line(lx + lw, y + lh / 2, 1014 - 3, y + lh / 2, c.verm, 1.4, ` marker-end="url(#arr-v-${mode})"`));
  });

  // Reference map and counters
  const ox = 1014, oy = gy, ow = 226, oh = gh;
  const OR = `oracle-${mode}`;
  add(rect(ox, oy, ow, oh, { fill: c.paperHi, stroke: c.ink, sw: 1.2, id: OR }));
  add(rect(ox, oy, ow, 30, { fill: c.vermSoft, stroke: c.verm }));
  add(T(ox + 12, oy + 20, "REFERENCE MAP", { f: "mono", s: 11, wt: 600, fill: c.vermInk, w: 200, inRect: OR }));
  add(T(ox + 12, oy + 56, "Ordered map, same trace", { s: 13, wt: 600, fill: c.ink, w: 200, inRect: OR }));
  add(T(ox + 12, oy + 78, "every GET and SCAN compared,", { f: "mono", s: 10, fill: c.ink2, w: 200, inRect: OR }));
  add(T(ox + 12, oy + 94, "then the whole key space", { f: "mono", s: 10, fill: c.ink2, w: 200, inRect: OR }));
  add(T(ox + 12, oy + 122, `${int(totalChecks)} checks`, { f: "mono", s: 15, wt: 600, fill: c.ink, w: 200, inRect: OR }));
  add(T(ox + 12, oy + 144, `${totalMismatch} mismatches · ${rows.length} presets`, { f: "mono", s: 11, wt: 600, fill: totalMismatch === 0 ? c.cyInk : c.vermInk, w: 200, inRect: OR }));
  add(line(ox + 12, oy + 162, ox + ow - 12, oy + 162, c.rule));
  add(T(ox + 12, oy + 184, "PAGE COUNTERS", { f: "mono", s: 9, fill: c.ink3, w: 200, ls: 0.6, inRect: OR }));
  const defs = [
    ["WAF", "bytes written to pages"],
    ["", "÷ logical bytes written"],
    ["RAF", "pages read per GET"],
    ["", "or per SCAN"],
    ["SAF", "bytes on disk at the end"],
    ["", "÷ live logical bytes"],
  ];
  defs.forEach(([k, v], i) => {
    const y = oy + 206 + i * 16 + Math.floor(i / 2) * 4;
    if (k) add(T(ox + 12, y, k, { f: "mono", s: 10, wt: 600, fill: c.ink, w: 34, inRect: OR }));
    add(T(ox + 50, y, v, { f: "mono", s: 10, fill: c.ink2, w: 164, inRect: OR }));
  });

  // ---------------------------------------------------------------- 02 measured table
  const ty = 498;
  add(line(40, ty - 22, W - 40, ty - 22, c.rule));
  add(T(40, ty, "02 · MEASURED WAF / RAF / SAF PER PRESET, LOWEST TINTED", { f: "mono", s: 11, wt: 600, fill: c.cyInk, w: 560, ls: 0.4, inRect: FR }));
  const tx = 40, tw = 760, tTop = ty + 14;
  const TBL = `table-${mode}`;
  const rowH = 30, headH = 46;
  add(rect(tx, tTop, tw, headH + rows.length * rowH + 8, { fill: c.paperHi, stroke: c.rule, id: TBL }));
  const col0 = 252;
  const groupW = (tw - col0) / 3;
  const cellW = groupW / 3;
  ["B+Tree", "Leveled", "Tiered"].forEach((n, g) => {
    const gx0 = tx + col0 + g * groupW;
    add(T(gx0 + groupW / 2, tTop + 19, n, { s: 12.5, wt: 600, fill: c.ink, anchor: "middle", w: groupW - 16, inRect: TBL }));
    ["WAF", "RAF", "SAF"].forEach((m, k) => add(T(gx0 + (k + 1) * cellW - 8, tTop + 37, m, { f: "mono", s: 9.5, fill: c.ink3, anchor: "end", w: cellW - 14, inRect: TBL })));
    if (g > 0) add(line(gx0, tTop + 8, gx0, tTop + headH + rows.length * rowH, c.ruleSoft));
  });
  add(T(tx + 12, tTop + 37, "PRESET · RAF MEASURE", { f: "mono", s: 9.5, fill: c.ink3, w: col0 - 20, inRect: TBL }));
  add(line(tx + 8, tTop + headH, tx + tw - 8, tTop + headH, c.ink));
  rows.forEach((r, i) => {
    const y = tTop + headH + i * rowH;
    if (i > 0) add(line(tx + 8, y, tx + tw - 8, y, c.ruleSoft));
    add(T(tx + 12, y + 19, r.name, { s: 11, wt: 600, fill: c.ink, w: 186, inRect: TBL }));
    add(T(tx + col0 - 10, y + 19, r.rafKind, { f: "mono", s: 9.5, fill: c.ink3, anchor: "end", w: 40, inRect: TBL }));
    ["waf", "raf", "saf"].forEach((m, k) => {
      const vals = r.e.map((e) => e[m]).filter((v) => v !== null);
      const min = Math.min(...vals);
      r.e.forEach((e, g) => {
        const xRight = tx + col0 + g * groupW + (k + 1) * cellW - 8;
        const best = e[m] !== null && e[m] === min;
        if (best) add(rect(xRight - cellW + 14, y + 5, cellW - 12, rowH - 10, { fill: c.cySoft }));
        add(T(xRight, y + 19, f2(e[m]), { f: "mono", s: 11, wt: best ? 600 : 400, fill: best ? c.cyInk : c.ink2, anchor: "end", w: cellW - 14, inRect: TBL }));
      });
    });
  });
  const tBottom = tTop + headH + rows.length * rowH + 8;
  add(T(tx, tBottom + 20, "RAF is pages per GET (point) or per SCAN (scan), whichever the preset issues. Same trace for all three engines.", { f: "mono", s: 9.5, fill: c.ink3, w: tw, inRect: FR }));

  // ---------------------------------------------------------------- 03 frontier
  const fx = 832, fw = 408, fTop = ty + 14, fh = tBottom - fTop;
  const FRT = `frontier-${mode}`;
  add(T(fx, ty, "03 · RANGE-SCAN ANALYTICS: 16 CONFIGS, WAF × RAF", { f: "mono", s: 11, wt: 600, fill: c.cyInk, w: 408, ls: 0.2, inRect: FR }));
  add(rect(fx, fTop, fw, fh, { fill: c.paperHi, stroke: c.rule, id: FRT }));
  const pts = heroPareto.points.filter((p) => p.scan_raf !== null);
  const px0 = fx + 46, px1 = fx + fw - 18, py0 = fTop + fh - 40, py1 = fTop + 30;
  const xMax = Math.ceil(Math.max(...pts.map((p) => p.waf)) / 4) * 4;
  const yMax = Math.ceil(Math.max(...pts.map((p) => p.scan_raf)) / 2) * 2;
  const X = (v) => px0 + (v / xMax) * (px1 - px0);
  const Y = (v) => py0 - (v / yMax) * (py0 - py1);
  for (let v = 0; v <= xMax; v += 4) {
    add(line(X(v), py1, X(v), py0, c.ruleSoft, 0.8));
    add(T(X(v), py0 + 15, String(v), { f: "mono", s: 9.5, fill: c.ink3, anchor: "middle", w: 26, inRect: FRT }));
  }
  for (let v = 0; v <= yMax; v += 2) {
    add(line(px0, Y(v), px1, Y(v), c.ruleSoft, 0.8));
    add(T(px0 - 7, Y(v) + 3.5, String(v), { f: "mono", s: 9.5, fill: c.ink3, anchor: "end", w: 18, inRect: FRT }));
  }
  add(line(px0, py0, px1, py0, c.ink, 1.1));
  add(line(px0, py1, px0, py0, c.ink, 1.1));
  add(T(px1, py0 + 32, "WAF (bytes written ÷ logical bytes) →", { f: "mono", s: 9.5, fill: c.ink2, anchor: "end", w: 290, inRect: FRT }));
  add(T(fx + 12, fTop + 18, "↑ scan RAF (4 KiB pages per SCAN)", { f: "mono", s: 9.5, fill: c.ink2, w: 250, inRect: FRT }));
  // frontier step line
  const fr = heroPareto.frontier_waf_raf.map((i) => heroPareto.points[i]).filter((p) => p.scan_raf !== null).sort((a, b) => a.waf - b.waf);
  if (fr.length) {
    let d = `M ${r1(X(fr[0].waf))} ${r1(Y(yMax))}`;
    let prevY = null;
    for (const p of fr) {
      if (prevY !== null) d += ` H ${r1(X(p.waf))}`;
      d += ` V ${r1(Y(p.scan_raf))}`;
      prevY = p.scan_raf;
    }
    d += ` H ${r1(px1)}`;
    add(`<path d="${d}" fill="none" stroke="${c.ink}" stroke-width="1.4"/>`);
  }
  const shape = (p) => {
    const x = r1(X(p.waf));
    const y = r1(Y(p.scan_raf));
    const act = p.source === "active";
    const fill = act ? c.cy : "none";
    const sw = act ? 0 : 1.3;
    const r = act ? 6 : 4.2;
    if (p.engine.includes("btree")) return `<rect x="${r1(x - r)}" y="${r1(y - r)}" width="${r1(2 * r)}" height="${r1(2 * r)}" fill="${fill}" stroke="${c.cy}" stroke-width="${sw}"/>`;
    if (p.engine.includes("level")) return `<circle cx="${x}" cy="${y}" r="${r1(r * 1.1)}" fill="${fill}" stroke="${c.cy}" stroke-width="${sw}"/>`;
    return `<path d="M ${x} ${r1(y - r * 1.25)} L ${r1(x + r * 1.2)} ${r1(y + r * 0.85)} L ${r1(x - r * 1.2)} ${r1(y + r * 0.85)} Z" fill="${fill}" stroke="${c.cy}" stroke-width="${sw}"/>`;
  };
  for (const p of pts.filter((q) => q.source !== "active")) add(shape(p));
  for (const p of pts.filter((q) => q.source === "active")) add(shape(p));
  add(T(fx, tBottom + 20, `Filled = preset engines. ${fr.length} of ${pts.length} points on the frontier.`, { f: "mono", s: 9.5, fill: c.ink3, w: fw, inRect: FR }));

  // ---------------------------------------------------------------- footer
  const fy = 812;
  add(line(20, fy - 22, W - 20, fy - 22, c.ink, 1.2));
  add(T(40, fy, `Numbers above: ${int(totalOps)} ops through dist/btree_lsm_lab.wasm by tools/generate_plates.mjs. Page-count simulation of 4 KiB pages, not a real database.`, { f: "mono", s: 10, fill: c.ink2, w: 1200, inRect: FR }));
  add(T(40, fy + 20, `Range-Scan Analytics, seed ${C.seed}: run digest ${heroRun.digest_sha256.slice(0, 16)}…; the same digest comes from the native build. Fonts: SIL OFL 1.1.`, { f: "mono", s: 10, fill: c.ink3, w: 1200, inRect: FR }));

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-labelledby="t-${mode} d-${mode}">
<title id="t-${mode}">btree-vs-lsm-lab: one trace through a B+Tree, a Leveled LSM and a Size-Tiered LSM, with measured amplification</title>
<desc id="d-${mode}">Workload trace feeding three engine lanes (write and read paths) and an ordered reference map; a table of measured WAF, RAF and SAF for the six presets; and the WAF by scan RAF frontier of 16 configurations for Range-Scan Analytics.</desc>
<defs>
<style>
${FONT_CSS}
.serif{font-family:"Instrument Serif","DejaVu Serif",serif}
.sans{font-family:"Inter Tight","DejaVu Sans",sans-serif}
.mono{font-family:"IBM Plex Mono","DejaVu Sans Mono",monospace;font-variant-numeric:tabular-nums}
</style>
<pattern id="dots-${mode}" width="16" height="16" patternUnits="userSpaceOnUse"><circle cx="1" cy="1" r="0.9" fill="${c.dot}"/></pattern>
<marker id="arr-${mode}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M 0 1 L 10 5 L 0 9 z" fill="${c.cy}"/></marker>
<marker id="arr-v-${mode}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M 0 1 L 10 5 L 0 9 z" fill="${c.verm}"/></marker>
</defs>
${out.join("\n")}
</svg>
`;
}

let stale = 0;
fs.mkdirSync(ASSETS, { recursive: true });
for (const mode of ["light", "dark"]) {
  const file = path.join(ASSETS, `architecture-${mode}.svg`);
  const svg = plate(mode);
  if (CHECK) {
    const cur = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    if (cur !== svg) {
      stale += 1;
      console.error(`generate_plates: assets/architecture-${mode}.svg is ${cur === null ? "missing" : "out of date"}; run node tools/generate_plates.mjs`);
    } else {
      console.log(`generate_plates: assets/architecture-${mode}.svg is up to date (${Buffer.byteLength(svg)} B)`);
    }
  } else {
    fs.writeFileSync(file, svg);
    console.log(`generate_plates: wrote assets/architecture-${mode}.svg (${Buffer.byteLength(svg)} B)`);
  }
}
if (stale > 0) process.exit(1);

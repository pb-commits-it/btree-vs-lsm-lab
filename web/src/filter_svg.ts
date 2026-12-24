// Filter Lab chart: measured false-positive rate of Bloom and Ribbon filters across bits per
// key (log y axis), next to each filter's theoretical rate and the no-filter baseline (every
// absent-key probe reads a data block). Points with zero measured false positives sit on the
// floor of the axis (one false positive in n probes) as hollow markers.

import type { FilterProbeResult } from "./types.js";

const NS = "http://www.w3.org/2000/svg";

function el<K extends keyof SVGElementTagNameMap>(parent: Element, tag: K, attrs: Record<string, string | number>, text?: string): SVGElementTagNameMap[K] {
  const e = document.createElementNS(NS, tag);
  for (const k of Object.keys(attrs)) {
    const v = attrs[k];
    if (v !== undefined) e.setAttribute(k, typeof v === "number" ? String(Math.round(v * 100) / 100) : v);
  }
  if (text !== undefined) e.textContent = text;
  parent.appendChild(e);
  return e;
}

export function pct(v: number): string {
  if (v >= 0.1) return `${(v * 100).toFixed(1)}%`;
  if (v >= 0.001) return `${(v * 100).toFixed(2)}%`;
  return `${(v * 100).toFixed(3)}%`;
}

export function drawFilterChart(svg: SVGSVGElement, wrap: HTMLElement, rows: readonly FilterProbeResult[], cursorBpk: number | null): void {
  const W = Math.max(260, Math.round(wrap.clientWidth));
  const H = Math.max(200, Math.round(wrap.clientHeight));
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  for (const n of Array.from(svg.childNodes)) if (n.nodeName !== "title" && n.nodeName !== "desc") svg.removeChild(n);
  if (rows.length === 0) return;
  const mob = W < 520;
  const m = { l: mob ? 44 : 52, r: mob ? 64 : 112, t: 24, b: 34 };
  const bpks = rows.map((r) => r.bits_per_key);
  const b0 = Math.min(...bpks);
  const b1 = Math.max(...bpks);
  const nProbes = rows[0]?.n_probes ?? 1;
  const floorV = 1 / nProbes;
  const e0 = Math.floor(Math.log10(floorV));
  const X = (b: number) => m.l + ((b - b0) / Math.max(1, b1 - b0)) * (W - m.l - m.r);
  const Y = (v: number) => {
    const lv = Math.log10(Math.max(v, Math.pow(10, e0)));
    return m.t + ((0 - lv) / (0 - e0)) * (H - m.t - m.b);
  };
  const g = el(svg, "g", {});
  for (let e = 0; e >= e0; e--) {
    const yy = Y(Math.pow(10, e));
    el(g, "line", { x1: m.l, x2: W - m.r, y1: yy, y2: yy, class: e === e0 ? "s-axis" : "s-grid" });
    const lab = e === 0 ? "100%" : e === -1 ? "10%" : e === -2 ? "1%" : `${Number((100 * Math.pow(10, e)).toPrecision(1))}%`;
    el(g, "text", { x: m.l - 6, y: yy + 3.5, "text-anchor": "end", class: "t-tick" }, lab);
    if (e > e0) {
      for (const k of [2, 5]) {
        const v = k * Math.pow(10, e - 1);
        el(g, "line", { x1: m.l, x2: W - m.r, y1: Y(v), y2: Y(v), class: "s-grid-faint" });
      }
    }
  }
  el(g, "line", { x1: m.l, x2: m.l, y1: m.t, y2: H - m.b, class: "s-axis" });
  for (const b of bpks) {
    if (mob && b % 2 === 1) continue;
    el(g, "line", { x1: X(b), x2: X(b), y1: H - m.b, y2: H - m.b + 4, class: "s-axis" });
    el(g, "text", { x: X(b), y: H - m.b + 15, "text-anchor": "middle", class: "t-tick" }, String(b));
  }
  const xt = el(g, "text", { x: W - m.r, y: H - 4, "text-anchor": "end" });
  el(xt, "tspan", { class: "t-axis" }, "bits per key ");
  el(xt, "tspan", { class: "t-axis-u" }, "→");
  const yt = el(g, "text", { x: m.l - 6, y: 11 });
  el(yt, "tspan", { class: "t-axis" }, "false-positive rate ");
  el(yt, "tspan", { class: "t-axis-log" }, "log");

  if (cursorBpk !== null && cursorBpk >= b0 && cursorBpk <= b1) {
    el(g, "line", { x1: X(cursorBpk), x2: X(cursorBpk), y1: m.t, y2: H - m.b, class: "cursor" });
  }

  const series: { key: string; idx: number; field: "empirical_fpr" | "theoretical_fpr"; cls: string; name: string; marker: "sq" | "ci" | null }[] = [
    { key: "bt", idx: 1, field: "theoretical_fpr", cls: "fl-bloom-th", name: "Bloom theory", marker: null },
    { key: "rt", idx: 2, field: "theoretical_fpr", cls: "fl-ribbon-th", name: "Ribbon 2^-r", marker: null },
    { key: "b", idx: 1, field: "empirical_fpr", cls: "fl-bloom", name: "Bloom", marker: "sq" },
    { key: "r", idx: 2, field: "empirical_fpr", cls: "fl-ribbon", name: "Ribbon", marker: "ci" },
  ];
  // None: every absent probe reads a block.
  el(g, "line", { x1: m.l, x2: W - m.r, y1: Y(1), y2: Y(1), class: "fl-none" });
  const ends: { name: string; y: number; v: string; cls: string }[] = [{ name: "None", y: Y(1) + 12, v: "100%", cls: "t-small" }];
  for (const sr of series) {
    let dd = "";
    const marks: string[] = [];
    const hollow: string[] = [];
    rows.forEach((r, i) => {
      const f = r.filters[sr.idx];
      if (!f || f.ribbon_solve_failed) return;
      const v = f[sr.field];
      const x = X(r.bits_per_key);
      const y = Y(v > 0 ? v : floorV);
      dd += `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
      if (sr.marker) {
        const z = 3.2;
        const p = sr.marker === "sq" ? `M${x - z},${y - z}h${2 * z}v${2 * z}h${-2 * z}z` : `M${x - z},${y}a${z},${z} 0 1,0 ${2 * z},0a${z},${z} 0 1,0 ${-2 * z},0z`;
        (v > 0 ? marks : hollow).push(p);
      }
    });
    el(g, "path", { d: dd, class: sr.cls });
    if (marks.length) el(g, "path", { d: marks.join(""), class: `${sr.cls}-m` });
    if (hollow.length) el(g, "path", { d: hollow.join(""), class: "fl-zero-m" });
    const last = rows[rows.length - 1]?.filters[sr.idx];
    if (last && sr.marker) ends.push({ name: sr.name, y: Y(last[sr.field] > 0 ? last[sr.field] : floorV) + 3.5, v: last[sr.field] > 0 ? pct(last[sr.field]) : "0 FP", cls: "t-val" });
  }
  ends.sort((a, b) => a.y - b.y);
  for (let i = 1; i < ends.length; i++) {
    const a = ends[i - 1];
    const b = ends[i];
    if (a && b && b.y - a.y < 13) b.y = a.y + 13;
  }
  for (const e of ends) {
    const t = el(g, "text", { x: W - m.r + 6, y: Math.min(H - m.b + 4, e.y) });
    el(t, "tspan", { class: "t-small" }, `${e.name} `);
    if (!mob) el(t, "tspan", { class: e.cls }, e.v);
  }
}

// WAF of each engine across the 48 recorded frames of the trace, with a cursor at the
// scrubbed frame.

import { ENGINES, ENGINE_KEYS, type ScrubFrame } from "./types.js";
import { int } from "./format.js";

const NS = "http://www.w3.org/2000/svg";
const LINE_CLASS = { btree: "l-btree", leveled: "l-leveled", tiered: "l-tiered" } as const;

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

export function drawTrace(svg: SVGSVGElement, wrap: HTMLElement, frames: readonly ScrubFrame[], ops: number, k: number): void {
  const W = Math.max(160, Math.round(wrap.clientWidth));
  const H = Math.max(80, Math.round(wrap.clientHeight));
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  for (const n of Array.from(svg.childNodes)) {
    if (n.nodeName !== "title" && n.nodeName !== "desc") svg.removeChild(n);
  }
  if (frames.length === 0) return;
  const m = { l: 30, r: 92, t: 6, b: 18 };
  let ymax = 0;
  for (const f of frames) ymax = Math.max(ymax, f.btree.waf, f.leveled.waf, f.tiered.waf);
  const raw = (ymax * 1.06) / 3;
  const mag = Math.pow(10, Math.floor(Math.log10(raw || 1)));
  const n = raw / mag;
  const step = (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * mag;
  const top = Math.max(step, Math.ceil((ymax * 1.06) / step) * step);
  const pw = W - m.l - m.r;
  const ph = H - m.t - m.b;
  const X = (op: number) => m.l + (op / Math.max(1, ops)) * pw;
  const Y = (v: number) => H - m.b - (v / top) * ph;
  const g = el(svg, "g", {});
  const dec = step >= 1 ? 0 : 1;
  for (let v = 0; v <= top + 1e-9; v += step) {
    el(g, "line", { x1: m.l, x2: W - m.r, y1: Y(v), y2: Y(v), class: v === 0 ? "s-axis" : "s-grid" });
    el(g, "text", { x: m.l - 6, y: Y(v) + 3.5, "text-anchor": "end", class: "t-tick" }, v.toFixed(dec));
  }
  for (let q = 1; q < 8; q++) el(g, "line", { x1: X((ops * q) / 8), x2: X((ops * q) / 8), y1: m.t, y2: H - m.b, class: "s-grid-faint" });
  for (const op of [0, ops / 2, ops]) {
    el(g, "text", { x: X(op), y: H - m.b + 13, "text-anchor": op === 0 ? "start" : op === ops ? "end" : "middle", class: "t-tick" }, int(op));
  }
  const kk = Math.max(0, Math.min(frames.length - 1, k));
  const ends: { name: string; y: number; v: number }[] = [];
  for (const key of ENGINE_KEYS) {
    let past = `M${X(0)},${Y(0)}`;
    let all = past;
    frames.forEach((f, i) => {
      const seg = `L${X(f.op_idx).toFixed(1)},${Y(f[key].waf).toFixed(1)}`;
      all += seg;
      if (i <= kk) past += seg;
    });
    el(g, "path", { d: all, class: `${LINE_CLASS[key]} l-ghost` });
    el(g, "path", { d: past, class: LINE_CLASS[key] });
    const f = frames[kk] as ScrubFrame;
    ends.push({ name: ENGINES[key].name, y: Y(f[key].waf), v: f[key].waf });
  }
  ends.sort((a, b) => a.y - b.y);
  for (let i = 1; i < ends.length; i++) {
    const a = ends[i - 1];
    const b = ends[i];
    if (a && b && b.y - a.y < 13) b.y = a.y + 13;
  }
  const f = frames[kk] as ScrubFrame;
  const cx = X(f.op_idx);
  el(g, "line", { x1: cx, x2: cx, y1: m.t, y2: H - m.b, class: "cursor" });
  for (const key of ENGINE_KEYS) el(g, "circle", { cx, cy: Y(f[key].waf), r: 3, class: "cursor-dot" });
  for (const e of ends) {
    const t = el(g, "text", { x: W - m.r + 6, y: Math.min(H - m.b, e.y + 3.5) });
    el(t, "tspan", { class: "t-small" }, `${e.name} `);
    el(t, "tspan", { class: "t-val" }, e.v.toFixed(2));
  }
}

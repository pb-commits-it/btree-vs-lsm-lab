// Hero chart: the RUM Pareto frontier of 13 sweep configurations plus the 3 active engines.
//
// Two of WAF / RAF / SAF go on the axes; the third sets marker area. Points that land on the
// same spot are drawn as one marker with a "×k" badge and every configuration listed in its
// accessible name and inspector. The markers form a listbox: one tab stop, arrow keys move
// between points in x order, Enter or Space selects (pins the inspector), Escape clears.

import {
  ENGINES,
  ENGINE_OF_KIND,
  type EngineKey,
  type ParetoPoint,
  type Projection,
  type RafKind,
  type RunBundle,
} from "./types.js";

const NS = "http://www.w3.org/2000/svg";

export type Metric = 0 | 1 | 2;
export const MNAME: readonly string[] = ["WAF", "RAF", "SAF"];
export const PROJ: Record<Projection, readonly [Metric, Metric, Metric]> = {
  wr: [0, 1, 2],
  ws: [0, 2, 1],
  rs: [1, 2, 0],
};

export interface ChartOptions {
  proj: Projection;
  log: boolean;
  size: boolean;
  raf: RafKind;
  hi: EngineKey | null;
  selectedKey: string | null;
}

export interface PointGroup {
  key: string;
  members: ParetoPoint[];
  rep: ParetoPoint;
  engine: EngineKey;
  active: boolean;
  x: number;
  y: number;
  s: number;
  onFrontier: boolean;
  nd3: boolean;
  cx: number;
  cy: number;
  r: number;
  name: string;
}

export interface ChartSummary {
  groups: PointGroup[];
  frontier: number[];
  plotted: number;
  excluded: number;
  /** Names of the plotted axes some configurations have no value for (RAF without reads, SAF without live data). */
  missing: string[];
  nd3: number;
  xName: string;
  yName: string;
}

// ------------------------------------------------------------------ formatting helpers

/** Fixed-width-friendly number: 3 decimals below 1, otherwise 2. */
export function fmt(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return "—";
  if (Math.abs(v) < 1) return v.toFixed(3);
  return v.toFixed(2);
}

export function rafValue(p: { raf: number | null; point_raf: number | null; scan_raf: number | null }, kind: RafKind): number | null {
  const v = kind === "point" ? p.point_raf : kind === "scan" ? p.scan_raf : p.raf;
  return v === null || Number.isNaN(v) ? null : v;
}

export function metricValue(p: ParetoPoint, m: Metric, kind: RafKind): number | null {
  if (m === 0) return p.waf;
  if (m === 2) return p.saf;
  return rafValue(p, kind);
}

export function metricName(m: Metric, kind: RafKind): string {
  if (m !== 1) return MNAME[m] ?? "";
  return kind === "all" ? "RAF" : `RAF · ${kind}`;
}

export function metricUnit(m: Metric, kind: RafKind, short: boolean): string {
  if (m === 0) return short ? "× logical bytes" : "physical ÷ logical bytes written";
  if (m === 2) return short ? "× live bytes" : "disk bytes ÷ live logical bytes";
  if (kind === "point") return short ? "pages / GET" : "4 KiB pages per GET";
  if (kind === "scan") return short ? "pages / SCAN" : "4 KiB pages per SCAN";
  return short ? "pages / read" : "4 KiB pages per GET or SCAN";
}

/** Config text without the "Active " prefix the core adds to active points. */
export function configText(p: ParetoPoint): string {
  return p.label.startsWith("Active ") ? p.label.slice(7) : p.label;
}

// ------------------------------------------------------------------ frontier

/** Indices of the 2D lower-left non-dominated set over (x, y); points without a value are excluded. */
export function frontier2d(points: readonly ParetoPoint[], xm: Metric, ym: Metric, kind: RafKind): number[] {
  const el: { x: number; y: number; i: number }[] = [];
  for (const p of points) {
    const x = metricValue(p, xm, kind);
    const y = metricValue(p, ym, kind);
    if (x !== null && y !== null) el.push({ x, y, i: p.index });
  }
  const out = el.filter((a) => !el.some((b) => b !== a && b.x <= a.x && b.y <= a.y && (b.x < a.x || b.y < a.y)));
  out.sort((a, b) => a.x - b.x || a.y - b.y || a.i - b.i);
  return out.map((a) => a.i);
}

// ------------------------------------------------------------------ scales

interface Scale {
  map(v: number): number;
  ticks: number[];
  minor: number[];
  label(v: number): string;
}

function niceStep(span: number, target: number): number {
  const raw = span / target;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const n = raw / mag;
  const s = n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10;
  return s * mag;
}

function decimalsFor(step: number): number {
  let d = 0;
  while (d < 6 && Math.abs(Math.round(step * Math.pow(10, d)) - step * Math.pow(10, d)) > 1e-9) d++;
  return d;
}

function linearScale(max: number, target: number, p0: number, p1: number): Scale {
  const m = max > 0 ? max * 1.06 : 1;
  const step = niceStep(m, target);
  const top = Math.ceil(m / step - 1e-9) * step;
  const ticks: number[] = [];
  const minor: number[] = [];
  for (let k = 0; k * step <= top + 1e-9; k++) {
    ticks.push(k * step);
    if ((k + 0.5) * step < top) minor.push((k + 0.5) * step);
  }
  const d = decimalsFor(step);
  return {
    map: (v) => p0 + (v / top) * (p1 - p0),
    ticks,
    minor,
    label: (v) => v.toFixed(d),
  };
}

const LOG_STEPS = [1, 2, 5];

function logFloor(v: number): number {
  const e = Math.floor(Math.log10(v));
  for (let i = LOG_STEPS.length - 1; i >= 0; i--) {
    const c = (LOG_STEPS[i] ?? 1) * Math.pow(10, e);
    if (c <= v * (1 + 1e-9)) return c;
  }
  return Math.pow(10, e);
}

function logCeil(v: number): number {
  const e = Math.floor(Math.log10(v));
  for (const s of [...LOG_STEPS, 10]) {
    const c = s * Math.pow(10, e);
    if (c >= v * (1 - 1e-9)) return c;
  }
  return Math.pow(10, e + 1);
}

function logScale(min: number, max: number, p0: number, p1: number): Scale {
  const lo = logFloor(Math.max(min, 1e-4) / 1.15);
  let hi = logCeil(Math.max(max, lo * 2) * 1.12);
  if (hi <= lo) hi = lo * 10;
  const l0 = Math.log10(lo);
  const l1 = Math.log10(hi);
  const ticks: number[] = [];
  for (let e = Math.floor(l0) - 1; e <= Math.ceil(l1); e++) {
    for (const s of LOG_STEPS) {
      const v = s * Math.pow(10, e);
      if (v >= lo * (1 - 1e-9) && v <= hi * (1 + 1e-9)) ticks.push(v);
    }
  }
  return {
    map: (v) => p0 + ((Math.log10(Math.max(v, lo)) - l0) / (l1 - l0)) * (p1 - p0),
    ticks,
    minor: [],
    label: (v) => (v >= 1 ? String(Math.round(v)) : String(Number(v.toPrecision(1)))),
  };
}

// ------------------------------------------------------------------ SVG helpers

type Attrs = Record<string, string | number>;

function el<K extends keyof SVGElementTagNameMap>(parent: Element | null, tag: K, attrs: Attrs = {}, text?: string): SVGElementTagNameMap[K] {
  const e = document.createElementNS(NS, tag);
  for (const k of Object.keys(attrs)) {
    const v = attrs[k];
    if (v !== undefined) e.setAttribute(k, typeof v === "number" ? String(Math.round(v * 100) / 100) : v);
  }
  if (text !== undefined) e.textContent = text;
  if (parent) parent.appendChild(e);
  return e;
}

export function shapePath(shape: "sq" | "ci" | "tr", x: number, y: number, r: number): string {
  const f = (n: number) => String(Math.round(n * 100) / 100);
  if (shape === "sq") {
    const h = r * 0.886;
    return `M${f(x - h)},${f(y - h)}h${f(2 * h)}v${f(2 * h)}h${f(-2 * h)}Z`;
  }
  if (shape === "tr") {
    const s = r * 2.694;
    const ht = s * 0.866;
    return `M${f(x)},${f(y - (2 * ht) / 3)}L${f(x + s / 2)},${f(y + ht / 3)}L${f(x - s / 2)},${f(y + ht / 3)}Z`;
  }
  return `M${f(x - r)},${f(y)}a${f(r)},${f(r)} 0 1,0 ${f(2 * r)},0a${f(r)},${f(r)} 0 1,0 ${f(-2 * r)},0Z`;
}

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

function overlap(a: Box, b: Box): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

interface Seg {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

function pad(b: Box, p: number): Box {
  return { x: b.x - p, y: b.y - p, w: b.w + 2 * p, h: b.h + 2 * p };
}

/** Does the segment cross or touch the box? (Liang-Barsky clip.) */
export function segHitsBox(s: Seg, b: Box): boolean {
  let t0 = 0;
  let t1 = 1;
  const dx = s.x2 - s.x1;
  const dy = s.y2 - s.y1;
  const edges: [number, number][] = [
    [-dx, s.x1 - b.x],
    [dx, b.x + b.w - s.x1],
    [-dy, s.y1 - b.y],
    [dy, b.y + b.h - s.y1],
  ];
  for (const [pp, q] of edges) {
    if (pp === 0) {
      if (q < 0) return false;
    } else {
      const t = q / pp;
      if (pp < 0) t0 = Math.max(t0, t);
      else t1 = Math.min(t1, t);
      if (t0 > t1) return false;
    }
  }
  return true;
}

function clearSvg(svg: SVGSVGElement): void {
  for (const n of Array.from(svg.childNodes)) {
    if (n.nodeName !== "title" && n.nodeName !== "desc") svg.removeChild(n);
  }
}

// ------------------------------------------------------------------ chart

/** Radius of a marker's invisible pointer target: at least 22 px, i.e. a 44 px circle. */
export function hitRadius(r: number): number {
  return Math.max(r + 5, 22);
}

export class ParetoChart {
  private groups: PointGroup[] = [];
  private order: string[] = [];
  private nodes = new Map<string, SVGGElement>();
  private selected: string | null = null;
  private kind: RafKind = "all";
  private proj: Projection = "wr";

  constructor(
    private readonly svg: SVGSVGElement,
    private readonly wrap: HTMLElement,
    private readonly tip: HTMLElement,
    private readonly onSelect: (g: PointGroup | null) => void,
  ) {
    svg.addEventListener("keydown", (e) => this.onKey(e));
    svg.addEventListener("click", (e) => {
      const g = this.pointAt(e) ?? this.pointOf(e.target);
      if (g) this.select(g.key, true);
    });
    svg.addEventListener("pointerover", (e) => {
      const g = this.pointAt(e) ?? this.pointOf(e.target);
      if (g) this.showTip(g);
    });
    svg.addEventListener("pointerout", (e) => {
      const g = this.pointOf(e.target);
      if (g && !(e.relatedTarget instanceof Node && this.nodes.get(g.key)?.contains(e.relatedTarget))) this.restoreTip();
    });
    svg.addEventListener("focusin", (e) => {
      const g = this.pointOf(e.target);
      if (g) {
        this.setTabStop(g.key);
        this.showTip(g);
      }
    });
    svg.addEventListener("focusout", (e) => {
      if (!(e.relatedTarget instanceof Node && svg.contains(e.relatedTarget))) this.restoreTip();
    });
  }

  /**
   * The marker a pointer event is aimed at. Every marker has an invisible 44 px hit circle, and
   * near neighbours' circles overlap, so the marker whose centre is nearest to the pointer (within
   * its hit radius) wins rather than whichever circle is drawn on top.
   */
  private pointAt(e: MouseEvent): PointGroup | null {
    const ctm = this.svg.getScreenCTM();
    if (!ctm) return null;
    const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(ctm.inverse());
    let best: PointGroup | null = null;
    let bestD = Infinity;
    for (const g of this.groups) {
      const d = Math.hypot(g.cx - p.x, g.cy - p.y);
      if (d <= hitRadius(g.r) && d < bestD) {
        best = g;
        bestD = d;
      }
    }
    return best;
  }

  private pointOf(t: EventTarget | null): PointGroup | null {
    if (!(t instanceof Element)) return null;
    const node = t.closest(".pt");
    if (!node) return null;
    const key = node.getAttribute("data-key");
    return this.groups.find((g) => g.key === key) ?? null;
  }

  get selectedGroup(): PointGroup | null {
    return this.groups.find((g) => g.key === this.selected) ?? null;
  }

  private setTabStop(key: string): void {
    for (const [k, n] of this.nodes) n.setAttribute("tabindex", k === key ? "0" : "-1");
  }

  private onKey(e: KeyboardEvent): void {
    const cur = this.pointOf(e.target);
    if (!cur) return;
    const i = this.order.indexOf(cur.key);
    let next = -1;
    switch (e.key) {
      case "ArrowRight":
      case "ArrowDown":
        next = Math.min(this.order.length - 1, i + 1);
        break;
      case "ArrowLeft":
      case "ArrowUp":
        next = Math.max(0, i - 1);
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = this.order.length - 1;
        break;
      case "Enter":
      case " ":
        e.preventDefault();
        this.select(cur.key, true);
        return;
      case "Escape":
        if (this.selected !== null) {
          e.preventDefault();
          this.select(null, true);
        }
        return;
      default:
        return;
    }
    e.preventDefault();
    const key = this.order[next];
    if (key === undefined) return;
    this.setTabStop(key);
    this.nodes.get(key)?.focus();
  }

  select(key: string | null, notify: boolean): void {
    this.selected = key;
    for (const [k, n] of this.nodes) {
      n.setAttribute("aria-selected", k === key ? "true" : "false");
      n.classList.toggle("sel", k === key);
    }
    const g = this.selectedGroup;
    if (g) this.showTip(g);
    else this.tip.hidden = true;
    if (notify) this.onSelect(g);
  }

  private restoreTip(): void {
    const g = this.selectedGroup;
    if (g) this.showTip(g);
    else this.tip.hidden = true;
  }

  private showTip(g: PointGroup): void {
    const tip = this.tip;
    tip.textContent = "";
    const [xm, ym, sm] = PROJ[this.proj];
    for (const m of g.members) {
      const row = document.createElement("div");
      row.className = "tip-row";
      const b = document.createElement("b");
      b.textContent = `${m.source === "active" ? "Active · " : "Sweep · "}${configText(m)}`;
      row.appendChild(b);
      const vals = document.createElement("span");
      vals.textContent = [xm, ym, sm].map((mm) => `${MNAME[mm]} ${fmt(metricValue(m, mm, this.kind))}`).join(" · ");
      row.appendChild(vals);
      if (m.on_pareto_3d) {
        const f = document.createElement("span");
        f.className = "tip-flag";
        f.textContent = " · 3D non-dominated";
        row.appendChild(f);
      }
      tip.appendChild(row);
    }
    if (g.members.length > 1) {
      const k = document.createElement("div");
      k.className = "tip-k";
      k.textContent = `×${g.members.length} configurations at this point`;
      tip.appendChild(k);
    }
    tip.hidden = false;
    const W = this.wrap.clientWidth;
    const H = this.wrap.clientHeight;
    const tw = tip.offsetWidth;
    const th = tip.offsetHeight;
    let left = g.cx + g.r + 10;
    if (left + tw > W - 4) left = g.cx - g.r - 10 - tw;
    left = Math.max(4, Math.min(W - tw - 4, left));
    let top = g.cy - th - g.r - 6;
    if (top < 4) top = g.cy + g.r + 8;
    top = Math.max(4, Math.min(H - th - 4, top));
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
  }

  render(bundle: RunBundle, opts: ChartOptions): ChartSummary {
    const svg = this.svg;
    const hadFocus = document.activeElement instanceof Element && svg.contains(document.activeElement)
      ? document.activeElement.closest(".pt")?.getAttribute("data-key") ?? null
      : null;
    this.kind = opts.raf;
    this.proj = opts.proj;
    const W = Math.max(240, Math.round(this.wrap.clientWidth));
    const H = Math.max(220, Math.round(this.wrap.clientHeight));
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    svg.setAttribute("width", String(W));
    svg.setAttribute("height", String(H));
    clearSvg(svg);
    this.nodes.clear();

    const [xm, ym, sm] = PROJ[opts.proj];
    const kind = opts.raf;
    const mob = W < 560;
    const m = { l: mob ? 46 : 62, r: mob ? 10 : 18, t: mob ? 10 : 14, b: mob ? 40 : 46 };
    const all = bundle.pareto.points;
    const pts = all.filter((p) => metricValue(p, xm, kind) !== null && metricValue(p, ym, kind) !== null);
    const excluded = all.length - pts.length;
    const missing = [xm, ym].filter((mm) => all.some((p) => metricValue(p, mm, kind) === null)).map((mm) => metricName(mm, kind));
    const xs = pts.map((p) => metricValue(p, xm, kind) ?? 0);
    const ys = pts.map((p) => metricValue(p, ym, kind) ?? 0);
    const ss = pts.map((p) => metricValue(p, sm, kind) ?? 0);
    const smax = Math.max(1e-9, ...ss);
    const x0 = m.l;
    const x1 = W - m.r;
    const y0 = H - m.b;
    const y1 = m.t;
    const sx = opts.log ? logScale(Math.min(...xs), Math.max(...xs), x0, x1) : linearScale(Math.max(...xs, 0), mob ? 5 : 8, x0, x1);
    const sy = opts.log ? logScale(Math.min(...ys), Math.max(...ys), y0, y1) : linearScale(Math.max(...ys, 0), mob ? 5 : 6, y0, y1);

    // Groups of coincident points (same plotted x and y).
    const byKey = new Map<string, ParetoPoint[]>();
    for (const p of pts) {
      const k = `${(metricValue(p, xm, kind) ?? 0).toPrecision(9)}|${(metricValue(p, ym, kind) ?? 0).toPrecision(9)}`;
      const list = byKey.get(k);
      if (list) list.push(p);
      else byKey.set(k, [p]);
    }
    const frontier = frontier2d(all, xm, ym, kind);
    const fset = new Set(frontier);
    const groups: PointGroup[] = [];
    for (const [key, members] of byKey) {
      members.sort((a, b) => (a.source === b.source ? a.index - b.index : a.source === "active" ? -1 : 1));
      const rep = members[0] as ParetoPoint;
      const active = rep.source === "active";
      const x = metricValue(rep, xm, kind) ?? 0;
      const y = metricValue(rep, ym, kind) ?? 0;
      const s = Math.max(...members.map((p) => metricValue(p, sm, kind) ?? 0));
      const rel = Math.sqrt(s / smax);
      const r = active ? (opts.size ? Math.max(5, 14 * rel) : 9) : opts.size ? Math.max(2.6, 7.4 * rel) : 4.2;
      groups.push({
        key: `${opts.proj}:${kind}:${key}`,
        members,
        rep,
        engine: ENGINE_OF_KIND[rep.engine],
        active,
        x,
        y,
        s,
        onFrontier: members.some((p) => fset.has(p.index)),
        nd3: members.some((p) => p.on_pareto_3d),
        cx: sx.map(x),
        cy: sy.map(y),
        r,
        name: "",
      });
    }
    groups.sort((a, b) => a.x - b.x || a.y - b.y || a.rep.index - b.rep.index);
    for (const g of groups) g.name = this.accessibleName(g, xm, ym, sm, kind);
    this.groups = groups;
    this.order = groups.map((g) => g.key);

    const deco = el(svg, "g", { "aria-hidden": "true" });
    // Frontier staircase coordinates (unique, x ascending).
    const fpts = frontier
      .map((i) => all.find((p) => p.index === i))
      .filter((p): p is ParetoPoint => p !== undefined)
      .map((p) => ({ x: sx.map(metricValue(p, xm, kind) ?? 0), y: sy.map(metricValue(p, ym, kind) ?? 0) }));
    const stair: { x: number; y: number }[] = [];
    for (const f of fpts) {
      const last = stair[stair.length - 1];
      if (!last || Math.abs(last.x - f.x) > 0.01 || Math.abs(last.y - f.y) > 0.01) stair.push(f);
    }
    const first = stair[0];
    const lastF = stair[stair.length - 1];
    if (first && lastF) {
      let z = `M${first.x},${y1}V${first.y}`;
      for (const f of stair.slice(1)) z += `H${f.x}V${f.y}`;
      z += `H${x1}V${y1}Z`;
      el(deco, "path", { d: z, class: "frontier-zone" });
    }
    // Grid
    for (const v of sx.minor) el(deco, "line", { x1: sx.map(v), x2: sx.map(v), y1, y2: y0, class: "s-grid-faint" });
    for (const v of sy.minor) el(deco, "line", { x1: x0, x2: x1, y1: sy.map(v), y2: sy.map(v), class: "s-grid-faint" });
    for (const v of sx.ticks) {
      const px = sx.map(v);
      if (px > x0 + 0.5) el(deco, "line", { x1: px, x2: px, y1, y2: y0, class: "s-grid" });
      el(deco, "line", { x1: px, x2: px, y1: y0, y2: y0 + 4, class: "s-axis" });
      el(deco, "text", { x: px, y: y0 + 16, "text-anchor": "middle", class: "t-tick" }, sx.label(v));
    }
    for (const v of sy.ticks) {
      const py = sy.map(v);
      if (py < y0 - 0.5) el(deco, "line", { x1: x0, x2: x1, y1: py, y2: py, class: "s-grid" });
      el(deco, "line", { x1: x0 - 4, x2: x0, y1: py, y2: py, class: "s-axis" });
      el(deco, "text", { x: x0 - 7, y: py + 3.5, "text-anchor": "end", class: "t-tick" }, sy.label(v));
    }
    el(deco, "line", { x1: x0, x2: x1, y1: y0, y2: y0, class: "s-axis" });
    el(deco, "line", { x1: x0, x2: x0, y1, y2: y0, class: "s-axis" });
    // Axis titles
    const xName = metricName(xm, kind);
    const yName = metricName(ym, kind);
    const xt = el(deco, "text", { x: x1, y: H - 6, "text-anchor": "end", id: "axis-x-label" });
    el(xt, "tspan", { class: "t-axis" }, `${xName} `);
    if (opts.log) el(xt, "tspan", { class: "t-axis-log" }, "log ");
    el(xt, "tspan", { class: "t-axis-u" }, `(${metricUnit(xm, kind, mob)}) →`);
    const yt = el(deco, "text", { transform: `translate(${mob ? 11 : 14},${y1}) rotate(-90)`, "text-anchor": "end", id: "axis-y-label" });
    el(yt, "tspan", { class: "t-axis" }, `${yName} `);
    if (opts.log) el(yt, "tspan", { class: "t-axis-log" }, "log ");
    el(yt, "tspan", { class: "t-axis-u" }, `(${metricUnit(ym, kind, mob)}) →`);
    // Frontier line + extensions
    const segs: Box[] = [];
    if (first && lastF) {
      let fd = `M${first.x},${first.y}`;
      for (let i = 1; i < stair.length; i++) {
        const a = stair[i - 1] as { x: number; y: number };
        const b = stair[i] as { x: number; y: number };
        fd += `H${b.x}V${b.y}`;
        segs.push({ x: a.x, y: a.y - 2, w: b.x - a.x, h: 4 }, { x: b.x - 2, y: Math.min(a.y, b.y), w: 4, h: Math.abs(b.y - a.y) });
      }
      el(deco, "path", { d: `M${first.x},${y1}V${first.y}`, class: "frontier-ext" });
      el(deco, "path", { d: `M${lastF.x},${lastF.y}H${x1}`, class: "frontier-ext" });
      el(deco, "path", { d: fd, class: "frontier" });
      segs.push({ x: first.x - 2, y: y1, w: 4, h: first.y - y1 }, { x: lastF.x, y: lastF.y - 2, w: x1 - lastF.x, h: 4 });
    }

    // Markers (listbox of options). Sweep markers first so active markers sit on top.
    const list = el(svg, "g", { role: "listbox", "aria-label": `Configurations, ${xName} against ${yName}`, id: "pt-list" });
    const drawOrder = [...groups].sort((a, b) => Number(a.active) - Number(b.active) || b.r - a.r);
    const tabKey = hadFocus && this.order.includes(hadFocus) ? hadFocus : opts.selectedKey && this.order.includes(opts.selectedKey) ? opts.selectedKey : this.order[0];
    for (const g of drawOrder) {
      const shape = ENGINES[g.engine].shape;
      const hi = opts.hi === g.engine;
      const node = el(list, "g", {
        class: `pt${g.active ? " pt-active" : " pt-sweep"}`,
        role: "option",
        tabindex: g.key === tabKey ? "0" : "-1",
        "aria-selected": "false",
        "aria-label": g.name,
        "data-key": g.key,
        "data-source": g.active ? "active" : "sweep",
        "data-engine": g.engine,
        "data-idx": g.members.map((p) => p.index).join(","),
        "data-count": g.members.length,
      });
      el(node, "circle", { cx: g.cx, cy: g.cy, r: hitRadius(g.r), class: "pt-hit" });
      el(node, "path", { d: shapePath(shape, g.cx, g.cy, g.r + 4.5), class: g.active && hi ? "m-ring" : "pt-ring" });
      const cls = g.active ? `m-active${hi ? " hi" : ""}` : `m-sweep${g.nd3 ? " nd" : ""}${hi ? " hi" : ""}`;
      el(node, "path", { d: shapePath(shape, g.cx, g.cy, g.r), class: cls });
      this.nodes.set(g.key, node);
    }
    // "×k" badges: candidate boxes around the marker (top-right preferred). Labels are placed
    // first; each badge then takes the first spot that no label box or leader line touches.
    const badgeCands = new Map<string, Box[]>();
    for (const g of groups) {
      if (g.members.length < 2) continue;
      const bw = `×${g.members.length}`.length * 6.3 + 4;
      const o = g.r * 0.7 + 1;
      badgeCands.set(g.key, [
        { x: g.cx + o, y: g.cy - o - 12, w: bw, h: 12 },
        { x: g.cx - o - bw, y: g.cy - o - 12, w: bw, h: 12 },
        { x: g.cx + o, y: g.cy + o, w: bw, h: 12 },
        { x: g.cx - o - bw, y: g.cy + o, w: bw, h: 12 },
        { x: g.cx + g.r + 3, y: g.cy - 6, w: bw, h: 12 },
        { x: g.cx - g.r - 3 - bw, y: g.cy - 6, w: bw, h: 12 },
        { x: g.cx - bw / 2, y: g.cy - g.r - 15, w: bw, h: 12 },
        { x: g.cx - bw / 2, y: g.cy + g.r + 3, w: bw, h: 12 },
        { x: g.cx + o + 6, y: g.cy - o - 20, w: bw, h: 12 },
        { x: g.cx - o - bw - 6, y: g.cy - o - 20, w: bw, h: 12 },
      ]);
    }

    // Labels for the active engines, the frontier count, and highlighted sweep variants.
    const labels = el(svg, "g", { "aria-hidden": "true" });
    const bounds: Box = { x: x0 + 2, y: y1, w: x1 - x0 - 2, h: y0 - y1 - 2 };
    const inside = (b: Box) => b.x >= bounds.x && b.y >= bounds.y && b.x + b.w <= bounds.x + bounds.w && b.y + b.h <= bounds.y + bounds.h;
    const obst: (Box & { active: boolean })[] = groups.map((g) => ({ x: g.cx - g.r, y: g.cy - g.r, w: 2 * g.r, h: 2 * g.r, active: g.active }));
    const placed: Box[] = [];
    const leaders: Seg[] = [];
    const leaderOf = (g: PointGroup, b: Box): Seg => {
      const ax = Math.max(b.x, Math.min(g.cx, b.x + b.w));
      const ay = Math.max(b.y, Math.min(g.cy, b.y + b.h));
      const dx = ax - g.cx;
      const dy = ay - g.cy;
      const dl = Math.sqrt(dx * dx + dy * dy) || 1;
      return { x1: g.cx + (dx / dl) * (g.r + 2), y1: g.cy + (dy / dl) * (g.r + 2), x2: ax, y2: ay };
    };
    const place = (g: PointGroup, w: number, h: number, dist: number, dirs: number[][]): Box => {
      let best: Box = { x: g.cx, y: g.cy, w, h };
      let bestS = Infinity;
      dirs.forEach((d, idx) => {
        const dx = d[0] ?? 0;
        const dy = d[1] ?? 0;
        const cx = g.cx + dx * (g.r + dist);
        const cy = g.cy + dy * (g.r + dist);
        const b = { x: dx > 0 ? cx : dx < 0 ? cx - w : cx - w / 2, y: dy > 0 ? cy : dy < 0 ? cy - h : cy - h / 2, w, h };
        let s = idx * 2 + (inside(b) ? 0 : 1000);
        const bp = { x: b.x - 3, y: b.y - 3, w: b.w + 6, h: b.h + 6 };
        for (const o of placed) if (overlap(bp, o)) s += 200;
        for (const o of leaders) if (segHitsBox(o, b)) s += 120;
        for (const o of segs) if (overlap(b, o)) s += 25;
        for (const o of obst) if (overlap(b, o)) s += o.active ? 60 : 30;
        if (s < bestS) {
          bestS = s;
          best = b;
        }
      });
      return best;
    };
    if (lastF) {
      const fl = `${mob ? "frontier" : "Pareto frontier"} · ${frontier.length} of ${pts.length}`;
      const flw = fl.length * 6.4 + 6;
      let flb: Box = { x: x1 - flw - 2, y: lastF.y - 18, w: flw, h: 14 };
      let flS = Infinity;
      for (const [ci, c] of [[x1 - flw - 2, lastF.y - 18], [x1 - flw - 2, lastF.y + 5]].entries()) {
        const b = { x: c[0] ?? 0, y: c[1] ?? 0, w: flw, h: 14 };
        let sc = ci + (inside(b) ? 0 : 1000);
        for (const o of obst) if (overlap(b, o)) sc += 50;
        for (const o of segs.slice(0, -1)) if (overlap(b, o)) sc += 50;
        if (sc < flS) {
          flS = sc;
          flb = b;
        }
      }
      placed.push(flb);
      el(labels, "text", { x: flb.x + flb.w, y: flb.y + 10, "text-anchor": "end", class: "t-verm-b" }, fl);
    }
    const DIRS = [[1, -1], [1, 1], [-1, -1], [-1, 1], [1, 0], [-1, 0], [0, -1], [0, 1]];
    const actives = groups.filter((g) => g.active).sort((a, b) => b.r - a.r);
    for (const g of actives) {
      const name = ENGINES[g.engine].name;
      const vals = mob ? `${fmt(g.x)} · ${fmt(g.y)}` : `${MNAME[xm]} ${fmt(g.x)} · ${MNAME[ym]} ${fmt(g.y)}`;
      const w = Math.max(name.length * 7.6, vals.length * 6.7) + 10;
      const b = place(g, w, 32, mob ? 10 : 16, DIRS);
      placed.push(b);
      const ld = leaderOf(g, b);
      leaders.push(ld);
      const hi = opts.hi === g.engine;
      el(labels, "line", { ...ld, class: `leader${hi ? " hi" : ""}` });
      el(labels, "rect", { x: b.x, y: b.y, width: b.w, height: b.h, class: "label-bg" });
      el(labels, "text", { x: b.x + 5, y: b.y + 13, class: "t-name" }, name);
      el(labels, "text", { x: b.x + 5, y: b.y + 27, class: hi ? "t-verm-b" : "t-val" }, vals);
    }
    if (opts.hi) {
      for (const g of groups.filter((q) => !q.active && q.engine === opts.hi)) {
        const t = g.members.map((p) => configText(p).replace(/^(B\+Tree|Leveled|Tiered) /, "")).join(" = ");
        const w = t.length * 6.1 + 6;
        const b = place(g, w, 13, 4, [[1, 0], [-1, 0], [1, -1], [1, 1], [-1, -1], [-1, 1], [0, -1], [0, 1]]);
        placed.push(b);
        el(labels, "text", { x: b.x + 3, y: b.y + 10, class: "t-verm" }, t);
      }
    }

    const placedBadges: Box[] = [];
    for (const g of groups) {
      const cands = badgeCands.get(g.key);
      const node = this.nodes.get(g.key);
      if (!cands || !node) continue;
      const score = (b: Box, i: number) => {
        let sc = i;
        if (!inside(b)) sc += 40;
        for (const o of placed) if (overlap(b, o)) sc += 100;
        for (const o of leaders) if (segHitsBox(o, pad(b, 1.5))) sc += 100;
        for (const o of obst) if (overlap(b, o)) sc += 10;
        for (const o of placedBadges) if (overlap(pad(b, 1), o)) sc += 100;
        return sc;
      };
      let best = cands[0] as Box;
      let bestS = Infinity;
      cands.forEach((b, i) => {
        const sc = score(b, i);
        if (sc < bestS) {
          bestS = sc;
          best = b;
        }
      });
      placedBadges.push(best);
      el(node, "rect", { x: best.x, y: best.y, width: best.w, height: best.h, class: "badge-bg" });
      el(node, "text", { x: best.x + 2, y: best.y + 9.5, class: "t-badge" }, `×${g.members.length}`);
    }

    // Keep focus and selection across re-renders.
    const keep = opts.selectedKey && this.nodes.has(opts.selectedKey) ? opts.selectedKey : null;
    this.select(keep, false);
    if (hadFocus && this.nodes.has(hadFocus)) this.nodes.get(hadFocus)?.focus();
    else if (hadFocus) this.nodes.get(this.order[0] ?? "")?.focus();

    return {
      groups,
      frontier,
      plotted: pts.length,
      excluded,
      missing,
      nd3: all.filter((p) => p.on_pareto_3d).length,
      xName,
      yName,
    };
  }

  private accessibleName(g: PointGroup, xm: Metric, ym: Metric, sm: Metric, kind: RafKind): string {
    const v = (p: ParetoPoint) => [xm, ym, sm].map((mm) => `${metricName(mm, kind)} ${fmt(metricValue(p, mm, kind))}`).join(", ");
    const parts: string[] = [];
    if (g.active) {
      const e = ENGINES[g.engine];
      parts.push(`${e.family}, active engine, ${configText(g.rep)}: ${v(g.rep)}.`);
      const others = g.members.slice(1);
      if (others.length > 0) parts.push(`Same point as ${others.map((p) => `sweep config ${configText(p)}`).join(" and ")}.`);
    } else if (g.members.length === 1) {
      parts.push(`Sweep config ${configText(g.rep)}: ${v(g.rep)}.`);
    } else {
      parts.push(`${g.members.length} sweep configs at one point: ${g.members.map((p) => `${configText(p)} (${v(p)})`).join("; ")}.`);
    }
    if (g.onFrontier) parts.push("On the 2D frontier.");
    if (g.members.length > 1) parts.push(`×${g.members.length} configurations at this point.`);
    return parts.join(" ");
  }
}

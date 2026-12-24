// Page & SSTable map: one square per 4 KiB page the three engines hold at the end of the trace.
//
// B+Tree pages are grouped by level (root first); each square fills from the bottom with the
// page's live bytes (cyanotype) and dead bytes (grey), leaving its free bytes empty. LSM
// SSTables are grouped by level; each SSTable is a run of data squares (filled with the
// table's live and obsolete/tombstone share), then its index page (ink) and filter page
// (hatched). All squares of one kind are a single <path>, so even 1,000 pages cost a handful
// of nodes. The map is one listbox tab stop: arrow keys move the selection, and a single
// visually hidden option carries the selected item's name with aria-posinset/aria-setsize.

import { ENGINES, type BTreePageInfo, type EngineKey, type LabRunResult, type SstInfo } from "./types.js";

/** SAF to 2 decimals, or "—" when it is undefined (no live data at the end of the trace). */
const safText = (v: number | null): string => (v === null ? "—" : v.toFixed(2));

const NS = "http://www.w3.org/2000/svg";
const PAGE = 4096;

export type MapItem =
  | { kind: "page"; engine: "btree"; level: number; levelName: string; page: BTreePageInfo; row: number; cells: Cell[] }
  | { kind: "sst"; engine: "leveled" | "tiered"; level: number; levelName: string; sst: SstInfo; row: number; cells: Cell[] };

interface Cell {
  x: number;
  y: number;
}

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

const int = (n: number) => Math.round(n).toLocaleString("en-US");
const r1 = (n: number) => String(Math.round(n * 10) / 10);

function btreeLevelName(level: number, top: number): string {
  if (level === 0) return top === 0 ? "root leaf" : "leaf";
  return level === top ? "root" : `inner ${level}`;
}

/** Plain-language name of a map item, used for the listbox option and announcements. */
export function itemName(it: MapItem): string {
  if (it.kind === "page") {
    const p = it.page;
    return `B+Tree ${it.levelName} page p${p.page_id}: ${p.slot_count} slots, ${int(p.live_bytes)} live, ${int(p.dead_bytes)} dead, ${int(p.free_bytes)} free bytes`;
  }
  const s = it.sst;
  const eng = ENGINES[it.engine].name;
  return `${eng} ${it.levelName} SSTable #${s.sst_id}: ${s.total_pages} pages, ${int(s.entry_count)} entries, ${int(s.tombstone_entries)} tombstones, filter ${s.filter_kind}`;
}

export class PageMap {
  private items: MapItem[] = [];
  private sel = 0;
  private rowsY: number[] = [];
  private s = 8;
  private pitch = 10;

  constructor(
    private readonly svg: SVGSVGElement,
    private readonly wrap: HTMLElement,
    private readonly box: HTMLElement,
    private readonly opt: HTMLElement,
    private readonly onSelect: (it: MapItem, user: boolean) => void,
  ) {
    box.addEventListener("keydown", (e) => this.onKey(e));
    box.addEventListener("click", (e) => {
      const r = this.svg.getBoundingClientRect();
      const i = this.hit(e.clientX - r.left, e.clientY - r.top);
      if (i >= 0) this.select(i, true);
      box.focus();
    });
  }

  get count(): number {
    return this.items.length;
  }

  get selected(): MapItem | null {
    return this.items[this.sel] ?? null;
  }

  get selectedIndex(): number {
    return this.sel;
  }

  render(run: LabRunResult, keep: boolean): void {
    const prev = keep ? this.selected : null;
    const W = Math.max(260, Math.round(this.wrap.clientWidth));
    const mob = W < 560;
    this.s = mob ? 6 : 9;
    this.pitch = mob ? 7.5 : 11.5;
    const s = this.s;
    const pitch = this.pitch;
    const lw = mob ? 70 : 84;
    const cols = Math.max(8, Math.floor((W - lw) / pitch));
    const svg = this.svg;
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    const defs = el(svg, "defs", {});
    const pat = el(defs, "pattern", { id: "hm-hatch", patternUnits: "userSpaceOnUse", width: 3, height: 3 });
    el(pat, "path", { d: "M-1,1L1,-1M0,3L3,0M2,4L4,2", class: "hm-hatch" });

    const items: MapItem[] = [];
    const rowsY: number[] = [];
    let y = 0;
    let row = -1;
    const g = el(svg, "g", {});
    const d = { cell: "", live: "", dead: "", index: "", filter: "" };
    const sq = (x: number, yy: number) => `M${r1(x)},${r1(yy)}h${s}v${s}h-${s}z`;
    const bar = (x: number, yy: number, from: number, frac: number) => {
      // Fill a bottom-up fraction [from, from + frac) of the square.
      if (frac <= 0.001) return "";
      const h0 = Math.min(s, s * from);
      const h1 = Math.min(s, s * (from + frac));
      const hh = Math.max(0.6, h1 - h0);
      return `M${r1(x)},${r1(yy + s - h0 - hh)}h${s}v${r1(hh)}h-${s}z`;
    };

    const section = (key: EngineKey, pages: number, extra: string) => {
      if (y > 0) {
        el(g, "line", { x1: 0, x2: W, y1: y + 5, y2: y + 5, class: "s-grid" });
        y += 14;
      }
      el(g, "text", { x: 0, y: y + 12, class: "t-name" }, ENGINES[key].family);
      el(g, "text", { x: W, y: y + 12, "text-anchor": "end", class: "t-val" }, `${int(pages)} pages${extra}`);
      y += 22;
    };
    const levelRow = (label: string, n: number, place: (slot: (i: number) => Cell, nextRow: () => void) => number) => {
      el(g, "text", { x: 0, y: y + s - 0.5, class: "t-small" }, label);
      let lastRow = -1;
      const slot = (i: number): Cell => {
        const rr = Math.floor(i / cols);
        if (rr !== lastRow) {
          row += 1;
          rowsY.push(y + rr * pitch);
          lastRow = rr;
        }
        return { x: lw + (i % cols) * pitch, y: y + rr * pitch };
      };
      if (n === 0) {
        el(g, "line", { x1: lw, x2: lw + 40, y1: y + s / 2, y2: y + s / 2, class: "frontier-ext" });
        y += pitch + 6;
        return;
      }
      const used = place(slot, () => undefined);
      y += Math.max(1, Math.ceil(used / cols)) * pitch + 6;
    };

    // B+Tree: root first.
    const bt = run.btree.btree_pages;
    const top = bt.reduce((m, p) => Math.max(m, p.level), 0);
    section("btree", bt.length, ` · height ${run.btree.tree_height} · SAF ${safText(run.btree.saf)}`);
    for (let lv = top; lv >= 0; lv--) {
      const pages = bt.filter((p) => p.level === lv).sort((a, b) => (a.min_key < b.min_key ? -1 : a.min_key > b.min_key ? 1 : a.page_id - b.page_id));
      const name = btreeLevelName(lv, top);
      levelRow(`${name} ${pages.length}`, pages.length, (slot) => {
        pages.forEach((p, i) => {
          const c = slot(i);
          d.cell += sq(c.x, c.y);
          const live = p.live_bytes / PAGE;
          const dead = p.dead_bytes / PAGE;
          d.live += bar(c.x, c.y, 0, live);
          d.dead += bar(c.x, c.y, live, dead);
          items.push({ kind: "page", engine: "btree", level: lv, levelName: name, page: p, row, cells: [c] });
        });
        return pages.length;
      });
    }
    // LSMs: level by level, SSTables in key order, one empty slot between tables.
    for (const key of ["leveled", "tiered"] as const) {
      const res = run[key];
      const ssts = res.sstables;
      const total = ssts.reduce((a, t) => a + t.total_pages, 0);
      section(key, total, ` · ${ssts.length} SSTables · SAF ${safText(res.saf)}`);
      const levels = Math.max(res.level_pages.length, ...ssts.map((t) => t.level + 1));
      for (let lv = 0; lv < levels; lv++) {
        const list = ssts.filter((t) => t.level === lv).sort((a, b) => (a.min_key < b.min_key ? -1 : a.min_key > b.min_key ? 1 : a.sst_id - b.sst_id));
        const name = key === "leveled" ? `L${lv}` : `tier ${lv}`;
        const pages = list.reduce((a, t) => a + t.total_pages, 0);
        levelRow(`${name} ${pages}`, list.length, (slot) => {
          let i = 0;
          for (const t of list) {
            const cells: Cell[] = [];
            const startRow = row;
            const cap = Math.max(1, t.data_pages) * PAGE;
            const live = t.live_bytes / cap;
            const dead = Math.min(1 - Math.min(1, live), (t.obsolete_bytes + t.tombstone_bytes) / cap);
            let firstRow = -1;
            for (let k = 0; k < t.total_pages; k++) {
              const c = slot(i++);
              if (firstRow < 0) firstRow = row;
              cells.push(c);
              d.cell += sq(c.x, c.y);
              if (k < t.data_pages) {
                d.live += bar(c.x, c.y, 0, Math.min(1, live));
                d.dead += bar(c.x, c.y, Math.min(1, live), dead);
              } else if (k < t.data_pages + t.index_pages) {
                d.index += `M${r1(c.x + 1.5)},${r1(c.y + 1.5)}h${s - 3}v${s - 3}h-${s - 3}z`;
              } else {
                d.filter += sq(c.x, c.y);
              }
            }
            items.push({ kind: "sst", engine: key, level: lv, levelName: name, sst: t, row: firstRow < 0 ? startRow : firstRow, cells });
            i += 1;
          }
          return i - 1;
        });
      }
    }
    el(g, "path", { d: d.cell, class: "hm-cell" });
    if (d.live) el(g, "path", { d: d.live, class: "hm-live" });
    if (d.dead) el(g, "path", { d: d.dead, class: "hm-dead" });
    if (d.index) el(g, "path", { d: d.index, class: "hm-index" });
    if (d.filter) el(g, "path", { d: d.filter, class: "hm-filter", fill: "url(#hm-hatch)" });
    el(g, "path", { d: "", class: "hm-sel", id: "hm-sel" });
    const H = Math.ceil(y);
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    svg.setAttribute("width", String(W));
    svg.setAttribute("height", String(H));
    this.box.style.height = `${H}px`;
    this.items = items;
    this.rowsY = rowsY;
    let idx = 0;
    if (prev) {
      const same = items.findIndex((it) => it.kind === prev.kind && it.engine === prev.engine && (it.kind === "page" ? prev.kind === "page" && it.page.page_id === prev.page.page_id : prev.kind === "sst" && it.sst.sst_id === prev.sst.sst_id));
      if (same >= 0) idx = same;
    }
    this.select(idx, false);
  }

  private hit(px: number, py: number): number {
    const s = this.s;
    let best = -1;
    let bd = Infinity;
    this.items.forEach((it, i) => {
      for (const c of it.cells) {
        const dx = Math.max(c.x - px, 0, px - (c.x + s));
        const dy = Math.max(c.y - py, 0, py - (c.y + s));
        const dd = dx * dx + dy * dy;
        if (dd < bd) {
          bd = dd;
          best = i;
        }
      }
    });
    return bd <= this.pitch * this.pitch ? best : -1;
  }

  select(i: number, user: boolean): void {
    const it = this.items[i];
    if (!it) return;
    this.sel = i;
    const s = this.s;
    const path = this.svg.querySelector("#hm-sel");
    if (path) path.setAttribute("d", it.cells.map((c) => `M${r1(c.x - 1.5)},${r1(c.y - 1.5)}h${s + 3}v${s + 3}h-${s + 3}z`).join(""));
    this.opt.textContent = itemName(it);
    this.opt.setAttribute("aria-posinset", String(i + 1));
    this.opt.setAttribute("aria-setsize", String(this.items.length));
    this.box.setAttribute("data-sel", String(i));
    this.onSelect(it, user);
  }

  private onKey(e: KeyboardEvent): void {
    const n = this.items.length;
    if (n === 0) return;
    const cur = this.items[this.sel];
    if (!cur) return;
    let next = -1;
    const cx = (it: MapItem) => (it.cells[0]?.x ?? 0);
    const inRow = (r: number) => this.items.map((it, i) => ({ it, i })).filter((o) => o.it.cells.some((c) => Math.abs(c.y - (this.rowsY[r] ?? -1)) < 0.5));
    switch (e.key) {
      case "ArrowRight":
        next = Math.min(n - 1, this.sel + 1);
        break;
      case "ArrowLeft":
        next = Math.max(0, this.sel - 1);
        break;
      case "ArrowDown":
      case "ArrowUp": {
        const curY = cur.cells[0]?.y ?? 0;
        const r0 = this.rowsY.findIndex((ry) => Math.abs(ry - curY) < 0.5);
        const dir = e.key === "ArrowDown" ? 1 : -1;
        for (let r = r0 + dir; r >= 0 && r < this.rowsY.length; r += dir) {
          const cand = inRow(r);
          if (cand.length === 0) continue;
          const x0 = cx(cur);
          let best = cand[0];
          for (const o of cand) if (best && Math.abs(cx(o.it) - x0) < Math.abs(cx(best.it) - x0)) best = o;
          if (best) next = best.i;
          break;
        }
        if (next < 0) next = this.sel;
        break;
      }
      case "Home":
        next = 0;
        break;
      case "End":
        next = n - 1;
        break;
      case "PageDown":
      case "PageUp": {
        const dir = e.key === "PageDown" ? 1 : -1;
        let i = this.sel;
        while (i + dir >= 0 && i + dir < n && this.items[i + dir]?.engine === cur.engine) i += dir;
        next = Math.max(0, Math.min(n - 1, i + dir));
        if (dir < 0) {
          const eng = this.items[next]?.engine;
          while (next > 0 && this.items[next - 1]?.engine === eng) next -= 1;
        }
        break;
      }
      default:
        return;
    }
    e.preventDefault();
    if (next !== this.sel) this.select(next, true);
  }
}

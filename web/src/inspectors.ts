// The four inspectors below the frontier (a WAI-ARIA tablist with roving tabindex):
//   A. Page & SSTable map      B. Filter lab      C. Workload & engine mixer      D. Ledger
// plus the Method drawer with the write-ahead-log setting. Only the open panel keeps its
// heavy content (map, chart, table rows) in the DOM, so the page stays well under 1,500
// elements whichever panel is open.

import { LabCallError, type LabWasm } from "./wasm_bridge.js";
import { PageMap, itemName, type MapItem } from "./heatmap_svg.js";
import { drawFilterChart, pct } from "./filter_svg.js";
import {
  ENGINES,
  ENGINE_KEYS,
  ENGINE_OF_KIND,
  type EngineKey,
  type FilterProbeResult,
  type KeyProbeResult,
  type LabConfig,
  type RunBundle,
  type StorageEvent,
} from "./types.js";

export type TabName = "pages" | "filter" | "mixer" | "ledger";
export const TABS: readonly TabName[] = ["pages", "filter", "mixer", "ledger"];

export interface InspectorHost {
  wasm(): LabWasm | null;
  bundle(): RunBundle | null;
  /** Run all three engines and the sweep with this config; resolves false if it failed. */
  run(cfg: LabConfig): Promise<boolean>;
  announce(msg: string): void;
  onTab(tab: TabName): void;
}

function $(id: string): HTMLElement {
  const e = document.getElementById(id);
  if (!e) throw new Error(`missing #${id}`);
  return e;
}

function h<K extends keyof HTMLElementTagNameMap>(parent: Element | null, tag: K, cls?: string | null, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  if (parent) parent.appendChild(e);
  return e;
}

const int = (n: number) => Math.round(n).toLocaleString("en-US");
const nextPaint = () => new Promise<void>((r) => requestAnimationFrame(() => setTimeout(r, 0)));

function errorParts(e: unknown): { code: string; message: string } {
  if (e instanceof LabCallError) return { code: e.code, message: e.message };
  if (e instanceof Error) return { code: e.name || "ERROR", message: e.message };
  return { code: "ERROR", message: String(e) };
}

/** Base URL of this page without its query (works for http(s) and file:). */
export function pageBase(): string {
  return window.location.href.split(/[?#]/)[0] ?? "";
}

// ------------------------------------------------------------------ mixer fields

type NumKey =
  | "seed"
  | "ops"
  | "key_space"
  | "zipf_theta"
  | "put_weight"
  | "get_weight"
  | "scan_weight"
  | "delete_weight"
  | "scan_limit"
  | "value_bytes"
  | "fill_factor"
  | "buffer_pool_pages"
  | "memtable_pages"
  | "size_ratio"
  | "l0_trigger"
  | "bits_per_key";

interface NumField {
  type: "num";
  key: NumKey;
  label: string;
  unit: string;
  min: number;
  max: number;
  step: number;
  /** Weights are fractions in the config and percent in the form. */
  pct?: boolean;
  slider: boolean;
  set: "work" | "eng";
}

interface SelField {
  type: "sel";
  key: "distribution" | "filter_kind";
  label: string;
  options: [string, string][];
  set: "work" | "eng";
}

type Field = NumField | SelField;

const FIELDS: readonly Field[] = [
  { type: "num", key: "seed", label: "Seed", unit: "", min: 0, max: 9007199254740991, step: 1, slider: false, set: "work" },
  { type: "num", key: "ops", label: "Operations", unit: "ops", min: 100, max: 12000, step: 100, slider: true, set: "work" },
  { type: "num", key: "key_space", label: "Key space", unit: "keys", min: 16, max: 65536, step: 16, slider: true, set: "work" },
  { type: "sel", key: "distribution", label: "Key distribution", options: [["uniform", "Uniform"], ["zipfian", "Zipfian"], ["sequential", "Sequential"], ["rolling_queue", "Rolling queue"]], set: "work" },
  { type: "num", key: "zipf_theta", label: "Zipf theta", unit: "", min: 0, max: 1.5, step: 0.01, slider: true, set: "work" },
  { type: "num", key: "put_weight", label: "PUT", unit: "%", min: 0, max: 100, step: 1, pct: true, slider: true, set: "work" },
  { type: "num", key: "get_weight", label: "GET", unit: "%", min: 0, max: 100, step: 1, pct: true, slider: true, set: "work" },
  { type: "num", key: "scan_weight", label: "SCAN", unit: "%", min: 0, max: 100, step: 1, pct: true, slider: true, set: "work" },
  { type: "num", key: "delete_weight", label: "DELETE", unit: "%", min: 0, max: 100, step: 1, pct: true, slider: true, set: "work" },
  { type: "num", key: "scan_limit", label: "Scan limit", unit: "keys", min: 1, max: 256, step: 1, slider: true, set: "work" },
  { type: "num", key: "value_bytes", label: "Value size", unit: "B", min: 16, max: 1024, step: 16, slider: true, set: "work" },
  { type: "num", key: "fill_factor", label: "B+Tree fill factor", unit: "%", min: 50, max: 100, step: 1, slider: true, set: "eng" },
  { type: "num", key: "buffer_pool_pages", label: "Buffer pool", unit: "pages", min: 0, max: 512, step: 1, slider: true, set: "eng" },
  { type: "num", key: "memtable_pages", label: "MemTable", unit: "pages", min: 4, max: 64, step: 1, slider: true, set: "eng" },
  { type: "num", key: "size_ratio", label: "LSM size ratio T", unit: "×", min: 2, max: 12, step: 1, slider: true, set: "eng" },
  { type: "num", key: "l0_trigger", label: "L0 compaction trigger", unit: "SSTs", min: 2, max: 16, step: 1, slider: true, set: "eng" },
  { type: "sel", key: "filter_kind", label: "LSM filter", options: [["ribbon", "Ribbon"], ["bloom", "Bloom"], ["none", "None"]], set: "eng" },
  { type: "num", key: "bits_per_key", label: "Filter bits per key", unit: "bits", min: 0, max: 16, step: 1, slider: true, set: "eng" },
];

// ------------------------------------------------------------------ ledger helpers

const KIND_NAME: Record<string, string> = {
  leaf_split: "leaf split",
  internal_split: "inner split",
  root_split: "root split",
  memtable_flush: "flush",
  leveled_compaction: "compaction",
  tiered_compaction: "compaction",
  leaf_merge: "leaf merge",
};

function levelsText(e: StorageEvent): string {
  const eng = ENGINE_OF_KIND[e.engine];
  if (eng === "btree") return e.src_level === 0 ? "leaf" : `inner ${e.src_level}`;
  const p = eng === "leveled" ? "L" : "T";
  if (e.kind === "memtable_flush") return `mem → ${p}${e.dst_level}`;
  return `${p}${e.src_level} → ${p}${e.dst_level}`;
}

const LEDGER_PAGE = 20;

// ------------------------------------------------------------------ inspectors

export class Inspectors {
  private tab: TabName = "pages";
  private map: PageMap;
  private rendered = new Set<TabName>();
  private filterRows: FilterProbeResult[] = [];
  private filterKey = "";
  private filterBusy = false;
  private probeBpk: number | null = null;
  private lastProbe: KeyProbeResult | null = null;
  private ledgerEng: "all" | EngineKey = "all";
  private ledgerPage = 0;
  private fieldEls = new Map<string, { num: HTMLInputElement | HTMLSelectElement; range: HTMLInputElement | null; wrap: HTMLElement }>();

  constructor(private readonly host: InspectorHost) {
    this.map = new PageMap($("hm-svg") as unknown as SVGSVGElement, $("hm-wrap"), $("hm-map"), $("hm-opt"), (it, user) => this.showItem(it, user));
    this.wireTabs();
    this.buildMixer();
    this.wireFilter();
    this.wireLedger();
    this.wireMethod();
    let pending = false;
    const ro = new ResizeObserver(() => {
      if (pending) return;
      pending = true;
      requestAnimationFrame(() => {
        pending = false;
        this.rendered.delete(this.tab);
        this.renderTab(true);
      });
    });
    ro.observe($("insp-tabs"));
  }

  get activeTab(): TabName {
    return this.tab;
  }

  /** A new run finished: refresh the open panel and mark the others stale. */
  update(b: RunBundle): void {
    this.rendered.clear();
    this.syncMixer(b.config);
    this.syncMethod(b);
    const seedKey = `${b.config.seed >>> 0}`;
    if (seedKey !== this.filterKey) this.filterRows = [];
    this.renderTab(false);
  }

  // ---------------------------------------------------------------- tabs

  private wireTabs(): void {
    const tabs = TABS.map((t) => $(`tab-${t}`));
    tabs.forEach((btn, i) => {
      btn.addEventListener("click", () => this.select(TABS[i] ?? "pages", false));
      btn.addEventListener("keydown", (e) => {
        let j = -1;
        if (e.key === "ArrowRight") j = (i + 1) % tabs.length;
        else if (e.key === "ArrowLeft") j = (i - 1 + tabs.length) % tabs.length;
        else if (e.key === "Home") j = 0;
        else if (e.key === "End") j = tabs.length - 1;
        if (j < 0) return;
        e.preventDefault();
        this.select(TABS[j] ?? "pages", true);
      });
    });
  }

  select(tab: TabName, focus: boolean): void {
    const changed = tab !== this.tab;
    this.tab = tab;
    for (const t of TABS) {
      const btn = $(`tab-${t}`);
      const on = t === tab;
      btn.setAttribute("aria-selected", String(on));
      btn.tabIndex = on ? 0 : -1;
      $(`panel-${t}`).hidden = !on;
      if (!on) this.clearHeavy(t);
    }
    if (focus) $(`tab-${tab}`).focus();
    this.renderTab(false);
    if (changed) this.host.onTab(tab);
  }

  private clearHeavy(t: TabName): void {
    this.rendered.delete(t);
    if (t === "pages") {
      const svg = $("hm-svg");
      while (svg.firstChild) svg.removeChild(svg.firstChild);
      $("hm-body").textContent = "";
    } else if (t === "filter") {
      const svg = $("fl-svg");
      for (const n of Array.from(svg.childNodes)) if (n.nodeName !== "title" && n.nodeName !== "desc") svg.removeChild(n);
      $("fl-body").textContent = "";
      $("fp-ex").textContent = "";
    } else if (t === "ledger") {
      $("lg-body").textContent = "";
    }
  }

  private renderTab(keepSel: boolean): void {
    const b = this.host.bundle();
    if (!b || this.rendered.has(this.tab)) return;
    this.rendered.add(this.tab);
    if (this.tab === "pages") this.renderPages(b, keepSel);
    else if (this.tab === "filter") void this.renderFilter(b);
    else if (this.tab === "ledger") this.renderLedger(b);
    else this.renderMixerMeta(b);
  }

  // ---------------------------------------------------------------- A. pages

  private renderPages(b: RunBundle, keepSel: boolean): void {
    const r = b.run;
    const bt = r.btree.btree_pages.length;
    const lv = r.leveled.sstables.reduce((a, t) => a + t.total_pages, 0);
    const tr = r.tiered.sstables.reduce((a, t) => a + t.total_pages, 0);
    $("hm-lede").textContent = `One square per 4 KiB page at the end of the trace: B+Tree ${int(bt)}, Leveled ${int(lv)} in ${r.leveled.sstables.length} SSTables, Tiered ${int(tr)} in ${r.tiered.sstables.length} SSTables; ${int(bt + lv + tr)} pages in all.`;
    this.map.render(r, keepSel);
  }

  private showItem(it: MapItem, user: boolean): void {
    const body = $("hm-body");
    body.textContent = "";
    const row = (k: string, v: string, cls?: string) => {
      const tr = h(body, "tr");
      const th = h(tr, "th", null, k);
      th.scope = "row";
      h(tr, "td", cls ?? null, v);
    };
    const share = (n: number, of: number) => `${int(n)} B · ${((100 * n) / Math.max(1, of)).toFixed(1)}%`;
    const b = this.host.bundle();
    if (it.kind === "page") {
      const p = it.page;
      $("hm-title").textContent = `B+Tree page p${p.page_id}`;
      row("Level", `${it.levelName} (level ${p.level})`);
      row("Slots", int(p.slot_count));
      row("Live bytes", share(p.live_bytes, 4096), "c-live");
      row("Dead bytes", share(p.dead_bytes, 4096));
      row("Free bytes", share(p.free_bytes, 4096));
      row("Splits", int(p.split_count));
      row("Reads · writes", `${int(p.read_heat)} · ${int(p.write_heat)}`);
      row("Key range", p.min_key || p.max_key ? `${p.min_key || "—"} … ${p.max_key || "—"}` : "empty");
    } else {
      const s = it.sst;
      const data = Math.max(1, s.data_pages) * 4096;
      $("hm-title").textContent = `${ENGINES[it.engine].name} SSTable #${s.sst_id}`;
      row("Level", it.levelName);
      row("Pages", `${s.data_pages} data + ${s.index_pages} index + ${s.filter_pages} filter = ${s.total_pages}`);
      row("Entries", `${int(s.entry_count)} · ${int(s.live_entries)} live · ${int(s.obsolete_entries)} obsolete · ${int(s.tombstone_entries)} tombstones`);
      row("Live bytes", share(s.live_bytes, data), "c-live");
      row("Obsolete bytes", share(s.obsolete_bytes, data));
      row("Tombstone bytes", share(s.tombstone_bytes, data));
      row("Key range", `${s.min_key} … ${s.max_key}`);
      row("Fence sample", s.fence_sample.length ? s.fence_sample.slice(0, 4).join(", ") + (s.fence_sample.length > 4 ? ` +${s.fence_sample.length - 4}` : "") : "—");
      const bpk = b ? b.config.bits_per_key : 0;
      row("Filter", s.filter_kind === "none" ? "none" : `${s.filter_kind} · ${int(s.filter_bytes)} B · ${bpk} bits/key · theory ${pct(s.filter_fpr_theoretical)}`);
      const fpr = s.filter_probes > 0 ? ` · measured ${pct(s.filter_false_positives / s.filter_probes)}` : "";
      row("Probes", `${int(s.filter_probes)} · ${int(s.filter_false_positives)} false positives${fpr}`);
    }
    document.body.setAttribute("data-hm-sel", `${it.kind}:${it.kind === "page" ? it.page.page_id : it.sst.sst_id}`);
    if (user) this.host.announce(itemName(it));
  }

  // ---------------------------------------------------------------- B. filter lab

  private wireFilter(): void {
    const sel = $("fp-bpk") as HTMLSelectElement;
    for (let b = 4; b <= 16; b++) {
      const o = h(sel, "option", null, String(b));
      o.value = String(b);
    }
    sel.value = "10";
    $("fl-run").addEventListener("click", () => {
      this.filterRows = [];
      const b = this.host.bundle();
      if (b) void this.renderFilter(b, true);
    });
    $("fp-form").addEventListener("submit", (e) => {
      e.preventDefault();
      this.probeOne();
    });
  }

  private filterParams(): { n: number; q: number } {
    return { n: Number(($("fl-n") as HTMLInputElement).value), q: Number(($("fl-q") as HTMLSelectElement).value) };
  }

  private async renderFilter(b: RunBundle, force = false): Promise<void> {
    const wasm = this.host.wasm();
    if (!wasm) return;
    const seed = b.config.seed >>> 0;
    const { n, q } = this.filterParams();
    const err = $("fl-err");
    if (this.filterRows.length === 0 || force) {
      if (this.filterBusy) return;
      this.filterBusy = true;
      err.hidden = true;
      $("fl-meta").textContent = "measuring…";
      $("fl-run").setAttribute("aria-busy", "true");
      const rows: FilterProbeResult[] = [];
      try {
        for (let bpk = 4; bpk <= 16; bpk++) {
          rows.push(wasm.probeFilter(n, q, bpk, seed));
          if (bpk % 4 === 0) await nextPaint();
        }
        this.filterRows = rows;
        this.filterKey = `${seed}`;
      } catch (e) {
        const { code, message } = errorParts(e);
        err.textContent = "";
        h(err, "b", null, `${code} · `);
        err.appendChild(document.createTextNode(message));
        err.hidden = false;
        $("fl-meta").textContent = "";
        this.filterRows = [];
        this.host.announce(`Filter lab rejected the input: ${message}`);
        return;
      } finally {
        this.filterBusy = false;
        $("fl-run").removeAttribute("aria-busy");
      }
      if (this.tab !== "filter") return;
      this.host.announce(`Filter lab measured ${rows.length} settings.`);
    }
    if (this.tab !== "filter") return;
    const rows = this.filterRows;
    const r0 = rows[0];
    if (!r0) return;
    $("fl-meta").textContent = `n = ${int(r0.n_keys)} keys · ${int(r0.n_probes)} absent probes per point · seed ${r0.seed}`;
    drawFilterChart($("fl-svg") as unknown as SVGSVGElement, $("fl-wrap"), rows, this.probeBpk);
    const at10 = rows.find((r) => r.bits_per_key === 10);
    $("fl-desc").textContent = at10
      ? `At 10 bits per key: Bloom ${pct(at10.filters[1]?.empirical_fpr ?? 0)} measured, Ribbon ${pct(at10.filters[2]?.empirical_fpr ?? 0)} measured, no filter 100%.`
      : "";
    const body = $("fl-body");
    body.textContent = "";
    for (const r of rows) {
      const [, bl, rb] = r.filters;
      if (!bl || !rb) continue;
      const tr = h(body, "tr");
      const th = h(tr, "th", null, String(r.bits_per_key));
      th.scope = "row";
      h(tr, "td", null, int(bl.false_positives));
      h(tr, "td", null, pct(bl.empirical_fpr));
      h(tr, "td", null, pct(bl.theoretical_fpr));
      h(tr, "td", null, rb.ribbon_solve_failed ? "—" : int(rb.false_positives));
      h(tr, "td", "c-live", rb.ribbon_solve_failed ? "solve failed" : pct(rb.empirical_fpr));
      h(tr, "td", null, rb.ribbon_solve_failed ? "—" : pct(rb.theoretical_fpr));
      h(tr, "td", null, `${int(bl.serialized_bytes)} / ${int(rb.serialized_bytes)}`);
    }
    $("fl-cap").textContent = `Measured and theoretical rates per bits per key · ${int(r0.n_keys)} keys, ${int(r0.n_probes)} absent probes each`;
    if (this.lastProbe) this.showExamples(this.lastProbe);
  }

  private normKey(raw: string): string {
    const t = raw.trim();
    if (/^\d{1,15}$/.test(t)) return `k${t.padStart(15, "0")}`;
    return t;
  }

  probeOne(): void {
    const wasm = this.host.wasm();
    const b = this.host.bundle();
    if (!wasm || !b) return;
    const input = $("fp-key") as HTMLInputElement;
    const key = this.normKey(input.value);
    const bpk = Number(($("fp-bpk") as HTMLSelectElement).value);
    const { n, q } = this.filterParams();
    const out = $("fp-out");
    out.textContent = "";
    let r: KeyProbeResult;
    try {
      r = wasm.probeKey(n, q, bpk, b.config.seed >>> 0, key);
    } catch (e) {
      const { code, message } = errorParts(e);
      const box = h(out, "p", "annot-err");
      h(box, "b", null, `${code} · `);
      box.appendChild(document.createTextNode(message));
      input.setAttribute("aria-invalid", "true");
      return;
    }
    input.removeAttribute("aria-invalid");
    if (key !== input.value) input.value = key;
    this.lastProbe = r;
    this.probeBpk = bpk;
    const head = h(out, "p", "fp-head");
    h(head, "code", null, r.key);
    head.appendChild(document.createTextNode(r.in_set ? ` is one of the ${int(r.n_keys)} inserted keys.` : ` is not in the set of ${int(r.n_keys)} keys.`));
    const tbl = h(out, "table", "kv fp-tbl");
    h(tbl, "caption", "sr", `Filter answers for ${r.key} at ${r.bits_per_key} bits per key`);
    const tb = h(tbl, "tbody");
    let fp = 0;
    for (const v of r.verdicts) {
      const tr = h(tb, "tr");
      const th = h(tr, "th", null, v.kind === "none" ? "None" : v.kind === "bloom" ? "Bloom" : "Ribbon");
      th.scope = "row";
      const td = h(tr, "td", v.maybe ? null : "c-live", v.maybe ? "maybe → read block" : "no → skip block");
      if (v.false_positive) {
        if (v.kind !== "none") fp += 1;
        h(td, "span", v.kind === "none" ? "fp-tag-q" : "fp-tag", v.kind === "none" ? " · wasted read" : " · false positive");
      }
    }
    out.setAttribute("data-fp", r.verdicts.filter((v) => v.false_positive && v.kind !== "none").map((v) => v.kind).join(",") || "none");
    out.setAttribute("data-in-set", String(r.in_set));
    this.showExamples(r);
    const b2 = this.host.bundle();
    if (b2 && this.tab === "filter" && this.filterRows.length) drawFilterChart($("fl-svg") as unknown as SVGSVGElement, $("fl-wrap"), this.filterRows, this.probeBpk);
    const says = r.verdicts.filter((v) => v.kind !== "none").map((v) => `${v.kind} ${v.maybe ? "maybe" : "no"}`).join(", ");
    this.host.announce(`${r.key}: ${r.in_set ? "present" : "absent"}; ${says}${fp ? `; ${fp} false positive${fp > 1 ? "s" : ""}` : ""}.`);
  }

  private showExamples(r: KeyProbeResult): void {
    const ex = $("fp-ex");
    ex.textContent = "";
    const add = (label: string, keys: string[]) => {
      if (!keys.length) return;
      const p = h(ex, "div", "fp-exrow");
      h(p, "span", "ctl-lab", label);
      for (const k of keys.slice(0, 2)) {
        const btn = h(p, "button", "btn btn-mono btn-key", k);
        btn.type = "button";
        btn.addEventListener("click", () => {
          ($("fp-key") as HTMLInputElement).value = k;
          this.probeOne();
        });
      }
    };
    add(`Bloom false positives at ${r.bits_per_key} bits`, r.bloom_fp_examples);
    add(`Ribbon false positives at ${r.bits_per_key} bits`, r.ribbon_fp_examples);
  }

  // ---------------------------------------------------------------- C. mixer

  private buildMixer(): void {
    for (const f of FIELDS) {
      const set = $(f.set === "work" ? "mx-work" : "mx-eng");
      const wrap = h(set, "div", "fld");
      const id = `mx-${f.key}`;
      const lab = h(wrap, "label", "fld-lab");
      lab.htmlFor = id;
      lab.id = `${id}-l`;
      lab.textContent = f.label;
      const ctl = h(wrap, "div", "fld-ctl");
      if (f.type === "sel") {
        const s = h(ctl, "select", "select select-sm");
        s.id = id;
        for (const [v, t] of f.options) {
          const o = h(s, "option", null, t);
          o.value = v;
        }
        this.fieldEls.set(f.key, { num: s, range: null, wrap });
        continue;
      }
      let range: HTMLInputElement | null = null;
      if (f.slider) {
        range = h(ctl, "input", "mx-range");
        range.type = "range";
        range.min = String(f.min);
        range.max = String(f.max);
        range.step = String(f.step);
        range.setAttribute("aria-labelledby", `${id}-l`);
        range.id = `${id}-r`;
      }
      const num = h(ctl, "input", "num-in");
      num.type = "number";
      num.id = id;
      num.min = String(f.min);
      num.max = String(f.max);
      num.step = f.step < 1 ? String(f.step) : "1";
      num.inputMode = f.step < 1 ? "decimal" : "numeric";
      const u = h(ctl, "span", "fld-unit", f.unit);
      u.setAttribute("aria-hidden", "true");
      if (range) {
        const r = range;
        r.addEventListener("input", () => {
          num.value = r.value;
          this.clearFieldError(f.key);
        });
        num.addEventListener("input", () => {
          const v = Number(num.value);
          if (num.value.trim() !== "" && Number.isFinite(v)) r.value = String(v);
          this.clearFieldError(f.key);
        });
      } else {
        num.addEventListener("input", () => this.clearFieldError(f.key));
      }
      this.fieldEls.set(f.key, { num, range, wrap });
    }
    $("mx-form").addEventListener("submit", (e) => {
      e.preventDefault();
      void this.runMix();
    });
    $("mx-reset").addEventListener("click", () => {
      const b = this.host.bundle();
      if (b) {
        this.syncMixer(b.preset.config);
        this.showMixError(null);
        $("mx-status").textContent = `Fields reset to ${b.preset.name}; press Run to apply.`;
      }
    });
    $("mx-copy").addEventListener("click", () => void this.copySeed());
  }

  private syncMixer(c: LabConfig): void {
    for (const f of FIELDS) {
      const els = this.fieldEls.get(f.key);
      if (!els) continue;
      const raw = c[f.key];
      const v = f.type === "num" && f.pct ? String(Math.round(Number(raw) * 10000) / 100) : String(raw);
      els.num.value = v;
      if (els.range) els.range.value = v;
      this.clearFieldError(f.key);
    }
  }

  private clearFieldError(key: string): void {
    const els = this.fieldEls.get(key);
    if (!els) return;
    els.num.removeAttribute("aria-invalid");
    els.num.removeAttribute("aria-describedby");
    els.wrap.classList.remove("fld-bad");
  }

  /** Read the form into a config on top of the current run (keeps WAL and other settings). */
  readMix(base: LabConfig): LabConfig {
    const cfg: Record<string, unknown> = { ...base };
    for (const f of FIELDS) {
      const els = this.fieldEls.get(f.key);
      if (!els) continue;
      const s = els.num.value.trim();
      if (f.type === "sel") {
        cfg[f.key] = s;
        continue;
      }
      // Empty or malformed text becomes null so the module reports it instead of guessing.
      const v = s === "" ? null : Number(s);
      cfg[f.key] = v === null || !Number.isFinite(v) ? null : f.pct ? v / 100 : v;
    }
    return cfg as unknown as LabConfig;
  }

  private showMixError(e: { code: string; message: string } | null, fields: Field[] = []): void {
    const box = $("mx-err");
    box.textContent = "";
    if (!e) {
      box.hidden = true;
      return;
    }
    h(box, "b", null, `Rejected by the engine · ${e.code}`);
    h(box, "span", null, e.message);
    if (fields.length) h(box, "span", "mx-err-f", ` Check: ${fields.map((f) => f.label).join(", ")}.`);
    box.hidden = false;
    for (const f of fields) {
      const els = this.fieldEls.get(f.key);
      if (!els) continue;
      els.num.setAttribute("aria-invalid", "true");
      els.num.setAttribute("aria-describedby", "mx-err");
      els.wrap.classList.add("fld-bad");
    }
  }

  async runMix(): Promise<void> {
    const wasm = this.host.wasm();
    const b = this.host.bundle();
    if (!wasm || !b) return;
    for (const f of FIELDS) this.clearFieldError(f.key);
    const cfg = this.readMix(b.config);
    try {
      wasm.encodeUrl(cfg); // full Config::validate() in the module
    } catch (e) {
      const parts = errorParts(e);
      // Find the fields that are rejected on their own, against the last valid config.
      const bad: Field[] = [];
      for (const f of FIELDS) {
        const one = { ...b.config, [f.key]: (cfg as unknown as Record<string, unknown>)[f.key] } as LabConfig;
        try {
          wasm.encodeUrl(one);
        } catch {
          bad.push(f);
        }
      }
      this.showMixError(parts, bad);
      $("mx-status").textContent = "";
      document.body.setAttribute("data-mix-error", parts.code);
      this.host.announce(`Not run. ${parts.code}: ${parts.message}`);
      const first = bad[0] ? this.fieldEls.get(bad[0].key)?.num : null;
      first?.focus();
      return;
    }
    document.body.removeAttribute("data-mix-error");
    this.showMixError(null);
    $("mx-status").textContent = "running…";
    const ok = await this.host.run(cfg);
    const nb = this.host.bundle();
    $("mx-status").textContent = ok && nb ? `ran in ${Math.round(nb.runMs + nb.sweepMs)} ms` : "run failed";
  }

  private renderMixerMeta(b: RunBundle): void {
    $("mx-digest").textContent = `This run: n = ${int(b.run.ops_executed)} ops · seed ${b.config.seed} · digest ${b.run.digest_sha256}`;
  }

  seedUrl(b: RunBundle): string {
    const wasm = this.host.wasm();
    if (!wasm) return "";
    return `${pageBase()}?${wasm.encodeUrl(b.config)}`;
  }

  private async copySeed(): Promise<void> {
    const b = this.host.bundle();
    if (!b) return;
    let url: string;
    try {
      url = this.seedUrl(b);
    } catch (e) {
      this.showMixError(errorParts(e));
      return;
    }
    const box = $("mx-url-box");
    const field = $("mx-url") as HTMLInputElement;
    field.value = url;
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.writeText !== "function") throw new Error("no clipboard");
      await navigator.clipboard.writeText(url);
      box.hidden = true;
      $("mx-status").textContent = "Seed URL copied.";
      this.host.announce("Seed URL copied to the clipboard.");
    } catch {
      box.hidden = false;
      field.focus();
      field.select();
      $("mx-status").textContent = "";
      this.host.announce("The clipboard is not available; the seed URL is selected in the field below.");
    }
  }

  // ---------------------------------------------------------------- D. ledger

  private wireLedger(): void {
    const sel = $("lg-eng") as HTMLSelectElement;
    sel.addEventListener("change", () => {
      this.ledgerEng = sel.value as "all" | EngineKey;
      this.ledgerPage = 0;
      const b = this.host.bundle();
      if (b) this.renderLedger(b);
      const n = b ? this.ledgerRows(b).length : 0;
      this.host.announce(`${n} ledger entries${this.ledgerEng === "all" ? "" : ` for ${ENGINES[this.ledgerEng].name}`}.`);
    });
    $("lg-prev").addEventListener("click", () => this.ledgerStep(-1));
    $("lg-next").addEventListener("click", () => this.ledgerStep(1));
    $("lg-export").addEventListener("click", () => this.exportJson());
  }

  private ledgerRows(b: RunBundle): StorageEvent[] {
    const f = this.ledgerEng;
    return f === "all" ? b.run.events : b.run.events.filter((e) => ENGINE_OF_KIND[e.engine] === f);
  }

  private ledgerStep(d: number): void {
    const b = this.host.bundle();
    if (!b) return;
    const pages = Math.max(1, Math.ceil(this.ledgerRows(b).length / LEDGER_PAGE));
    this.ledgerPage = Math.max(0, Math.min(pages - 1, this.ledgerPage + d));
    this.renderLedger(b);
    this.host.announce($("lg-pos").textContent ?? "");
  }

  private renderLedger(b: RunBundle): void {
    const rows = this.ledgerRows(b);
    const pages = Math.max(1, Math.ceil(rows.length / LEDGER_PAGE));
    this.ledgerPage = Math.min(this.ledgerPage, pages - 1);
    const from = this.ledgerPage * LEDGER_PAGE;
    const slice = rows.slice(from, from + LEDGER_PAGE);
    const body = $("lg-body");
    body.textContent = "";
    for (const e of slice) {
      const eng = ENGINE_OF_KIND[e.engine];
      const tr = h(body, "tr");
      const th = h(tr, "th", null, int(e.op_idx));
      th.scope = "row";
      h(tr, "td", "lg-eng", ENGINES[eng].name);
      h(tr, "td", null, KIND_NAME[e.kind] ?? e.kind.replace(/_/g, " "));
      h(tr, "td", null, levelsText(e));
      h(tr, "td", "lg-runs", `${e.inputs} → ${e.outputs}`);
      h(tr, "td", null, int(e.pages_read));
      h(tr, "td", null, int(e.pages_written));
      h(tr, "td", null, int(e.pages_dirtied));
      h(tr, "td", e.tombstones_dropped > 0 ? "c-live" : null, int(e.tombstones_dropped));
      h(tr, "td", "lg-detail", e.detail);
    }
    const pos = rows.length ? `${from + 1}–${from + slice.length} of ${rows.length}` : "0 of 0";
    $("lg-pos").textContent = pos;
    ($("lg-prev") as HTMLButtonElement).disabled = this.ledgerPage === 0;
    ($("lg-next") as HTMLButtonElement).disabled = this.ledgerPage >= pages - 1;
    const engName = this.ledgerEng === "all" ? "all engines" : ENGINES[this.ledgerEng].name;
    $("lg-cap").textContent = `Ledger, ${engName}: entries ${pos}`;
    const all = b.run.events;
    const last = all[all.length - 1];
    const capped = all.length >= 240 && last && last.op_idx < b.run.ops_executed;
    const sums = rows.reduce((a, e) => ({ r: a.r + e.pages_read, w: a.w + e.pages_written, d: a.d + e.pages_dirtied, t: a.t + e.tombstones_dropped }), { r: 0, w: 0, d: 0, t: 0 });
    const engs = this.ledgerEng === "all" ? ENGINE_KEYS : [this.ledgerEng];
    const total = engs.map((k) => `${ENGINES[k].name} ${int(b.run[k].stats.physical_pages_written)}`).join(", ");
    $("lg-note").textContent =
      `${int(rows.length)} entries for ${engName}: ${int(sums.r)} pages read and ${int(sums.w)} pages written while the events ran, ${int(sums.d)} pages dirtied, ${int(sums.t)} tombstones dropped. ` +
      `Flushes and compactions write their SSTables at once; a B+Tree split or merge only dirties pages in the buffer pool, which are written back later (on eviction, at a checkpoint or at the end) and counted in WAF then. ` +
      `Data pages written over the whole trace (the WAF data-only numerator): ${total}.` +
      (capped && last ? ` The ledger keeps the first ${all.length} events of the trace (to op ${int(last.op_idx)} of ${int(b.run.ops_executed)}); the scorecard totals cover the whole trace.` : "");
    $("lg-lede").textContent = `Every split, flush and compaction in the order it happened, with its page cost · ${b.preset.name}, seed ${b.config.seed}.`;
    document.body.setAttribute("data-ledger-rows", String(rows.length));
  }

  private exportJson(): void {
    const b = this.host.bundle();
    const wasm = this.host.wasm();
    if (!b || !wasm) return;
    let query = "";
    try {
      query = wasm.encodeUrl(b.config);
    } catch {
      query = "";
    }
    const doc = {
      format: "btree-vs-lsm-lab run",
      version: 1,
      digest_sha256: b.run.digest_sha256,
      seed_query: query,
      config: b.config,
      run: b.run,
      pareto: b.pareto,
    };
    const blob = new Blob([JSON.stringify(doc, null, 1)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `btree-vs-lsm-lab-${b.config.preset_slug}-${b.run.digest_sha256.slice(0, 12)}.json`;
    a.hidden = true;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 4000);
    this.host.announce(`Exported ${a.download}.`);
  }

  // ---------------------------------------------------------------- method drawer

  private wireMethod(): void {
    const dlg = $("method-dialog") as HTMLDialogElement;
    const opener = $("method-open");
    opener.addEventListener("click", () => {
      dlg.showModal();
      opener.setAttribute("aria-expanded", "true");
      $("method-close").focus();
    });
    $("method-close").addEventListener("click", () => dlg.close());
    dlg.addEventListener("click", (e) => {
      if (e.target === dlg) dlg.close();
    });
    dlg.addEventListener("close", () => {
      opener.setAttribute("aria-expanded", "false");
      opener.focus();
    });
    const sw = $("wal-toggle");
    sw.addEventListener("click", () => {
      const b = this.host.bundle();
      if (!b) return;
      const on = !b.config.wal_enabled;
      sw.setAttribute("aria-checked", String(on));
      $("wal-state").textContent = "re-running…";
      void this.host.run({ ...b.config, wal_enabled: on });
    });
  }

  private syncMethod(b: RunBundle): void {
    $("m-digest").textContent = b.run.digest_sha256;
    $("m-oracle").textContent = `This run: ${int(b.run.oracle_checks)} checks, ${b.run.oracle_mismatches} mismatches.`;
    const on = b.pareto.wal_enabled;
    $("wal-toggle").setAttribute("aria-checked", String(on));
    $("wal-state").textContent = `Footnote: ${on ? "WAF incl. WAL" : "WAF data-only"}`;
  }
}

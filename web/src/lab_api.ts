// The engine API the page uses. Every call is asynchronous: normally the module lives in a
// background worker (lab_worker.js, which carries the module bytes itself), so the page thread
// never decodes, compiles or runs it. When a worker cannot be created (for example on a
// file:// page) the page loads lab_page.js, a second bundle with the same module, and runs it
// on the page thread instead.
import type { FilterProbeResult, KeyProbeResult, LabConfig, LabErrorBody, LabRunResult, ParetoResult, PresetMeta } from "./types.js";

export interface ComputeResult {
  run: LabRunResult;
  pareto: ParetoResult;
  runMs: number;
  sweepMs: number;
  where: "worker" | "page";
}

export interface Lab {
  readonly where: "worker" | "page";
  listPresets(): Promise<PresetMeta[]>;
  decodeUrl(query: string): Promise<LabConfig>;
  /** Encode a config as a URL query; runs the module's full config validation. */
  encodeUrl(cfg: LabConfig): Promise<string>;
  probeFilter(nKeys: number, nProbes: number, bitsPerKey: number, seed: number): Promise<FilterProbeResult>;
  probeKey(nKeys: number, nProbes: number, bitsPerKey: number, seed: number, key: string): Promise<KeyProbeResult>;
  /** The three engines and the 13-config sweep for one config. */
  runBoth(cfg: LabConfig): Promise<ComputeResult>;
}

/** Requests the page posts to the worker. */
export type LabRequest =
  | { id: number; op: "presets" }
  | { id: number; op: "decode"; query: string }
  | { id: number; op: "encode"; config: LabConfig }
  | { id: number; op: "probeFilter"; n: number; q: number; bpk: number; seed: number }
  | { id: number; op: "probeKey"; n: number; q: number; bpk: number; seed: number; key: string }
  | { id: number; op: "run"; config: LabConfig };

/** Replies from the worker; id 0 reports whether the module loaded. */
export type LabReply = { id: number; ok: true; value?: unknown; runMs?: number; sweepMs?: number } | { id: number; ok: false; error: LabErrorBody };

/** What lab_page.js leaves on the global object for the page-thread fallback. */
export interface PageLabEntry {
  open(): Promise<Lab>;
}
export const PAGE_LAB_GLOBAL = "bvlPageLab";

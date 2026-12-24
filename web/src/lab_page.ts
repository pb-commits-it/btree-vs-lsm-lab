// Page-thread fallback, bundled as lab_page.js with its own copy of the module. The page
// inserts it as a same-origin script only when it cannot start the worker (for example on a
// file:// page); it decodes, compiles and runs the module on the page thread, yielding between
// the long calls so input and paint get a turn.
import { compileEmbedded } from "./embedded_wasm.js";
import { LabWasm } from "./wasm_bridge.js";
import { PAGE_LAB_GLOBAL, type ComputeResult, type Lab, type PageLabEntry } from "./lab_api.js";
import type { LabConfig } from "./types.js";

const yieldTask = () => new Promise<void>((r) => setTimeout(r, 0));

/** Run `fn` in a task of its own, so each call is its own (rejecting) promise. */
async function task<T>(fn: () => T): Promise<T> {
  await yieldTask();
  return fn();
}

async function open(): Promise<Lab> {
  await yieldTask();
  const module = await compileEmbedded();
  const w = await LabWasm.fromModule(module);
  return {
    where: "page",
    listPresets: () => task(() => w.listPresets()),
    decodeUrl: (q: string) => task(() => w.decodeUrl(q)),
    encodeUrl: (cfg: LabConfig) => task(() => w.encodeUrl(cfg)),
    probeFilter: (n: number, q: number, bpk: number, seed: number) => task(() => w.probeFilter(n, q, bpk, seed)),
    probeKey: (n: number, q: number, bpk: number, seed: number, key: string) => task(() => w.probeKey(n, q, bpk, seed, key)),
    async runBoth(cfg: LabConfig): Promise<ComputeResult> {
      await yieldTask();
      const t0 = performance.now();
      const run = w.runThree(cfg);
      const t1 = performance.now();
      await yieldTask();
      const t2 = performance.now();
      const pareto = w.runPareto(cfg);
      const t3 = performance.now();
      return { run, pareto, runMs: t1 - t0, sweepMs: t3 - t2, where: "page" };
    },
  };
}

const entry: PageLabEntry = { open };
(globalThis as unknown as Record<string, PageLabEntry>)[PAGE_LAB_GLOBAL] = entry;

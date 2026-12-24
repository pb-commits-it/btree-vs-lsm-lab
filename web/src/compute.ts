// Runs the three engines and the sweep for a config. Prefers a background worker (same module,
// same results); falls back to the page thread when workers are unavailable, for example when
// the page is opened from a file:// URL.
import { LabCallError, type LabWasm } from "./wasm_bridge.js";
import type { LabConfig, LabRunResult, ParetoResult } from "./types.js";

export interface ComputeResult {
  run: LabRunResult;
  pareto: ParetoResult;
  runMs: number;
  sweepMs: number;
  where: "worker" | "page";
}

interface Reply {
  id: number;
  ok: boolean;
  ready?: boolean;
  run?: LabRunResult;
  pareto?: ParetoResult;
  runMs?: number;
  sweepMs?: number;
  error?: { code: string; message: string };
}

const yieldTask = () => new Promise<void>((r) => setTimeout(r, 0));

export class Compute {
  private worker: Worker | null = null;
  private ready: Promise<boolean>;
  private seq = 0;
  private readonly pending = new Map<number, { resolve: (r: Reply) => void }>();

  constructor(module: WebAssembly.Module, private readonly page: LabWasm) {
    let w: Worker;
    try {
      w = new Worker("./lab_worker.js");
    } catch {
      this.ready = Promise.resolve(false);
      return;
    }
    this.worker = w;
    this.ready = new Promise<boolean>((resolve) => {
      const give = (ok: boolean) => {
        if (!ok) this.dropWorker();
        resolve(ok);
      };
      w.onmessage = (ev: MessageEvent) => {
        const r = ev.data as Reply;
        if (r.id === 0) {
          give(r.ok);
          return;
        }
        const p = this.pending.get(r.id);
        if (p) {
          this.pending.delete(r.id);
          p.resolve(r);
        }
      };
      w.onerror = (ev) => {
        ev.preventDefault();
        give(false);
      };
      try {
        w.postMessage({ type: "init", module });
      } catch {
        give(false);
      }
    });
  }

  private dropWorker(): void {
    if (this.worker) this.worker.terminate();
    this.worker = null;
    for (const p of this.pending.values()) p.resolve({ id: -1, ok: false });
    this.pending.clear();
  }

  async runBoth(config: LabConfig): Promise<ComputeResult> {
    if (await this.ready) {
      const w = this.worker;
      if (w) {
        const id = ++this.seq;
        const r = await new Promise<Reply>((resolve) => {
          this.pending.set(id, { resolve });
          w.postMessage({ type: "run", id, config });
        });
        if (r.ok && r.run && r.pareto) return { run: r.run, pareto: r.pareto, runMs: r.runMs ?? 0, sweepMs: r.sweepMs ?? 0, where: "worker" };
        if (r.error) throw new LabCallError(r.error);
      }
    }
    // Page thread: yield between the two calls so input and paint get a turn.
    const t0 = performance.now();
    const run = this.page.runThree(config);
    const t1 = performance.now();
    await yieldTask();
    const t2 = performance.now();
    const pareto = this.page.runPareto(config);
    const t3 = performance.now();
    return { run, pareto, runMs: t1 - t0, sweepMs: t3 - t2, where: "page" };
  }
}

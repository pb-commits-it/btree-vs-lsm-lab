// Opens the engine API for the page: the background worker when it starts, otherwise the
// page-thread fallback bundle (see lab_api.ts). The page bundle itself carries no module bytes.
import { LabCallError } from "./lab_error.js";
import { PAGE_LAB_GLOBAL, type ComputeResult, type Lab, type LabReply, type LabRequest, type PageLabEntry } from "./lab_api.js";
import type { FilterProbeResult, KeyProbeResult, LabConfig, LabRunResult, ParetoResult, PresetMeta } from "./types.js";

type Body<R> = R extends unknown ? Omit<R, "id"> : never;

class WorkerLab implements Lab {
  readonly where = "worker" as const;
  private seq = 0;
  private readonly pending = new Map<number, (r: LabReply) => void>();

  constructor(private readonly w: Worker) {
    w.onmessage = (ev: MessageEvent) => {
      const r = ev.data as LabReply;
      const p = this.pending.get(r.id);
      if (p) {
        this.pending.delete(r.id);
        p(r);
      }
    };
    w.onerror = (ev) => {
      ev.preventDefault();
      for (const p of this.pending.values()) p({ id: -1, ok: false, error: { code: "WORKER_ERROR", message: ev.message || "the background worker failed" } });
      this.pending.clear();
    };
  }

  private async call<T>(req: Body<LabRequest>): Promise<{ value: T; runMs: number; sweepMs: number }> {
    const id = ++this.seq;
    const r = await new Promise<LabReply>((resolve) => {
      this.pending.set(id, resolve);
      this.w.postMessage({ ...req, id });
    });
    if (!r.ok) throw new LabCallError(r.error);
    return { value: r.value as T, runMs: r.runMs ?? 0, sweepMs: r.sweepMs ?? 0 };
  }

  listPresets(): Promise<PresetMeta[]> {
    return this.call<PresetMeta[]>({ op: "presets" }).then((r) => r.value);
  }
  decodeUrl(query: string): Promise<LabConfig> {
    return this.call<LabConfig>({ op: "decode", query }).then((r) => r.value);
  }
  encodeUrl(config: LabConfig): Promise<string> {
    return this.call<string>({ op: "encode", config }).then((r) => r.value);
  }
  probeFilter(n: number, q: number, bpk: number, seed: number): Promise<FilterProbeResult> {
    return this.call<FilterProbeResult>({ op: "probeFilter", n: n >>> 0, q: q >>> 0, bpk: bpk >>> 0, seed: seed >>> 0 }).then((r) => r.value);
  }
  probeKey(n: number, q: number, bpk: number, seed: number, key: string): Promise<KeyProbeResult> {
    return this.call<KeyProbeResult>({ op: "probeKey", n: n >>> 0, q: q >>> 0, bpk: bpk >>> 0, seed: seed >>> 0, key }).then((r) => r.value);
  }
  async runBoth(config: LabConfig): Promise<ComputeResult> {
    const r = await this.call<{ run: LabRunResult; pareto: ParetoResult }>({ op: "run", config });
    return { run: r.value.run, pareto: r.value.pareto, runMs: r.runMs, sweepMs: r.sweepMs, where: "worker" };
  }
}

/** Start the worker and wait until its module is ready; null if it cannot run here. */
function startWorker(): Promise<WorkerLab | null> {
  let w: Worker;
  try {
    w = new Worker("./lab_worker.js");
  } catch {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const give = (ok: boolean) => {
      w.onmessage = null;
      w.onerror = null;
      if (!ok) w.terminate();
      resolve(ok ? new WorkerLab(w) : null);
    };
    w.onmessage = (ev: MessageEvent) => {
      const r = ev.data as LabReply;
      if (r.id === 0) give(r.ok);
    };
    w.onerror = (ev) => {
      ev.preventDefault();
      give(false);
    };
  });
}

/** Insert lab_page.js (same origin, so CSP script-src 'self' allows it) and open it. */
function openPageLab(): Promise<Lab> {
  return new Promise<PageLabEntry>((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "./lab_page.js";
    s.async = true;
    s.onload = () => {
      const entry = (globalThis as unknown as Record<string, PageLabEntry | undefined>)[PAGE_LAB_GLOBAL];
      if (entry) resolve(entry);
      else reject(new LabCallError({ code: "LOAD_FAILED", message: "lab_page.js did not provide the engines" }));
    };
    s.onerror = () => reject(new LabCallError({ code: "LOAD_FAILED", message: "lab_page.js could not be loaded" }));
    document.head.appendChild(s);
  }).then((entry) => entry.open());
}

export async function openLab(): Promise<Lab> {
  return (await startWorker()) ?? (await openPageLab());
}

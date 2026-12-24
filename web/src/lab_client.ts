// Opens the engine API for the page: the background worker when it starts, otherwise the
// page-thread fallback bundle (see lab_api.ts). The page bundle itself carries no module bytes.
//
// Worker lifecycle. The worker must report readiness within STARTUP_MS; if it reports a failed
// start, raises an error or stays silent, the page uses lab_page.js instead. After readiness,
// an `error` or `messageerror` event, or a request left unanswered for REQUEST_MS (a safety net:
// a run takes well under a second), marks the worker unusable for good: it is terminated, every
// request still waiting on it is settled with a WORKER_FAILED error, and nothing is posted to it
// again. Those requests, and all later ones, then run on the page thread. Every call is a pure
// function of its arguments, so repeating one on the other implementation is safe.
import { LabCallError } from "./lab_error.js";
import { PAGE_LAB_GLOBAL, type ComputeResult, type Lab, type LabReply, type LabRequest, type PageLabEntry } from "./lab_api.js";
import type { FilterProbeResult, KeyProbeResult, LabConfig, LabRunResult, ParetoResult, PresetMeta } from "./types.js";

type Body<R> = R extends unknown ? Omit<R, "id"> : never;

/** Longest wait for the worker to report that its module is ready. */
export const STARTUP_MS = 10000;
/** Longest wait for any one reply from a ready worker before it is given up as hung. */
export const REQUEST_MS = 30000;
/** Longest wait for lab_page.js to load and open its engines; a stalled load then fails. */
export const PAGE_LOAD_MS = 20000;
/** Error code for requests the worker can no longer answer; the client repeats them on the page. */
export const WORKER_FAILED = "WORKER_FAILED";

/** Why the engines moved to the page thread: the worker did not start, or it stopped later. */
export type FallbackReason = "not-started" | "stopped";

export interface OpenLabOptions {
  /** Called once if the engines move to the page thread because the worker failed. */
  onFallback?: (reason: FallbackReason, detail: string) => void;
  startupMs?: number;
  requestMs?: number;
  pageLoadMs?: number;
}

interface Waiting {
  settle: (r: LabReply) => void;
  timer: ReturnType<typeof setTimeout>;
}

class WorkerLab implements Lab {
  readonly where = "worker" as const;
  private seq = 0;
  private dead = false;
  private readonly pending = new Map<number, Waiting>();

  constructor(
    private readonly w: Worker,
    private readonly requestMs: number,
    private readonly onDead: (detail: string) => void,
  ) {
    w.onmessage = (ev: MessageEvent) => {
      const r = ev.data as LabReply;
      const p = this.pending.get(r.id);
      if (p) {
        this.pending.delete(r.id);
        clearTimeout(p.timer);
        p.settle(r);
      }
    };
    w.onerror = (ev) => {
      ev.preventDefault();
      this.fail(ev.message || "the background worker raised an error");
    };
    w.onmessageerror = () => this.fail("a reply from the background worker could not be read");
  }

  get usable(): boolean {
    return !this.dead;
  }

  /** Give the worker up for good and settle everything still waiting on it. */
  private fail(detail: string): void {
    if (this.dead) return;
    this.dead = true;
    this.w.onmessage = null;
    this.w.onerror = null;
    this.w.onmessageerror = null;
    this.w.terminate();
    const waiting = [...this.pending.entries()];
    this.pending.clear();
    for (const [id, p] of waiting) {
      clearTimeout(p.timer);
      p.settle({ id, ok: false, error: { code: WORKER_FAILED, message: detail } });
    }
    this.onDead(detail);
  }

  private async call<T>(req: Body<LabRequest>): Promise<{ value: T; runMs: number; sweepMs: number }> {
    if (this.dead) throw new LabCallError({ code: WORKER_FAILED, message: "the background worker is no longer in use" });
    const id = ++this.seq;
    const r = await new Promise<LabReply>((resolve) => {
      const timer = setTimeout(() => this.fail(`the background worker did not answer within ${this.requestMs / 1000} s`), this.requestMs);
      this.pending.set(id, { settle: resolve, timer });
      try {
        this.w.postMessage({ ...req, id });
      } catch (e) {
        this.pending.delete(id);
        clearTimeout(timer);
        resolve({ id, ok: false, error: { code: "POST_FAILED", message: e instanceof Error ? e.message : String(e) } });
      }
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

type Started = { worker: Worker } | { failed: string } | null;

/** Start the worker and wait until its module is ready; null if no worker can be created here. */
function startWorker(startupMs: number): Promise<Started> {
  let w: Worker;
  try {
    w = new Worker("./lab_worker.js");
  } catch {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    let done = false;
    const give = (failed: string | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      w.onmessage = null;
      w.onerror = null;
      w.onmessageerror = null;
      if (failed !== null) {
        w.terminate();
        resolve({ failed });
      } else {
        resolve({ worker: w });
      }
    };
    const timer = setTimeout(() => give(`the background worker did not start within ${startupMs / 1000} s`), startupMs);
    w.onmessage = (ev: MessageEvent) => {
      const r = ev.data as LabReply;
      if (r.id === 0) give(r.ok ? null : `the background worker could not load the engines (${r.error.message})`);
    };
    w.onerror = (ev) => {
      ev.preventDefault();
      give(ev.message || "the background worker failed to start");
    };
    w.onmessageerror = () => give("a message from the background worker could not be read");
  });
}

/** Insert lab_page.js (same origin, so CSP script-src 'self' allows it) and open it, within
 * `pageLoadMs`: a load that neither completes nor fails in time is rejected, never left pending. */
function openPageLab(pageLoadMs: number): Promise<Lab> {
  // Once the deadline passes the load is abandoned: the element is removed and a late `load`
  // never opens engines that nobody will use.
  let abandoned = false;
  let script: HTMLScriptElement | null = null;
  const opened = new Promise<PageLabEntry>((resolve, reject) => {
    const s = document.createElement("script");
    script = s;
    s.src = "./lab_page.js";
    s.async = true;
    s.onload = () => {
      if (abandoned) return;
      const entry = (globalThis as unknown as Record<string, PageLabEntry | undefined>)[PAGE_LAB_GLOBAL];
      if (entry) resolve(entry);
      else reject(new LabCallError({ code: "LOAD_FAILED", message: "lab_page.js did not provide the engines" }));
    };
    s.onerror = () => {
      if (!abandoned) reject(new LabCallError({ code: "LOAD_FAILED", message: "lab_page.js could not be loaded" }));
    };
    document.head.appendChild(s);
  }).then((entry) => (abandoned ? Promise.reject(new LabCallError({ code: "LOAD_FAILED", message: "lab_page.js load abandoned" })) : entry.open()));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      abandoned = true;
      const s = script as HTMLScriptElement | null;
      if (s) {
        s.onload = null;
        s.onerror = null;
        s.remove?.();
      }
      reject(new LabCallError({ code: "LOAD_FAILED", message: `lab_page.js did not load within ${pageLoadMs / 1000} s` }));
    }, pageLoadMs);
  });
  opened.catch(() => {});
  return Promise.race([opened, deadline]).finally(() => clearTimeout(timer));
}

const workerFailed = (e: unknown) => e instanceof LabCallError && e.code === WORKER_FAILED;

/** The worker while it is usable, then the page thread; repeats any call the worker dropped. */
class FailoverLab implements Lab {
  private worker: WorkerLab | null = null;
  private page: Promise<Lab> | null = null;

  constructor(private readonly pageLoadMs: number) {}

  get where(): "worker" | "page" {
    return this.worker?.usable ? "worker" : "page";
  }

  attach(worker: WorkerLab): void {
    this.worker = worker;
  }

  pageLab(): Promise<Lab> {
    if (!this.page) {
      const p = openPageLab(this.pageLoadMs);
      this.page = p;
      // A failed or stalled load is not cached: the next call tries the bundle again.
      p.catch(() => {
        if (this.page === p) this.page = null;
      });
    }
    return this.page;
  }

  private async use<T>(f: (lab: Lab) => Promise<T>): Promise<T> {
    const w = this.worker;
    if (w?.usable) {
      try {
        return await f(w);
      } catch (e) {
        if (!workerFailed(e)) throw e;
      }
    }
    return f(await this.pageLab());
  }

  listPresets(): Promise<PresetMeta[]> {
    return this.use((l) => l.listPresets());
  }
  decodeUrl(query: string): Promise<LabConfig> {
    return this.use((l) => l.decodeUrl(query));
  }
  encodeUrl(config: LabConfig): Promise<string> {
    // Snapshot once so a repeat on the page thread uses exactly the arguments first sent.
    const snap = structuredClone(config);
    return this.use((l) => l.encodeUrl(structuredClone(snap)));
  }
  probeFilter(n: number, q: number, bpk: number, seed: number): Promise<FilterProbeResult> {
    return this.use((l) => l.probeFilter(n, q, bpk, seed));
  }
  probeKey(n: number, q: number, bpk: number, seed: number, key: string): Promise<KeyProbeResult> {
    return this.use((l) => l.probeKey(n, q, bpk, seed, key));
  }
  runBoth(config: LabConfig): Promise<ComputeResult> {
    const snap = structuredClone(config);
    return this.use((l) => l.runBoth(structuredClone(snap)));
  }
}

export async function openLab(opts: OpenLabOptions = {}): Promise<Lab> {
  const lab = new FailoverLab(opts.pageLoadMs ?? PAGE_LOAD_MS);
  const started = await startWorker(opts.startupMs ?? STARTUP_MS);
  if (started && "worker" in started) {
    lab.attach(
      new WorkerLab(started.worker, opts.requestMs ?? REQUEST_MS, (detail) => {
        // Load the page-thread engines now; the dropped requests are repeated there. A load
        // failure is reported by the repeated request itself.
        lab.pageLab().catch(() => {});
        opts.onFallback?.("stopped", detail);
      }),
    );
    return lab;
  }
  await lab.pageLab();
  if (started) opts.onFallback?.("not-started", started.failed);
  return lab;
}

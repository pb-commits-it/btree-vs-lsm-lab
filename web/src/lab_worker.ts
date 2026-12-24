// Background worker for the two long calls (three-engine run and 13-config sweep), so the page
// stays responsive while they run. It receives the compiled module from the page (no fetch),
// instantiates it and answers one request at a time.
import { LabCallError, LabWasm } from "./wasm_bridge.js";
import type { LabConfig } from "./types.js";

interface Scope {
  onmessage: ((ev: MessageEvent) => void) | null;
  postMessage(msg: unknown): void;
}
const scope = self as unknown as Scope;
let lab: Promise<LabWasm> | null = null;

function fail(id: number, e: unknown): void {
  const error = e instanceof LabCallError ? { code: e.code, message: e.message } : { code: "WORKER_ERROR", message: e instanceof Error ? e.message : String(e) };
  scope.postMessage({ id, ok: false, error });
}

scope.onmessage = (ev: MessageEvent) => {
  const msg = ev.data as { type: "init"; module: WebAssembly.Module } | { type: "run"; id: number; config: LabConfig };
  if (msg.type === "init") {
    lab = LabWasm.fromModule(msg.module);
    lab.then(
      () => scope.postMessage({ id: 0, ok: true, ready: true }),
      (e: unknown) => fail(0, e),
    );
    return;
  }
  const { id, config } = msg;
  if (!lab) {
    fail(id, new Error("worker not initialised"));
    return;
  }
  lab.then(
    (w) => {
      try {
        const t0 = performance.now();
        const run = w.runThree(config);
        const t1 = performance.now();
        const pareto = w.runPareto(config);
        const t2 = performance.now();
        scope.postMessage({ id, ok: true, run, pareto, runMs: t1 - t0, sweepMs: t2 - t1 });
      } catch (e) {
        fail(id, e);
      }
    },
    (e: unknown) => fail(id, e),
  );
};

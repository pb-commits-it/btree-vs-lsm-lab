// Background worker that owns the module: it decodes and compiles the copy embedded in this
// bundle (no fetch; CSP connect-src 'none'), instantiates it, reports readiness with id 0 and
// then answers the page's requests one at a time.
import { compileEmbedded } from "./embedded_wasm.js";
import { LabWasm } from "./wasm_bridge.js";
import { errorBody } from "./lab_error.js";
import type { LabReply, LabRequest } from "./lab_api.js";

interface Scope {
  onmessage: ((ev: MessageEvent) => void) | null;
  postMessage(msg: unknown): void;
}
const scope = self as unknown as Scope;
const reply = (r: LabReply) => scope.postMessage(r);
const fail = (id: number, e: unknown) => reply({ id, ok: false, error: errorBody(e, "WORKER_ERROR") });

const lab: Promise<LabWasm> = compileEmbedded().then((m) => LabWasm.fromModule(m));
lab.then(
  () => reply({ id: 0, ok: true }),
  (e: unknown) => fail(0, e),
);

function perform(w: LabWasm, msg: LabRequest): LabReply {
  switch (msg.op) {
    case "presets":
      return { id: msg.id, ok: true, value: w.listPresets() };
    case "decode":
      return { id: msg.id, ok: true, value: w.decodeUrl(msg.query) };
    case "encode":
      return { id: msg.id, ok: true, value: w.encodeUrl(msg.config) };
    case "probeFilter":
      return { id: msg.id, ok: true, value: w.probeFilter(msg.n, msg.q, msg.bpk, msg.seed) };
    case "probeKey":
      return { id: msg.id, ok: true, value: w.probeKey(msg.n, msg.q, msg.bpk, msg.seed, msg.key) };
    case "run": {
      const t0 = performance.now();
      const run = w.runThree(msg.config);
      const t1 = performance.now();
      const pareto = w.runPareto(msg.config);
      const t2 = performance.now();
      return { id: msg.id, ok: true, value: { run, pareto }, runMs: t1 - t0, sweepMs: t2 - t1 };
    }
  }
}

scope.onmessage = (ev: MessageEvent) => {
  const msg = ev.data as LabRequest;
  lab.then(
    (w) => {
      try {
        reply(perform(w, msg));
      } catch (e) {
        fail(msg.id, e);
      }
    },
    (e: unknown) => fail(msg.id, e),
  );
};

#!/usr/bin/env node
// Worker lifecycle of the page's engine client (web/src/lab_client.ts), against a scripted
// stand-in Worker and page-thread bundle, in Node.
//
// Checks: a worker that fails after readiness (error or messageerror event) or stops answering
// is terminated, every request waiting on it is settled and repeated on the page thread, no
// message is posted to it afterwards, and the fallback is reported once; a worker that never
// reports readiness, reports a failed start or raises an error while starting is replaced by
// the page thread within the startup bound; module errors are passed through without a
// fallback; a page-thread bundle that cannot load makes requests fail instead of hang.
//
// Usage: node tools/test_lab_client.mjs (needs web/node_modules for esbuild)
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(path.join(ROOT, "web", "package.json"));
const esbuild = require("esbuild");

const built = await esbuild.build({
  entryPoints: [path.join(ROOT, "web", "src", "lab_client.ts")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "neutral",
  target: ["es2022"],
  logLevel: "warning",
});
const client = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);

let failures = 0;
let checks = 0;
function check(cond, label) {
  checks += 1;
  if (!cond) {
    failures += 1;
    console.error(`  FAIL: ${label}`);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Settle `p` or report it as still pending after `ms`. */
const within = (p, ms) =>
  Promise.race([
    p.then(
      (value) => ({ state: "resolved", value }),
      (error) => ({ state: "rejected", error }),
    ),
    sleep(ms).then(() => ({ state: "pending" })),
  ]);

// ------------------------------------------------------------- stand-ins

/** Scripted Worker: records posts; `mode` decides how it answers. */
class FakeWorker {
  static last = null;
  static throwOnCreate = false;
  constructor(url) {
    if (FakeWorker.throwOnCreate) throw new Error("no workers here");
    this.url = url;
    this.posted = [];
    this.postedAfterDeath = 0;
    this.terminated = false;
    this.mode = "answer";
    this.onmessage = null;
    this.onerror = null;
    this.onmessageerror = null;
    FakeWorker.last = this;
  }
  postMessage(msg) {
    if (this.terminated) this.postedAfterDeath += 1;
    this.posted.push(msg);
    if (this.mode === "answer") setTimeout(() => this.reply(answer(msg, "worker")), 1);
    else if (this.mode === "module-error") setTimeout(() => this.reply({ id: msg.id, ok: false, error: { code: "URL_UNKNOWN_KEY", message: "unknown key zz" } }), 1);
  }
  terminate() {
    this.terminated = true;
  }
  reply(data) {
    if (!this.terminated) this.onmessage?.({ data });
  }
  ready(ok = true) {
    this.reply(ok ? { id: 0, ok: true } : { id: 0, ok: false, error: { code: "COMPILE", message: "bad module" } });
  }
  raise(message) {
    if (this.terminated) return;
    let prevented = false;
    this.onerror?.({ message, preventDefault: () => (prevented = true) });
    this.errorPrevented = prevented;
  }
  messageError() {
    if (!this.terminated) this.onmessageerror?.({});
  }
}

function answer(msg, where) {
  const value = msg.op === "presets" ? [{ slug: "p", where }] : msg.op === "encode" ? `q=${where}` : msg.op === "run" ? { run: { digest_sha256: "d" }, pareto: { points: [] } } : { where };
  return { id: msg.id, ok: true, value, runMs: 1, sweepMs: 1 };
}

const pageLab = {
  where: "page",
  calls: 0,
  listPresets: async () => (pageLab.calls++, [{ slug: "p", where: "page" }]),
  decodeUrl: async () => (pageLab.calls++, { where: "page" }),
  encodeUrl: async () => (pageLab.calls++, "q=page"),
  probeFilter: async () => (pageLab.calls++, { where: "page" }),
  probeKey: async () => (pageLab.calls++, { where: "page" }),
  lastRunArg: null,
  runBoth: async (cfg) => (pageLab.calls++, (pageLab.lastRunArg = cfg), { run: { digest_sha256: "d" }, pareto: { points: [] }, runMs: 1, sweepMs: 1, where: "page" }),
};

const doc = {
  pageLoads: 0,
  pageLoadFails: false,
  pageLoadStalls: false,
  lateLoadMs: 0,
  createElement: () => ({}),
  head: {
    appendChild(s) {
      doc.pageLoads += 1;
      if (doc.lateLoadMs > 0) {
        // completes only after the caller's deadline has passed
        setTimeout(() => {
          globalThis.bvlPageLab = { open: async () => (doc.lateOpens++, pageLab) };
          s.onload?.();
        }, doc.lateLoadMs);
        return;
      }
      if (doc.pageLoadStalls) return; // neither load nor error ever fires
      setTimeout(() => {
        if (doc.pageLoadFails) return s.onerror?.();
        globalThis.bvlPageLab = { open: async () => pageLab };
        s.onload?.();
      }, 1);
    },
  },
};
globalThis.Worker = FakeWorker;
globalThis.document = doc;

function reset() {
  FakeWorker.last = null;
  FakeWorker.throwOnCreate = false;
  pageLab.calls = 0;
  doc.pageLoads = 0;
  doc.pageLoadFails = false;
  doc.pageLoadStalls = false;
  doc.lateLoadMs = 0;
  doc.lateOpens = 0;
  pageLab.lastRunArg = null;
  delete globalThis.bvlPageLab;
}

/** openLab with short bounds; returns { lab, worker, fallbacks }. */
async function start({ ready = "ok", startupMs = 200, requestMs = 300, pageLoadMs = 300, stall = false } = {}) {
  reset();
  doc.pageLoadStalls = stall;
  const fallbacks = [];
  const opening = client.openLab({ startupMs, requestMs, pageLoadMs, onFallback: (reason, detail) => fallbacks.push({ reason, detail }) });
  const worker = FakeWorker.last;
  if (worker && ready === "ok") setTimeout(() => worker.ready(true), 1);
  if (worker && ready === "failed") setTimeout(() => worker.ready(false), 1);
  if (worker && ready === "error") setTimeout(() => worker.raise("worker script failed"), 1);
  const r = await within(opening, startupMs + pageLoadMs + 1000);
  return { r, lab: r.value, worker, fallbacks };
}

const cases = [];
const test = (name, fn) => cases.push({ name, fn });

test("ready worker answers; nothing falls back", async () => {
  const { r, lab, worker, fallbacks } = await start();
  check(r.state === "resolved" && lab.where === "worker", `opens on the worker (${r.state}, ${lab?.where})`);
  const p = await within(lab.listPresets(), 500);
  check(p.state === "resolved" && p.value[0].where === "worker", `worker answers (${JSON.stringify(p)})`);
  check(fallbacks.length === 0 && doc.pageLoads === 0 && !worker.terminated, "no fallback, page bundle not loaded");
});

for (const how of ["error", "messageerror"]) {
  test(`${how} after readiness: pending requests settle on the page, worker never used again`, async () => {
    const { lab, worker, fallbacks } = await start();
    worker.mode = "silent";
    const a = lab.runBoth({ preset_slug: "p" });
    const b = lab.encodeUrl({ preset_slug: "p" });
    await sleep(5);
    const postedBefore = worker.posted.length;
    if (how === "error") worker.raise("boom");
    else worker.messageError();
    const [ra, rb] = await Promise.all([within(a, 500), within(b, 500)]);
    check(ra.state === "resolved" && ra.value.where === "page", `in-flight run repeated on the page thread (${JSON.stringify(ra)})`);
    check(rb.state === "resolved" && rb.value === "q=page", `in-flight encode repeated on the page thread (${JSON.stringify(rb)})`);
    check(worker.terminated, "failed worker terminated");
    if (how === "error") check(worker.errorPrevented === true, "error event default prevented (no console report)");
    check(lab.where === "page", `lab now reports the page thread (${lab.where})`);
    const c = await within(lab.probeFilter(1, 2, 3, 4), 500);
    check(c.state === "resolved" && c.value.where === "page", `later call served by the page thread (${JSON.stringify(c)})`);
    check(worker.posted.length === postedBefore && worker.postedAfterDeath === 0, `nothing posted to the failed worker (${worker.posted.length - postedBefore} after failure)`);
    check(fallbacks.length === 1 && fallbacks[0].reason === "stopped", `fallback reported once (${JSON.stringify(fallbacks)})`);
    check(doc.pageLoads === 1, `page bundle loaded once (${doc.pageLoads})`);
  });
}

test("worker stops answering after readiness: request bound, then the page thread", async () => {
  const { lab, worker, fallbacks } = await start({ requestMs: 100 });
  worker.mode = "silent";
  const t0 = Date.now();
  const r = await within(lab.runBoth({ preset_slug: "p" }), 1000);
  check(r.state === "resolved" && r.value.where === "page", `unanswered run repeated on the page thread (${JSON.stringify(r)})`);
  check(Date.now() - t0 >= 90, "waited for the request bound first");
  check(worker.terminated && fallbacks.length === 1 && fallbacks[0].reason === "stopped", `hung worker terminated, fallback reported (${JSON.stringify(fallbacks)})`);
  const n = worker.posted.length;
  await within(lab.listPresets(), 500);
  check(worker.posted.length === n, "nothing posted to the hung worker afterwards");
});

test("worker never reports readiness: page thread after the startup bound", async () => {
  const t0 = Date.now();
  const { r, lab, worker, fallbacks } = await start({ ready: "never", startupMs: 150 });
  check(r.state === "resolved" && lab.where === "page", `openLab settles on the page thread (${r.state}, ${lab?.where})`);
  check(Date.now() - t0 >= 140, "waited for the startup bound");
  check(worker.terminated && worker.posted.length === 0, "silent worker terminated, never posted to");
  check(fallbacks.length === 1 && fallbacks[0].reason === "not-started", `fallback reported (${JSON.stringify(fallbacks)})`);
  const p = await within(lab.listPresets(), 500);
  check(p.state === "resolved" && p.value[0].where === "page", "page thread answers");
});

for (const ready of ["failed", "error"]) {
  test(`worker start ${ready}: page thread`, async () => {
    const { r, lab, worker, fallbacks } = await start({ ready });
    check(r.state === "resolved" && lab.where === "page" && worker.terminated, `falls back at start (${r.state}, ${lab?.where})`);
    check(fallbacks.length === 1 && fallbacks[0].reason === "not-started", `fallback reported (${JSON.stringify(fallbacks)})`);
  });
}

test("no worker can be created (file://): page thread, no notice", async () => {
  reset();
  FakeWorker.throwOnCreate = true;
  const fallbacks = [];
  const r = await within(client.openLab({ startupMs: 100, onFallback: (x) => fallbacks.push(x) }), 1000);
  check(r.state === "resolved" && r.value.where === "page" && fallbacks.length === 0, `page thread without a fallback notice (${r.state})`);
});

test("module errors pass through without a fallback", async () => {
  const { lab, worker, fallbacks } = await start();
  worker.mode = "module-error";
  const r = await within(lab.decodeUrl("v=1&zz=1"), 500);
  check(r.state === "rejected" && r.error.code === "URL_UNKNOWN_KEY", `structured module error (${r.error?.code})`);
  check(!worker.terminated && lab.where === "worker" && fallbacks.length === 0 && pageLab.calls === 0, "worker kept, nothing repeated");
});

test("page bundle cannot load after a failure: requests reject, none hang", async () => {
  const { lab, worker } = await start();
  doc.pageLoadFails = true;
  worker.mode = "silent";
  const a = lab.runBoth({ preset_slug: "p" });
  await sleep(5);
  worker.raise("boom");
  const ra = await within(a, 500);
  check(ra.state === "rejected" && ra.error.code === "LOAD_FAILED", `in-flight request rejects with a structured error (${ra.state} ${ra.error?.code})`);
  const rb = await within(lab.listPresets(), 500);
  check(rb.state === "rejected" && rb.error.code === "LOAD_FAILED", `later request rejects (${rb.state} ${rb.error?.code})`);
});

test("silent worker and a page bundle that never loads: openLab rejects at the bound", async () => {
  const t0 = Date.now();
  const { r } = await start({ ready: "never", startupMs: 100, pageLoadMs: 150, stall: true });
  check(r.state === "rejected" && r.error.code === "LOAD_FAILED", `openLab rejects instead of hanging (${r.state} ${r.error?.code})`);
  check(Date.now() - t0 >= 240, "waited for the startup and page-load bounds");
});

test("stalled page bundle after a worker failure: request rejects, a later call retries the load", async () => {
  const { lab, worker } = await start({ pageLoadMs: 120 });
  doc.pageLoadStalls = true;
  worker.mode = "silent";
  const a = lab.runBoth({ preset_slug: "p" });
  await sleep(5);
  worker.raise("boom");
  const ra = await within(a, 1000);
  check(ra.state === "rejected" && ra.error.code === "LOAD_FAILED", `in-flight request rejects at the bound (${ra.state} ${ra.error?.code})`);
  doc.pageLoadStalls = false;
  const rb = await within(lab.listPresets(), 1000);
  check(rb.state === "resolved" && rb.value[0].where === "page", `a later call loads the bundle again and succeeds (${JSON.stringify(rb)})`);
  check(doc.pageLoads === 2, `page bundle load attempted twice (${doc.pageLoads})`);
});

test("a page bundle that loads after its deadline never opens engines", async () => {
  reset();
  FakeWorker.throwOnCreate = true;
  doc.lateLoadMs = 200;
  const r = await within(client.openLab({ pageLoadMs: 80 }), 1000);
  check(r.state === "rejected" && r.error.code === "LOAD_FAILED", `openLab rejects at the deadline (${r.state} ${r.error?.code})`);
  await sleep(300);
  check(doc.lateOpens === 0, `late load did not open engines (${doc.lateOpens} opens)`);
});

test("a repeated request uses the arguments as first sent", async () => {
  const { lab, worker } = await start();
  worker.mode = "silent";
  const cfg = { preset_slug: "p", seed: 1 };
  const a = lab.runBoth(cfg);
  cfg.seed = 2;
  await sleep(5);
  worker.raise("boom");
  const ra = await within(a, 500);
  check(ra.state === "resolved" && pageLab.lastRunArg?.seed === 1, `page thread ran seed 1, not the mutated 2 (${JSON.stringify(pageLab.lastRunArg)})`);
  check(worker.posted.some((m) => m.config?.seed === 1 || JSON.stringify(m).includes('"seed":1')), "worker was sent seed 1");
});

for (const c of cases) {
  const before = failures;
  try {
    await c.fn();
  } catch (e) {
    check(false, `${c.name}: harness error ${e && e.stack}`);
  }
  console.log(`  ${failures === before ? "ok  " : "FAIL"} ${c.name}`);
}
if (failures > 0) {
  console.error(`test_lab_client: FAIL (${failures} of ${checks} checks failed)`);
  process.exit(1);
}
console.log(`test_lab_client: PASS (${checks} checks, ${cases.length} cases)`);

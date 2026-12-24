// Typed FFI over the zero-import storage-wasm module.
//
// ABI: the host copies UTF-8 input into a buffer from `alloc(len)`, calls an entry point with
// (ptr, len) and gets back a packed u64 `(ptr << 32) | len` pointing at a JSON envelope
// `{"ok":true,"data":...}` or `{"ok":false,"error":{"code","message"}}`. The host frees both the
// input and the response buffer with `dealloc(ptr, len)`; a non-zero return code is a bug.

import wasmBase64 from "virtual:wasm-base64";
import type { Envelope, FilterProbeResult, KeyProbeResult, LabConfig, LabErrorBody, LabRunResult, ParetoResult, PresetMeta } from "./types.js";

interface LabExports {
  memory: WebAssembly.Memory;
  alloc(len: number): number;
  dealloc(ptr: number, len: number): number;
  lab_live_allocations(): number;
  lab_list_presets(): bigint;
  lab_run_three(ptr: number, len: number): bigint;
  lab_run_pareto(ptr: number, len: number): bigint;
  lab_decode_url(ptr: number, len: number): bigint;
  lab_encode_url(ptr: number, len: number): bigint;
  lab_probe_filter(nKeys: number, nProbes: number, bitsPerKey: number, seed: number): bigint;
  lab_probe_key(nKeys: number, nProbes: number, bitsPerKey: number, seed: number, ptr: number, len: number): bigint;
}

const REQUIRED: readonly (keyof LabExports)[] = [
  "memory",
  "alloc",
  "dealloc",
  "lab_live_allocations",
  "lab_list_presets",
  "lab_run_three",
  "lab_run_pareto",
  "lab_decode_url",
  "lab_encode_url",
  "lab_probe_filter",
  "lab_probe_key",
];

/** A structured error reported by the module (validation) or by the bridge (ABI misuse). */
export class LabCallError extends Error {
  readonly code: string;
  constructor(body: LabErrorBody) {
    super(body.message);
    this.name = "LabCallError";
    this.code = body.code;
  }
}

function decodeBase64(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export class LabWasm {
  private readonly x: LabExports;
  private readonly enc = new TextEncoder();
  private readonly dec = new TextDecoder("utf-8", { fatal: true });

  private constructor(x: LabExports) {
    this.x = x;
  }

  static async load(): Promise<LabWasm> {
    const bytes = decodeBase64(wasmBase64);
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const exp = instance.exports as Record<string, unknown>;
    for (const name of REQUIRED) {
      if (!(name in exp)) {
        throw new LabCallError({ code: "ABI_MISSING_EXPORT", message: `module lacks export ${name}` });
      }
    }
    return new LabWasm(exp as unknown as LabExports);
  }

  /** Number of buffers still owned by the module (0 between calls when nothing leaks). */
  liveAllocations(): number {
    return this.x.lab_live_allocations();
  }

  /** Read, free and parse a response buffer. The buffer is freed even if parsing fails. */
  private take<T>(packed: bigint): T {
    if (packed === 0n) throw new LabCallError({ code: "ABI_NULL_RESPONSE", message: "module returned no response" });
    const ptr = Number(packed >> 32n);
    const len = Number(packed & 0xffffffffn);
    let text: string;
    try {
      text = this.dec.decode(new Uint8Array(this.x.memory.buffer, ptr, len));
    } finally {
      const rc = this.x.dealloc(ptr, len);
      if (rc !== 0) throw new LabCallError({ code: "ABI_DEALLOC", message: `response dealloc failed (rc ${rc})` });
    }
    const env = JSON.parse(text) as Envelope<T>;
    if (env.ok) return env.data;
    throw new LabCallError(env.error);
  }

  private callText<T>(fn: (ptr: number, len: number) => bigint, input: string): T {
    const data = this.enc.encode(input);
    if (data.length === 0) return this.take<T>(fn.call(this.x, 0, 0));
    const ptr = this.x.alloc(data.length);
    if (ptr === 0) throw new LabCallError({ code: "ABI_ALLOC", message: `alloc(${data.length}) refused` });
    let packed: bigint;
    try {
      new Uint8Array(this.x.memory.buffer, ptr, data.length).set(data);
      packed = fn.call(this.x, ptr, data.length);
    } finally {
      const rc = this.x.dealloc(ptr, data.length);
      if (rc !== 0) throw new LabCallError({ code: "ABI_DEALLOC", message: `input dealloc failed (rc ${rc})` });
    }
    return this.take<T>(packed);
  }

  listPresets(): PresetMeta[] {
    return this.take<PresetMeta[]>(this.x.lab_list_presets());
  }

  runThree(cfg: LabConfig): LabRunResult {
    return this.callText<LabRunResult>(this.x.lab_run_three, JSON.stringify(cfg));
  }

  runPareto(cfg: LabConfig): ParetoResult {
    return this.callText<ParetoResult>(this.x.lab_run_pareto, JSON.stringify(cfg));
  }

  encodeUrl(cfg: LabConfig): string {
    return this.callText<string>(this.x.lab_encode_url, JSON.stringify(cfg));
  }

  /** Empirical None / Bloom / Ribbon FPR over `nKeys` inserted and `nProbes` absent keys. */
  probeFilter(nKeys: number, nProbes: number, bitsPerKey: number, seed: number): FilterProbeResult {
    return this.take<FilterProbeResult>(this.x.lab_probe_filter(nKeys >>> 0, nProbes >>> 0, bitsPerKey >>> 0, seed >>> 0));
  }

  /** Ask the same probe filters about one key. */
  probeKey(nKeys: number, nProbes: number, bitsPerKey: number, seed: number, key: string): KeyProbeResult {
    return this.callText<KeyProbeResult>((ptr, len) => this.x.lab_probe_key(nKeys >>> 0, nProbes >>> 0, bitsPerKey >>> 0, seed >>> 0, ptr, len), key);
  }

  decodeUrl(query: string): LabConfig {
    return this.callText<LabConfig>(this.x.lab_decode_url, query);
  }
}

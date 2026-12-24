// The optimized module ships as base64 inside lab_worker.js and lab_page.js (build.mjs), so it
// is never fetched.
import wasmBase64 from "virtual:wasm-base64";

function decodeBase64(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Compile the embedded module once; the worker (or the page-thread fallback) instantiates it. */
export function compileEmbedded(): Promise<WebAssembly.Module> {
  return WebAssembly.compile(decodeBase64(wasmBase64));
}

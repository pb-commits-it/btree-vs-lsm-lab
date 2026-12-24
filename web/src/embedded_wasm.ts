// The optimized module ships inside app.js as base64 (build.mjs), so the page never fetches it.
import wasmBase64 from "virtual:wasm-base64";

function decodeBase64(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Compile the embedded module once; the page and the background worker both instantiate it. */
export function compileEmbedded(): Promise<WebAssembly.Module> {
  return WebAssembly.compile(decodeBase64(wasmBase64));
}

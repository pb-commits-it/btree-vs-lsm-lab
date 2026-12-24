// The structured error every engine call can reject with, shared by the page, the worker and
// the page-thread fallback without pulling the module bridge into the page bundle.
import type { LabErrorBody } from "./types.js";

/** A structured error reported by the module (validation) or by the bridge (ABI misuse). */
export class LabCallError extends Error {
  readonly code: string;
  constructor(body: LabErrorBody) {
    super(body.message);
    this.name = "LabCallError";
    this.code = body.code;
  }
}

/** Code and message of any thrown value, for display and for posting across threads. */
export function errorBody(e: unknown, fallbackCode = "ERROR"): LabErrorBody {
  if (e instanceof LabCallError) return { code: e.code, message: e.message };
  // A LabCallError from another bundle (the page-thread fallback) is a different class.
  if (e instanceof Error && typeof (e as { code?: unknown }).code === "string") return { code: (e as unknown as { code: string }).code, message: e.message };
  if (e instanceof Error) return { code: e.name || fallbackCode, message: e.message };
  return { code: fallbackCode, message: String(e) };
}

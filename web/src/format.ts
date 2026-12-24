// Integer formatting with en-US thousands separators ("12,345"), written out by hand:
// Number.prototype.toLocaleString builds a locale formatter on every call, which made it the
// most expensive function of the first render.

/** `Math.round(n).toLocaleString("en-US")`, for the finite integers the page shows. */
export function int(n: number): string {
  const r = Math.round(n);
  if (Object.is(r, -0)) return "-0";
  const neg = r < 0;
  const s = String(Math.abs(r));
  // NaN, Infinity and exponent notation (|n| >= 1e21) are left to the locale formatter.
  if (!Number.isFinite(r) || s.includes("e")) return r.toLocaleString("en-US");
  if (s.length <= 3) return neg ? `-${s}` : s;
  let out = s.slice(0, s.length % 3 || 3);
  for (let i = out.length; i < s.length; i += 3) out += `,${s.slice(i, i + 3)}`;
  return neg ? `-${out}` : out;
}

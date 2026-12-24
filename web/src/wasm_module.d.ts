// Provided at bundle time by build.mjs: the optimized module as a base64 string, so the page
// never fetches it.
declare module "virtual:wasm-base64" {
  const base64: string;
  export default base64;
}

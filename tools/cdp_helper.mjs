// Headless Chrome over the DevTools protocol (Node >= 22 built-in WebSocket, no npm packages)
// plus a small static file server for web/dist bound to 127.0.0.1 on a random port.
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".json": "application/json",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
};

/** The browser every browser check uses: `CHROME_BIN` if set, else the first standard install found. */
export function findChrome() {
  const env = process.env.CHROME_BIN;
  if (env) {
    if (fs.existsSync(env)) return env;
    throw new Error(`CHROME_BIN=${env} does not exist`);
  }
  const candidates = ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  for (const c of candidates) if (c && fs.existsSync(c)) return c;
  throw new Error("no Chrome/Chromium binary found (set CHROME_BIN)");
}

/** Serve `dir` read-only; gzip or brotli when the client accepts it. Returns { baseUrl, close }. */
export async function startStaticServer(dir) {
  const rootDir = path.resolve(dir);
  const cache = new Map();
  const requests = [];
  const server = http.createServer((req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      let rel = decodeURIComponent(url.pathname);
      if (rel.endsWith("/")) rel += "index.html";
      const file = path.resolve(rootDir, "." + rel);
      if (!file.startsWith(rootDir + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("not found");
        return;
      }
      requests.push(rel);
      let entry = cache.get(file);
      if (!entry) {
        const raw = fs.readFileSync(file);
        entry = {
          raw,
          gz: zlib.gzipSync(raw, { level: 9 }),
          br: zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } }),
        };
        cache.set(file, entry);
      }
      const headers = {
        "Content-Type": MIME[path.extname(file)] ?? "application/octet-stream",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        Vary: "Accept-Encoding",
      };
      const ae = String(req.headers["accept-encoding"] ?? "");
      if (/\bbr\b/.test(ae)) {
        res.writeHead(200, { ...headers, "Content-Encoding": "br" });
        res.end(entry.br);
      } else if (/\bgzip\b/.test(ae)) {
        res.writeHead(200, { ...headers, "Content-Encoding": "gzip" });
        res.end(entry.gz);
      } else {
        res.writeHead(200, headers);
        res.end(entry.raw);
      }
    } catch {
      res.writeHead(500);
      res.end("error");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    // Drop idle keep-alive sockets too, so close() never waits on the browser.
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let seq = 0;
  const pending = new Map();
  const listeners = new Map();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString("utf8"));
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
      else resolve(msg.result);
    } else if (msg.method) {
      for (const fn of listeners.get(msg.method) ?? []) fn(msg.params);
    }
  };
  const opened = new Promise((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = (e) => reject(new Error(`CDP socket error: ${e.message ?? e.type}`));
  });
  return opened.then(() => ({
    send(method, params = {}, timeoutMs = 120000) {
      const id = ++seq;
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`CDP ${method} timed out`));
        }, timeoutMs);
        pending.set(id, {
          resolve: (v) => {
            clearTimeout(t);
            resolve(v);
          },
          reject: (e) => {
            clearTimeout(t);
            reject(e);
          },
        });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    on(method, fn) {
      if (!listeners.has(method)) listeners.set(method, []);
      listeners.get(method).push(fn);
    },
    close() {
      try {
        ws.close();
      } catch {
        /* already closed */
      }
    },
  }));
}

/** Launch headless Chrome with a throwaway profile; returns { page, evaluate, screenshot, close }. */
export async function launchChrome({ chromeBin = findChrome(), startupTimeoutMs = 60000 } = {}) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bvl-cdp-"));
  const proc = spawn(
    chromeBin,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-sync",
      "--hide-scrollbars",
      "--force-color-profile=srgb",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let exited = false;
  proc.on("exit", () => {
    exited = true;
  });
  const wsUrl = await new Promise((resolve, reject) => {
    let buf = "";
    const t = setTimeout(() => reject(new Error(`Chrome did not start: ${buf.slice(-400)}`)), startupTimeoutMs);
    proc.stderr.on("data", (d) => {
      buf += d.toString();
      const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) {
        clearTimeout(t);
        resolve(m[1]);
      }
    });
    proc.on("exit", (code) => {
      clearTimeout(t);
      reject(new Error(`Chrome exited (${code}): ${buf.slice(-400)}`));
    });
  });
  const browser = await connect(wsUrl);
  const { targetId } = await browser.send("Target.createTarget", { url: "about:blank" });
  const page = await connect(wsUrl.replace(/\/devtools\/browser\/.*$/, `/devtools/page/${targetId}`));

  async function evaluate(expression, { awaitPromise = true, timeoutMs = 120000 } = {}) {
    const r = await page.send("Runtime.evaluate", { expression, awaitPromise, returnByValue: true }, timeoutMs);
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? "evaluation failed");
    }
    return r.result.value;
  }

  async function screenshot(file) {
    const { data } = await page.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    fs.writeFileSync(file, Buffer.from(data, "base64"));
  }

  async function close() {
    page.close();
    browser.close();
    if (!exited) {
      proc.kill("SIGTERM");
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          if (!exited) proc.kill("SIGKILL");
          resolve();
        }, 3000);
        proc.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  return { page, evaluate, screenshot, close };
}

// `node tools/cdp_helper.mjs --chrome-path` prints the browser findChrome() picks (exit 1 if none),
// so scripts/verify.sh checks for exactly the binary the browser tests will launch.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv[2] === "--chrome-path") {
  try {
    console.log(findChrome());
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}

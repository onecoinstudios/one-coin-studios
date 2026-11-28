/**
 * runtime-gate — prove a packaged build actually runs.
 *
 * The static checks in package-game.ts can only see what the archive looks
 * like. This is the other half: unpack the archive, serve it, load it in a real
 * headless browser, and require two things — Bridge initialises, and the game
 * reports game_ready. A build with a renamed asset, a syntax error in a file
 * the scanner skipped, or a dependency that never loads passes every static
 * check and still shows a black screen; this is what catches that.
 *
 * No test dependencies: it drives the Chrome/Chromium that is already on the
 * machine over the DevTools protocol, which means GitHub's ubuntu runners work
 * without installing a browser.
 *
 * A probe is injected into the served copy of index.html only — never into the
 * archive — so the signal works for any game, not just ones we wrote.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BROWSER_CANDIDATES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "google-chrome",
  "google-chrome-stable",
  "chromium",
  "chromium-browser",
];

/**
 * Injected before any game script. It watches for window.bridge being created,
 * wraps initialize() and platform.sendMessage() so the runner can see when the
 * two required things happen, and records uncaught errors for the report.
 */
const PROBE = `<script>(function(){
  var p = window.__probe = { hasBridge:false, initialized:false, ready:false, platform:null, errors:[] };
  window.addEventListener("error", function(e){ p.errors.push(String((e && e.message) || e)); });
  // The SDK hands out a platform object whose sendMessage read is trapped: an
  // own property and a prototype patch are both invisible to it. Wrapping the
  // objects the game actually holds is the only interception that sticks.
  function platformProxy(pl){
    try {
      if (!pl || typeof pl !== "object" || pl.__probePlatform) return pl;
      if (pl.id && !p.platform) p.platform = pl.id;
      return new Proxy(pl, {
        get: function(target, prop){
          if (prop === "__probePlatform") return true;
          var value = Reflect.get(target, prop, target);
          if (prop === "sendMessage" && typeof value === "function") {
            return function(name){
              if (name === "game_ready") p.ready = true;
              return value.apply(target, arguments);
            };
          }
          return typeof value === "function" ? value.bind(target) : value;
        }
      });
    } catch(_) { return pl; }
  }
  function bridgeProxy(b){
    if (!b) return b;
    try {
      return new Proxy(b, {
        get: function(target, prop){
          var value = Reflect.get(target, prop, target);
          if (prop === "platform") return platformProxy(value);
          return typeof value === "function" ? value.bind(target) : value;
        }
      });
    } catch(_) { return b; }
  }
  function patch(b){
    if(!b || b.__probePatched) return;
    b.__probePatched = true;
    p.hasBridge = true;
    try {
      var init = b.initialize;
      if (typeof init === "function") {
        b.initialize = function(){
          var r = init.apply(this, arguments);
          if (r && typeof r.then === "function") {
            r.then(function(){ p.initialized = true; }, function(e){ p.errors.push("initialize rejected: " + String((e && e.message) || e)); });
          }
          return r;
        };
      }
    } catch(_) {}
  }
  var held = null;
  function adopt(v){
    patch(v);
    held = bridgeProxy(v);
  }
  try {
    Object.defineProperty(window, "bridge", {
      configurable: true,
      get: function(){ return held; },
      set: function(v){ adopt(v); }
    });
  } catch(_) {}
  if (window.bridge) adopt(window.bridge);
})();</script>`;

export type ProbeState = {
  hasBridge: boolean;
  initialized: boolean;
  ready: boolean;
  platform: string | null;
  errors: string[];
};

export type GateResult = {
  ok: boolean;
  probe: ProbeState | null;
  reason: string | null;
  exceptions: string[];
  externalRequests: string[];
  durationMs: number;
};

const EMPTY_PROBE: ProbeState = {
  hasBridge: false,
  initialized: false,
  ready: false,
  platform: null,
  errors: [],
};

/** First usable Chrome/Chromium, or null. CHROME_PATH wins if it is set. */
export function findBrowser(): string | null {
  // An explicit CHROME_PATH is a decision, not a hint: if it is wrong, say so
  // rather than quietly running some other browser.
  const explicit = process.env.CHROME_PATH;
  if (explicit) return existsSync(explicit) ? explicit : null;

  for (const candidate of BROWSER_CANDIDATES) {
    if (candidate.includes("/")) {
      if (existsSync(candidate)) return candidate;
      continue;
    }
    const which = Bun.spawnSync(["which", candidate], { stdout: "pipe", stderr: "ignore" });
    const found = which.stdout.toString().trim();
    if (which.exitCode === 0 && found) return found;
  }
  return null;
}

/* -------------------------------- CDP ---------------------------------- */

type Json = Record<string, unknown>;

class Cdp {
  private nextId = 1;
  private pending = new Map<number, { resolve: (value: Json) => void; reject: (error: Error) => void }>();
  private listeners: Array<(message: Json) => void> = [];

  private constructor(private readonly ws: WebSocket) {
    ws.addEventListener("message", (event: MessageEvent) => {
      let message: Json;
      try {
        message = JSON.parse(typeof event.data === "string" ? event.data : "");
      } catch {
        return;
      }
      const id = message.id as number | undefined;
      if (typeof id === "number") {
        const waiter = this.pending.get(id);
        if (!waiter) return;
        this.pending.delete(id);
        if (message.error) waiter.reject(new Error(JSON.stringify(message.error)));
        else waiter.resolve((message.result ?? {}) as Json);
        return;
      }
      for (const listener of this.listeners) listener(message);
    });
  }

  static connect(url: string): Promise<Cdp> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const timer = setTimeout(() => reject(new Error("could not connect to the browser")), 15000);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve(new Cdp(ws));
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("browser connection failed"));
      });
    });
  }

  onMessage(listener: (message: Json) => void): void {
    this.listeners.push(listener);
  }

  send(method: string, params: Json = {}, sessionId?: string): Promise<Json> {
    const id = this.nextId++;
    const payload: Json = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, 15000);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.ws.send(JSON.stringify(payload));
    });
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      /* already gone */
    }
  }
}

/* ------------------------------- serving ------------------------------- */

function injectionTarget(html: string): string {
  const head = html.match(/<head[^>]*>/i);
  if (head && head.index !== undefined) {
    const at = head.index + head[0].length;
    return html.slice(0, at) + "\n" + PROBE + "\n" + html.slice(at);
  }
  // No <head>: put it before the first script so it still runs first.
  const script = html.search(/<script/i);
  if (script >= 0) return html.slice(0, script) + PROBE + "\n" + html.slice(script);
  return PROBE + "\n" + html;
}

function contentType(path: string): string {
  const ext = path.slice(path.lastIndexOf(".")).toLowerCase();
  const types: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".mp3": "audio/mpeg",
    ".ogg": "audio/ogg",
    ".wav": "audio/wav",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".wasm": "application/wasm",
    ".txt": "text/plain; charset=utf-8",
  };
  return types[ext] ?? "application/octet-stream";
}

/* --------------------------------- gate -------------------------------- */

export type GateOptions = { timeoutMs?: number; label?: string };

/**
 * Unpack, serve, load, and require Bridge initialisation plus game_ready.
 * Everything is loopback-only and torn down before returning.
 */
export async function gateArchive(archivePath: string, options: GateOptions = {}): Promise<GateResult> {
  const timeoutMs = options.timeoutMs ?? 20000;
  const started = Date.now();
  const result: GateResult = {
    ok: false,
    probe: null,
    reason: null,
    exceptions: [],
    externalRequests: [],
    durationMs: 0,
  };

  const browser = findBrowser();
  if (!browser) {
    result.reason = process.env.CHROME_PATH
      ? `CHROME_PATH points at ${process.env.CHROME_PATH}, which is not there`
      : "no Chrome or Chromium found — set CHROME_PATH, install one, or pass --no-runtime";
    result.durationMs = Date.now() - started;
    return result;
  }

  const dir = mkdtempSync(join(tmpdir(), "playgama-gate-"));

  let server: ReturnType<typeof Bun.serve> | null = null;
  let proc: ReturnType<typeof Bun.spawn> | null = null;
  let cdp: Cdp | null = null;

  try {
    const unpack = Bun.spawnSync(["unzip", "-q", "-o", archivePath, "-d", dir], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (unpack.exitCode !== 0) {
      result.reason = `could not unpack the archive: ${unpack.stderr.toString().trim() || "unzip failed"}`;
      return result;
    }
    if (!existsSync(join(dir, "index.html"))) {
      result.reason = "the archive has no index.html at its root";
      return result;
    }

    // Serve the unpacked archive with the probe added to the served copy only.
    writeFileSync(join(dir, "index.html"), injectionTarget(readFileSync(join(dir, "index.html"), "utf8")));

    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        let path = decodeURIComponent(url.pathname);
        if (path.endsWith("/")) path += "index.html";
        const file = join(dir, path);
        if (!file.startsWith(dir)) return new Response("forbidden", { status: 403 });
        const handle = Bun.file(file);
        if (!(await handle.exists())) return new Response("not found", { status: 404 });
        return new Response(handle, { headers: { "content-type": contentType(file) } });
      },
    });

    const pageUrl = `http://127.0.0.1:${server.port}/index.html`;

    // Launch headless, on a throwaway profile, with the port chosen by the OS.
    proc = Bun.spawn(
      [
        browser,
        "--headless=new",
        "--no-sandbox",
        "--disable-gpu",
        "--disable-dev-shm-usage",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--mute-audio",
        `--user-data-dir=${join(dir, ".profile")}`,
        "--remote-debugging-port=0",
        "about:blank",
      ],
      { stdout: "ignore", stderr: "pipe" },
    );

    const wsUrl = await readDevtoolsUrl(proc.stderr as ReadableStream<Uint8Array>, Date.now() + 15000);
    if (!wsUrl) {
      result.reason = "the browser did not expose a DevTools endpoint";
      return result;
    }

    cdp = await Cdp.connect(wsUrl);
    const created = await cdp.send("Target.createTarget", { url: "about:blank" });
    const attached = await cdp.send("Target.attachToTarget", {
      targetId: created.targetId,
      flatten: true,
    });
    const sessionId = attached.sessionId as string;

    cdp.onMessage((message) => {
      if (message.sessionId !== sessionId) return;
      if (message.method === "Runtime.exceptionThrown") {
        const details = (message.params as Json)?.exceptionDetails as Json | undefined;
        const exception = details?.exception as Json | undefined;
        const text =
          (exception?.description as string) || (details?.text as string) || "uncaught exception";
        result.exceptions.push(String(text).split("\n")[0]);
      }
      if (message.method === "Network.requestWillBeSent") {
        const url = ((message.params as Json)?.request as Json)?.url as string;
        if (typeof url !== "string") return;
        if (/^(http:\/\/127\.0\.0\.1:|data:|blob:|about:|chrome-extension:)/.test(url)) return;
        result.externalRequests.push(url);
      }
    });

    await cdp.send("Page.enable", {}, sessionId);
    await cdp.send("Runtime.enable", {}, sessionId);
    await cdp.send("Network.enable", {}, sessionId);
    await cdp.send("Page.navigate", { url: pageUrl }, sessionId);
    const navigatedAt = Date.now();

    // Poll the probe until the game reports ready or the deadline passes.
    const deadline = Date.now() + timeoutMs;
    let probe: ProbeState = { ...EMPTY_PROBE };
    while (Date.now() < deadline) {
      const evaluated = await cdp
        .send(
          "Runtime.evaluate",
          { expression: "JSON.stringify(window.__probe || null)", returnByValue: true },
          sessionId,
        )
        .catch(() => null);

      const value = (evaluated?.result as Json | undefined)?.value;
      if (typeof value === "string" && value !== "null") {
        try {
          const parsed = JSON.parse(value) as Partial<ProbeState>;
          probe = {
            hasBridge: Boolean(parsed.hasBridge),
            initialized: Boolean(parsed.initialized),
            ready: Boolean(parsed.ready),
            platform: parsed.platform ?? null,
            errors: Array.isArray(parsed.errors) ? parsed.errors.map(String) : [],
          };
          if (probe.ready) break;
          // A missing Bridge script is not something more waiting will fix.
          if (!probe.hasBridge && Date.now() - navigatedAt > 6000) break;
        } catch {
          /* the probe is not there yet */
        }
      }
      await Bun.sleep(120);
    }

    result.probe = probe;

    if (probe.ready) {
      result.ok = true;
    } else if (!probe.hasBridge) {
      result.reason = "window.bridge never appeared — the Bridge script is missing or did not load";
    } else if (!probe.initialized) {
      result.reason = "bridge.initialize() never resolved — the game may be stuck waiting on a platform";
    } else {
      result.reason = "Bridge initialised but the game never sent game_ready, so the platform waits forever";
    }

    return result;
  } catch (error) {
    result.reason = (error as Error).message;
    return result;
  } finally {
    result.durationMs = Date.now() - started;
    try {
      cdp?.close();
    } catch {
      /* ignore */
    }
    try {
      proc?.kill();
    } catch {
      /* ignore */
    }
    try {
      server?.stop(true);
    } catch {
      /* ignore */
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Reads the "DevTools listening on ws://..." line Chrome prints to stderr. */
async function readDevtoolsUrl(
  stream: ReadableStream<Uint8Array>,
  deadline: number,
): Promise<string | null> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (Date.now() < deadline) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const match = buffer.match(/ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[0-9a-f-]+/);
      if (match) return match[0];
    }
  } catch {
    /* fall through */
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* ignore */
    }
  }
  return null;
}

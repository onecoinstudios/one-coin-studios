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
 *
 * The build does not run as Bridge's mock platform. Mock is deliberately inert:
 * it reports no ad support and rejects what it does not have, so a build that
 * is green here could still reach review with a broken advertising path — and
 * advertising is the entire reason this studio ships games. Instead the gate
 * rewrites the served copy's config to force Bridge's qa_tool platform, which
 * is a real platform bridge inside the SDK driven by messages from a host, and
 * stands up a host for it (PLATFORM_HOST below). The build then sees a platform
 * that can show ads, so an interstitial and a rewarded ad run Bridge's own
 * advertisement module, ad state machine, pause and audio handling. If either
 * errors, fails or never completes, the gate fails.
 *
 * That run happens twice in the same browser: once in a desktop window, then
 * again as a phone — viewport, touch and a mobile user agent carrying the
 * running Chrome's own version, so a build that branches on either cannot keep
 * its desktop path. Playgama traffic is mostly mobile, and a build that only
 * boots — or only shows an ad — on a desktop is one the studio cannot earn from,
 * so each pass has to initialise Bridge, send game_ready and complete both ads on
 * its own.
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
  // A rejected then() is swallowed by the SDK's promise chains, which is how an
  // ad handler that throws can still look like a game that simply never starts.
  window.addEventListener("unhandledrejection", function(e){
    var reason = e && e.reason;
    p.errors.push("unhandled rejection: " + String((reason && (reason.message || reason)) || reason));
  });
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

/**
 * The platform the gate pretends to be. Bridge exposes qa_tool as a real
 * platform bridge: it speaks a documented message protocol to a host and takes
 * its capabilities from the host's handshake reply, including ad support. That
 * makes it the one platform a local run can put behind a game without a real
 * store or network — and unlike mock, it can show ads.
 */
const FAKE_PLATFORM_ID = "qa_tool";

/**
 * The host side of that protocol, injected before any game script.
 *
 * It answers the handshake (claiming interstitial and rewarded support), the
 * storage and player reads Bridge waits on — an unanswered storage read blocks
 * a game forever, which would look like "never sent game_ready" rather than a
 * harness fault — and it plays an ad when one is requested, reporting the same
 * start/open/close states a real platform reports. Everything is recorded in
 * window.__gatePlatform so the gate can prove the request crossed the wire.
 *
 * It serves only the placements the build declared in its own config, which it
 * learns from the handshake. A real platform was set up for named placements
 * and refuses anything else, so an ad requested for an unknown placement is
 * answered with failed rather than played — the one way a build can reach a
 * failed ad state through the gate instead of a stub that never asks.
 */
const PLATFORM_HOST = `<script>(function(){
  var SOURCE = "gate-platform";
  var host = window.__gatePlatform = { id: "qa_tool", handshakes: 0, storage: {}, requests: [], errors: [], replies: 0, rejections: 0, refused: [], placements: { interstitial: [], rewarded: [] } };

  function post(message){
    try {
      message.source = SOURCE;
      host.replies += 1;
      window.postMessage(message, "*");
    } catch (error) {
      host.errors.push("postMessage: " + error);
    }
  }

  function ad(action, status){
    post({ type: "advertisement", action: action, payload: { status: status } });
  }

  // Every id the build declared for an ad type, from Bridge's own handshake.
  // An entry may carry platform-specific names as well as its id, and the
  // platform is handed whichever one the config mapped for it, so all of them
  // count as declared.
  function declaredPlacements(config, type){
    var ids = [];
    var section = config && config.advertisement && config.advertisement[type];
    var list = section && section.placements;
    if (!Array.isArray(list)) return ids;
    list.forEach(function(entry){
      if (typeof entry === "string") { ids.push(entry); return; }
      if (!entry || typeof entry !== "object") return;
      Object.keys(entry).forEach(function(key){
        if (typeof entry[key] === "string") ids.push(entry[key]);
      });
    });
    return ids;
  }

  window.addEventListener("message", function(event){
    var data = event.data;
    if (!data || typeof data !== "object" || data.source === SOURCE) return;
    var type = data.type;
    var action = data.action;
    var options = data.options || {};
    if (!type || !action) return;

    try {
      if (type === "platform" && action === "initialize") {
        host.handshakes += 1;
        var config = (data.payload && data.payload.configFile && data.payload.configFile.resolvedOptions) || null;
        host.placements.interstitial = declaredPlacements(config, "interstitial");
        host.placements.rewarded = declaredPlacements(config, "rewarded");
        post({
          type: "platform",
          action: "initialize",
          supportedFeatures: ["isInterstitialSupported", "isRewardedSupported"],
          config: { platformLanguage: "en" }
        });
        return;
      }

      // The player request is its own module, and Bridge waits on it during
      // initialize() with no timeout — an unanswered one hangs every build.
      if (type === "player" && action === "get_player") {
        post({ type: "player", action: "get_player", id: data.id, player: { isAuthorized: false } });
        return;
      }

      if (type === "platform" && action === "get_server_time") {
        post({ type: "platform", action: "get_server_time", id: data.id, time: Date.now() });
        return;
      }

      if (type === "storage" && action === "get_data_from_storage") {
        var stored = {};
        stored[options.key] = Object.prototype.hasOwnProperty.call(host.storage, options.key) ? host.storage[options.key] : null;
        post({ type: "storage", action: "get_data_from_storage", id: data.id, storage: stored });
        return;
      }

      if (type === "storage" && action === "set_data_to_storage") {
        host.storage[options.key] = options.value;
        return;
      }

      if (type === "storage" && action === "delete_data_from_storage") {
        delete host.storage[options.key];
        return;
      }

      if (type === "advertisement" && (action === "interstitial" || action === "reward")) {
        var placement = options.placement === undefined ? null : options.placement;
        var declared = action === "interstitial" ? host.placements.interstitial : host.placements.rewarded;
        host.requests.push({ action: action, placement: placement });
        if (typeof placement === "string" && placement !== "" && declared.length > 0 && declared.indexOf(placement) < 0) {
          host.rejections += 1;
          host.refused.push({ action: action, placement: placement });
          ad(action, "failed");
          return;
        }
        if (action === "interstitial") {
          ad("interstitial", "start");
          setTimeout(function(){ ad("interstitial", "open"); }, 40);
          setTimeout(function(){ ad("interstitial", "close"); }, 80);
        } else {
          ad("reward", "start");
          setTimeout(function(){ ad("reward", "open"); }, 40);
          setTimeout(function(){ ad("reward", "rewarded"); }, 80);
          setTimeout(function(){ ad("reward", "close"); }, 120);
        }
      }
    } catch (error) {
      host.errors.push((type || "?") + "/" + (action || "?") + ": " + error);
    }
  });
})();</script>`;

/** Everything injected ahead of the build's own scripts. */
const INJECTION = `${PLATFORM_HOST}\n${PROBE}`;

/**
 * Installs the ad listeners and asks for an interstitial. Both ad paths are
 * driven the way a game drives them — the public advertisement API — so what
 * runs is Bridge's own module, not a stand-in for it.
 */
const ADS_INTERSTITIAL = `(function(){
  var probe = window.__probe;
  probe.ads = { supported: false, rewardedSupported: false, states: { interstitial: [], rewarded: [] }, errors: [] };
  var ad;
  try { ad = window.bridge.advertisement; } catch (error) { probe.ads.errors.push("bridge.advertisement: " + error); return false; }
  if (!ad) { probe.ads.errors.push("the build exposes no bridge.advertisement"); return false; }
  probe.ads.supported = !!ad.isInterstitialSupported;
  probe.ads.rewardedSupported = !!ad.isRewardedSupported;
  try {
    ad.on(window.bridge.EVENT_NAME.INTERSTITIAL_STATE_CHANGED, function(state){ probe.ads.states.interstitial.push(String(state)); });
    ad.on(window.bridge.EVENT_NAME.REWARDED_STATE_CHANGED, function(state){ probe.ads.states.rewarded.push(String(state)); });
  } catch (error) { probe.ads.errors.push("ad listener: " + error); }
  try { ad.showInterstitial(); } catch (error) { probe.ads.errors.push("showInterstitial threw: " + error); }
  return true;
})()`;

const ADS_REWARDED = `(function(){
  try { window.bridge.advertisement.showRewarded(); } catch (error) { window.__probe.ads.errors.push("showRewarded threw: " + error); }
  return true;
})()`;

export type ProbeState = {
  hasBridge: boolean;
  initialized: boolean;
  ready: boolean;
  platform: string | null;
  errors: string[];
};

/** What the page's bridge.advertisement reported while ads were driven. */
export type AdStates = {
  supported: boolean;
  rewardedSupported: boolean;
  states: { interstitial: string[]; rewarded: string[] };
  errors: string[];
};

/** The advertising half of the gate: both ad paths, start to finish. */
export type RevenueCheck = {
  ok: boolean;
  reason: string | null;
  /** Ad states Bridge emitted, in order: loading → opened → closed, etc. */
  interstitial: string[];
  rewarded: string[];
  /** Ad actions the fake platform actually received. */
  requested: string[];
};

/** One viewport's run of the gate, start to finish. */
export type GatePass = {
  /** Which emulation it ran under: "desktop", or the phone's size and touch. */
  viewport: string;
  ok: boolean;
  probe: ProbeState | null;
  /** Null when the build never became ready, so no ad could be shown. */
  revenue: RevenueCheck | null;
  /** Why this pass failed before any ad could run, or null. */
  reason: string | null;
  durationMs: number;
};

export type GateResult = {
  ok: boolean;
  /** Every viewport that ran, desktop first. Empty when no browser was found. */
  passes: GatePass[];
  /** The desktop pass, mirrored for callers that only need one answer. */
  probe: ProbeState | null;
  /** The desktop pass's ads, mirrored the same way. */
  revenue: RevenueCheck | null;
  /** The first failure, for a caller that reports a single line. */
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

/**
 * The DevTools client the gate drives its browser through. Exported so the
 * fixtures that need to load a page (test:play-ads) use the same one the gate
 * does, rather than a second copy that can drift from it.
 */
export class Cdp {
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
    return html.slice(0, at) + "\n" + INJECTION + "\n" + html.slice(at);
  }
  // No <head>: put it before the first script so it still runs first.
  const script = html.search(/<script/i);
  if (script >= 0) return html.slice(0, script) + INJECTION + "\n" + html.slice(script);
  return INJECTION + "\n" + html;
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

/** How long one ad gets to reach a terminal state, in ms. */
const AD_TIMEOUT_MS = 6000;

/**
 * The phone the second pass emulates: a common handset in portrait, at a device
 * pixel ratio that forces its layout, with touch enabled. Playgama traffic is
 * mostly mobile, and a build that only boots — or only shows an ad — in a
 * desktop window is one the studio cannot earn from.
 */
export const PHONE_VIEWPORT = { width: 390, height: 844, deviceScaleFactor: 3 };

/** Display name of that pass, shared by the gate's log lines. */
export const PHONE_VIEWPORT_LABEL = `phone ${PHONE_VIEWPORT.width} × ${PHONE_VIEWPORT.height}, touch`;

/** The phone the second pass claims to be, built from the browser running it. */
type PhoneIdentity = { userAgent: string; major: string };

/**
 * Work out the phone identity from the Chrome that is actually running the
 * gate, rather than a hardcoded version that drifts from it.
 *
 * Emulating a viewport and touch is not enough on its own: a build that branches
 * on `navigator.userAgent` or `navigator.userAgentData.mobile` would keep taking
 * its desktop path at phone size and pass a phone pass it never really ran. The
 * version lives in `Browser.getVersion`, whose product reads like
 * "Chrome/142.0.7444.60" ("HeadlessChrome/..." here), so the mobile string can
 * carry the same major as the browser underneath.
 */
async function phoneIdentity(devtools: Cdp): Promise<PhoneIdentity> {
  const info = await devtools.send("Browser.getVersion");
  const product = String((info.product as string | undefined) ?? "");
  const desktop = String((info.userAgent as string | undefined) ?? "");
  const major = product.match(/\/(\d+)\./)?.[1] ?? desktop.match(/Chrome\/(\d+)/)?.[1];
  if (!major) {
    throw new Error("could not read the browser version to build a phone user agent");
  }
  return {
    major,
    userAgent: `Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Mobile Safari/537.36`,
  };
}

/**
 * Show both ad types against the fake platform and report what happened.
 *
 * This is the only place the advertising path runs before Playgama review, so
 * the verdict is deliberately strict: an ad that Bridge skipped, that failed,
 * that never closed, that never reached the platform, or that threw inside the
 * game is a failure. Earning is the point of the build; a green gate that never
 * asked for an ad would be vouching for the one path it did not test.
 */
async function exerciseAds(
  cdp: Cdp,
  sessionId: string,
  probe: ProbeState,
  result: GateResult,
): Promise<RevenueCheck> {
  const report: RevenueCheck = { ok: false, reason: null, interstitial: [], rewarded: [], requested: [] };

  if (probe.platform !== FAKE_PLATFORM_ID) {
    report.reason = `the fake platform was not used — Bridge reports "${
      probe.platform ?? "none"
    }" (does the build bundle a Bridge version that supports qa_tool?)`;
    return report;
  }

  /** Run an expression and read its JSON value back, or null if it is not one. */
  const evaluate = async (expression: string): Promise<unknown> => {
    const evaluated = await cdp.send("Runtime.evaluate", { expression, returnByValue: true }, sessionId);
    const value = (evaluated?.result as Json | undefined)?.value;
    if (typeof value !== "string") return null;
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  };

  const readAds = async (): Promise<AdStates | null> =>
    (await evaluate("JSON.stringify((window.__probe && window.__probe.ads) || null)")) as AdStates | null;

  /** Poll until the ad reaches closed/failed, so a slow platform is not a fail. */
  const settle = async (which: "interstitial" | "rewarded"): Promise<AdStates | null> => {
    const deadline = Date.now() + AD_TIMEOUT_MS;
    let last: AdStates | null = null;
    while (Date.now() < deadline) {
      const state = await readAds();
      if (state) {
        last = state;
        if (state.states[which].includes("closed") || state.states[which].includes("failed")) return state;
      }
      await Bun.sleep(80);
    }
    return last;
  };

  /**
   * The placement the fake platform refused for one ad type, with the ids the
   * build did declare. A real platform was set up for named placements and
   * refuses anything else, so naming the refused id — and what was declared
   * instead — is what tells a studio which line of its config to fix.
   */
  const refusalFor = async (
    action: "interstitial" | "reward",
  ): Promise<{ placement: string; declared: string[] } | null> => {
    const host = (await evaluate(
      "JSON.stringify((window.__gatePlatform && { refused: window.__gatePlatform.refused, placements: window.__gatePlatform.placements }) || null)",
    )) as
      | {
          refused: Array<{ action: string; placement: string }>;
          placements: { interstitial: string[]; rewarded: string[] };
        }
      | null;
    const refused = (host?.refused ?? []).find((entry) => entry.action === action);
    if (!refused) return null;
    const declared = action === "interstitial" ? host?.placements.interstitial : host?.placements.rewarded;
    return { placement: String(refused.placement), declared: declared ?? [] };
  };

  /** Why an ad failed: the refused placement when there was one, else the cost. */
  const failureReason = (
    ad: string,
    refusal: { placement: string; declared: string[] } | null,
    otherwise: string,
  ): string => {
    if (!refusal) return `${ad} ended in failed — ${otherwise}`;
    const declared =
      refusal.declared.length > 0
        ? `it declared: ${refusal.declared.join(", ")}`
        : "it declared no placements";
    return `${ad} ended in failed — the platform refused the placement "${refusal.placement}", which the build never declared (${declared})`;
  };

  const before = result.exceptions.length;

  await evaluate(ADS_INTERSTITIAL);

  let state = await settle("interstitial");
  report.interstitial = state?.states.interstitial ?? [];

  if (!state) return { ...report, reason: "the page reported no ad state to read" };
  if (state.errors.length > 0) return { ...report, reason: state.errors[0] };
  if (!state.supported) {
    return {
      ...report,
      reason: "the build does not support interstitials (advertisement.interstitial.disable in its config?), so it can never be paid for an ad",
    };
  }
  if (report.interstitial.includes("failed")) {
    return {
      ...report,
      reason: failureReason(
        "the interstitial",
        await refusalFor("interstitial"),
        "a player would see no ad and the studio would earn nothing",
      ),
    };
  }
  if (!report.interstitial.includes("closed")) {
    return {
      ...report,
      reason: `the interstitial never closed (states: ${report.interstitial.join(" → ") || "none"})`,
    };
  }

  await evaluate(ADS_REWARDED);

  state = await settle("rewarded");
  report.rewarded = state?.states.rewarded ?? [];

  if (!state?.rewardedSupported) {
    return {
      ...report,
      reason: "the build does not support rewarded ads (advertisement.rewarded.disable in its config?), so a player can never be offered a reward",
    };
  }
  if (report.rewarded.includes("failed")) {
    return {
      ...report,
      reason: failureReason(
        "the rewarded ad",
        await refusalFor("reward"),
        "a player who watched it would get nothing",
      ),
    };
  }
  if (!report.rewarded.includes("rewarded")) {
    return {
      ...report,
      reason: `the rewarded ad closed without rewarding (states: ${report.rewarded.join(" → ") || "none"})`,
    };
  }
  if (!report.rewarded.includes("closed")) {
    return { ...report, reason: `the rewarded ad never closed (states: ${report.rewarded.join(" → ")})` };
  }

  const host = (await evaluate(
    "JSON.stringify((window.__gatePlatform && { requests: window.__gatePlatform.requests, errors: window.__gatePlatform.errors }) || null)",
  )) as { requests: Array<{ action: string }>; errors: string[] } | null;

  report.requested = (host?.requests ?? []).map((entry) => String(entry.action));

  if (host?.errors?.length) {
    return { ...report, reason: `the fake platform hit an error: ${host.errors[0]}` };
  }
  if (!report.requested.includes("interstitial") || !report.requested.includes("reward")) {
    return {
      ...report,
      reason: `an ad call never reached the platform (it received: ${report.requested.join(", ") || "nothing"})`,
    };
  }
  if (result.exceptions.length > before) {
    return { ...report, reason: `the game threw while the ad was showing: ${result.exceptions[before]}` };
  }

  return { ...report, ok: true };
}

/**
 * Unpack, serve, load, and require Bridge initialisation plus game_ready.
 * Everything is loopback-only and torn down before returning.
 */
export async function gateArchive(archivePath: string, options: GateOptions = {}): Promise<GateResult> {
  const timeoutMs = options.timeoutMs ?? 20000;
  const started = Date.now();
  const result: GateResult = {
    ok: false,
    passes: [],
    probe: null,
    reason: null,
    exceptions: [],
    externalRequests: [],
    revenue: null,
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

    // Force the fake platform in the served copy's config only. Mock would hide
    // the advertising path; the archive itself keeps the config Playgama ships.
    const configPath = join(dir, "playgama-bridge-config.json");
    if (existsSync(configPath)) {
      try {
        const config = JSON.parse(readFileSync(configPath, "utf8")) as Json;
        config.forciblySetPlatformId = FAKE_PLATFORM_ID;
        writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
      } catch (error) {
        result.reason = `could not read playgama-bridge-config.json to force the fake platform: ${(error as Error).message}`;
        return result;
      }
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

    const devtools = await Cdp.connect(wsUrl);
    cdp = devtools;
    const created = await devtools.send("Target.createTarget", { url: "about:blank" });
    const attached = await devtools.send("Target.attachToTarget", {
      targetId: created.targetId,
      flatten: true,
    });
    const sessionId = attached.sessionId as string;

    devtools.onMessage((message) => {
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
        // The phone pass reloads the same page, so the same URL is seen twice;
        // it is one request the build makes, not two.
        if (result.externalRequests.includes(url)) return;
        result.externalRequests.push(url);
      }
    });

    await devtools.send("Page.enable", {}, sessionId);
    await devtools.send("Runtime.enable", {}, sessionId);
    await devtools.send("Network.enable", {}, sessionId);

    /**
     * One viewport, start to finish: navigate (under emulation when asked), wait
     * for game_ready, then drive both ads. The probe lives on the document, so
     * every pass starts with a fresh one and records its own verdict.
     */
    const runPass = async (viewport: string, phone?: PhoneIdentity): Promise<GatePass> => {
      const passStarted = Date.now();

      // A phone is the size, the touch, and the user agent: emulating two of the
      // three lets a UA branch keep the desktop path and pass for the wrong
      // reason.
      if (phone) {
        await devtools.send(
          "Emulation.setDeviceMetricsOverride",
          { ...PHONE_VIEWPORT, mobile: true },
          sessionId,
        );
        await devtools.send(
          "Emulation.setTouchEmulationEnabled",
          { enabled: true, maxTouchPoints: 5 },
          sessionId,
        );
        await devtools.send(
          "Emulation.setUserAgentOverride",
          {
            userAgent: phone.userAgent,
            platform: "Linux armv8l",
            acceptLanguage: "en-US,en;q=0.9",
            // Client Hints are how a modern build asks "is this a phone?";
            // without them userAgentData still reports a desktop browser.
            userAgentMetadata: {
              brands: [
                { brand: "Chromium", version: phone.major },
                { brand: "Google Chrome", version: phone.major },
                { brand: "Not.A/Brand", version: "99" },
              ],
              fullVersionList: [
                { brand: "Chromium", version: `${phone.major}.0.0.0` },
                { brand: "Google Chrome", version: `${phone.major}.0.0.0` },
                { brand: "Not.A/Brand", version: "99.0.0.0" },
              ],
              fullVersion: `${phone.major}.0.0.0`,
              platform: "Android",
              platformVersion: "14.0.0",
              architecture: "",
              model: "Pixel 8",
              mobile: true,
              bitness: "64",
              wow64: false,
            },
          },
          sessionId,
        );
      }

      await devtools.send("Page.navigate", { url: pageUrl }, sessionId);
      const navigatedAt = Date.now();

      // Poll the probe until the game reports ready or the deadline passes.
      let probe: ProbeState = { ...EMPTY_PROBE };
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const evaluated = await devtools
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

      if (!probe.ready) {
        let reason: string;
        if (!probe.hasBridge) {
          reason = "window.bridge never appeared — the Bridge script is missing or did not load";
        } else if (!probe.initialized) {
          reason = "bridge.initialize() never resolved — the game may be stuck waiting on a platform";
        } else {
          reason = "Bridge initialised but the game never sent game_ready, so the platform waits forever";
        }
        // A qa_tool build that never initialises is usually the handshake not
        // landing, which is a harness fault rather than the build's — say so.
        const handshakes = await devtools
          .send(
            "Runtime.evaluate",
            { expression: "String(window.__gatePlatform ? window.__gatePlatform.handshakes : 0)", returnByValue: true },
            sessionId,
          )
          .then((value) => (value?.result as Json | undefined)?.value)
          .catch(() => null);
        if (handshakes === "0") reason += " (the fake platform never received Bridge's initialize handshake)";

        return {
          viewport,
          ok: false,
          probe,
          reason,
          revenue: {
            ok: false,
            reason: "no ad can be shown until the game is ready",
            interstitial: [],
            rewarded: [],
            requested: [],
          },
          durationMs: Date.now() - passStarted,
        };
      }

      const revenue = await exerciseAds(devtools, sessionId, probe, result);
      return {
        viewport,
        ok: revenue.ok,
        probe,
        reason: null,
        revenue,
        durationMs: Date.now() - passStarted,
      };
    };

    // Desktop first. A build that cannot boot in a plain window is not worth
    // reloading on a phone: it is the same failure, and the report should name
    // the pass that broke first.
    const desktop = await runPass("desktop");
    result.passes.push(desktop);
    result.probe = desktop.probe;
    result.revenue = desktop.revenue;
    if (!desktop.ok) {
      result.reason = desktop.reason ?? desktop.revenue?.reason ?? null;
      return result;
    }

    // Then the same build on a phone, in the same browser — emulated metrics and
    // touch, a reload, and the identical contract. Most Playgama traffic is
    // mobile, so a build that only boots or only shows ads in a desktop window
    // is one the studio cannot earn from.
    const phone = await runPass(PHONE_VIEWPORT_LABEL, await phoneIdentity(devtools));
    result.passes.push(phone);
    result.ok = phone.ok;
    if (!phone.ok) {
      const why = phone.reason ?? phone.revenue?.reason ?? "the phone pass did not complete";
      result.reason = `at the phone viewport (${PHONE_VIEWPORT.width} × ${PHONE_VIEWPORT.height}, touch): ${why}`;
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
export async function readDevtoolsUrl(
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

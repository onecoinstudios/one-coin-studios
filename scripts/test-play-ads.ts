#!/usr/bin/env bun
/**
 * test:play-ads — the page that earns has to hand the game to the ad host.
 *
 * The runtime gate proves an archive runs as qa_tool in isolation. The site's
 * earning path is different and lives entirely in src/play.ts: the approved
 * build is mounted in an iframe, the frame's URL carries
 * `?platform_id=standalone` so the in-game Bridge looks for a wrap host instead
 * of falling back to mock, and once the Playgama ads SDK and wrap host have
 * loaded, the host is initialised with the channel id, the game id and the
 * frame's own origin. Every part of that is one refactor away, and each failure
 * is silent in a different way: drop the query parameter and every game hangs
 * on initialize(); pass the wrong origin and the host refuses the frame; lose
 * the channel id from init and the ads are not attributed, so not paid.
 * check:monetization proves a channel id is set; nothing proved the page uses
 * it, and the runtime gate cannot see this lane at all because qa_tool is the
 * game's platform there, not a wrap host.
 *
 * So this builds the real site with a channel id, stages the dev-only Bridge
 * build from games/test-build as an approved release in that throwaway copy, then
 * loads the built play page in headless Chrome. The two Playgama scripts are
 * served by the fixture — the page has to ask playgama.com for them, in order,
 * and nothing here depends on the network — and the stub wrap host records the
 * config it was initialised with. The assertions are that contract: the frame
 * points at the approved build with platform_id=standalone, the ads SDK loads
 * before the wrap host, and init receives this channel, this game and this
 * frame's origin. The build happens in a temp copy, so the checkout, its ledger
 * and its CLID are never touched.
 *
 * The second half is the failure that lane otherwise hides. The frame is put up
 * with platform_id=standalone before either script loads, so when the wrap host
 * never arrives — an ad blocker, an offline phone, a bad deploy — Bridge waits
 * on initialize() and the player gets a game that never starts. The fixture
 * then fails each script in turn — the wrap host after the ads SDK loaded, then
 * the ads SDK itself, which never even requests the host — and proves the page
 * reloads the same build as a plain frame both times, with the game reaching
 * "playing".
 *
 * The healthy pass also fails on console warnings, read from the Log domain where
 * Chrome reports an iframe allow token it does not recognise; the failure phases
 * are excluded from that count because they provoke errors on purpose.
 *
 * Chrome is what runs the page, so the fixture skips — exit 0 and a line saying
 * so — when no browser is found, like test:runtime. The build is not skipped:
 * a site that cannot produce dist/play/index.html fails here.
 *
 * Exits 0 when every assertion passes, 1 when one fails, 2 on bad usage.
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { Cdp, findBrowser, readDevtoolsUrl } from "./lib/runtime-gate.ts";

function usage(): void {
  console.log(
    [
      "Usage",
      "  bun run test:play-ads",
      "",
      "  Builds the site in a throwaway copy with a channel id and the dev build",
      "  staged as an approved release, serves dist/ and loads the play page in",
      "  headless Chrome with the",
      "  Playgama scripts stubbed. Proves the game frame carries",
      "  platform_id=standalone, that the ads SDK loads before the wrap host, and",
      "  that the host is initialised with that channel id, game id and the",
      "  frame's origin — the lane the runtime gate cannot see. It then fails the",
      "  wrap host, and then the ads SDK itself, and proves the game still mounts",
      "  and reaches play both times. The healthy pass also fails on console",
      "  warnings, including an iframe allow token Chrome does not recognise.",
      "  Skips, exit 0, when there is no Chrome or Chromium to run the page in.",
      "",
      "Exits 0 when every assertion passes, 1 when one fails, 2 on bad usage.",
    ].join("\n"),
  );
}

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  usage();
  process.exit(0);
}

const unknownOption = process.argv.slice(2).find((arg) => arg.startsWith("-"));
if (unknownOption) {
  console.error(`Unknown option ${unknownOption}`);
  process.exit(2);
}

const repoRoot = resolve(import.meta.dir, "..");

/** The slate entry the fixture stages. It is dev-only: no release exists for it. */
const GAME = "test-build";
/** The version the fixture writes into its temp ledger for that build. */
const VERSION = "1.0.1";
/** The channel the fixture writes into src/games.ts, and the one init must see. */
const CHANNEL = "one-coin-studio-channel";
/** How long the page gets to mount, load both scripts and initialise the host. */
const READY_TIMEOUT_MS = 20000;

let failures = 0;
let assertions = 0;

function report(name: string, ok: boolean, detail = ""): void {
  assertions += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
  if (ok) return;
  failures += 1;
  for (const line of detail.trim().split("\n").slice(-10)) {
    if (line.trim()) console.log(`      ${line}`);
  }
}

/* ------------------------------- fixtures ------------------------------ */

/**
 * The ads SDK stand-in. All it has to do is announce itself so the test can
 * prove the page loads it, and in which order.
 */
const ADS_STUB = `window.__fixtureScripts = (window.__fixtureScripts || []).concat("ads");`;

/**
 * The wrap host stand-in. It records exactly what src/play.ts passes, then hands
 * back a marked object so the page's own `window.PLAYGAMA_WRAP_HOST` assignment
 * is observable too.
 */
const HOST_STUB = `window.__fixtureScripts = (window.__fixtureScripts || []).concat("host");
window.PlaygamaWrapHost = {
  init: function (config) {
    window.__wrapInit = {
      clid: config.clid,
      gameId: config.gameId,
      allowedGameOrigin: config.allowedGameOrigin,
      frameId: config.gameFrame ? config.gameFrame.id : null,
      frameSrc: config.gameFrame ? config.gameFrame.src : null
    };
    return { __fixture: true };
  }
};`;

/** What to answer a playgama.com request with. Unknown paths get an empty file. */
function stubFor(url: string): string {
  if (url.includes("/ads/")) return ADS_STUB;
  if (url.includes("wrap-host")) return HOST_STUB;
  return "";
}

/** Everything the play page did, read back in one evaluation. */
const STATE = `JSON.stringify((function () {
  var frame = document.getElementById("game-iframe");
  var empty = document.querySelector("[data-empty]");
  return {
    frame: frame
      ? {
          src: frame.src,
          id: frame.id,
          build: frame.dataset.build,
          staged: frame.dataset.staged,
          allow: frame.getAttribute("allow"),
        }
      : null,
    init: window.__wrapInit || null,
    initReturned: Boolean(window.PLAYGAMA_WRAP_HOST && window.PLAYGAMA_WRAP_HOST.__fixture),
    scripts: window.__fixtureScripts || [],
    ads: document.documentElement.dataset.ads || null,
    game: (function () {
      try {
        var doc = frame && frame.contentWindow ? frame.contentWindow.document : null;
        var state = doc ? doc.getElementById("state") : null;
        return state ? state.textContent : null;
      } catch (error) {
        return "unreadable";
      }
    })(),
    emptyHidden: Boolean(empty && empty.hasAttribute("hidden")),
    origin: location.origin
  };
})())`;

type PlayState = {
  frame: { src: string; id: string; build: string; staged: string; allow: string | null } | null;
  init: {
    clid?: string;
    gameId?: string;
    allowedGameOrigin?: string;
    frameId?: string | null;
    frameSrc?: string | null;
  } | null;
  initReturned: boolean;
  scripts: string[];
  /** The page's own marker for the ads lane: "on" after init, "off" after fallback. */
  ads: string | null;
  /** The fixture game's own status text, read from inside the frame: "playing" once ready. */
  game: string | null;
  emptyHidden: boolean;
  origin: string;
};

const browser = findBrowser();
if (!browser) {
  console.log(
    "\nSKIP  test:play-ads — no Chrome or Chromium found, and the play page needs one to run in.\n",
  );
  process.exit(0);
}

const tmp = mkdtempSync(join(tmpdir(), "play-ads-"));
const dist = join(tmp, "dist");

let server: ReturnType<typeof Bun.serve> | null = null;
let proc: ReturnType<typeof Bun.spawn> | null = null;
let cdp: Cdp | null = null;

try {
  // The site, not a copy of one page: the play page imports the real slate and
  // reads the real ledger at build time, so both have to come along.
  cpSync(join(repoRoot, "src"), join(tmp, "src"), { recursive: true });
  cpSync(join(repoRoot, "play"), join(tmp, "play"), { recursive: true });
  cpSync(join(repoRoot, "public"), join(tmp, "public"), { recursive: true });
  // The build under test is the dev fixture in games/test-build: the repo keeps
  // no release of it, so the fixture stages it here as one. That is also why
  // public/builds no longer carries a copy that CI would gate on every run.
  const staged = join(tmp, "public", "builds", GAME, VERSION);
  mkdirSync(dirname(staged), { recursive: true });
  cpSync(join(repoRoot, "games", GAME), staged, { recursive: true });
  if (!existsSync(join(staged, "index.html"))) {
    console.error(`\nNo games/${GAME} to stage — the fixture needs the dev build to serve.\n`);
    process.exit(1);
  }
  cpSync(join(repoRoot, "index.html"), join(tmp, "index.html"));
  cpSync(join(repoRoot, "vite.config.ts"), join(tmp, "vite.config.ts"));
  // The config imports the page discovery shared with check:brand, so the copy
  // needs that module or the fixture's build fails before it renders anything.
  mkdirSync(join(tmp, "scripts", "lib"), { recursive: true });
  cpSync(
    join(repoRoot, "scripts", "lib", "page-routes.ts"),
    join(tmp, "scripts", "lib", "page-routes.ts"),
  );
  // Vite builds with the repo's own toolchain, not an installed copy of one.
  symlinkSync(join(repoRoot, "node_modules"), join(tmp, "node_modules"), "dir");

  // The channel id, written the way a studio writes it, into the build's copy.
  const games = readFileSync(join(repoRoot, "src", "games.ts"), "utf8").replace(
    /^export const CLID = .*;$/m,
    `export const CLID = "${CHANNEL}";`,
  );
  if (!games.includes(`export const CLID = "${CHANNEL}";`)) {
    console.error(`\nCould not find the CLID line in src/games.ts to set for the fixture.\n`);
    process.exit(1);
  }
  writeFileSync(join(tmp, "src", "games.ts"), games);

  // An approval on that exact build, so GAMES resolves it and the page mounts a
  // frame instead of the "not public yet" state. Nothing checks the digest here;
  // check:builds owns that.
  const ledger = {
    games: [
      {
        slug: GAME,
        active: VERSION,
        releases: [
          {
            version: VERSION,
            releasedAt: "2026-01-01",
            digest: "sha256:fixture",
            archive: `builds/${GAME}-${VERSION}.zip`,
            archiveSha256: "sha256:fixture",
            files: 0,
            bytes: 0,
            approval: { date: "2026-01-01", reference: "play-ads fixture" },
          },
        ],
      },
    ],
  };
  writeFileSync(join(tmp, "releases.json"), `${JSON.stringify(ledger, null, 2)}\n`);

  const vite = join(repoRoot, "node_modules", ".bin", "vite");
  if (!existsSync(vite)) {
    console.error(`\nNo vite at ${vite} — run bun install first.\n`);
    process.exit(1);
  }

  console.log(`\nThe play page's ads lane  ${tmp}\n`);

  const build = Bun.spawnSync([vite, "build", "--logLevel", "warn"], {
    cwd: tmp,
    env: { ...process.env, NO_COLOR: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const buildOut = `${build.stdout.toString()}${build.stderr.toString()}`.trim();
  const pageExists = existsSync(join(dist, "play", "index.html"));
  report(`the site builds the play page (${GAME} ${VERSION})`, build.exitCode === 0 && pageExists, buildOut);
  if (!pageExists) {
    console.log(`\nThe site did not build, so the play page could not be loaded.\n`);
    process.exit(1);
  }

  // Serve exactly what Pages would upload.
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      let path = decodeURIComponent(url.pathname);
      if (path.endsWith("/")) path += "index.html";
      const file = join(dist, path);
      if (!file.startsWith(dist)) return new Response("forbidden", { status: 403 });
      const handle = Bun.file(file);
      if (!(await handle.exists())) return new Response("not found", { status: 404 });
      return new Response(handle, { headers: { "content-type": handle.type || "application/octet-stream" } });
    },
  });
  const origin = `http://127.0.0.1:${server.port}`;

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
      `--user-data-dir=${join(tmp, ".profile")}`,
      "--remote-debugging-port=0",
      "about:blank",
    ],
    { stdout: "ignore", stderr: "pipe" },
  );

  const wsUrl = await readDevtoolsUrl(proc.stderr as ReadableStream<Uint8Array>, Date.now() + 15000);
  if (!wsUrl) {
    report("the browser exposes a DevTools endpoint", false, "no ws:// line from Chrome");
    process.exit(1);
  }

  cdp = await Cdp.connect(wsUrl);
  const created = await cdp.send("Target.createTarget", { url: "about:blank" });
  const attached = await cdp.send("Target.attachToTarget", {
    targetId: created.targetId,
    flatten: true,
  });
  const sessionId = attached.sessionId as string;

  /** Playgama URLs the page asked for, in request order. */
  const requested: string[] = [];
  const unexpected: string[] = [];
  const consoleErrors: string[] = [];
  const consoleWarnings: string[] = [];
  /** Set for the failure passes: any Playgama URL containing this answers with a network error. */
  let failUrl: string | null = null;

  cdp.onMessage((message) => {
    if (message.sessionId !== sessionId) return;

    if (message.method === "Fetch.requestPaused") {
      const params = (message.params ?? {}) as Record<string, unknown>;
      const requestId = String(params.requestId);
      const url = String(((params.request as Record<string, unknown>) ?? {}).url ?? "");
      requested.push(url);
      if (failUrl && url.includes(failUrl)) {
        cdp
          ?.send("Fetch.failRequest", { requestId, errorReason: "Failed" }, sessionId)
          .catch((error: Error) => unexpected.push(`fail ${url}: ${error.message}`));
        return;
      }
      const body = stubFor(url);
      if (body === "" && !url.includes("/ads/") && !url.includes("wrap-host")) unexpected.push(url);
      cdp
        ?.send(
          "Fetch.fulfillRequest",
          {
            requestId,
            responseCode: 200,
            responseHeaders: [
              { name: "content-type", value: "text/javascript; charset=utf-8" },
              { name: "cache-control", value: "no-store" },
            ],
            body: Buffer.from(body).toString("base64"),
          },
          sessionId,
        )
        .catch((error: Error) => unexpected.push(`fulfill ${url}: ${error.message}`));
      return;
    }

    // Chrome reports an iframe allow token it does not recognise through the Log
    // domain, not console.*: without this the page looks clean to the console API
    // while DevTools shows "Unrecognized feature" on every load.
    if (message.method === "Log.entryAdded") {
      const params = (message.params ?? {}) as Record<string, unknown>;
      const entry = (params.entry ?? {}) as Record<string, unknown>;
      const level = String(entry.level ?? "");
      const text = String(entry.text ?? "");
      if (!text) return;
      if (level === "error") consoleErrors.push(text);
      else if (level === "warning") consoleWarnings.push(text);
      return;
    }

    if (message.method === "Runtime.consoleAPICalled") {
      const params = (message.params ?? {}) as Record<string, unknown>;
      const kind = params.type;
      if (kind !== "error" && kind !== "warning") return;
      const args = Array.isArray(params.args) ? params.args : [];
      const text = args
        .map((arg) => {
          const entry = (arg ?? {}) as Record<string, unknown>;
          return String(entry.value ?? entry.description ?? "");
        })
        .join(" ");
      if (!text) return;
      (kind === "error" ? consoleErrors : consoleWarnings).push(text);
    }
  });

  await cdp.send("Page.enable", {}, sessionId);
  await cdp.send("Runtime.enable", {}, sessionId);
  await cdp.send("Log.enable", {}, sessionId);
  await cdp.send("Network.enable", {}, sessionId);
  // The page's fonts are third-party and irrelevant here; block them so the run
  // is identical offline and nothing decides to wait on the network.
  await cdp.send(
    "Network.setBlockedURLs",
    { urls: ["*fonts.googleapis.com*", "*fonts.gstatic.com*"] },
    sessionId,
  );
  // Only Playgama's two scripts are intercepted: the page must request them
  // itself, from the URLs src/play.ts names.
  await cdp.send(
    "Fetch.enable",
    { patterns: [{ urlPattern: "https://playgama.com/*" }] },
    sessionId,
  );

  const evaluate = async (expression: string): Promise<unknown> => {
    const evaluated = await cdp?.send(
      "Runtime.evaluate",
      { expression, returnByValue: true },
      sessionId,
    );
    const value = (evaluated?.result as Record<string, unknown> | undefined)?.value;
    if (typeof value !== "string") return null;
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  };

  await cdp.send("Page.navigate", { url: `${origin}/play/?game=${GAME}` }, sessionId);

  const navigatedAt = Date.now();
  let state: PlayState | null = null;
  while (Date.now() < navigatedAt + READY_TIMEOUT_MS) {
    state = (await evaluate(STATE)) as PlayState | null;
    if (state?.init) break;
    // No frame and a page that is not going to grow one: stop waiting.
    if (state && !state.frame && Date.now() - navigatedAt > 6000) break;
    await Bun.sleep(120);
  }

  let frameUrl: URL | null = null;
  try {
    frameUrl = state?.frame ? new URL(state.frame.src) : null;
  } catch {
    frameUrl = null;
  }

  const them = () =>
    [
      `state  ${JSON.stringify(state)}`,
      `asked  ${requested.join(", ") || "nothing"}`,
      unexpected.length > 0 ? `unexpected  ${unexpected.join(", ")}` : "",
      consoleErrors.length > 0 ? `console  ${consoleErrors.slice(-4).join(" | ")}` : "",
      consoleWarnings.length > 0 ? `warnings  ${consoleWarnings.slice(-4).join(" | ")}` : "",
    ]
      .filter(Boolean)
      .join("\n");

  report(
    "the play page mounts the approved build",
    Boolean(frameUrl) &&
      frameUrl?.pathname === `/builds/${GAME}/${VERSION}/index.html` &&
      state?.frame?.id === "game-iframe",
    them(),
  );
  report(
    "the frame asks Bridge for the standalone platform",
    frameUrl?.searchParams.get("platform_id") === "standalone",
    them(),
  );
  report(
    "the frame is the pinned release, not a staged build",
    state?.frame?.staged === "false" && state?.frame?.build === VERSION,
    them(),
  );

  // The guide's list, written out here on purpose: importing the page's constant
  // would pass even if the constant itself lost a token, which is the failure
  // worth catching. This is the specification, the page is the implementation.
  const guide = [
    "autoplay",
    "fullscreen",
    "gamepad",
    "gyroscope",
    "accelerometer",
    "clipboard-read",
    "clipboard-write",
    "encrypted-media",
    "picture-in-picture",
    "screen-wake-lock",
  ];
  const frameAllow = (state?.frame?.allow ?? "").split(";").map((token) => token.trim());
  report(
    "the frame carries the permissions the standalone guide lists",
    guide.every((token) => frameAllow.includes(token)),
    `missing ${guide.filter((token) => !frameAllow.includes(token)).join(", ")} — got ${state?.frame?.allow}`,
  );
  report(
    "the ads SDK loads before the wrap host",
    state?.scripts.join(" → ") === "ads → host",
    them(),
  );
  report("the wrap host is initialised", Boolean(state?.init), them());
  report("init carries this page's channel id", state?.init?.clid === CHANNEL, them());
  report("init carries the game id", state?.init?.gameId === GAME, them());
  report(
    "init allows the frame's own origin",
    state?.init?.allowedGameOrigin === frameUrl?.origin && frameUrl?.origin === origin,
    them(),
  );
  report(
    "init is handed the frame it will wrap",
    state?.init?.frameId === "game-iframe" && state?.init?.frameSrc === state?.frame?.src,
    them(),
  );
  report("the page keeps the handle init returned", Boolean(state?.initReturned), them());
  report(
    "the ads path did not fall back",
    !consoleErrors.some((line) => line.includes("Playgama ads unavailable")),
    them(),
  );
  // Before any failure phase: those deliberately provoke errors, so a warning
  // count taken afterwards would say nothing about the page players get.
  report(
    "the ads lane logs no console warnings, so the frame's allow list is clean",
    consoleWarnings.length === 0,
    them(),
  );
  report("the play page does not show the not-public state", Boolean(state?.emptyHidden), them());

  // --------------------------- the scripts fail -------------------------
  // platform_id=standalone is already on the frame before either script loads,
  // so any failure in this lane is the difference between "ads off" and "game
  // never starts". Both branches are exercised: the wrap host dying after the
  // ads SDK loaded, and the ads SDK itself never arriving — the second never
  // even requests the host, so the fallback cannot depend on having tried.
  const recoverWith = async (fail: string) => {
    failUrl = fail;
    requested.length = 0;
    consoleErrors.length = 0;

    await cdp?.send("Page.navigate", { url: `${origin}/play/?game=${GAME}` }, sessionId);

    const startedAt = Date.now();
    let page: PlayState | null = null;
    while (Date.now() < startedAt + READY_TIMEOUT_MS) {
      page = (await evaluate(STATE)) as PlayState | null;
      if (page?.frame && page.ads === "off" && page.game === "playing") break;
      await Bun.sleep(150);
    }

    let url: URL | null = null;
    try {
      url = page?.frame ? new URL(page.frame.src) : null;
    } catch {
      url = null;
    }

    const asked = [...requested];
    const errors = [...consoleErrors];
    const detail = () =>
      [
        `state  ${JSON.stringify(page)}`,
        `asked  ${asked.join(", ") || "nothing"}`,
        unexpected.length > 0 ? `unexpected  ${unexpected.join(", ")}` : "",
        errors.length > 0 ? `console  ${errors.slice(-4).join(" | ")}` : "",
      ]
        .filter(Boolean)
        .join("\n");

    return { page, url, asked, errors, detail };
  };

  // Branch one: the ads SDK loads, the wrap host does not.
  const hostDown = await recoverWith("wrap-host");
  report(
    "a failed wrap host keeps the game mounted on the same build",
    Boolean(hostDown.url) &&
      hostDown.url?.pathname === `/builds/${GAME}/${VERSION}/index.html` &&
      hostDown.page?.frame?.id === "game-iframe",
    hostDown.detail(),
  );
  report(
    "the fallback frame drops platform_id so Bridge can boot",
    Boolean(hostDown.url) && !hostDown.url?.searchParams.has("platform_id"),
    hostDown.detail(),
  );
  report(
    "the wrap host is never initialised in the fallback",
    hostDown.page !== null && hostDown.page.init === null && hostDown.page.initReturned === false,
    hostDown.detail(),
  );
  report("the page marks ads off", hostDown.page?.ads === "off", hostDown.detail());
  report(
    "the game itself reaches playable, not just a frame",
    hostDown.page?.game === "playing",
    hostDown.detail(),
  );
  report(
    "the failed host is reported rather than swallowed",
    hostDown.errors.some((line) => line.includes("Playgama ads unavailable")),
    hostDown.detail(),
  );

  // Branch two: the first script never arrives, so the host is never asked for.
  const sdkDown = await recoverWith("/ads/");
  report(
    "a failed ads SDK keeps the game mounted on the same build",
    Boolean(sdkDown.url) &&
      sdkDown.url?.pathname === `/builds/${GAME}/${VERSION}/index.html` &&
      sdkDown.page?.frame?.id === "game-iframe",
    sdkDown.detail(),
  );
  report(
    "the fallback frame drops platform_id when the first script fails",
    Boolean(sdkDown.url) && !sdkDown.url?.searchParams.has("platform_id"),
    sdkDown.detail(),
  );
  report(
    "the wrap host is never requested when the ads SDK fails",
    !sdkDown.asked.some((url) => url.includes("wrap-host")),
    sdkDown.detail(),
  );
  report(
    "no host is initialised when the ads SDK fails",
    sdkDown.page !== null && sdkDown.page.init === null && sdkDown.page.initReturned === false,
    sdkDown.detail(),
  );
  report("the page marks ads off when the first script fails", sdkDown.page?.ads === "off", sdkDown.detail());
  report(
    "the game reaches playable when the ads SDK fails",
    sdkDown.page?.game === "playing",
    sdkDown.detail(),
  );
  report(
    "the early failure is reported rather than swallowed",
    sdkDown.errors.some((line) => line.includes("Playgama ads unavailable")),
    sdkDown.detail(),
  );
} finally {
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
  rmSync(tmp, { recursive: true, force: true });
}

if (failures === 0) {
  console.log(
    `\nThe play page hands the game to the ads host, and still plays without it — ${assertions} assertions\n`,
  );
  process.exit(0);
}

console.log(`\nThe play page's ads lane broke — ${failures} of ${assertions} assertions\n`);
process.exit(1);

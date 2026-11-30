#!/usr/bin/env bun
/**
 * test:dev — the dev-only build the play page can mount without a release.
 *
 * src/games.ts keeps a DEV_BUILDS map so `bun run dev` can put a real Bridge
 * game in the wrapper before Playgama has approved anything: play/?game=<slug>
 * resolves no release in releases.json, falls back to games/<slug>/, and mounts
 * that folder in the iframe. It is the one path that never goes through
 * package:game, the runtime gate or a deploy, which is exactly why it rots
 * silently — a moved fixture folder, a changed BASE_URL or a strict production
 * guard would leave the dev lane broken and the first anyone would know is a
 * hand test that someone forgot to run.
 *
 * So this serves the real dev server, opens the play page, and reads the page
 * back: the frame points at games/<slug>/index.html with no platform_id, the
 * Bridge inside it reports the mock platform, the game reaches "playing", and
 * the page logged no console warnings or errors and asked playgama.com for
 * nothing. The warning half catches an iframe allow token Chrome does not
 * recognise, which is otherwise one log line per play page and easy to miss. Mock,
 * not standalone, is the point: with no wrap host there is nothing to answer a
 * standalone frame, so the mock platform is what keeps the game playable.
 *
 * Chrome is what runs the page, so the fixture skips — exit 0 and a line saying
 * so — when no browser is found, like test:runtime and test:play-ads.
 *
 * Exits 0 when the dev lane mounts the fixture, 1 when it does not, 2 on bad
 * usage.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { createServer } from "vite";

import { Cdp, findBrowser, readDevtoolsUrl } from "./lib/runtime-gate.ts";

function usage(): void {
  console.log(
    [
      "Usage",
      "  bun run test:dev",
      "",
      "  Serves the real vite dev server, opens play/?game=test-build and asserts",
      "  the page mounts games/test-build in the iframe — the DEV_BUILDS path no",
      "  release, gate or deploy ever touches — with Bridge on the mock platform,",
      "  the game reaching play, no console warnings or errors, and no",
      "  playgama.com requests.",
      "  Skips, exit 0, when there is no Chrome or Chromium to run the page in.",
      "",
      "Exits 0 when the dev lane mounts the fixture, 1 when it does not, 2 on bad",
      "usage.",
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

/** The slate entry that has a dev build and no release. */
const GAME = "test-build";
/** How long the page gets to mount the frame and finish Bridge init. */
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

/**
 * Everything the page did, read back in one evaluation. Bridge getters throw (and
 * log) when the SDK is not ready, so `version` and `platform.id` are only touched
 * once `isInitialized` is true — otherwise the polling itself would look like a
 * console error.
 */
const STATE = `JSON.stringify((function () {
  var frame = document.getElementById("game-iframe");
  var empty = document.querySelector("[data-empty]");
  var inner = null;
  var version = null;
  var platform = null;
  var log = null;
  try {
    var win = frame && frame.contentWindow ? frame.contentWindow : null;
    var doc = win ? win.document : null;
    var state = doc ? doc.getElementById("state") : null;
    inner = state ? state.textContent : null;
    var items = doc ? doc.querySelectorAll("#log li") : null;
    log = items ? items.length : null;
    if (win && win.bridge && win.bridge.isInitialized) {
      version = win.bridge.version;
      platform = win.bridge.platform.id;
    }
  } catch (error) {
    inner = "unreadable: " + error.message;
  }
  return {
    url: location.href,
    title: document.title,
    frame: frame ? { src: frame.src, build: frame.dataset.build, staged: frame.dataset.staged } : null,
    innerState: inner,
    bridgeVersion: version,
    platformId: platform,
    logLines: log,
    pageBuild: document.documentElement.dataset.build || null,
    emptyHidden: Boolean(empty && empty.hasAttribute("hidden"))
  };
})())`;

type DevState = {
  url: string;
  title: string;
  frame: { src: string; build: string; staged: string } | null;
  innerState: string | null;
  bridgeVersion: string | null;
  platformId: string | null;
  logLines: number | null;
  pageBuild: string | null;
  emptyHidden: boolean;
};

const browser = findBrowser();
if (!browser) {
  console.log("\nSKIP  test:dev — no Chrome or Chromium found, and the play page needs one to run in.\n");
  process.exit(0);
}

const repoRoot = resolve(import.meta.dir, "..");
/** Chrome's profile: a temp folder, never inside the repo. */
const profile = mkdtempSync(join(tmpdir(), "dev-fixture-"));
const server = await createServer({
  root: repoRoot,
  // The dev server's own output is noise here; failures are read from the page.
  logLevel: "silent",
  server: { host: "127.0.0.1", port: 5187, strictPort: false },
});

let proc: ReturnType<typeof Bun.spawn> | null = null;
let cdp: Cdp | null = null;

try {
  await server.listen();
  const origin = server.resolvedUrls?.local?.[0];
  if (!origin) {
    report("the dev server reports a loopback url", false, JSON.stringify(server.resolvedUrls));
    process.exit(1);
  }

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
      `--user-data-dir=${profile}`,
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
  const attached = await cdp.send("Target.attachToTarget", { targetId: created.targetId, flatten: true });
  const sessionId = attached.sessionId as string;

  const consoleErrors: string[] = [];
  const consoleWarnings: string[] = [];
  const playgama: string[] = [];

  cdp.onMessage((message) => {
    if (message.sessionId !== sessionId) return;

    // Chrome reports an iframe allow token it does not recognise through the Log
    // domain, not console.*: without this the page looks clean while DevTools
    // shows "Unrecognized feature" on every load.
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

    if (message.method === "Network.requestWillBeSent") {
      const params = (message.params ?? {}) as Record<string, unknown>;
      const url = String(((params.request as Record<string, unknown>) ?? {}).url ?? "");
      if (url.includes("playgama.com")) playgama.push(url);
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
  // The page's fonts are third-party and irrelevant: blocking them keeps the run
  // identical offline and stops anything waiting on the network.
  await cdp.send(
    "Network.setBlockedURLs",
    { urls: ["*fonts.googleapis.com*", "*fonts.gstatic.com*"] },
    sessionId,
  );

  const evaluate = async (expression: string): Promise<DevState | null> => {
    const evaluated = await cdp?.send("Runtime.evaluate", { expression, returnByValue: true }, sessionId);
    const value = (evaluated?.result as Record<string, unknown> | undefined)?.value;
    if (typeof value !== "string") return null;
    try {
      return JSON.parse(value) as DevState;
    } catch {
      return null;
    }
  };

  console.log(`\nThe dev lane  ${origin}play/?game=${GAME}\n`);

  await cdp.send("Page.navigate", { url: `${origin}play/?game=${GAME}` }, sessionId);

  const startedAt = Date.now();
  let state: DevState | null = null;
  while (Date.now() < startedAt + READY_TIMEOUT_MS) {
    state = await evaluate(STATE);
    if (state?.frame && state.innerState === "playing") break;
    // No frame and no sign of one: the page chose the not-public state, and
    // waiting the full timeout would only make the failure slower.
    if (state && !state.frame && Date.now() - startedAt > 6000) break;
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
      playgama.length > 0 ? `playgama  ${playgama.join(", ")}` : "",
      consoleErrors.length > 0 ? `console  ${consoleErrors.slice(-4).join(" | ")}` : "",
      consoleWarnings.length > 0 ? `warnings  ${consoleWarnings.slice(-4).join(" | ")}` : "",
    ]
      .filter(Boolean)
      .join("\n");

  report(
    "the dev server serves the play page for the dev-only game",
    state !== null && state.url.includes(`play/?game=${GAME}`),
    them(),
  );
  report(
    "the page mounts the dev build from games/",
    frameUrl !== null && frameUrl.pathname === `/games/${GAME}/index.html`,
    them(),
  );
  report(
    "the frame is marked as the dev build, not a release",
    state?.frame?.build === "dev" && state?.frame?.staged === "true" && state?.pageBuild === "dev",
    them(),
  );
  report(
    "the frame asks for no platform, so Bridge falls back to mock",
    frameUrl !== null && !frameUrl.searchParams.has("platform_id"),
    them(),
  );
  report(
    "Bridge inside the frame reports the mock platform",
    state?.platformId === "mock",
    them(),
  );
  report(
    "Bridge initialised and the game reached play",
    state?.innerState === "playing" && typeof state?.bridgeVersion === "string" && (state?.logLines ?? 0) > 0,
    them(),
  );
  report(
    "the page shows the game, not the not-public state",
    state?.emptyHidden === true,
    them(),
  );
  report(
    "no Playgama scripts were requested on the mock platform",
    playgama.length === 0,
    them(),
  );
  report("the page logged no console errors", consoleErrors.length === 0, them());
  report(
    "the page logged no console warnings, so the frame's allow list is clean",
    consoleWarnings.length === 0,
    them(),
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
  await Bun.sleep(200);
  rmSync(profile, { recursive: true, force: true });
  await server.close();
}

if (failures === 0) {
  console.log(`\nThe dev lane mounts the fixture on the mock platform — ${assertions} assertions\n`);
  process.exit(0);
}

console.log(`\nThe dev lane is broken — ${failures} of ${assertions} assertions\n`);
process.exit(1);

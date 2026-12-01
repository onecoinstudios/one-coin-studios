import "./site";
import { CLID, GAMES, stagedBuild } from "./games";
import { EMBED_ALLOW, partnersEmbed } from "./partners";

const AD_SDK = "https://playgama.com/ads/common.v0.2.js";
const WRAP_HOST = "https://playgama.com/platform-sdk/wrap-host.v1.js";

declare global {
  interface Window {
    PlaygamaWrapHost?: {
      init: (config: Record<string, unknown>) => unknown;
    };
    PLAYGAMA_WRAP_HOST?: unknown;
  }
}

const stage = document.querySelector<HTMLDivElement>("[data-stage]");
const empty = document.querySelector<HTMLDivElement>("[data-empty]");
const titleEl = document.querySelector<HTMLElement>("[data-game-title]");
const metaEl = document.querySelector<HTMLElement>("[data-game-meta]");

const slug = new URLSearchParams(location.search).get("game") ?? "";
const game = GAMES.find((entry) => entry.slug === slug);

if (game && titleEl) {
  titleEl.textContent = game.title;
  document.title = `${game.title} — One-Coin Studios`;
  document.documentElement.dataset.game = game.slug;
}

const embed = game ? partnersEmbed(game.slug) : null;

if (!game) {
  // No game in the URL: send people to the slate rather than an empty stage.
  if (metaEl) metaEl.textContent = "Pick a game from the games page.";
  location.replace(`${import.meta.env.BASE_URL}games/`);
} else if (embed) {
  // Playgama's Partners embed is the default: the game stays on Playgama's
  // servers, so its ads and attribution run there, and no build is self-hosted.
  mountEmbed(embed, game.slug);
} else {
  // GAMES only carries an approved release. The dev server may also serve the
  // newest staged one, so the wrapper lane can be worked on before Playgama
  // reviews anything; `import.meta.env.DEV` is false in what ships, and dist/
  // only ever contains approved builds.
  const staged = import.meta.env.DEV ? stagedBuild(game.slug) : null;
  const pin = game.buildUrl
    ? { version: game.buildVersion, url: game.buildUrl, staged: false }
    : staged
      ? { ...staged, staged: true }
      : null;

  if (!pin) {
    empty?.removeAttribute("hidden");
  } else if (stage) {
    if (pin.version) document.documentElement.dataset.build = pin.version;
    mountGame(pin.url, game.slug, pin.version, pin.staged);
  }
}

function mountEmbed(url: string, gameId: string): void {
  const frame = document.createElement("iframe");
  frame.id = "game-iframe";
  frame.className = "game-frame";
  // Verbatim: the clid and every other query parameter stay as Playgama issued
  // them, so the session is attributed and the embed keeps working.
  frame.src = url;
  frame.title = `${gameId} — Playgama`;
  frame.allow = EMBED_ALLOW;
  frame.allowFullscreen = true;
  // No sandbox attribute on purpose: Playgama's ads need scripts, same-origin
  // access and popups, and a sandbox that is one token short quietly kills them.
  frame.dataset.source = "partners";
  document.documentElement.dataset.source = "partners";
  stage?.appendChild(frame);
}

function mountGame(buildUrl: string, gameId: string, version: string, isStaged: boolean): void {
  // The ledger's path is relative to the site root, so prefix the build base:
  // "/" on a custom domain, "/repo/" on a GitHub Pages project site. Absolute,
  // so the frame's origin (and the ad host's allowed origin) is unambiguous.
  const pinned = `${import.meta.env.BASE_URL}${buildUrl}`;

  // `platform_id=standalone` tells the in-game Bridge to talk to a wrap host.
  // With no CLID there is no host to answer it, so the game would hang on
  // initialize() — without the parameter Bridge falls back to its mock
  // platform and the game runs normally with ads unavailable.
  const src = CLID
    ? `${pinned}${pinned.includes("?") ? "&" : "?"}platform_id=standalone`
    : pinned;

  if (isStaged) {
    console.info(
      `[dev] serving staged build ${gameId} ${version}: not approved by Playgama, and never deployed.`,
    );
  }

  const frame = document.createElement("iframe");
  frame.id = "game-iframe";
  frame.className = "game-frame";
  frame.src = src;
  frame.title = `${gameId} — build ${version || "unversioned"}`;
  frame.dataset.build = version;
  frame.dataset.staged = isStaged ? "true" : "false";
  // Only tokens Chrome recognises: an unknown one is ignored but logs
  // "Unrecognized feature" on every play page. Pointer lock is not one of the
  // permissions-policy features Chrome exposes, so it is not listed.
  frame.allow =
    "fullscreen; autoplay; gamepad; gyroscope; accelerometer; clipboard-read; clipboard-write; encrypted-media; picture-in-picture; screen-wake-lock";
  stage?.appendChild(frame);

  if (!CLID) return; // No channel yet: playable, ads off, no third-party scripts.
  // The frame is already up with platform_id=standalone, so an ads failure has
  // to be recoverable: the URL it was mounted from is the way back.
  void startAds(frame, gameId, pinned);
}

async function startAds(
  frame: HTMLIFrameElement,
  gameId: string,
  playable: string,
): Promise<void> {
  try {
    // Order matters: the ads SDK must exist before the wrap host loads.
    await loadScript(AD_SDK);
    await loadScript(WRAP_HOST);

    const host = window.PlaygamaWrapHost;
    if (!host) throw new Error("Playgama wrap host did not initialise");

    window.PLAYGAMA_WRAP_HOST = host.init({
      gameFrame: frame,
      clid: CLID,
      gameId,
      allowedGameOrigin: new URL(frame.src).origin,
    });
    document.documentElement.dataset.ads = "on";
  } catch (error) {
    // The frame was started with platform_id=standalone, which asks Bridge to
    // talk to a wrap host — and nothing is answering it. Bridge waits on
    // initialize() instead of falling back to its mock platform, so the player
    // gets a game that never starts: a blocked playgama.com, an offline phone
    // or a bad deploy would look like a broken game, not a missed ad. Reloading
    // the frame without the parameter is the way back: Bridge boots on its mock
    // platform and the build plays, just without ads.
    console.error("Playgama ads unavailable:", error);
    playWithoutAds(frame, playable);
  }
}

/** Put the same build back on screen as a plain frame, so Bridge can boot. */
function playWithoutAds(frame: HTMLIFrameElement, playable: string): void {
  document.documentElement.dataset.ads = "off";
  frame.dataset.ads = "off";
  if (frame.src !== new URL(playable, location.href).href) frame.src = playable;
}

function loadScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.async = false;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error(`Could not load ${src}`));
    document.head.appendChild(script);
  });
}

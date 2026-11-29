import "./styles.css";
import { CLID, GAMES } from "./games";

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
  if (game.buildVersion) document.documentElement.dataset.build = game.buildVersion;
}

if (!game) {
  // No game in the URL: send people to the slate rather than an empty stage.
  if (metaEl) metaEl.textContent = "Pick a game from the studio page.";
  location.replace("../#games");
} else if (!game.buildUrl) {
  empty?.removeAttribute("hidden");
} else if (stage) {
  mountGame(game.buildUrl, game.slug, game.buildVersion);
}

function mountGame(buildUrl: string, gameId: string, version: string): void {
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

  const frame = document.createElement("iframe");
  frame.id = "game-iframe";
  frame.className = "game-frame";
  frame.src = src;
  frame.title = `${gameId} — build ${version || "unversioned"}`;
  frame.dataset.build = version;
  frame.allow =
    "fullscreen; autoplay; gamepad; gyroscope; accelerometer; clipboard-read; clipboard-write; encrypted-media; picture-in-picture; screen-wake-lock; pointer-lock";
  stage?.appendChild(frame);

  if (!CLID) return; // No channel yet: playable, ads off, no third-party scripts.
  void startAds(frame, gameId);
}

async function startAds(frame: HTMLIFrameElement, gameId: string): Promise<void> {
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
  } catch (error) {
    // The game stays playable; it just runs without ads.
    console.error("Playgama ads unavailable:", error);
  }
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

/**
 * The games showcase: cards from src/games.json, played in a modal.
 *
 * Adding a game is one entry in that file plus its thumbnail. Nothing here, in
 * games/index.html or in the stylesheet needs to change for a new card — a card with
 * an embed URL gets Play now, a card without one says Coming soon, and the
 * full-screen link appears only when the entry has a wrap URL.
 *
 * Monetization rules this file keeps:
 *
 *   - The Partners embed URL is assigned to the iframe exactly as configured;
 *     `validEmbed` refuses one that is not https or has lost its clid, so a card
 *     never plays for free by accident.
 *   - The iframe is not sandboxed and allows autoplay, fullscreen and gamepad.
 *   - `src` is set on the click that opens the player and cleared to about:blank
 *     on close, so nothing is requested from Playgama on page load and closing
 *     stops the game and its audio.
 *   - No game file is hosted here: the only source is Playgama's embed.
 */
import "./site";
import showcase from "./games.json";
import { GAMES } from "./games";
import { EMBED_ALLOW, validEmbed } from "./partners";

type Entry = {
  title: string;
  slug: string;
  tagline: string;
  thumbnail: string;
  embedUrl: string;
  wrapUrl: string;
};

const entries = showcase as Entry[];

const grid = document.querySelector<HTMLElement>("[data-games]");
const modal = document.querySelector<HTMLElement>("[data-player]");
const frame = document.querySelector<HTMLIFrameElement>("[data-player-frame]");
const playerTitle = document.querySelector<HTMLElement>("[data-player-title]");
const wrapLink = document.querySelector<HTMLAnchorElement>("[data-player-full]");
const closeButton = document.querySelector<HTMLButtonElement>("button[data-player-close]");
const fullscreenButton = document.querySelector<HTMLButtonElement>("[data-player-fullscreen]");

let lastTrigger: HTMLElement | null = null;

/** The approved self-hosted release, for a game Playgama has not embedded yet. */
function selfHosted(slug: string): string | null {
  const game = GAMES.find((entry) => entry.slug === slug);
  return game?.buildUrl
    ? `${import.meta.env.BASE_URL}play/?game=${encodeURIComponent(slug)}`
    : null;
}

function thumbnailUrl(path: string): string {
  return `${import.meta.env.BASE_URL}${path.replace(/^\/+/, "")}`;
}

function status(text: string, live: boolean): HTMLParagraphElement {
  const pill = document.createElement("p");
  pill.className = live ? "status status-live" : "status";
  const dot = document.createElement("span");
  dot.setAttribute("aria-hidden", "true");
  pill.append(dot, document.createTextNode(text));
  return pill;
}

function card(entry: Entry, index: number): HTMLElement {
  const article = document.createElement("article");
  article.className = "game";
  // A stable anchor, so /games/#<slug> links straight to a card from the home page.
  article.id = entry.slug;

  const cover = document.createElement("div");
  cover.className = "cover";
  if (entry.thumbnail) {
    const image = document.createElement("img");
    image.src = thumbnailUrl(entry.thumbnail);
    image.alt = `${entry.title} key art`;
    image.loading = "lazy";
    image.decoding = "async";
    image.width = 1392;
    image.height = 752;
    cover.appendChild(image);
  } else {
    cover.classList.add(`cover-${["a", "b", "c"][index % 3]}`);
    cover.textContent = entry.title.slice(0, 1);
    cover.setAttribute("aria-hidden", "true");
  }

  const body = document.createElement("div");
  body.className = "game-body";
  const title = document.createElement("h3");
  title.textContent = entry.title;
  const tagline = document.createElement("p");
  tagline.textContent = entry.tagline;
  body.append(title, tagline);

  const foot = document.createElement("div");
  foot.className = "game-foot";

  const embed = validEmbed(entry.embedUrl);
  const fallback = embed ? null : selfHosted(entry.slug);
  const playable = Boolean(embed || fallback);

  foot.appendChild(status(playable ? "Playable" : "Coming soon", playable));

  if (playable) {
    const play = document.createElement(embed ? "button" : "a");
    play.className = "game-play";
    play.textContent = "Play now";
    if (embed) {
      (play as HTMLButtonElement).type = "button";
      play.addEventListener("click", () => open(entry, play));
    } else if (fallback) {
      (play as HTMLAnchorElement).href = fallback;
    }
    foot.appendChild(play);
  }

  article.append(cover, body, foot);

  if (entry.wrapUrl) {
    const wrap = document.createElement("a");
    wrap.className = "game-wrap";
    wrap.href = entry.wrapUrl;
    wrap.target = "_blank";
    wrap.rel = "noopener";
    wrap.textContent = "Play full screen";
    article.appendChild(wrap);
  }

  return article;
}

function open(entry: Entry, trigger: HTMLElement): void {
  const embed = validEmbed(entry.embedUrl);
  if (!modal || !frame || !embed) return;

  lastTrigger = trigger;
  modal.hidden = false;
  document.body.classList.add("player-open");
  frame.src = embed;
  frame.allow = EMBED_ALLOW;
  frame.allowFullscreen = true;
  frame.title = `${entry.title} — Playgama`;
  if (playerTitle) playerTitle.textContent = entry.title;
  if (wrapLink) {
    wrapLink.hidden = !entry.wrapUrl;
    if (entry.wrapUrl) wrapLink.href = entry.wrapUrl;
  }
  closeButton?.focus();
}

function close(): void {
  if (!modal || !frame) return;
  frame.src = "about:blank";
  modal.hidden = true;
  document.body.classList.remove("player-open");
  lastTrigger?.focus();
  lastTrigger = null;
}

if (grid) {
  for (const [index, entry] of entries.entries()) grid.appendChild(card(entry, index));
}

for (const trigger of document.querySelectorAll<HTMLElement>("[data-player-close]")) {
  trigger.addEventListener("click", close);
}

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && modal && !modal.hidden) close();
});

fullscreenButton?.addEventListener("click", () => {
  frame?.requestFullscreen?.().catch(() => {
    // The embed has its own fullscreen control; a browser that refuses here is
    // not an error worth surfacing.
  });
});

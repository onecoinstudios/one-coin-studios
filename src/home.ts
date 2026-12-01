/**
 * The home page's lineup: one row per game, straight from src/games.json.
 *
 * The cards and the modal live on /games/, so the home page stays a teaser —
 * title, one line and a link — and the slate still has a single source. Adding
 * a game to games.json adds a row here with no markup change.
 */
import "./site";
import lineup from "./games.json";

type Entry = { title: string; slug: string; tagline: string; thumbnail: string };

const BASE = import.meta.env.BASE_URL;
const list = document.querySelector<HTMLElement>("[data-lineup]");

if (list) {
  for (const entry of lineup as Entry[]) {
    const link = document.createElement("a");
    link.className = "lineup-item";
    link.href = `${BASE}games/#${entry.slug}`;

    const image = document.createElement("img");
    image.src = `${BASE}${entry.thumbnail.replace(/^\/+/, "")}`;
    image.alt = "";
    image.width = 96;
    image.height = 54;
    image.loading = "lazy";
    image.decoding = "async";

    const text = document.createElement("div");
    const title = document.createElement("h3");
    title.textContent = entry.title;
    const tagline = document.createElement("p");
    tagline.textContent = entry.tagline;
    text.append(title, tagline);

    const arrow = document.createElement("span");
    arrow.className = "arrow";
    arrow.setAttribute("aria-hidden", "true");
    arrow.textContent = "→";

    link.append(image, text, arrow);
    list.appendChild(link);
  }
}

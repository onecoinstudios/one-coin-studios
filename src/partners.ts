/**
 * Playgama Partners embed URLs, as configured in the games data.
 *
 * The single source is src/games.json — the same entries the showcase renders —
 * so a game cannot be embedded in one place and not the other. A URL is used
 * exactly as pasted there: it carries the `clid` that earns the commission, and
 * rebuilding it, reordering its query parameters or normalising its encoding is
 * how the clid gets lost.
 *
 * Rules enforced by `validEmbed` and check:showcase:
 *
 *   - https, and a non-empty `clid`; a URL without one would play the game
 *     unpaid, which is worse than not playing.
 *   - the public playgama.com game page is not an embed; the Partners URL is.
 *   - no game file is downloaded or copied: Playgama keeps serving the build.
 */
import showcase from "./games.json";

type Entry = { slug: string; embedUrl?: string };

const EMBEDS: Record<string, string> = Object.fromEntries(
  (showcase as Entry[]).map((entry) => [entry.slug, entry.embedUrl ?? ""]),
);

/** The iframe permissions a monetized Playgama embed needs. */
export const EMBED_ALLOW = "autoplay; fullscreen; gamepad";

/**
 * The frame permissions for the standalone lane, from Playgama's "Deploy by
 * yourself" guide. pointer-lock is left out on purpose: the browsers this site
 * ships to do not list it as a policy feature and log "Unrecognized feature",
 * which the play page treats as a console warning. Add it when they do.
 */
export const STANDALONE_ALLOW =
  "fullscreen; autoplay; gamepad; gyroscope; accelerometer; clipboard-read; clipboard-write; encrypted-media; picture-in-picture; screen-wake-lock";

/**
 * The exact embed URL to use, or null when it is missing, not https, or has no
 * clid. Deliberately no host check: the Partners dashboard is the authority on
 * where its embeds live, and guessing a hostname here would reject a valid one.
 */
export function validEmbed(raw: string | undefined | null): string | null {
  if (typeof raw !== "string" || !raw || raw !== raw.trim()) return null;

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }

  if (url.protocol !== "https:") return null;
  if (!url.searchParams.get("clid")?.trim()) return null;

  // The original string, not url.href: percent-encoding and parameter order are
  // the dashboard's, and changing either can invalidate the embed.
  return raw;
}

/** The configured embed for a slug, or null when the game uses the build lane. */
export function partnersEmbed(slug: string): string | null {
  return validEmbed(EMBEDS[slug]);
}

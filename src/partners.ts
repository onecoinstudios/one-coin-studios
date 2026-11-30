/**
 * Playgama Partners embed URLs, copied verbatim from the Partners dashboard.
 *
 * A game that has one here is played on this site by framing Playgama's embed,
 * with ads and attribution running inside Playgama's own page. A game without
 * one falls back to the approved self-hosted build, so nothing breaks while the
 * URLs are being collected.
 *
 * Rules this file exists to keep:
 *
 *   - The URL is used exactly as pasted. It carries the `clid` that earns the
 *     commission, and rebuilding or "tidying" it is how the clid gets lost, so
 *     `validEmbed` returns the original string or nothing — never a normalised
 *     URL.
 *   - The embed must be https and must still have a non-empty `clid`. A URL
 *     without one would play the game unpaid, which is worse than not playing.
 *   - No game file is downloaded or copied: Playgama keeps serving the build, so
 *     its ads keep running.
 *
 * To add one, paste the dashboard URL as the value, slug keyed like the slate:
 *
 *   "lucky-nines": "https://…?clid=…",
 */
export const PARTNERS_EMBEDS: Readonly<Record<string, string>> = {};

/** The iframe permissions a monetized Playgama embed needs. */
export const EMBED_ALLOW = "autoplay; fullscreen; gamepad";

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

/** The configured embed for a slate slug, or null to use the self-hosted lane. */
export function partnersEmbed(slug: string): string | null {
  return validEmbed(PARTNERS_EMBEDS[slug]);
}

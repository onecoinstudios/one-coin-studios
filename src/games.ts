/**
 * The slate: what is on the studio page, and which build the play page loads.
 *
 * A game is never named by its build path here. The path comes from
 * releases.json, which records every published build under an immutable
 * versioned folder (builds/<slug>/<version>/) alongside the content digest of
 * that folder and the hash of the archive it was submitted as.
 *
 * So the copy a player runs and the copy a reviewer approved are the same
 * files, and rolling back is changing `active` in the ledger — no build folder
 * is ever edited in place.
 */
import releases from "../releases.json";

export type Game = {
  slug: string;
  title: string;
  /**
   * Immutable build the play page loads, relative to the site base
   * (public/builds/<slug>/<version>/index.html). Empty until a release exists,
   * which shows "not public yet" instead of an iframe.
   */
  buildUrl: string;
  /** Which release that path names, for display and for the pinned-build check. */
  buildVersion: string;
};

/**
 * Resolve the ledger's active release for a slug. Returns null when the game
 * has never been released, or when `active` names a version that is not there
 * (check:builds fails on that rather than serving a broken frame).
 */
export function pinnedBuild(slug: string): { version: string; url: string } | null {
  const game = releases.games.find((entry) => entry.slug === slug);
  if (!game) return null;

  const release = game.releases.find((entry) => entry.version === game.active);
  if (!release) return null;

  return { version: release.version, url: `builds/${slug}/${release.version}/index.html` };
}

const SLATE: Array<{ slug: string; title: string }> = [
  { slug: "lucky-nines", title: "Lucky Nines" },
  { slug: "market-day", title: "Market Day" },
  { slug: "skyway-sprint", title: "Skyway Sprint" },
  // Not a real title: the in-repo Bridge test build, so the play page and the
  // wrap-host lane can be exercised without a shipped game.
  { slug: "test-build", title: "Bridge test build" },
];

export const GAMES: Game[] = SLATE.map((game) => {
  const pin = pinnedBuild(game.slug);
  return {
    ...game,
    buildUrl: pin?.url ?? "",
    buildVersion: pin?.version ?? "",
  };
});

/**
 * Your partner channel ID from the Playgama console, e.g. "p_00000000-...".
 *
 * While this is empty the play page loads no Playgama scripts at all: no ad
 * SDK request, no wrap host, ads simply off. Paste the ID in and ads start
 * being served through this page, attributed to your channel.
 */
export const CLID = "";

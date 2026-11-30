/**
 * The slate: what is on the studio page, and which build the play page loads.
 *
 * A game is never named by its build path here. The path comes from
 * releases.json, which records every published build under an immutable
 * versioned folder (builds/<slug>/<version>/) alongside the content digest of
 * that folder and the hash of the archive it was submitted as.
 *
 * Only a release carrying a Playgama approval can be served. Ads are paid on
 * approved builds, so a staged build shows the "not public yet" state even
 * though it is sitting in the repo, and dist/ leaves it out entirely.
 *
 * Rolling back is changing `active` in the ledger — no build folder is ever
 * edited in place.
 */
import releases from "../releases.json";

type Ledger = {
  games: Array<{
    slug: string;
    active: string;
    releases: Array<{
      version: string;
      approval: { date: string; reference: string } | null;
    }>;
  }>;
};

const ledger = releases as Ledger;

export type Game = {
  slug: string;
  title: string;
  /**
   * Immutable, approved build the play page loads, relative to the site base
   * (builds/<slug>/<version>/index.html). Empty until Playgama approves a
   * release, which shows "not public yet" instead of an iframe.
   */
  buildUrl: string;
  /** Which release that path names, for display and for the pinned-build check. */
  buildVersion: string;
};

/**
 * Resolve the ledger's active release for a slug, only if it is approved.
 * Returns null when nothing is published yet, or when `active` names a version
 * that is missing or unapproved — check:builds fails on that rather than
 * serving a frame players cannot be paid for.
 */
export function pinnedBuild(slug: string): { version: string; url: string } | null {
  const game = ledger.games.find((entry) => entry.slug === slug);
  if (!game || !game.active) return null;

  const release = game.releases.find((entry) => entry.version === game.active);
  if (!release || !release.approval) return null;

  return { version: release.version, url: `builds/${slug}/${release.version}/index.html` };
}

/**
 * Builds that exist for the dev server and the play-page fixture only.
 *
 * They are not releases: nothing here is in releases.json, nothing is copied
 * into public/builds, and the CI gate never sees them — which is why the repo
 * can carry a Bridge test build without it counting as an unshippable game or
 * landing in a deploy candidate. `bun run dev`, open play/?game=<slug>, and the
 * wrapper lane runs against a real Bridge in a real frame before Playgama has
 * approved anything.
 */
const DEV_BUILDS: Record<string, { version: string; url: string }> = {
  "test-build": { version: "dev", url: "games/test-build/index.html" },
};

/**
 * What the dev server may put in the frame: the newest staged release if the
 * ledger has one, otherwise a dev-only build. src/play.ts refuses both in a
 * production build, so neither can leak to players.
 */
export function stagedBuild(slug: string): { version: string; url: string } | null {
  const game = ledger.games.find((entry) => entry.slug === slug);
  if (game && game.releases.length > 0) {
    const release =
      game.releases.find((entry) => entry.version === game.active) ?? game.releases[game.releases.length - 1];
    return { version: release.version, url: `builds/${slug}/${release.version}/index.html` };
  }

  return DEV_BUILDS[slug] ?? null;
}

const SLATE: Array<{ slug: string; title: string }> = [
  { slug: "lucky-nines", title: "Lucky Nines" },
  { slug: "market-day", title: "Market Day" },
  { slug: "skyway-sprint", title: "Skyway Sprint" },
  // Not a real title: the Bridge test build in games/test-build, so the play
  // page and the wrap-host lane can be exercised without a shipped game. It has
  // no release in the ledger, so it is never deployed and never gated.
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

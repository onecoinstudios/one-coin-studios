/**
 * One place to wire the games up. Nothing else in the site needs editing.
 *
 * `buildUrl` is the public URL of the game's own index.html — the build that
 * runs standalone (Playgama CDN, your own hosting, anywhere public). Leave it
 * empty and the play page shows "not public yet" instead of an iframe, so no
 * visitor ever sees a broken frame.
 */
export type Game = {
  slug: string;
  title: string;
  buildUrl: string;
};

export const GAMES: Game[] = [
  { slug: "lucky-nines", title: "Lucky Nines", buildUrl: "" },
  { slug: "market-day", title: "Market Day", buildUrl: "" },
  { slug: "skyway-sprint", title: "Skyway Sprint", buildUrl: "" },
  // Not a real title: the in-repo Bridge test build, so the play page and the
  // wrap-host lane can be exercised without a shipped game. The path is
  // relative, so it resolves under a project-site base path (/repo/test-build/).
  { slug: "test-build", title: "Bridge test build", buildUrl: "../test-build/index.html" },
];

/**
 * Your partner channel ID from the Playgama console, e.g. "p_00000000-...".
 *
 * While this is empty the play page loads no Playgama scripts at all: no ad
 * SDK request, no wrap host, ads simply off. Paste the ID in and ads start
 * being served through this page, attributed to your channel.
 */
export const CLID = "";

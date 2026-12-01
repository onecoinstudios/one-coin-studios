#!/usr/bin/env bun
/**
 * test:published — an approved build has to survive the deploy intact, in both
 * deploy shapes.
 *
 * Every other step stops at the withhold: on `main` nothing is approved, so
 * `dist/builds/` is empty, no build has ever been served from the Pages origin,
 * and the URLs a player would hit after approval are unverified. That is the one
 * path a green pipeline never exercised, and it is the path that only runs once
 * someone has already paid for a review.
 *
 * The site has two shapes, and the base path changes every asset URL inside the
 * build:
 *
 *   /one-coin-studios/  the project Pages address, where index.html, assets and
 *                       builds/ all live under the repo's path
 *   /                   a custom domain (CNAME present), where the same files
 *                       sit at the origin root
 *
 * Only the first shape had ever been built, so a deploy that switched to a
 * domain would have changed every URL with nothing to catch a mistake. This
 * fixture approves a build that already exists — with a reference that is
 * obviously fake — inside a throwaway copy of the repo, then builds and serves
 * each shape the way CI does, and fetches what a browser would:
 *
 *   - the studio page and the play page
 *   - the play page's stylesheet and bundle
 *   - the staged build's index.html, bridged beside its playgama-bridge-config
 *   - every script and link the build's own page declares
 *   - robots.txt, and the ads.txt that must still be absent
 *   - the branded not-found page, fetched the way a visitor reaches it: as the
 *     answer to a path that does not exist, several segments deep, whose own
 *     URL carries no base — so every link on it has to, and has to resolve in
 *     whichever shape was built
 *
 * The synthetic approval exists only in the temp copy: it is written there,
 * never to this repo, and the copy is deleted on the way out. No console value
 * is invented — a fake reference is the point, and it never leaves the fixture.
 *
 * Exits 0 when every published URL resolves in both shapes, 1 when one does not,
 * 2 on bad usage.
 */
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { pageRoutes } from "./lib/page-routes.ts";

const SLUG = "lucky-nines";
const VERSION = "1.0.0";
const REFERENCE = "console: p_publish-9f8e7d";

/** The two deploy shapes, in the order the workflow can produce them. */
const SHAPES: Array<{ base: string; label: string }> = [
  { base: "/one-coin-studios/", label: "project Pages path" },
  { base: "/", label: "custom domain root" },
];

function usage(): void {
  console.log(
    [
      "Usage",
      "  bun run test:published",
      "",
      "  Approves a build in a throwaway copy of the repo, then builds and serves it",
      "  twice — under /one-coin-studios/ and at the root — fetching the play page,",
      "  the staged build, its assets and the bridge config beside it from each, and",
      "  the not-found page both shapes answer a missing path with.",
      "  The approval is synthetic and confined to the temp copy; nothing is",
      "  written to this repo.",
      "",
      "Exits 0 when every published URL resolves, 1 when one does not, 2 on bad usage.",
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

const repoRoot = resolve(import.meta.dir, "..");

/** The URLs the site's pages are served at, carrying one shape's base. */
function routesUnder(base: string): Set<string> {
  return new Set(pageRoutes(repoRoot).map((route) => `${base}${route.slice(1)}`));
}

let failures = 0;
let assertions = 0;

function report(name: string, ok: boolean, detail = ""): void {
  assertions += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
  if (ok) return;
  failures += 1;
  for (const line of detail.trim().split("\n").slice(-8)) {
    if (line.trim()) console.log(`      ${line}`);
  }
}

type Fetched = { status: number; text: string; type: string };

const tmp = mkdtempSync(join(tmpdir(), "published-build-"));
const dist = join(tmp, "dist");

function copyRepo(): void {
  for (const name of [
    "scripts",
    "src",
    "public",
    "games",
    "studio",
    "contact",
    "play",
    "index.html",
    "404.html",
    "vite.config.ts",
    "tsconfig.json",
    "package.json",
    "releases.json",
  ]) {
    const from = join(repoRoot, name);
    if (existsSync(from)) cpSync(from, join(tmp, name), { recursive: true });
  }
  // The build runs this repo's own toolchain; node_modules is linked rather than
  // copied so the fixture is seconds, not minutes.
  symlinkSync(join(repoRoot, "node_modules"), join(tmp, "node_modules"), "dir");
}

function approve(): void {
  const path = join(tmp, "releases.json");
  const ledger = JSON.parse(readFileSync(path, "utf8")) as {
    games: Array<{ slug: string; active: string; releases: Array<{ version: string; approval: unknown }> }>;
  };
  const game = ledger.games.find((entry) => entry.slug === SLUG);
  if (!game) throw new Error(`releases.json has no ${SLUG} release to approve`);
  game.active = VERSION;
  const release = game.releases.find((entry) => entry.version === VERSION);
  if (!release) throw new Error(`releases.json has no ${SLUG} ${VERSION} release to approve`);
  release.approval = { date: new Date().toISOString().slice(0, 10), reference: REFERENCE };
  writeFileSync(path, `${JSON.stringify(ledger, null, 2)}\n`);
}

function build(base: string): { code: number; out: string } {
  const result = Bun.spawnSync([process.execPath, "run", "build"], {
    cwd: tmp,
    env: { ...process.env, BASE_PATH: base, NO_COLOR: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: result.exitCode ?? 1, out: `${result.stdout.toString()}${result.stderr.toString()}`.trim() };
}

/** dist/ served the way Pages serves it for one base path. */
function serve(base: string): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const pathname = new URL(request.url).pathname;
      if (!pathname.startsWith(base)) return new Response("not found", { status: 404 });
      let relative = pathname.slice(base.length);
      if (relative === "" || relative.endsWith("/")) relative += "index.html";
      const file = join(dist, relative);
      if (!file.startsWith(dist) || !existsSync(file) || !statSync(file).isFile()) {
        // Pages answers a miss with dist/404.html at the shape's status, at any
        // depth — the behaviour this fixture has to copy to prove the page.
        const notFound = join(dist, "404.html");
        if (existsSync(notFound)) return new Response(Bun.file(notFound), { status: 404 });
        return new Response("not found", { status: 404 });
      }
      return new Response(Bun.file(file));
    },
  });
}

/** src/href values a page declares, with anchors and data URLs dropped. */
function refs(html: string): string[] {
  const found = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((match) => match[1]);
  return [...new Set(found)].filter((ref) => ref && !ref.startsWith("#") && !ref.startsWith("data:") && !ref.startsWith("mailto:"));
}

async function get(origin: string, pathname: string): Promise<Fetched> {
  const response = await fetch(`${origin}${pathname}`);
  return {
    status: response.status,
    text: await response.text(),
    type: response.headers.get("content-type") ?? "",
  };
}

async function probe({ base, label }: { base: string; label: string }): Promise<void> {
  const where = `[${label} ${base}]`;

  const built = build(base);
  report(
    `${where} the approved copy builds and stages`,
    built.code === 0 && built.out.includes(`deploy  ${SLUG}/${VERSION}`),
    built.out,
  );

  report(
    `${where} dist carries ${SLUG} ${VERSION} with its Bridge config beside it`,
    existsSync(join(dist, "builds", SLUG, VERSION, "index.html")) &&
      existsSync(join(dist, "builds", SLUG, VERSION, "playgama-bridge-config.json")),
    `missing under ${join(dist, "builds", SLUG, VERSION)}`,
  );

  const server = serve(base);
  try {
    const origin = `http://127.0.0.1:${server.port}`;
    const at = (pathname: string): string => `${base}${pathname}`;
    const buildUrl = at(`builds/${SLUG}/${VERSION}/index.html`);
    const configUrl = at(`builds/${SLUG}/${VERSION}/playgama-bridge-config.json`);

    const home = await get(origin, base);
    report(`${where} the studio page resolves`, home.status === 200 && home.text.includes("One-Coin Studios"), `GET ${base} -> ${home.status}`);

    const play = await get(origin, at(`play/?game=${SLUG}`));
    report(`${where} the play page resolves`, play.status === 200 && play.text.includes("play-"), `GET play page -> ${play.status}`);

    // The whole shape is about where assets point: under a domain they must be
    // rooted at "/", under the project path they must carry the repo prefix.
    const absolute = refs(play.text).filter((ref) => ref.startsWith("/") && !ref.startsWith("//"));
    const rooted = base === "/" ? absolute.every((ref) => !ref.includes("/one-coin-studios")) : absolute.every((ref) => ref.startsWith(base));
    report(
      `${where} the play page's assets are rooted at ${base}`,
      absolute.length >= 2 && rooted,
      absolute.filter((ref) => (base === "/" ? ref.includes("/one-coin-studios") : !ref.startsWith(base))).join(", "),
    );
    for (const ref of absolute) {
      const asset = await get(origin, ref);
      report(`  ${where} ${ref}`, asset.status === 200, `-> ${asset.status}`);
    }

    // Every script the page loads, not just the first: the data file is shared
    // with the studio page, so Vite may put it in its own chunk.
    const bundleRefs = absolute.filter((ref) => ref.endsWith(".js"));
    const bundleText = (
      await Promise.all(bundleRefs.map((ref) => get(origin, ref)))
    )
      .map((response) => response.text)
      .join("\n");
    report(
      `${where} the play page's bundle names the approved release`,
      bundleText.includes(`"${SLUG}"`) && bundleText.includes(`"${VERSION}"`),
      `bundle did not carry ${SLUG} ${VERSION}`,
    );

    const page = await get(origin, buildUrl);
    report(
      `${where} the staged build's index.html resolves at its live URL`,
      page.status === 200 && page.text.includes("Lucky Nines"),
      `GET ${buildUrl} -> ${page.status}`,
    );

    for (const ref of refs(page.text)) {
      if (/^[a-z]+:|^\/\//i.test(ref)) continue;
      const asset = await get(origin, at(`builds/${SLUG}/${VERSION}/${ref}`));
      report(`  ${where} build asset ${ref}`, asset.status === 200, `-> ${asset.status}`);
    }

    const config = await get(origin, configUrl);
    let placements = 0;
    try {
      const parsed = JSON.parse(config.text) as {
        advertisement?: { interstitial?: { placements?: unknown[] }; rewarded?: { placements?: unknown[] } };
      };
      placements =
        (parsed.advertisement?.interstitial?.placements?.length ?? 0) + (parsed.advertisement?.rewarded?.placements?.length ?? 0);
    } catch {
      placements = -1;
    }
    report(
      `${where} the bridge config sits beside the build and still declares its placements`,
      config.status === 200 && placements >= 2,
      `GET ${configUrl} -> ${config.status}, placements ${placements}`,
    );

    const ads = await get(origin, at("ads.txt"));
    report(`${where} ads.txt is still absent, so no seller is invented`, ads.status === 404 && !existsSync(join(dist, "ads.txt")), `-> ${ads.status}`);

    const robots = await get(origin, at("robots.txt"));
    report(`${where} robots.txt is served`, robots.status === 200, `-> ${robots.status}`);

    // The not-found page is the one page whose address is never the one it is
    // served at: Pages hands it over for whatever the visitor mistyped, several
    // segments deep, so a relative link on it resolves against that missing
    // path and 404s again. Fetching it as a miss under this shape's base is the
    // only way to see that — a build proves one base at a time.
    const missPath = at("games/nope/");
    const miss = await get(origin, missPath);
    report(
      `${where} a missing path is answered by the branded not-found page`,
      miss.status === 404 && miss.text.includes("That page isn't here"),
      `GET ${missPath} -> ${miss.status}, body starts ${miss.text.trim().slice(0, 60)}`,
    );

    const declared = refs(miss.text);
    // A relative URL is the failure this page cannot afford: served at
    // /<base>/games/nope/, "games/" resolves to /<base>/games/nope/games/ and
    // 404s again. refs() has already dropped anchors and mailto:. It only exists
    // under the project path, where the base is not empty.
    const relativeRefs = declared.filter((ref) => !ref.startsWith("/") && !/^[a-z][a-z0-9+.-]*:/i.test(ref));
    report(
      `${where} the not-found page carries no relative URL`,
      relativeRefs.length === 0,
      `relative: ${relativeRefs.join(", ")} — these resolve against the mistyped path`,
    );

    const offered = declared.filter((ref) => ref.startsWith("/") && !ref.startsWith("//"));
    const misrooted =
      base === "/"
        ? offered.filter((ref) => ref.includes("/one-coin-studios"))
        : offered.filter((ref) => !ref.startsWith(base));
    report(
      `${where} every URL on the not-found page is rooted at ${base}`,
      offered.length >= 4 && misrooted.length === 0,
      misrooted.length > 0 ? misrooted.join(", ") : `only ${offered.length} internal URLs found`,
    );

    const unresolved: string[] = [];
    for (const ref of offered) {
      const target = await get(origin, ref);
      if (target.status !== 200) unresolved.push(`${ref} -> ${target.status}`);
    }
    report(
      `${where} every link the not-found page offers resolves`,
      unresolved.length === 0,
      unresolved.join("\n"),
    );

    const known = routesUnder(base);
    const pageLinks = offered.filter((ref) => ref === base || ref.endsWith("/"));
    const strangers = pageLinks.filter((ref) => !known.has(ref));
    report(
      `${where} it points only at pages this build emits`,
      pageLinks.includes(at("games/")) && strangers.length === 0,
      strangers.length > 0
        ? `not a page: ${strangers.join(", ")}`
        : `no link to ${at("games/")}; found ${pageLinks.join(", ")}`,
    );
  } finally {
    server.stop(true);
  }
}

try {
  copyRepo();
  approve();
  for (const shape of SHAPES) await probe(shape);
} catch (error) {
  report("the fixture ran to completion", false, (error as Error).message);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

if (failures === 0) {
  console.log(`\nAn approved build publishes intact in both deploy shapes — ${assertions} assertions\n`);
  process.exit(0);
}

console.log(`\nAn approved build does not publish intact — ${failures} of ${assertions} assertions\n`);
process.exit(1);

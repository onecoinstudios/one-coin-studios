#!/usr/bin/env bun
/**
 * test:published — an approved build has to survive the deploy intact.
 *
 * Every other step stops at the withhold: on `main` nothing is approved, so
 * `dist/builds/` is empty, no build has ever been served from the Pages origin,
 * and the URLs a player would hit after approval are unverified. That is the one
 * path a green pipeline never exercised, and it is the path that only runs once
 * someone has already paid for a review.
 *
 * So this fixture approves a build that already exists — with a reference that
 * is obviously fake — inside a throwaway copy of the repo, builds it the way CI
 * does (BASE_PATH=/one-coin-studios/), and serves the resulting dist/ under
 * that same base path. It then fetches what a browser would:
 *
 *   - the play page, its stylesheet and its bundle
 *   - the staged build's index.html, bridged beside its playgama-bridge-config
 *   - every script and link the build's own page declares
 *   - robots.txt, and the ads.txt that must still be absent
 *
 * The synthetic approval exists only in the temp copy: it is written there,
 * never to this repo, and the copy is deleted on the way out. No console value
 * is invented — a fake reference is the point, and it never leaves the fixture.
 *
 * Exits 0 when every published URL resolves, 1 when one does not, 2 on bad usage.
 */
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const BASE = "/one-coin-studios/";
const SLUG = "lucky-nines";
const VERSION = "1.0.0";
const REFERENCE = "fixture-approval-not-a-playgama-record";

function usage(): void {
  console.log(
    [
      "Usage",
      "  bun run test:published",
      "",
      "  Approves a build in a throwaway copy of the repo, builds and stages it as",
      "  CI does, serves dist/ under /one-coin-studios/ and fetches the play page,",
      "  the staged build, its assets and the bridge config beside it. The approval",
      "  is synthetic and confined to the temp copy; nothing is written to this repo.",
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

/** Every URL this fixture asks for, so a failure names the address. */
type Fetched = { status: number; text: string; type: string };

const tmp = mkdtempSync(join(tmpdir(), "published-build-"));
const dist = join(tmp, "dist");
let server: ReturnType<typeof Bun.serve> | null = null;

function copyRepo(): void {
  for (const name of [
    "scripts",
    "src",
    "public",
    "games",
    "play",
    "index.html",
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

function build(): { code: number; out: string } {
  const result = Bun.spawnSync([process.execPath, "run", "build"], {
    cwd: tmp,
    env: { ...process.env, BASE_PATH: BASE, NO_COLOR: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: result.exitCode ?? 1, out: `${result.stdout.toString()}${result.stderr.toString()}`.trim() };
}

/** dist/ served the way Pages serves it: the repo sits under /one-coin-studios/. */
function serve(): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const pathname = new URL(request.url).pathname;
      if (!pathname.startsWith(BASE)) return new Response("not found", { status: 404 });
      let relative = pathname.slice(BASE.length);
      if (relative === "" || relative.endsWith("/")) relative += "index.html";
      const file = join(dist, relative);
      if (!file.startsWith(dist) || !existsSync(file) || !statSync(file).isFile()) {
        return new Response("not found", { status: 404 });
      }
      return new Response(Bun.file(file));
    },
  });
}

async function get(pathname: string): Promise<Fetched> {
  const response = await fetch(`http://127.0.0.1:${server?.port ?? 0}${pathname}`);
  return {
    status: response.status,
    text: await response.text(),
    type: response.headers.get("content-type") ?? "",
  };
}

/** src/href values a page declares, with anchors and data URLs dropped. */
function refs(html: string): string[] {
  const found = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((match) => match[1]);
  return [...new Set(found)].filter((ref) => ref && !ref.startsWith("#") && !ref.startsWith("data:") && !ref.startsWith("mailto:"));
}

const buildPage = `${BASE}builds/${SLUG}/${VERSION}/index.html`;
const configUrl = `${BASE}builds/${SLUG}/${VERSION}/playgama-bridge-config.json`;

try {
  copyRepo();
  approve();

  const built = build();
  report(
    "the approved copy builds and stages",
    built.code === 0 && built.out.includes(`deploy  ${SLUG}/${VERSION}`),
    built.out,
  );

  const indexOnDisk = join(dist, "builds", SLUG, VERSION, "index.html");
  report(
    `dist carries ${SLUG} ${VERSION} with its Bridge config beside it`,
    existsSync(indexOnDisk) && existsSync(join(dist, "builds", SLUG, VERSION, "playgama-bridge-config.json")),
    `missing under ${join(dist, "builds", SLUG, VERSION)}`,
  );

  server = serve();
  const origin = `http://127.0.0.1:${server.port}`;
  const home = await get(`${BASE}`);
  report("the studio page resolves under the Pages base path", home.status === 200 && home.text.includes("One-Coin Studios"), `GET ${origin}${BASE} -> ${home.status}`);

  const play = await get(`${BASE}play/?game=${SLUG}`);
  report("the play page resolves under the Pages base path", play.status === 200 && play.text.includes("play-"), `GET play page -> ${play.status}`);

  const playRefs = refs(play.text).filter((ref) => ref.startsWith(BASE));
  report("the play page declares its own assets under the base path", playRefs.length >= 2, playRefs.join(", "));
  for (const ref of playRefs) {
    const asset = await get(ref);
    report(`  ${ref}`, asset.status === 200, `-> ${asset.status}`);
  }

  const bundle = playRefs.find((ref) => ref.endsWith(".js"));
  const bundleText = bundle ? (await get(bundle)).text : "";
  report(
    "the play page's bundle names the approved release",
    bundleText.includes(`"${SLUG}"`) && bundleText.includes(`"${VERSION}"`),
    `bundle did not carry ${SLUG} ${VERSION}`,
  );

  const page = await get(buildPage);
  report("the staged build's index.html resolves at its live URL", page.status === 200 && page.text.includes("Lucky Nines"), `GET ${buildPage} -> ${page.status}`);

  for (const ref of refs(page.text)) {
    if (/^[a-z]+:|^\/\//i.test(ref)) continue;
    const asset = await get(`${BASE}builds/${SLUG}/${VERSION}/${ref}`);
    report(`  build asset ${ref}`, asset.status === 200, `-> ${asset.status}`);
  }

  const config = await get(configUrl);
  let placements = 0;
  try {
    const parsed = JSON.parse(config.text) as { advertisement?: { interstitial?: { placements?: unknown[] }; rewarded?: { placements?: unknown[] } } };
    placements =
      (parsed.advertisement?.interstitial?.placements?.length ?? 0) +
      (parsed.advertisement?.rewarded?.placements?.length ?? 0);
  } catch {
    placements = -1;
  }
  report(
    "the bridge config sits beside the build and still declares its placements",
    config.status === 200 && placements >= 2,
    `GET ${configUrl} -> ${config.status}, placements ${placements}`,
  );

  const ads = await get(`${BASE}ads.txt`);
  report("ads.txt is still absent, so no seller is invented", ads.status === 404 && !existsSync(join(dist, "ads.txt")), `-> ${ads.status}`);

  const robots = await get(`${BASE}robots.txt`);
  report("robots.txt is served from the base path", robots.status === 200, `-> ${robots.status}`);
} catch (error) {
  report("the fixture ran to completion", false, (error as Error).message);
} finally {
  server?.stop(true);
  rmSync(tmp, { recursive: true, force: true });
}

if (failures === 0) {
  console.log(`\nAn approved build publishes intact under ${BASE} — ${assertions} assertions\n`);
  process.exit(0);
}

console.log(`\nAn approved build does not publish intact — ${failures} of ${assertions} assertions\n`);
process.exit(1);

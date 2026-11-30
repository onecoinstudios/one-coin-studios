#!/usr/bin/env bun
/**
 * test:bootstrap — the first-deploy window has to end on its own.
 *
 * check:monetization lets exactly one deploy through with ads.txt and the
 * channel id missing, and only while monetization-bootstrap.json declares a
 * deadline and a reason. That exception is the only place in this factory where
 * a red state is allowed to deploy, so its edges are worth more than the arm it
 * defers: if the window never closed, or closed on a date nobody can read, or
 * covered a placeholder, the site would serve with ads off for a year and every
 * check would still be green.
 *
 * The rules used to be exercised by hand, one temp state at a time, which left
 * nothing behind to fail when they drifted. This is the fixture: a throwaway
 * repo with the real scripts, and the states the gate claims to refuse —
 *
 *   - one valid window, which defers ads.txt and the channel id and nothing
 *     else, and which warns on the run that used it (the control: without it a
 *     gate that refused everything would pass every other case here)
 *   - a window with no custom domain, which deploys on the Pages address and
 *     defers all three inputs (the first-deploy posture)
 *   - a window with no custom domain and no Pages address at all, which has
 *     nowhere to publish and is refused
 *   - a CNAME pointing at github.io, which is malformed and never deferred
 *   - a window whose deadline has passed
 *   - a deadline past the 21-day cap, so an extension has to be a visible commit
 *   - a placeholder reason, which says nothing about what is waited on
 *   - a placeholder ads.txt sitting inside an open window: "not obtained yet"
 *     is deferrable, "written and wrong" never is
 *   - a leftover window after every input is set, which must block the deploy
 *     until the file is deleted
 *   - the same finished state with the window deleted, which passes
 *
 * Each case runs the real check in the temp repo, reads its exit code and the
 * words it printed, so a message that stops naming the problem fails here too.
 * Nothing touches this repo's CNAME, public/ads.txt or src/games.ts: the copies
 * live in a temp directory that is deleted on the way out.
 *
 * Exits 0 when every assertion passes, 1 when one fails, 2 on bad usage.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

function usage(): void {
  console.log(
    [
      "Usage",
      "  bun run test:bootstrap",
      "",
      "  Runs the real check:monetization against a throwaway repo and asserts every",
      "  edge of the first-deploy window: a configured domain defers only ads.txt",
      "  and the channel id, the Pages address defers all three, while no address at",
      "  all, a malformed domain, an expired or over-long deadline, a placeholder",
      "  reason, a placeholder ads.txt and a leftover window all fail.",
      "",
      "Exits 0 when every assertion passes, 1 when one fails, 2 on bad usage.",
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

const DAY_MS = 86_400_000;
/** Mirrors the gate's own cap; the fixture exists to notice if it moves. */
const MAX_DAYS = 21;

const DOMAIN = "onecoinstudios.com";
const REASON = "waiting on the ad console to verify the domain";
const SELLER = "google.com, pub-3101167523955214, DIRECT, f08c47fec0942fa0";
const PLACEHOLDER_SELLER = "google.com, pub-0000000000000000, DIRECT, f08c47fec0942fa0";
const CHANNEL = "one-coin-studio";

const repoRoot = resolve(import.meta.dir, "..");
const tmp = mkdtempSync(join(tmpdir(), "bootstrap-window-"));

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

type Run = { code: number; out: string };

/**
 * Midnight UTC, offset by whole days, so a window's deadline is relative to
 * whenever this runs rather than a date that quietly goes stale.
 */
function isoDay(offset: number): string {
  const now = new Date();
  const base = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return new Date(base + offset * DAY_MS).toISOString().slice(0, 10);
}

/**
 * The environment check:monetization reads, minus the two variables that would
 * otherwise leak in from this machine or CI: CUSTOM_DOMAIN would supply a
 * domain the fixture did not write, and GITHUB_ACTIONS would print the warning
 * on every run instead of only the one that asks for it.
 */
function env(extra: Record<string, string> = {}): Record<string, string | undefined> {
  const base: Record<string, string | undefined> = { ...process.env };
  delete base.CUSTOM_DOMAIN;
  // A checkout on a GitHub runner would otherwise supply the real repo slug and
  // turn "no domain" into "the Pages address" in cases that want neither.
  delete base.GITHUB_REPOSITORY;
  if (!("GITHUB_ACTIONS" in extra)) delete base.GITHUB_ACTIONS;
  return { ...base, NO_COLOR: "1", ...extra };
}

function run(extra: Record<string, string> = {}): Run {
  const result = Bun.spawnSync([process.execPath, join(tmp, "scripts", "check-monetization.ts")], {
    cwd: tmp,
    env: env(extra),
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: result.exitCode ?? 1,
    out: `${result.stdout.toString()}${result.stderr.toString()}`.trim(),
  };
}

type State = {
  /** The domain written to CNAME, if any. */
  domain?: string;
  /** What public/ads.txt holds, if the file exists at all. */
  ads?: string;
  /** The CLID written into the fixture's src/games.ts. */
  clid?: string;
  /** monetization-bootstrap.json, when one should exist. */
  window?: { deadline: string; reason: string };
};

/** Put the temp repo in exactly one state: every file either written or removed. */
function prepare(state: State): void {
  const cname = join(tmp, "CNAME");
  const ads = join(tmp, "public", "ads.txt");
  const bootstrap = join(tmp, "monetization-bootstrap.json");

  rmSync(cname, { force: true });
  rmSync(ads, { force: true });
  rmSync(bootstrap, { force: true });

  if (state.domain) writeFileSync(cname, `${state.domain}\n`);
  if (state.ads !== undefined) {
    mkdirSync(join(tmp, "public"), { recursive: true });
    writeFileSync(ads, `${state.ads}\n`);
  }

  // The real file with one line rewritten, so the fixture's CLID is as close to
  // a real edit as the temp copy allows.
  const games = readFileSync(join(repoRoot, "src", "games.ts"), "utf8").replace(
    /^export const CLID = .*;$/m,
    `export const CLID = "${state.clid ?? ""}";`,
  );
  writeFileSync(join(tmp, "src", "games.ts"), games);

  if (state.window) {
    writeFileSync(bootstrap, `${JSON.stringify(state.window, null, 2)}\n`);
  }
}

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

/** The finished site: a domain, a real seller line, a channel id. */
const EARNING: State = { domain: DOMAIN, ads: SELLER, clid: CHANNEL };

try {
  // The real check and the real slate beside it, so `../src/games.ts` resolves
  // inside the temp copy exactly as it does in the repo.
  cpSync(join(repoRoot, "scripts"), join(tmp, "scripts"), { recursive: true });
  mkdirSync(join(tmp, "src"), { recursive: true });
  // src/games.ts reads the release ledger at import time; an empty one is all
  // this check needs, and it keeps the fixture from copying the real record.
  writeFileSync(join(tmp, "releases.json"), `${JSON.stringify({ games: [] }, null, 2)}\n`);

  console.log(`\nBootstrap window fixture  ${tmp}\n`);

  /* 1. The control: one valid window lets the first deploy through. */
  const deadline = isoDay(10);
  prepare({ domain: DOMAIN, window: { deadline, reason: REASON } });
  const open = run();
  report(
    "an open window defers ads.txt and the channel id",
    open.code === 0 && count(open.out, "BOOTSTRAP") === 2 && open.out.includes(deadline),
    open.out,
  );
  report(
    "the deploy says it earns nothing yet",
    open.out.includes("Bootstrap deploy") && open.out.includes("2 of 3 deferred"),
    open.out,
  );
  report(
    "a configured domain passes and is never deferred",
    /PASS\s+custom domain\s/.test(open.out) && open.out.includes(DOMAIN),
    open.out,
  );

  /* 2. The run that uses the window says so where the deploy log shows it. */
  const warned = run({ GITHUB_ACTIONS: "true" });
  report(
    "the window warns on the run that used it",
    warned.code === 0 &&
      warned.out.includes("::warning title=Bootstrap deploy::ads.txt, Playgama channel id deferred to"),
    warned.out,
  );

  /* 3. No custom domain: the Pages address is the deploy target, and the window
   *    defers all three inputs so the first deploy can hand out a URL. */
  prepare({ window: { deadline, reason: REASON } });
  const pagesHost = run({ GITHUB_REPOSITORY: "onecoinstudios/one-coin-studio" });
  // The Pages address is what the workflow will publish to for this fixture's
  // slug; the gate derives it rather than being told where the site lives.
  report(
    "the Pages address is a real deploy target inside the window",
    pagesHost.code === 0 &&
      pagesHost.out.includes("https://onecoinstudios.github.io/one-coin-studio") &&
      count(pagesHost.out, "BOOTSTRAP") === 3 &&
      pagesHost.out.includes("3 of 3 deferred"),
    pagesHost.out,
  );
  report(
    "the deferred domain is still named as the thing to buy",
    pagesHost.out.includes("no ad platform can verify"),
    pagesHost.out,
  );

  /* 3b. With no address at all there is nowhere to publish, so nothing is
   *     deferrable: a window is permission for a deploy, not for a site with no
   *     URL. */
  prepare({ window: { deadline, reason: REASON } });
  const noAddress = run();
  report(
    "a window with no address at all is refused",
    noAddress.code === 1 &&
      noAddress.out.includes("nowhere for the deploy to publish") &&
      noAddress.out.includes("1 of 3 missing") &&
      count(noAddress.out, "BOOTSTRAP") === 2,
    noAddress.out,
  );

  /* 3c. Written and wrong is never deferrable: a github.io hostname in CNAME
   *     would configure Pages for an address the ad console cannot verify. */
  prepare({ domain: "onecoinstudios.github.io", window: { deadline, reason: REASON } });
  const badDomain = run();
  report(
    "a github.io CNAME is refused inside an open window",
    badDomain.code === 1 &&
      badDomain.out.includes("an address you do not own") &&
      badDomain.out.includes("1 of 3 missing") &&
      count(badDomain.out, "BOOTSTRAP") === 2,
    badDomain.out,
  );

  /* 4. The deadline has to close the window by itself — on a configured domain
   *    and on the Pages address alike. */
  const yesterday = isoDay(-1);
  prepare({ window: { deadline: yesterday, reason: REASON } });
  const expiredPages = run({ GITHUB_REPOSITORY: "onecoinstudios/one-coin-studio" });
  report(
    "an expired window refuses the Pages-address deploy too",
    expiredPages.code === 1 && expiredPages.out.includes(`the window closed on ${yesterday}`) && count(expiredPages.out, "BOOTSTRAP") === 0,
    expiredPages.out,
  );

  prepare({ domain: DOMAIN, window: { deadline: yesterday, reason: REASON } });
  const expired = run();
  report(
    "an expired window refuses the deploy",
    expired.code === 1 &&
      expired.out.includes(`the window closed on ${yesterday}`) &&
      count(expired.out, "BOOTSTRAP") === 0,
    expired.out,
  );

  /* 5. A window is too short to become the permanent state. */
  const far = isoDay(40);
  prepare({ domain: DOMAIN, window: { deadline: far, reason: REASON } });
  const overCap = run();
  report(
    "a deadline past the cap refuses the deploy",
    overCap.code === 1 &&
      overCap.out.includes("40 days out") &&
      overCap.out.includes(`at most ${MAX_DAYS} days`),
    overCap.out,
  );

  /* 6. A reason has to name what is being waited on. */
  prepare({ domain: DOMAIN, window: { deadline, reason: "placeholder" } });
  const vague = run();
  report(
    "a placeholder reason refuses the deploy",
    vague.code === 1 && vague.out.includes('the reason "placeholder" does not say what the first deploy is waiting on'),
    vague.out,
  );

  /* 7. Written and wrong is never deferrable, even inside an open window. */
  prepare({ domain: DOMAIN, ads: PLACEHOLDER_SELLER, window: { deadline, reason: REASON } });
  const placeholderAds = run();
  report(
    "a placeholder ads.txt is refused inside an open window",
    placeholderAds.code === 1 &&
      placeholderAds.out.includes("still has a placeholder publisher id") &&
      count(placeholderAds.out, "BOOTSTRAP") === 1 &&
      count(placeholderAds.out, "MISSING") === 1,
    placeholderAds.out,
  );
  report(
    "the blocked sum names the one input that is wrong",
    placeholderAds.out.includes("1 of 3 missing") && placeholderAds.out.includes("ads.txt"),
    placeholderAds.out,
  );

  /* 8. Everything set: the window is leftover permission and blocks the deploy. */
  prepare({ ...EARNING, window: { deadline, reason: REASON } });
  const leftover = run();
  report(
    "a leftover window blocks a finished site",
    leftover.code === 1 &&
      leftover.out.includes("The bootstrap window is the only blocker") &&
      leftover.out.includes("nothing is deferred"),
    leftover.out,
  );
  report(
    "the fix is to delete the file",
    leftover.out.includes("delete monetization-bootstrap.json"),
    leftover.out,
  );

  /* 9. Delete it, and the same state passes. */
  prepare(EARNING);
  const earning = run();
  report(
    "the finished site passes once the window is gone",
    earning.code === 0 && earning.out.includes("The deploy can earn") && count(earning.out, "BOOTSTRAP") === 0,
    earning.out,
  );
  report(
    "the window file really is gone in that state",
    !existsSync(join(tmp, "monetization-bootstrap.json")),
    "monetization-bootstrap.json survived prepare(EARNING)",
  );
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

if (failures === 0) {
  console.log(`\nBootstrap window ends on its own — ${assertions} assertions\n`);
  process.exit(0);
}

console.log(`\nBootstrap window failed — ${failures} of ${assertions} assertions\n`);
process.exit(1);

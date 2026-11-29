#!/usr/bin/env bun
/**
 * test:gate-cache — the skipped browser still has to mean something.
 *
 * The runtime gate is the only check that costs a browser launch, so
 * package-game remembers each pass in .cache/gate-cache.json and skips a build
 * whose bytes have not changed. That is an optimisation standing in front of
 * the one check that proves a build is not a black screen: if the key ever
 * failed to distinguish two builds, an unchanged entry would pass for a changed
 * one and nothing would launch. So the cache gets a fixture, and it asserts the
 * three things the key is made of:
 *
 *   - a changed digest misses — editing a build's bytes is a new build, and it
 *     gates instead of inheriting the old pass
 *   - a changed harness misses — editing the probe, the digest definition or the
 *     browser retires every entry, and saving afterwards keeps only the current
 *     harness's entries
 *   - a cached pass and a missed one are told apart end to end — the run that
 *     must gate reports the failure, the run that must skip still reports a pass
 *
 * The fixture points CHROME_PATH at a file that does not exist, so no browser is
 * ever launched: a run that exits 0 could only have done so from cached passes,
 * and a run that exits 1 provably tried to gate. That keeps the test fast and
 * identical on a laptop and on CI, and it means a cache that silently stopped
 * working fails here rather than showing up as a red build later.
 *
 * Everything happens in a temp copy of scripts/, deleted on the way out: the
 * harness fingerprint is taken from the sources next to gate-cache.ts, so
 * editing that copy is how the "gate changed" case is produced without touching
 * the real scripts/. Both fingerprinted files get their own phase: runtime-gate
 * decides whether a build runs, build-ledger decides what "the same build"
 * means, and a cache keyed on the second without watching it would keep passing
 * verdicts recorded against a digest definition that has since changed.
 *
 * Exits 0 when every assertion passes, 1 when one fails, 2 on bad usage.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { folderDigest } from "./lib/build-ledger.ts";

function usage(): void {
  console.log(
    [
      "Usage",
      "  bun run test:gate-cache",
      "",
      "  Runs check:games against a throwaway repo with CHROME_PATH pointing at",
      "  nothing, and proves the gate cache is keyed on the build's digest, the gate",
      "  source and the digest definition: a changed build or harness gates again,",
      "  while an unchanged one skips the browser.",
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

/** Two builds, so "one cached, one changed" is a state the fixture can reach. */
const SLUG = "test-build";
const VERSION = "1.0.0";
const VERSION_2 = "1.0.1";

const FIXTURE_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Gate cache fixture</title>
    <script src="playgama-bridge.js"></script>
  </head>
  <body>
    <canvas width="320" height="240"></canvas>
  </body>
</html>
`;

const FIXTURE_CONFIG = `{
  "advertisement": {
    "interstitial": {
      "placements": [{ "id": "level_completed" }]
    }
  }
}
`;

/**
 * Runs inside the temp copy, next to it. gate-cache resolves the harness from
 * its own directory, so this driver is what gives each case a real, isolated
 * cache file and a real fingerprint of the temp runtime-gate.ts.
 */
const DRIVER = `const [action, digest] = process.argv.slice(2);
const { openGateCache } = await import("./scripts/lib/gate-cache.ts");
const cache = openGateCache(process.cwd());
const pass = {
  ok: true,
  probe: { hasBridge: true, initialized: true, ready: true, platform: "mock", errors: [] },
  reason: null,
  exceptions: [],
  externalRequests: [],
  durationMs: 1234,
};
if (action === "remember") {
  cache.remember(digest, pass);
  cache.save();
  console.log("remembered");
} else if (action === "hit") {
  console.log(JSON.stringify(cache.hit(digest) ?? null));
} else {
  console.error("unknown action " + action);
  process.exit(2);
}
`;

type Entry = { harness: string; at: string; platform: string | null; durationMs: number };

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

type Run = { code: number; out: string };

const tmp = mkdtempSync(join(tmpdir(), "gate-cache-"));

/** A browser that is not there: every gate attempt must fail, loudly. */
const NO_BROWSER = join(tmp, "no-such-browser");
const GATED = "CHROME_PATH points at";
/** The line a build that skipped the browser prints instead of a gate result. */
const CACHED = "cached — unchanged build";

function env(): Record<string, string | undefined> {
  return { ...process.env, NO_COLOR: "1", CHROME_PATH: NO_BROWSER };
}

function run(script: string, args: string[]): Run {
  const result = Bun.spawnSync([process.execPath, script, ...args], {
    cwd: tmp,
    env: env(),
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: result.exitCode ?? 1,
    out: `${result.stdout.toString()}${result.stderr.toString()}`.trim(),
  };
}

/** package-game --all, as `check:games` runs it: the real command under test. */
function checkGames(): Run {
  return run(join(tmp, "scripts", "package-game.ts"), ["public", "--all"]);
}

function driver(action: string, digest: string): Run {
  return run(join(tmp, "driver.ts"), [action, digest]);
}

function hit(digest: string): Entry | null {
  const result = driver("hit", digest);
  try {
    return JSON.parse(result.out.trim()) as Entry | null;
  } catch {
    return null;
  }
}

function cacheEntries(): Record<string, Entry> {
  const file = join(tmp, ".cache", "gate-cache.json");
  if (!existsSync(file)) return {};
  const parsed = JSON.parse(readFileSync(file, "utf8")) as { entries?: Record<string, Entry> };
  return parsed.entries ?? {};
}

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

const builds = join(tmp, "public", "builds", SLUG);

function writeBuild(dir: string, title: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "index.html"), FIXTURE_HTML.replace("Gate cache fixture", title));
  writeFileSync(join(dir, "playgama-bridge.js"), "window.bridge = window.bridge || {};\n");
  writeFileSync(join(dir, "playgama-bridge-config.json"), FIXTURE_CONFIG);
}

try {
  cpSync(join(repoRoot, "scripts"), join(tmp, "scripts"), { recursive: true });
  writeFileSync(join(tmp, "releases.json"), `${JSON.stringify({ games: [] }, null, 2)}\n`);
  writeFileSync(join(tmp, "driver.ts"), DRIVER);

  writeBuild(join(builds, VERSION), "Gate cache fixture");
  writeBuild(join(builds, VERSION_2), "Gate cache fixture, second cut");

  const firstDir = join(builds, VERSION);
  const secondDir = join(builds, VERSION_2);
  const firstDigest = folderDigest(firstDir).digest;
  const secondDigest = folderDigest(secondDir).digest;

  console.log(`\nGate cache fixture  ${tmp}\n`);

  /* 1. Nothing cached: both builds must actually gate. */
  const cold = checkGames();
  report(
    "a cold cache gates every build",
    cold.code === 1 && count(cold.out, GATED) === 2,
    cold.out,
  );
  report(
    "a cold run leaves nothing in the cache",
    Object.keys(cacheEntries()).length === 0,
    `entries: ${JSON.stringify(cacheEntries())}`,
  );

  /* 2. A remembered pass is keyed on the build's content digest. */
  const remembered = driver("remember", firstDigest);
  const entriesAfterRemember = cacheEntries();
  report(
    "remembering a pass writes one entry under the current harness",
    remembered.code === 0 &&
      Object.keys(entriesAfterRemember).length === 1 &&
      Boolean(entriesAfterRemember[firstDigest]) &&
      /^sha256:[0-9a-f]{64}$/.test(entriesAfterRemember[firstDigest]?.harness ?? ""),
    `${remembered.out}\nentries: ${JSON.stringify(entriesAfterRemember)}`,
  );

  const firstHit = hit(firstDigest);
  report(
    "the remembered digest is a hit, with the run it reported",
    firstHit !== null &&
      firstHit.platform === "mock" &&
      firstHit.durationMs === 1234 &&
      /^\d{4}-\d{2}-\d{2}$/.test(firstHit.at),
    `hit: ${JSON.stringify(firstHit)}`,
  );
  report(
    "a different digest for the same harness misses",
    hit(secondDigest) === null,
    `hit: ${JSON.stringify(hit(secondDigest))}`,
  );

  /* 3. One cached, one missed, in one run of the real command. */
  const mixed = checkGames();
  // A failed run stops before the "N of M skipped" summary, so the count of
  // cached lines is the only signal that survives it.
  report(
    "the unchanged build skips the browser while the other still gates",
    mixed.code === 1 && count(mixed.out, CACHED) === 1 && count(mixed.out, GATED) === 1,
    mixed.out,
  );
  report(
    "the build that gated is the one without a cached pass",
    mixed.out.includes(`builds/${SLUG}/${VERSION_2} (runtime)`) &&
      !mixed.out.includes(`builds/${SLUG}/${VERSION} (runtime)`),
    mixed.out,
  );

  /* 4. Every build cached: the run passes without a browser existing at all. */
  driver("remember", secondDigest);
  const allCached = checkGames();
  report(
    "every unchanged build passes from the cache alone",
    allCached.code === 0 &&
      count(allCached.out, CACHED) === 2 &&
      allCached.out.includes("2 of 2 skipped the browser") &&
      count(allCached.out, GATED) === 0,
    allCached.out,
  );

  /* 5. A changed build must not inherit its old pass. */
  writeFileSync(
    join(secondDir, "index.html"),
    `${readFileSync(join(secondDir, "index.html"), "utf8")}<!-- gameplay fix -->\n`,
  );
  const changedDigest = folderDigest(secondDir).digest;
  report("editing the build changes its digest", changedDigest !== secondDigest, `${secondDigest} → ${changedDigest}`);

  const changed = checkGames();
  report(
    "a changed build gates instead of reusing the old pass",
    changed.code === 1 &&
      changed.out.includes(`builds/${SLUG}/${VERSION_2} (runtime)`) &&
      count(changed.out, CACHED) === 1 &&
      count(changed.out, GATED) === 1,
    changed.out,
  );
  report(
    "the unchanged build is still served from the cache",
    changed.out.includes("cached — unchanged build") && !changed.out.includes(`builds/${SLUG}/${VERSION} (runtime)`),
    changed.out,
  );

  /* 6. Back to the bytes that passed: the entry was about content, not a path. */
  writeBuild(secondDir, "Gate cache fixture, second cut");
  report(
    "restoring the bytes restores the digest",
    folderDigest(secondDir).digest === secondDigest,
    `${folderDigest(secondDir).digest} vs ${secondDigest}`,
  );
  const restored = checkGames();
  report(
    "the restored build is a hit again",
    restored.code === 0 && count(restored.out, CACHED) === 2 && restored.out.includes("2 of 2 skipped"),
    restored.out,
  );

  /* 7. A changed gate retires every cached pass. */
  const gateSource = join(tmp, "scripts", "lib", "runtime-gate.ts");
  writeFileSync(gateSource, `${readFileSync(gateSource, "utf8")}\n// probe changed\n`);
  report(
    "editing the gate source changes the fingerprint's input",
    hit(firstDigest) === null && hit(secondDigest) === null,
    `first: ${JSON.stringify(hit(firstDigest))}\nsecond: ${JSON.stringify(hit(secondDigest))}`,
  );

  const reharnessed = checkGames();
  report(
    "a changed harness gates every build again",
    reharnessed.code === 1 &&
      count(reharnessed.out, GATED) === 2 &&
      count(reharnessed.out, CACHED) === 0,
    reharnessed.out,
  );
  report(
    "the cache file stops vouching for the old harness",
    Object.keys(cacheEntries()).length === 0,
    `entries: ${JSON.stringify(cacheEntries())}`,
  );

  /* 8. And the new harness's passes work normally. */
  driver("remember", firstDigest);
  const afterReharness = checkGames();
  report(
    "a pass under the new harness caches like any other",
    afterReharness.code === 1 &&
      count(afterReharness.out, CACHED) === 1 &&
      count(afterReharness.out, GATED) === 1,
    afterReharness.out,
  );

  /* 9. The digest definition is part of the harness too. */
  driver("remember", secondDigest);
  report(
    "both builds are cached under the new gate before the edit",
    hit(firstDigest) !== null && hit(secondDigest) !== null,
    `first: ${JSON.stringify(hit(firstDigest))}\nsecond: ${JSON.stringify(hit(secondDigest))}`,
  );

  const ledgerSource = join(tmp, "scripts", "lib", "build-ledger.ts");
  writeFileSync(ledgerSource, `${readFileSync(ledgerSource, "utf8")}\n// digest definition changed\n`);
  report(
    "editing the digest definition leaves the build's digest alone",
    folderDigest(secondDir).digest === secondDigest,
    `digest is now ${folderDigest(secondDir).digest}`,
  );
  report(
    "editing the digest definition retires the cached passes",
    hit(firstDigest) === null && hit(secondDigest) === null,
    `first: ${JSON.stringify(hit(firstDigest))}\nsecond: ${JSON.stringify(hit(secondDigest))}`,
  );

  const rekeyed = checkGames();
  report(
    "a changed digest definition gates every build again",
    rekeyed.code === 1 && count(rekeyed.out, GATED) === 2 && count(rekeyed.out, CACHED) === 0,
    rekeyed.out,
  );
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

if (failures === 0) {
  console.log(`\nGate cache is keyed on what it claims — ${assertions} assertions\n`);
  process.exit(0);
}

console.log(`\nGate cache failed — ${failures} of ${assertions} assertions\n`);
process.exit(1);

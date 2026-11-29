#!/usr/bin/env bun
/**
 * test:approval-gate — the approval gate gets its own fixture.
 *
 * The gate is the only thing standing between an unreviewed build and a
 * player, and it is spread across three commands: package:game writes the
 * ledger, stage-builds decides what dist/ carries, and check:builds proves it.
 * Exercising it by hand on the real repo would mean approving the real test
 * build, which is exactly what must not happen, so this builds a throwaway
 * repo, cuts a release into it with the real scripts, and asserts:
 *
 *   - a staged build is withheld from dist/
 *   - --pin refuses a staged build and leaves the page alone
 *   - check:builds --dist refuses a staged build that is in dist/
 *   - --approve publishes exactly that one version, and nothing else
 *   - cutting 1.0.1 while 1.0.0 is approved leaves 1.0.0 deployed, keeps the
 *     new build staged and unpinnable, and still leaves one version in dist/
 *   - once 1.0.1 is approved too, pinning back to 1.0.0 serves the older build
 *     while dist/ carries both approved ones — a rollback, not an edit
 *
 * The last parts are the routine cases: every update is a new release, and the
 * gate has to hold while the previous version is live and earning; a rollback
 * afterwards must move a pointer and nothing else.

 * Nothing touches this repo's releases.json, public/builds/ or dist/: all work
 * happens in a temp directory that is deleted on the way out. The release runs
 * with --no-runtime, so no browser is needed and the fixture stays fast.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/** A slug that is in the real slate, so check:builds also checks the page pin. */
const SLUG = "lucky-nines";
const VERSION = "1.0.0";
const VERSION_2 = "1.0.1";
const REFERENCE = "fixture:approval-gate";
const REFERENCE_2 = "fixture:rollback";

/** A build that satisfies the packaging checks without the Bridge SDK. */
const FIXTURE_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Approval gate fixture</title>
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

function run(script: string, args: string[], cwd: string): Run {
  const result = Bun.spawnSync([process.execPath, script, ...args], {
    cwd,
    env: { ...process.env, NO_COLOR: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: result.exitCode ?? 1,
    out: `${result.stdout.toString()}${result.stderr.toString()}`.trim(),
  };
}

const tmp = mkdtempSync(join(tmpdir(), "approval-gate-"));

const scriptPath = (name: string): string => join(tmp, "scripts", name);
const game = join(tmp, "games", SLUG);

function ledger(): { games: Array<{ active: string; releases: Array<{ version: string; approval: unknown }> }> } {
  return JSON.parse(readFileSync(join(tmp, "releases.json"), "utf8"));
}

/** Which versions of the game the deploy artifact carries right now. */
function distVersions(): string[] {
  const dir = join(tmp, "dist", "builds", SLUG);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

/** What Vite does with public/: copies every build into dist/. */
function reproduceDist(): void {
  rmSync(join(tmp, "dist"), { recursive: true, force: true });
  mkdirSync(join(tmp, "dist"), { recursive: true });
  cpSync(join(tmp, "public", "builds"), join(tmp, "dist", "builds"), { recursive: true });
}

try {
  // The real scripts and the real slate, so the fixture runs the same code the
  // site does; a minimal synthetic game stands in for a title.
  cpSync(join(repoRoot, "scripts"), join(tmp, "scripts"), { recursive: true });
  mkdirSync(join(tmp, "src"), { recursive: true });
  cpSync(join(repoRoot, "src", "games.ts"), join(tmp, "src", "games.ts"));
  writeFileSync(join(tmp, "releases.json"), `${JSON.stringify({ games: [] }, null, 2)}\n`);

  mkdirSync(game, { recursive: true });
  writeFileSync(join(game, "index.html"), FIXTURE_HTML);
  writeFileSync(join(game, "playgama-bridge.js"), "window.bridge = window.bridge || {};\n");
  writeFileSync(join(game, "playgama-bridge-config.json"), FIXTURE_CONFIG);

  console.log(`\nApproval gate fixture  ${tmp}\n`);

  /* 1. Cutting a release must stage it, never publish it. */
  const released = run(scriptPath("package-game.ts"), [game, "--release", VERSION, "--no-runtime"], tmp);
  report(
    "--release writes the immutable versioned folder",
    existsSync(join(tmp, "public", "builds", SLUG, VERSION)),
    released.out,
  );
  report(
    "--release stages the build instead of publishing it",
    released.code === 0 && ledger().games[0]?.active === "" && ledger().games[0]?.releases[0]?.approval === null,
    `${released.out}\nledger: ${JSON.stringify(ledger())}`,
  );

  /* 2. A staged build cannot be pointed at. */
  const pinned = run(scriptPath("package-game.ts"), [game, "--pin", VERSION], tmp);
  report(
    "--pin refuses a staged build",
    pinned.code === 1 && /staged|not approved/i.test(pinned.out),
    pinned.out,
  );
  report(
    "--pin leaves the page on nothing",
    ledger().games[0]?.active === "" && ledger().games[0]?.releases[0]?.approval === null,
    `ledger: ${JSON.stringify(ledger())}`,
  );

  /* 3. A staged build in the artifact is the failure the gate exists for. */
  reproduceDist();
  const refused = run(scriptPath("check-builds.ts"), ["--dist", "dist"], tmp);
  report(
    "check:builds --dist refuses a staged build in dist",
    refused.code === 1 && /staged build was deployed/i.test(refused.out),
    refused.out,
  );

  /* 4. The pruner is what keeps it out. */
  const withheld = run(scriptPath("stage-builds.ts"), ["dist"], tmp);
  report(
    "stage-builds withholds the staged build",
    withheld.code === 0 && distVersions().length === 0,
    `${withheld.out}\nversions: ${JSON.stringify(distVersions())}`,
  );
  report("stage-builds leaves no empty builds folder", !existsSync(join(tmp, "dist", "builds")), distVersions().join(", "));
  const clean = run(scriptPath("check-builds.ts"), ["--dist", "dist"], tmp);
  report("check:builds --dist passes while nothing is deployed", clean.code === 0, clean.out);

  /* 5. Approval is the one thing that publishes, and it publishes one version. */
  const approved = run(
    scriptPath("package-game.ts"),
    [game, "--approve", VERSION, "--reference", REFERENCE],
    tmp,
  );
  const after = ledger().games[0];
  report(
    "--approve records the approval and points the page at it",
    approved.code === 0 &&
      after?.active === VERSION &&
      (after?.releases[0]?.approval as { reference?: string } | null)?.reference === REFERENCE,
    `${approved.out}\nledger: ${JSON.stringify(after)}`,
  );

  reproduceDist();
  const deployed = run(scriptPath("stage-builds.ts"), ["dist"], tmp);
  report(
    "stage-builds deploys the approved build",
    deployed.code === 0 && distVersions().length === 1,
    `${deployed.out}\nversions: ${JSON.stringify(distVersions())}`,
  );
  report(
    "exactly one version is published",
    JSON.stringify(distVersions()) === JSON.stringify([VERSION]),
    `versions: ${JSON.stringify(distVersions())}`,
  );
  const finalCheck = run(scriptPath("check-builds.ts"), ["--dist", "dist"], tmp);
  report("check:builds --dist accepts the approved deploy", finalCheck.code === 0, finalCheck.out);

  const pageCheck = run(scriptPath("check-builds.ts"), [], tmp);
  report("check:builds accepts the page pin", pageCheck.code === 0, pageCheck.out);

  /* 6. A routine update arrives while the approved version is already live. */
  writeFileSync(
    join(game, "index.html"),
    FIXTURE_HTML.replace("Approval gate fixture", "Approval gate fixture, second cut"),
  );

  const secondRun = run(scriptPath("package-game.ts"), [game, "--release", VERSION_2, "--no-runtime"], tmp);
  const current = ledger().games[0];
  const secondRelease = current?.releases.find((release) => release.version === VERSION_2);

  report(
    "--release stages a second version",
    secondRun.code === 0 && Boolean(secondRelease) && current.releases.length === 2,
    `${secondRun.out}\nledger: ${JSON.stringify(current)}`,
  );
  report(
    "the approved version is still the published one",
    current?.active === VERSION && secondRelease?.approval === null,
    `ledger: ${JSON.stringify(current)}`,
  );
  report(
    "the new version stays in the repo for review",
    existsSync(join(tmp, "public", "builds", SLUG, VERSION_2)),
    `public/builds/${SLUG}: ${JSON.stringify(readdirSync(join(tmp, "public", "builds", SLUG)))}`,
  );

  const pinSecond = run(scriptPath("package-game.ts"), [game, "--pin", VERSION_2], tmp);
  report(
    "--pin refuses the unreviewed update",
    pinSecond.code === 1 && new RegExp(`${VERSION_2.replace(/\./g, "\\.")} is staged`).test(pinSecond.out),
    pinSecond.out,
  );
  report(
    "the page is still on the approved version",
    ledger().games[0]?.active === VERSION,
    `ledger: ${JSON.stringify(ledger().games[0])}`,
  );

  reproduceDist();
  const restaged = run(scriptPath("stage-builds.ts"), ["dist"], tmp);
  report(
    "stage-builds keeps the approved version deployed",
    restaged.code === 0 && distVersions().includes(VERSION),
    `${restaged.out}\nversions: ${JSON.stringify(distVersions())}`,
  );
  report(
    "stage-builds withholds the new version",
    !distVersions().includes(VERSION_2),
    `${restaged.out}\nversions: ${JSON.stringify(distVersions())}`,
  );
  report(
    "the deploy carries exactly the approved version",
    JSON.stringify(distVersions()) === JSON.stringify([VERSION]),
    `versions: ${JSON.stringify(distVersions())}`,
  );

  const updateCheck = run(scriptPath("check-builds.ts"), ["--dist", "dist"], tmp);
  report("check:builds --dist accepts the deploy after the update", updateCheck.code === 0, updateCheck.out);
  const updatePage = run(scriptPath("check-builds.ts"), [], tmp);
  report(
    "check:builds still pins the page to the approved version",
    updatePage.code === 0,
    updatePage.out,
  );

  /* 7. Both versions approved: rolling back is a pointer move, not an edit. */
  const approveSecond = run(
    scriptPath("package-game.ts"),
    [game, "--approve", VERSION_2, "--reference", REFERENCE_2],
    tmp,
  );
  report(
    "--approve accepts the second version and moves the page to it",
    approveSecond.code === 0 && ledger().games[0]?.active === VERSION_2,
    `${approveSecond.out}\nledger: ${JSON.stringify(ledger().games[0])}`,
  );

  const rollback = run(scriptPath("package-game.ts"), [game, "--pin", VERSION], tmp);
  report(
    "--pin rolls back to the earlier approved version",
    rollback.code === 0 && ledger().games[0]?.active === VERSION,
    `${rollback.out}\nledger: ${JSON.stringify(ledger().games[0])}`,
  );

  const bothApproved = ledger().games[0]?.releases.filter((release) => release.approval) ?? [];
  report(
    "both versions stay approved on record through the rollback",
    bothApproved.length === 2 &&
      bothApproved.some((release) => (release.approval as { reference?: string } | null)?.reference === REFERENCE_2),
    `ledger: ${JSON.stringify(ledger().games[0])}`,
  );

  reproduceDist();
  const rollbackStage = run(scriptPath("stage-builds.ts"), ["dist"], tmp);
  report(
    "stage-builds deploys every approved build",
    rollbackStage.code === 0 && distVersions().includes(VERSION) && distVersions().includes(VERSION_2),
    `${rollbackStage.out}\nversions: ${JSON.stringify(distVersions())}`,
  );
  report(
    "the deploy carries both approved builds",
    JSON.stringify(distVersions()) === JSON.stringify([VERSION, VERSION_2]),
    `versions: ${JSON.stringify(distVersions())}`,
  );

  const rollbackCheck = run(scriptPath("check-builds.ts"), ["--dist", "dist"], tmp);
  report(
    "check:builds --dist accepts two approved builds",
    rollbackCheck.code === 0 && /2 builds/.test(rollbackCheck.out),
    rollbackCheck.out,
  );

  // read the answer off the page check itself rather than trusting the ledger:
  // this is the line that says which build a player would actually load.
  const pinnedUrl = `builds/${SLUG}/${VERSION}/index.html`;
  const newerUrl = `builds/${SLUG}/${VERSION_2}/index.html`;
  const servedCheck = run(scriptPath("check-builds.ts"), [], tmp);
  report(
    "the page serves the pinned version, not the newer one",
    servedCheck.code === 0 && servedCheck.out.includes(pinnedUrl) && !servedCheck.out.includes(newerUrl),
    servedCheck.out,
  );
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

if (failures === 0) {
  console.log(`\nApproval gate holds — ${assertions} assertions\n`);
  process.exit(0);
}

console.log(`\nApproval gate failed — ${failures} of ${assertions} assertions\n`);
process.exit(1);

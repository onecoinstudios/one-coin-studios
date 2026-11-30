#!/usr/bin/env bun
/**
 * test:cards — the card / slate / ledger agreement, as a fixture.
 *
 * check:cards reads three files: the hand-written page, the slate in
 * src/games.ts, and releases.json. The page side was covered by hand while it
 * was new, but the ledger side is the one that fails silently: stage-builds
 * keeps every approved build, so a release Playgama approved for a slug that
 * never reached the slate deploys its bytes anyway, with no card, no link and
 * no play-page route to reach it. Nothing on the site would look broken.
 *
 * So this fixture hands check:cards synthetic ledgers and the real page, and
 * proves the rule from both directions:
 *
 *   approved release, slug off the slate   -> exit 1, naming the slug
 *   approved release, but not the active   -> exit 1 (stage-builds deploys it)
 *   unapproved release, slug off the slate -> exit 0 (nothing deploys)
 *   the repo's own page and ledger         -> exit 0, so the rule has no false
 *                                             positives on what is checked in
 *
 * The ledgers are written to a temp folder and passed with --ledger, so nothing
 * in the repo is touched and no real record is edited to prove a failure.
 *
 * Exits 0 when the check agrees with its own rule, 1 when it does not, 2 on bad
 * usage.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "..");
const pagePath = join(repoRoot, "index.html");
const cardCheck = join(repoRoot, "scripts", "check-cards.ts");

let failures = 0;
let assertions = 0;

function usage(): void {
  console.log(
    [
      "Usage",
      "  bun run test:cards",
      "",
      "  Hands check:cards synthetic release ledgers and the repo's real studio",
      "  page, and proves an approved release whose slug is not on the slate is",
      "  refused, that an unapproved one is not, and that the checked-in page",
      "  and ledger still pass.",
      "",
      "Exits 0 when the check agrees with its own rule, 1 when it does not,",
      "2 on bad usage.",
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

function run(args: string[]): Run {
  const result = Bun.spawnSync([process.execPath, cardCheck, ...args], {
    cwd: repoRoot,
    env: { ...process.env, NO_COLOR: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: result.exitCode ?? 1,
    out: `${result.stdout.toString()}${result.stderr.toString()}`.trim(),
  };
}

/** One release record, shaped like the ledger's, approved or staged. */
function release(version: string, approved: boolean): Record<string, unknown> {
  return {
    version,
    releasedAt: "2026-11-30",
    digest: `sha256:${"0".repeat(64)}`,
    archive: `builds/fixture-${version}.zip`,
    archiveSha256: `sha256:${"0".repeat(64)}`,
    files: 1,
    bytes: 1,
    approval: approved ? { date: "2026-11-30", reference: "console: p_cards-5c6d7e" } : null,
  };
}

const dir = mkdtempSync(join(tmpdir(), "card-ledger-"));

function ledger(name: string, games: Array<Record<string, unknown>>): string {
  const path = join(dir, name);
  writeFileSync(path, `${JSON.stringify({ games }, null, 2)}\n`);
  return path;
}

try {
  // Approved and off the slate: the bytes deploy, nothing links them.
  const approved = ledger("approved.json", [
    { slug: "ghost-game", active: "1.0.0", releases: [release("1.0.0", true)] },
  ]);
  const approvedRun = run([pagePath, "--ledger", approved]);
  report(
    "an approved release whose slug is off the slate fails the check",
    approvedRun.code === 1,
    `exit ${approvedRun.code}\n${approvedRun.out}`,
  );
  report(
    "the failure names the slug",
    /ghost-game has an approved release \(1\.0\.0\) but is not on the slate/.test(approvedRun.out),
    approvedRun.out,
  );
  report(
    "the failure says why the bytes would ship",
    /stage-builds deploys every approved release/.test(approvedRun.out),
    approvedRun.out,
  );

  // Approval is what deploys, not being the pinned version: stage-builds keeps
  // every approved folder, so an approved release with `active` empty still
  // lands in dist/ and must be caught just the same.
  const unpinned = ledger("unpinned.json", [
    { slug: "ghost-unpinned", active: "", releases: [release("1.0.0", true)] },
  ]);
  const unpinnedRun = run([pagePath, "--ledger", unpinned]);
  report(
    "an approved release is caught even when it is not the active version",
    unpinnedRun.code === 1 && /ghost-unpinned/.test(unpinnedRun.out),
    `exit ${unpinnedRun.code}\n${unpinnedRun.out}`,
  );

  // Staged is not deployed, so an off-slate staged folder is not this check's
  // problem — it has to pass, or the rule would fire on every unshipped export.
  const staged = ledger("staged.json", [
    { slug: "ghost-staged", active: "", releases: [release("0.9.0", false)] },
  ]);
  const stagedRun = run([pagePath, "--ledger", staged]);
  report(
    "an unapproved release off the slate is not a failure",
    stagedRun.code === 0,
    `exit ${stagedRun.code}\n${stagedRun.out}`,
  );

  // The rule must not fire on what is actually checked in.
  const real = run([pagePath]);
  report(
    "the repo's own page and ledger still pass",
    real.code === 0 && /Every card matches the slate/.test(real.out),
    `exit ${real.code}\n${real.out}`,
  );

  // A ledger it cannot read is a broken check, not a pass.
  const missing = run([pagePath, "--ledger", join(dir, "nope.json")]);
  report(
    "an unreadable ledger exits 2 instead of passing",
    missing.code === 2 && /Could not read/.test(missing.out),
    `exit ${missing.code}\n${missing.out}`,
  );

  if (failures === 0) {
    console.log(`\nThe card check refuses an approved release with no card — ${assertions} assertions\n`);
    process.exit(0);
  }

  console.log(`\nThe card / ledger rule broke — ${failures} of ${assertions} assertions\n`);
  process.exit(1);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

#!/usr/bin/env bun
/**
 * check:builds — prove the play page serves the build that is on record and
 * that Playgama has approved it.
 *
 *   bun run check:builds
 *   bun scripts/check-builds.ts --dist dist   # also check the deploy artifact
 *
 * Every release in releases.json names an immutable folder and the digest of
 * its contents. This recomputes that digest from the files actually in the
 * repo, so a build edited after release, a half-finished rollback, or a page
 * pointing at a version nobody released all fail here instead of in front of a
 * player.
 *
 * Approval is enforced twice over: the active release must carry a Playgama
 * approval, and with --dist, dist/builds must contain the approved builds and
 * none of the staged ones — the artifact Pages uploads is the real boundary.
 *
 * The approval record itself is checked too, because it is one string a person
 * types: no two releases may share a reference (one review approves one build),
 * an approval cannot be dated before the release it approves, and a fixture or
 * placeholder reference — the kind a test or a hurried copy leaves behind — is
 * refused outright.
 *
 * When the submission archive is still on disk its bytes and contents are
 * checked too; the archive is not committed, so its absence is a note, not a
 * failure — the recorded hashes stay the proof of what was uploaded.
 *
 * Exits 0 when every pinned build matches the ledger, 1 when one does not,
 * 2 on bad usage.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

import { GAMES } from "../src/games.ts";
import {
  archiveContentsDigest,
  fileSha256,
  folderDigest,
  gameReleases,
  isApproved,
  isPlaceholderReference,
  readLedger,
  releaseAbsPath,
  releaseDir,
  servedPath,
  type Ledger,
  type Release,
} from "./lib/build-ledger.ts";

const CONFIG_FILE = "playgama-bridge-config.json";

const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const paint = (code: string) => (text: string) => (useColor ? `\u001b[${code}m${text}\u001b[0m` : text);
const red = paint("31");
const green = paint("32");
const yellow = paint("33");
const dim = paint("2");
const bold = paint("1");

type Problem = { where: string; detail: string };

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** True when the string is a real calendar day, not just four-dash-two. */
function realDay(value: string): boolean {
  if (!ISO_DAY.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10) === value;
}

/**
 * The approval records, read as records rather than as a boolean.
 *
 * A reference is evidence that Playgama reviewed this build, so it has to be
 * unique (a copy-paste from the previous release would approve bytes nobody
 * looked at), dated on or after the build it approves, and not a placeholder.
 * These are cheap to check here and impossible to notice by eye in a growing
 * ledger.
 */
function checkApprovals(ledger: Ledger): Problem[] {
  const problems: Problem[] = [];
  const seen = new Map<string, string>();

  for (const game of ledger.games) {
    for (const release of game.releases) {
      if (!release.approval) continue;
      const where = `${game.slug} ${release.version}`;
      const reference = String(release.approval.reference ?? "").trim();
      const date = String(release.approval.date ?? "").trim();

      if (!reference) {
        problems.push({ where, detail: "approval has no reference — a record must name what Playgama returned" });
      } else {
        if (isPlaceholderReference(reference)) {
          problems.push({
            where,
            detail: `approval reference "${reference}" is a fixture or placeholder, not a console record`,
          });
        }
        const key = reference.toLowerCase().replace(/\s+/g, " ");
        const first = seen.get(key);
        if (first) {
          problems.push({
            where,
            detail: `approval reference "${reference}" is already used by ${first} — one review approves one build`,
          });
        } else {
          seen.set(key, where);
        }
      }

      if (!realDay(date)) {
        problems.push({ where, detail: `approval date "${date}" is not a date — write YYYY-MM-DD` });
      } else if (ISO_DAY.test(release.releasedAt) && date < release.releasedAt) {
        problems.push({
          where,
          detail: `approved ${date}, before the release date ${release.releasedAt} — an approval cannot predate the build it approves`,
        });
      }
    }
  }

  return problems;
}

function checkRelease(repoRoot: string, slug: string, release: Release): Problem[] {
  const problems: Problem[] = [];
  const dir = releaseAbsPath(repoRoot, slug, release.version);

  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    problems.push({
      where: releaseDir(slug, release.version),
      detail: "recorded release is missing from the repo — restore it or cut a new version",
    });
    return problems;
  }

  for (const required of ["index.html", CONFIG_FILE]) {
    if (!existsSync(join(dir, required))) {
      problems.push({
        where: `${releaseDir(slug, release.version)}/${required}`,
        detail: "missing — the play page cannot load this build",
      });
    }
  }

  const served = folderDigest(dir);
  if (served.digest !== release.digest) {
    problems.push({
      where: releaseDir(slug, release.version),
      detail: `contents changed after release: recorded ${release.digest}, found ${served.digest}`,
    });
  }
  if (served.files !== release.files) {
    problems.push({
      where: releaseDir(slug, release.version),
      detail: `${served.files} files on disk, ${release.files} at release`,
    });
  }

  const archive = resolve(repoRoot, release.archive);
  if (!existsSync(archive)) {
    console.log(`      ${dim(`archive ${release.archive} is not on this machine — hashes stay on record`)}`);
  } else {
    const bytes = fileSha256(archive);
    if (bytes !== release.archiveSha256) {
      problems.push({
        where: release.archive,
        detail: `archive bytes differ from the submitted file: recorded ${release.archiveSha256}, found ${bytes}`,
      });
    }
    if (served.digest === release.digest) {
      const inside = archiveContentsDigest(archive);
      if (inside.digest !== served.digest) {
        problems.push({
          where: release.archive,
          detail: `archive contents do not match the served build: archive ${inside.digest}, served ${served.digest}`,
        });
      }
    }
  }

  return problems;
}

/** Which slug/version folders the deploy artifact actually carries. */
function distBuilds(distRoot: string): Map<string, string[]> {
  const found = new Map<string, string[]>();
  const buildsRoot = join(distRoot, "builds");
  if (!existsSync(buildsRoot) || !statSync(buildsRoot).isDirectory()) return found;

  for (const slugEntry of readdirSync(buildsRoot, { withFileTypes: true })) {
    if (!slugEntry.isDirectory()) continue;
    const versions: string[] = [];
    for (const versionEntry of readdirSync(join(buildsRoot, slugEntry.name), { withFileTypes: true })) {
      if (versionEntry.isDirectory()) versions.push(versionEntry.name);
    }
    found.set(slugEntry.name, versions);
  }
  return found;
}

/**
 * The artifact, not the repo, is what players download. An unapproved build in
 * dist/ is the whole failure this gate exists to prevent, so it is checked
 * against the ledger in both directions: approved present, staged absent.
 */
function checkDist(repoRoot: string, distRoot: string, ledger: Ledger): Problem[] {
  const problems: Problem[] = [];
  const deployed = distBuilds(resolve(repoRoot, distRoot));
  const recorded = new Set<string>();

  for (const game of ledger.games) {
    for (const release of game.releases) {
      const key = `${game.slug}/${release.version}`;
      recorded.add(key);
      const present = deployed.get(game.slug)?.includes(release.version) ?? false;

      if (release.approval && !present) {
        problems.push({
          where: `dist/builds/${key}`,
          detail: "approved build is missing from the deploy — the page would load a 404",
        });
      }
      if (!release.approval && present) {
        problems.push({
          where: `dist/builds/${key}`,
          detail: `staged build was deployed before Playgama approved it (${release.version})`,
        });
      }
    }
  }

  for (const [slug, versions] of deployed) {
    for (const version of versions) {
      if (!recorded.has(`${slug}/${version}`)) {
        problems.push({
          where: `dist/builds/${slug}/${version}`,
          detail: "not in the release ledger — nothing proves where this build came from",
        });
      }
    }
  }

  const counts = [...deployed.values()].reduce((sum, versions) => sum + versions.length, 0);
  console.log(bold(`\nThe deploy artifact`) + dim(`  ${distRoot} — ${counts} build${counts === 1 ? "" : "s"}`));
  return problems;
}

function usage(): void {
  console.log(
    [
      bold("Usage"),
      "  bun run check:builds",
      "  bun scripts/check-builds.ts --dist <dir>",
      "",
      "  Recomputes every released build's digest from the files in the repo, so",
      "  an edited release, a half-finished rollback or a page pinned to a version",
      "  nobody released fails here instead of in front of a player. The active",
      "  release must also carry a Playgama approval, and the approval records are",
      "  checked as records: unique references, never dated before the build, and",
      "  never a fixture or placeholder string.",
      "",
      "  --dist   also check a built output folder, e.g. --dist dist: the artifact",
      "           must carry the approved builds and none of the staged ones",
      "",
      "A submission archive still on disk is checked too; it is not committed, so",
      "its absence is a note, and the recorded hashes stay the proof.",
      "",
      "Exits 0 when every pinned build matches the ledger, 1 when one does not,",
      "2 on bad usage.",
    ].join("\n"),
  );
}

function main(): number {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    usage();
    return 0;
  }

  const repoRoot = resolve(process.cwd());
  let distRoot: string | null = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dist") {
      distRoot = argv[i + 1] ?? null;
      i += 1;
      if (!distRoot) {
        console.error(red("--dist needs a directory, e.g. --dist dist"));
        return 2;
      }
    } else if (arg.startsWith("--dist=")) {
      distRoot = arg.slice("--dist=".length);
    } else if (arg.startsWith("-")) {
      console.error(red(`Unknown option ${arg}`));
      return 2;
    }
  }

  let ledger: Ledger;
  try {
    ledger = readLedger(repoRoot);
  } catch (error) {
    console.error(red(`\nCould not read the release ledger: ${(error as Error).message}\n`));
    return 2;
  }

  console.log(bold(`\nPinned builds`) + dim(`  ${repoRoot}`));

  if (ledger.games.length === 0) {
    console.log(dim("\nNothing released yet — cut one with: bun run package:game <folder> --release 1.0.0\n"));
    return 0;
  }

  const failures: string[] = [];

  for (const game of ledger.games) {
    const active = game.releases.find((release) => release.version === game.active);
    const activeLabel = !game.active
      ? "nothing published"
      : active
        ? `${game.active}${isApproved(active) ? "" : " (STAGED, not approved)"}`
        : `${game.active} (missing)`;

    console.log(bold(`\n▸ ${game.slug}`) + dim(`  active ${activeLabel}`));

    if (game.active && !active) {
      failures.push(`${game.slug} (active release missing)`);
      console.log(`${red("FAIL")}  active points at ${game.active}, which is not a recorded release`);
    } else if (game.active && !isApproved(active)) {
      failures.push(`${game.slug} (active release is not approved)`);
      console.log(
        `${red("FAIL")}  ${game.active} is serving without a Playgama approval — unapproved builds earn nothing`,
      );
    }

    for (const release of game.releases) {
      const problems = checkRelease(repoRoot, game.slug, release);
      const state = release.approval ? "approved" : "staged";
      const isActive = release.version === game.active;
      const label = `${release.version} ${dim(`[${state}]`)}${isActive ? " (active)" : ""}`;
      const mark = problems.length === 0 ? green("PASS") : red("FAIL");

      console.log(
        `${mark}  ${label}  ${dim(`${release.files} files, ${release.digest.slice(0, 19)}…`)}`,
      );
      for (const problem of problems) {
        console.log(`      ${yellow(problem.where)}  ${problem.detail}`);
      }

      if (problems.length > 0) failures.push(`${game.slug} ${release.version}`);
    }
  }

  // Approvals are the one field a person types by hand, so they are read as a
  // record set rather than as a boolean on each release.
  console.log(bold(`\nApproval records`));
  const approvalProblems = checkApprovals(ledger);
  const approvalCount = ledger.games.reduce(
    (sum, game) => sum + game.releases.filter((release) => release.approval).length,
    0,
  );
  if (approvalCount === 0) {
    console.log(`  ${dim("none recorded yet — nothing is served, so there is no approval to check")}`);
  } else if (approvalProblems.length === 0) {
    console.log(
      `  ${green("PASS")}  ${approvalCount} approval record${approvalCount === 1 ? "" : "s"}, each unique, dated on or after its release, and not a placeholder`,
    );
  } else {
    for (const problem of approvalProblems) {
      console.log(`  ${red("FAIL")}  ${yellow(problem.where)}  ${problem.detail}`);
    }
    failures.push(`approvals (${approvalProblems.length} problem${approvalProblems.length === 1 ? "" : "s"})`);
  }

  // The page resolves its iframe from this ledger, so a mismatch here means the
  // site and the record disagree about what is live — exactly what pinning is for.
  console.log(bold(`\nThe play page`));
  for (const game of GAMES) {
    const recorded = gameReleases(ledger, game.slug);
    if (!recorded) {
      console.log(`  ${dim(`${game.slug}: no release yet (${game.buildUrl ? "UNEXPECTED URL" : "shows the empty state"})`)}`);
      if (game.buildUrl) failures.push(`${game.slug} (page has a URL but no release)`);
      continue;
    }

    const active = recorded.releases.find((release) => release.version === recorded.active);
    const expected = game.buildUrl ? servedPath(game.slug, recorded.active) : "";

    if (game.buildUrl !== expected) {
      failures.push(`${game.slug} (page is not pinned to an approved release)`);
      console.log(`${red("FAIL")}  ${game.slug}: page loads "${game.buildUrl}", ledger allows "${expected || "nothing"}"`);
      continue;
    }

    if (!expected) {
      console.log(`  ${green("PASS")}  ${green(game.slug)} ${dim("shows the empty state — nothing approved yet")}`);
    } else if (!active) {
      failures.push(`${game.slug} (page pinned to a missing release)`);
      console.log(`${red("FAIL")}  ${game.slug}: page loads ${expected}, which is not in the ledger`);
    } else {
      console.log(`  ${green("PASS")}  ${green(game.slug)} → ${expected} ${dim(`[approved ${active.approval?.date}]`)}`);
    }
  }

  if (distRoot) {
    const problems = checkDist(repoRoot, distRoot, ledger);
    for (const problem of problems) {
      console.log(`      ${yellow(problem.where)}  ${problem.detail}`);
    }
    if (problems.length > 0) {
      console.log(`${red("FAIL")}  the deploy artifact does not match the approvals`);
      failures.push("dist (approval mismatch)");
    }
  }

  const total = ledger.games.reduce((sum, game) => sum + game.releases.length, 0);
  if (failures.length > 0) {
    console.log(`\n${red(bold("Not provably pinned"))} — ${failures.length} problem${failures.length === 1 ? "" : "s"}:`);
    for (const failure of failures) console.log(`      ${yellow(failure)}`);
    console.log(
      dim(
        "\nA released build is immutable: fix the source and cut a new version, or roll back with" +
          "\n--pin <version>. Only a release with a recorded Playgama approval can be served.\n",
      ),
    );
    return 1;
  }

  const approved = ledger.games.reduce(
    (sum, game) => sum + game.releases.filter((release) => release.approval).length,
    0,
  );
  console.log(
    `\n${green(bold("Every pinned build matches the record"))} ${dim(
      `— ${total} release${total === 1 ? "" : "s"}, ${approved} approved`,
    )}\n`,
  );
  return 0;
}

process.exit(main());

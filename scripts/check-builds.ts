#!/usr/bin/env bun
/**
 * check:builds — prove the play page serves the build that is on record.
 *
 *   bun run check:builds
 *
 * Every release in releases.json names an immutable folder and the digest of
 * its contents. This recomputes that digest from the files actually in the
 * repo, so a build edited after release, a half-finished rollback, or a page
 * pointing at a version nobody released all fail here instead of in front of a
 * player. When the submission archive is still on disk its bytes and contents
 * are checked too; the archive is not committed, so its absence is a note, not
 * a failure — the recorded hashes stay the proof of what was uploaded.
 *
 * Exits 0 when every pinned build matches the ledger, 1 when one does not.
 */
import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

import { GAMES } from "../src/games.ts";
import {
  archiveContentsDigest,
  fileSha256,
  folderDigest,
  gameReleases,
  readLedger,
  releaseAbsPath,
  releaseDir,
  servedPath,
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

function main(): number {
  const repoRoot = resolve(process.cwd());

  let ledger;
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
    console.log(bold(`\n▸ ${game.slug}`) + dim(`  active ${game.active || "none"}`));

    const active = game.releases.find((release) => release.version === game.active);
    if (!active) {
      failures.push(`${game.slug} (no active release)`);
      console.log(`${red("FAIL")}  active points at ${game.active || "nothing"}, which is not a recorded release`);
    }

    for (const release of game.releases) {
      const problems = checkRelease(repoRoot, game.slug, release);
      const isActive = release.version === game.active;
      const label = `${release.version}${isActive ? " (active)" : ""}`;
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

    const expected = servedPath(game.slug, recorded.active);
    if (game.buildUrl !== expected) {
      failures.push(`${game.slug} (page is not pinned)`);
      console.log(`${red("FAIL")}  ${game.slug}: page loads "${game.buildUrl}", ledger says "${expected}"`);
      continue;
    }
    console.log(`  ${green("PASS")}  ${green(game.slug)} → ${expected} ${dim(`[${game.buildVersion}]`)}`);
  }

  const total = ledger.games.reduce((sum, game) => sum + game.releases.length, 0);
  if (failures.length > 0) {
    console.log(`\n${red(bold("Not provably pinned"))} — ${failures.length} problem${failures.length === 1 ? "" : "s"}:`);
    for (const failure of failures) console.log(`      ${yellow(failure)}`);
    console.log(
      dim(
        "\nA released build is immutable: fix the source and cut a new version, or roll back with" +
          "\n--pin <version>. Editing a released folder in place breaks the proof.\n",
      ),
    );
    return 1;
  }

  console.log(
    `\n${green(bold("Every pinned build matches the record"))} ${dim(`— ${total} release${total === 1 ? "" : "s"} verified`)}\n`,
  );
  return 0;
}

process.exit(main());

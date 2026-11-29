#!/usr/bin/env bun
/**
 * stage-builds — keep unapproved builds out of the deployed site.
 *
 * Vite copies everything under public/ into dist/, including builds sitting in
 * public/builds/ waiting for a Playgama review. Advertising is paid on approved
 * builds, so an unapproved build has no business being uploaded: this prunes
 * dist/builds back to the releases that carry an approval record.
 *
 * The folders stay in the repo. They are immutable, check:builds verifies their
 * digests, and approving a build later only flips a record in releases.json.
 *
 *   bun scripts/stage-builds.ts            # prune dist/
 *   bun scripts/stage-builds.ts out        # prune another output folder
 *
 * Exits 0 when the artifact is staged, 1 when there is nothing to prune,
 * 2 on bad usage.
 */
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

import { approvedKeys, readLedger } from "./lib/build-ledger.ts";

const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const paint = (code: string) => (text: string) => (useColor ? `\u001b[${code}m${text}\u001b[0m` : text);
const red = paint("31");
const green = paint("32");
const yellow = paint("33");
const dim = paint("2");
const bold = paint("1");

function usage(): void {
  console.log(
    [
      bold("Usage"),
      "  bun run stage:builds [output-folder]",
      "",
      "  Prunes <output-folder>/builds (default: dist) down to the releases that",
      "  carry a Playgama approval, so an unreviewed build is never uploaded. The",
      "  folders under public/builds/ are untouched: this edits the artifact only,",
      "  and approving a build later just flips a record in releases.json.",
      "",
      "  Run after `vite build`, which copies all of public/ into the output.",
      "",
      "Exits 0 when the artifact is staged, 1 when the output folder does not",
      "exist, 2 on bad usage.",
    ].join("\n"),
  );
}

function main(): number {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    usage();
    return 0;
  }

  const positional: string[] = [];
  for (const arg of argv) {
    if (arg.startsWith("-")) {
      console.error(red(`Unknown option ${arg}`));
      return 2;
    }
    positional.push(arg);
  }

  const dist = resolve(positional[0] ?? "dist");
  if (!existsSync(dist)) {
    console.error(`${yellow("Nothing to stage")} ${dim(`— ${dist} does not exist. Run the build first.`)}`);
    return 1;
  }

  const buildsRoot = join(dist, "builds");
  if (!existsSync(buildsRoot)) {
    console.log(dim("\nNo game builds in dist — nothing to stage.\n"));
    return 0;
  }

  let ledger;
  try {
    ledger = readLedger(resolve("."));
  } catch (error) {
    console.error(`${yellow("Could not read the release ledger")} ${dim((error as Error).message)}`);
    return 2;
  }

  const approved = approvedKeys(ledger);
  const kept: string[] = [];
  const dropped: string[] = [];

  for (const slugEntry of readdirSync(buildsRoot, { withFileTypes: true })) {
    if (!slugEntry.isDirectory()) continue;
    const slugDir = join(buildsRoot, slugEntry.name);

    for (const versionEntry of readdirSync(slugDir, { withFileTypes: true })) {
      if (!versionEntry.isDirectory()) continue;
      const key = `${slugEntry.name}/${versionEntry.name}`;

      if (approved.has(key)) {
        kept.push(key);
        continue;
      }

      rmSync(join(slugDir, versionEntry.name), { recursive: true, force: true });
      dropped.push(key);
    }

    if (readdirSync(slugDir).length === 0) rmSync(slugDir, { recursive: true, force: true });
  }

  if (readdirSync(buildsRoot).length === 0) rmSync(buildsRoot, { recursive: true, force: true });

  console.log(bold("\nStaging games for deploy") + dim(`  ${dist}`));

  for (const key of kept) console.log(`  ${green("deploy")}  ${key}`);
  for (const key of dropped) {
    console.log(`  ${yellow("withhold")} ${key} ${dim("— no Playgama approval, so it is not uploaded")}`);
  }

  if (kept.length === 0) {
    console.log(dim("\nNo approved games to deploy. Nothing is playable on the site yet."));
  }
  console.log("");
  return 0;
}

process.exit(main());

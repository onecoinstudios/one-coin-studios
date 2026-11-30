#!/usr/bin/env bun
/**
 * check:size — keep the published artifact small enough to be worth loading.
 *
 *   bun run check:size                 # dist/
 *   bun run check:size some-folder     # measure another artifact
 *
 * The budget is on dist/ because that is what a player actually downloads: it
 * contains public/ (game builds, brand images) plus the pages themselves, so a
 * careless commit to public/ shows up here. The cap is fixed at 25 MB and cannot
 * be raised from the command line or the environment — a heavier site is a
 * commit that changes the constant, not a flag on a run. `package:game --release`
 * enforces the same number before it writes an archive, so a game that would
 * break this is refused at staging time rather than after a push.
 *
 * Exits 0 when the artifact fits the budget, 1 when it is over, 2 on bad usage.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

import { SIZE_BUDGET_BYTES, SIZE_BUDGET_MB, humanBytes } from "./lib/size-budget.ts";

const DEFAULT_DIR = "dist";

const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const paint = (code: string) => (text: string) => (useColor ? `\u001b[${code}m${text}\u001b[0m` : text);
const red = paint("31");
const green = paint("32");
const yellow = paint("33");
const dim = paint("2");
const bold = paint("1");

type Entry = { rel: string; size: number };

function walk(root: string, dir = root, out: Entry[] = []): Entry[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    const rel = abs.slice(root.length + 1).split("\\").join("/");
    if (entry.isDirectory()) walk(root, abs, out);
    else if (entry.isFile()) out.push({ rel, size: statSync(abs).size });
  }
  return out;
}

/** Group by first path segment, so "where did the weight come from" is obvious. */
function groupTotals(entries: Entry[]): Array<{ name: string; size: number }> {
  const totals = new Map<string, number>();
  for (const entry of entries) {
    const name = entry.rel.includes("/") ? `${entry.rel.split("/")[0]}/` : entry.rel;
    totals.set(name, (totals.get(name) ?? 0) + entry.size);
  }
  return [...totals.entries()]
    .map(([name, size]) => ({ name, size }))
    .sort((a, b) => b.size - a.size);
}

function usage(): void {
  console.log(
    [
      bold("Usage"),
      "  bun run check:size",
      "  bun scripts/check-size.ts <dir>",
      "",
      "  Measures the artifact players download — public/ plus the pages — against",
      "  the deploy budget, and shows where the weight came from so the cutoff is",
      "  not a surprise. The budget is fixed at 25 MB: it is a property of the",
      "  site, not of a run, so there is no flag or variable to raise it.",
      "",
      "  package:game --release enforces the same number before it writes an",
      "  archive, so an over-budget game is refused at staging time.",
      "",
      "Exits 0 when the artifact fits, 1 when it is over budget, 2 on bad usage.",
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

  const dir = resolve(positional[0] ?? DEFAULT_DIR);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    console.error(red(`\nNo ${positional[0] ?? DEFAULT_DIR}/ to measure. Run the build first.\n`));
    return 2;
  }

  const entries = walk(dir);
  const total = entries.reduce((sum, entry) => sum + entry.size, 0);
  const budget = SIZE_BUDGET_BYTES;

  console.log(bold(`\nDeploy size`) + dim(`  ${dir}`));
  console.log(`${humanBytes(total)} across ${entries.length} files, budget ${SIZE_BUDGET_MB} MB`);

  const groups = groupTotals(entries).slice(0, 5);
  const largest = [...entries].sort((a, b) => b.size - a.size).slice(0, 5);

  console.log(dim("\nby entry"));
  for (const group of groups) {
    const share = total > 0 ? Math.round((group.size / total) * 100) : 0;
    console.log(`  ${group.name.padEnd(28)} ${humanBytes(group.size).padStart(9)}  ${dim(`${share}%`)}`);
  }

  console.log(dim("\nlargest files"));
  for (const file of largest) {
    console.log(`  ${file.rel.padEnd(40)} ${humanBytes(file.size).padStart(9)}`);
  }

  if (total > budget) {
    console.log(
      `\n${red(bold("Over budget"))} — ${humanBytes(total - budget)} too large (${humanBytes(total)} of ${humanBytes(
        budget,
      )}).`,
    );
    console.log(dim("Shrink the build. The budget is fixed; there is no flag to raise it.\n"));
    return 1;
  }

  const headroom = budget - total;
  const warning = total > budget * 0.8 ? ` ${yellow("(over 80% used)")}` : "";
  console.log(`\n${green(bold("Within budget"))} ${dim(`— ${humanBytes(headroom)} of headroom`)}${warning}\n`);
  return 0;
}

process.exit(main());

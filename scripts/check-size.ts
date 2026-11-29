#!/usr/bin/env bun
/**
 * check-size — keep the published artifact small enough to be worth loading.
 *
 *   bun run check:size                       # dist/, 25 MB
 *   bun run check:size dist --budget 40
 *   SIZE_BUDGET_MB=10 bun run check:size
 *
 * The budget is on dist/ because that is what a player actually downloads: it
 * contains public/ (game builds, brand images) plus the pages themselves, so a
 * careless commit to public/ shows up here. Game builds are the intended bulk;
 * raise the budget deliberately when a real title needs it, not to silence this.
 *
 * Exits 0 when the artifact fits the budget, 1 when it is over, 2 on bad usage.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const DEFAULT_DIR = "dist";
const DEFAULT_BUDGET_MB = 25;

const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const paint = (code: string) => (text: string) => (useColor ? `\u001b[${code}m${text}\u001b[0m` : text);
const red = paint("31");
const green = paint("32");
const yellow = paint("33");
const dim = paint("2");
const bold = paint("1");

type Entry = { rel: string; size: number };

function humanBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} kB`;
  return `${bytes} B`;
}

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
      "  bun scripts/check-size.ts <dir> --budget <mb>",
      "",
      "  Measures the artifact players download — public/ plus the pages — against",
      "  a size budget, and shows where the weight came from so the cutoff is not",
      "  a surprise.",
      "",
      "  --budget   budget in MB (default 25, or SIZE_BUDGET_MB)",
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
  let budgetMb = Number(process.env.SIZE_BUDGET_MB ?? DEFAULT_BUDGET_MB);

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--budget") {
      const value = Number(argv[i + 1]);
      i += 1;
      if (!Number.isFinite(value) || value <= 0) {
        console.error(red("--budget needs a positive number of MB"));
        return 2;
      }
      budgetMb = value;
    } else if (arg.startsWith("--budget=")) {
      const value = Number(arg.slice("--budget=".length));
      if (!Number.isFinite(value) || value <= 0) {
        console.error(red("--budget needs a positive number of MB"));
        return 2;
      }
      budgetMb = value;
    } else if (arg.startsWith("-")) {
      console.error(red(`Unknown option ${arg}`));
      return 2;
    } else {
      positional.push(arg);
    }
  }

  if (!Number.isFinite(budgetMb) || budgetMb <= 0) {
    console.error(red(`Bad SIZE_BUDGET_MB: ${process.env.SIZE_BUDGET_MB}`));
    return 2;
  }

  const dir = resolve(positional[0] ?? DEFAULT_DIR);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    console.error(red(`\nNo ${positional[0] ?? DEFAULT_DIR}/ to measure. Run the build first.\n`));
    return 2;
  }

  const entries = walk(dir);
  const total = entries.reduce((sum, entry) => sum + entry.size, 0);
  const budget = budgetMb * 1024 * 1024;

  console.log(bold(`\nDeploy size`) + dim(`  ${dir}`));
  console.log(`${humanBytes(total)} across ${entries.length} files, budget ${budgetMb} MB`);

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
    console.log(dim("Shrink the build, or raise --budget deliberately if the weight is intended.\n"));
    return 1;
  }

  const headroom = budget - total;
  const warning = total > budget * 0.8 ? ` ${yellow("(over 80% used)")}` : "";
  console.log(`\n${green(bold("Within budget"))} ${dim(`— ${humanBytes(headroom)} of headroom`)}${warning}\n`);
  return 0;
}

process.exit(main());

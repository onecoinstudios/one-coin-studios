#!/usr/bin/env bun
/**
 * test:help — every command in the chain still has to explain itself.
 *
 * A red step is only useful if its way out is one flag away, and that contract
 * has already slipped twice here: one script treated --help as an output folder
 * and pruned a directory by that name, another answered it with "Unknown
 * option" and exit 2. Both were fixed by hand — which is another way of saying
 * nothing stopped the next edit from undoing them.
 *
 * So the contract is a test now. The list of commands is deliberately not
 * copied into this file: it is read out of scripts/check-all.ts (every
 * `script:` in its CHAIN) and resolved to a file through package.json, so a
 * step added to the chain is covered the moment it exists. That includes this
 * fixture, which is why the recursion below is harmless — --help returns before
 * anything is spawned.
 *
 * Each command is run three ways, straight from its .ts file so the flags reach
 * the script instead of bun:
 *
 *   --help   exit 0, and a Usage block that names the exit codes
 *   -h       the same
 *   --nope   exit 2, naming the option, so an argument that is not understood
 *            is never quietly read as work to do
 *
 * Every run exits during argument parsing, before it touches the repo, so this
 * is fast and safe on CI.
 *
 * Exits 0 when every command keeps the contract, 1 when one does not, 2 on bad
 * usage.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "..");

let failures = 0;
let assertions = 0;

function usage(): void {
  console.log(
    [
      "Usage",
      "  bun run test:help",
      "",
      "  Runs every command in check:all's chain with --help, -h and --nope. The",
      "  first two must exit 0 with a Usage block that names the exit codes; the",
      "  last must exit 2 naming the option. The list comes from check-all.ts and",
      "  package.json, so a new step is covered without editing this fixture.",
      "",
      "Exits 0 when every command keeps the contract, 1 when one does not,",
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
type Command = { name: string; file: string };

function run(file: string, args: string[]): Run {
  const result = Bun.spawnSync([process.execPath, file, ...args], {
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

/** The commands check:all runs, read from its own CHAIN. */
function chainNames(): string[] {
  const source = readFileSync(join(repoRoot, "scripts", "check-all.ts"), "utf8");
  return [...source.matchAll(/script: "([^"]+)"/g)].map((match) => match[1]);
}

/**
 * The .ts file a package.json script runs. A step that stops being a direct
 * `bun <file>` call returns null, which fails the fixture rather than skipping
 * it — silently dropping a command from this gate is the regression it exists
 * to catch.
 */
function commandFile(name: string): string | null {
  const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
    scripts?: Record<string, string>;
  };
  const command = pkg.scripts?.[name];
  if (typeof command !== "string") return null;
  const match = command.match(/^bun (?:run )?(\S+\.ts)\b/);
  return match ? match[1] : null;
}

/** A Usage block, and the contract line the block is supposed to carry. */
function hasUsage(text: string): boolean {
  return /^Usage$/m.test(text) && /Exits 0\b/.test(text);
}

// The chain, plus the runner itself and the build's pruning step: both are
// commands a person types by hand, so both owe the same answer.
const names = [...new Set([...chainNames(), "check:all", "stage:builds"])];
const commands: Command[] = [];
const unresolved: string[] = [];
const missing: string[] = [];

for (const name of names) {
  const file = commandFile(name);
  if (!file) {
    unresolved.push(name);
    continue;
  }
  commands.push({ name, file });
  if (!existsSync(join(repoRoot, file))) missing.push(file);
}

console.log(`\nThe --help contract  ${commands.length} commands from check:all\n`);

report(
  "every chained command resolves to a script file that exists",
  unresolved.length === 0 && missing.length === 0,
  `no bun <file> command: ${unresolved.join(", ") || "none"}\nnot on disk: ${missing.join(", ") || "none"}`,
);

for (const command of commands) {
  const help = run(command.file, ["--help"]);
  report(
    `${command.name} --help exits 0 with a Usage block`,
    help.code === 0 && hasUsage(help.out),
    `exit ${help.code}\n${help.out || "(no output)"}`,
  );

  const short = run(command.file, ["-h"]);
  report(
    `${command.name} -h exits 0 with a Usage block`,
    short.code === 0 && hasUsage(short.out),
    `exit ${short.code}\n${short.out || "(no output)"}`,
  );

  const unknown = run(command.file, ["--nope"]);
  report(
    `${command.name} --nope exits 2 and names the option`,
    unknown.code === 2 && /Unknown option --nope/.test(unknown.out),
    `exit ${unknown.code}\n${unknown.out || "(no output)"}`,
  );
}

if (failures === 0) {
  console.log(`\nEvery command explains itself — ${assertions} assertions\n`);
  process.exit(0);
}

console.log(`\nThe --help contract broke — ${failures} of ${assertions} assertions\n`);
process.exit(1);

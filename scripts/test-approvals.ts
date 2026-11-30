#!/usr/bin/env bun
/**
 * test:approvals — the approval record is evidence, not a boolean.
 *
 * check:builds treats `approval` as the thing that lets bytes deploy, but the
 * record is a date and a reference string typed by a person. Three mistakes
 * look fine on a passing line and are invisible in a growing ledger:
 *
 *   the same reference on two releases   -> one review appears to approve two builds
 *   an approval dated before the release -> it approves a build Playgama never saw
 *   a fixture or placeholder reference   -> a test or a TODO becomes "approval"
 *
 * This fixture builds a throwaway repo (its own scripts, slate and build folder)
 * and hands check:builds one synthetic ledger per mistake, so no real record is
 * edited to prove a refusal. It also runs the checked-in ledger, which must pass,
 * and a fully valid synthetic record, which must pass — otherwise a refusal below
 * would prove nothing about the rule.
 *
 * Exits 0 when every refusal and both passes hold, 1 otherwise, 2 on bad usage.
 */
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { folderDigest } from "./lib/build-ledger.ts";

const repoRoot = resolve(import.meta.dir, "..");
const buildCheck = join(repoRoot, "scripts", "check-builds.ts");
const builtFolder = join(repoRoot, "public", "builds", "lucky-nines", "1.0.0");

let failures = 0;
let assertions = 0;

function usage(): void {
  console.log(
    [
      "Usage",
      "  bun run test:approvals",
      "",
      "  Proves check:builds refuses a shared approval reference, an approval",
      "  dated before its release, and a fixture or placeholder reference — and",
      "  still passes a valid record and the repo's own ledger.",
      "",
      "Exits 0 when every refusal holds, 1 when one does not, 2 on bad usage.",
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
  for (const line of detail.trim().split("\n").slice(-10)) {
    if (line.trim()) console.log(`      ${line}`);
  }
}

type Run = { code: number; out: string };

function run(cwd: string): Run {
  const result = Bun.spawnSync([process.execPath, join(cwd, "scripts", "check-builds.ts")], {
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

const dir = mkdtempSync(join(tmpdir(), "approval-record-"));

// A throwaway repo shaped like this one: the real checker, the real slate and a
// real immutable build folder, so digests and page pinning behave as in CI.
cpSync(join(repoRoot, "scripts"), join(dir, "scripts"), { recursive: true });
cpSync(join(repoRoot, "src"), join(dir, "src"), { recursive: true });
mkdirSync(join(dir, "public", "builds", "lucky-nines"), { recursive: true });
cpSync(builtFolder, join(dir, "public", "builds", "lucky-nines", "1.0.0"), { recursive: true });
cpSync(builtFolder, join(dir, "public", "builds", "lucky-nines", "1.0.1"), { recursive: true });

const served = folderDigest(join(dir, "public", "builds", "lucky-nines", "1.0.0"));

type Approval = { date: string; reference: string } | null;

function release(version: string, approval: Approval): Record<string, unknown> {
  return {
    version,
    releasedAt: "2026-11-30",
    digest: served.digest,
    archive: `builds/lucky-nines-${version}.zip`,
    archiveSha256: `sha256:${"0".repeat(64)}`,
    files: served.files,
    bytes: served.bytes,
    approval,
  };
}

function ledger(name: string, releases: Array<Record<string, unknown>>, active: string): string {
  writeFileSync(
    join(dir, "releases.json"),
    `${JSON.stringify({ games: [{ slug: "lucky-nines", active, releases }] }, null, 2)}\n`,
  );
  return name;
}

try {
  // A complete, honest record: this is what approval looks like once a real
  // console id is pasted in, and it must pass or the rules below are meaningless.
  ledger("valid", [release("1.0.0", { date: "2026-11-30", reference: "console: p_review-1a2b3c" })], "1.0.0");
  const valid = run(dir);
  report(
    "a unique, correctly dated, non-placeholder approval passes",
    valid.code === 0 && /Every pinned build matches the record/.test(valid.out),
    `exit ${valid.code}\n${valid.out}`,
  );
  report(
    "the pass names the approval records it checked",
    /1 approval record, each unique, dated on or after its release, and not a placeholder/.test(valid.out),
    valid.out,
  );

  // One review approves one build. Copying a reference onto the next version is
  // how an unreviewed build silently inherits an approval.
  ledger(
    "duplicate",
    [
      release("1.0.0", { date: "2026-11-30", reference: "console: p_review-1a2b3c" }),
      release("1.0.1", { date: "2026-11-30", reference: "Console:  P_REVIEW-1A2B3C" }),
    ],
    "1.0.1",
  );
  const duplicate = run(dir);
  report(
    "two releases sharing an approval reference fail the check",
    duplicate.code === 1,
    `exit ${duplicate.code}\n${duplicate.out}`,
  );
  report(
    "the duplicate failure names the earlier release",
    /already used by lucky-nines 1\.0\.0 — one review approves one build/.test(duplicate.out),
    duplicate.out,
  );

  // An approval cannot predate the build it approves; that date is evidence.
  ledger("early", [release("1.0.0", { date: "2026-11-01", reference: "console: p_review-1a2b3c" })], "1.0.0");
  const early = run(dir);
  report(
    "an approval dated before its release fails the check",
    early.code === 1,
    `exit ${early.code}\n${early.out}`,
  );
  report(
    "the early-date failure says why",
    /approved 2026-11-01, before the release date 2026-11-30/.test(early.out),
    early.out,
  );

  // Fixtures and placeholders are the most likely accidental "approval".
  ledger(
    "fixture",
    [release("1.0.0", { date: "2026-11-30", reference: "fixture-approval-not-a-playgama-record" })],
    "1.0.0",
  );
  const fixture = run(dir);
  report(
    "a fixture reference fails the check",
    fixture.code === 1 && /fixture or placeholder, not a console record/.test(fixture.out),
    `exit ${fixture.code}\n${fixture.out}`,
  );

  ledger("placeholder", [release("1.0.0", { date: "2026-11-30", reference: "placeholder-1234" })], "1.0.0");
  const placeholder = run(dir);
  report(
    "a placeholder reference fails the check",
    placeholder.code === 1 && /fixture or placeholder/.test(placeholder.out),
    `exit ${placeholder.code}\n${placeholder.out}`,
  );

  ledger("empty", [release("1.0.0", { date: "2026-11-30", reference: "   " })], "1.0.0");
  const empty = run(dir);
  report(
    "an approval with no reference fails the check",
    empty.code === 1 && /approval has no reference/.test(empty.out),
    `exit ${empty.code}\n${empty.out}`,
  );

  // A date that only looks like a date is not evidence either.
  ledger("bad-date", [release("1.0.0", { date: "30/11/2026", reference: "console: p_review-1a2b3c" })], "1.0.0");
  const badDate = run(dir);
  report(
    "an approval date that is not YYYY-MM-DD fails the check",
    badDate.code === 1 && /is not a date — write YYYY-MM-DD/.test(badDate.out),
    `exit ${badDate.code}\n${badDate.out}`,
  );

  // And the rule must not fire on what is actually checked in.
  const real = Bun.spawnSync([process.execPath, buildCheck], {
    cwd: repoRoot,
    env: { ...process.env, NO_COLOR: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const realOut = `${real.stdout.toString()}${real.stderr.toString()}`.trim();
  report(
    "the repo's own ledger still passes",
    (real.exitCode ?? 1) === 0 && /Every pinned build matches the record/.test(realOut),
    `exit ${real.exitCode}\n${realOut}`,
  );

  if (failures === 0) {
    console.log(`\nThe approval record is checked as evidence — ${assertions} assertions\n`);
    process.exit(0);
  }

  console.log(`\nThe approval record rules broke — ${failures} of ${assertions} assertions\n`);
  process.exit(1);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

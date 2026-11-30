#!/usr/bin/env bun
/**
 * test:showcase — the showcase data check catches an entry that cannot earn.
 *
 * check:showcase is the only gate between src/games.json and a card, so its
 * refusals are exercised here against throwaway data: an embed with no clid, an
 * embed pointing at the public playgama.com game page, a missing thumbnail, a
 * duplicate slug, a non-https wrap URL, and the clean entry that must pass. The
 * real file is read too, so a broken entry in the repo fails this fixture.
 *
 * Nothing here writes to the repo: the fixtures live in a temp directory and the
 * check is run with --data, --public and --ledger pointing at them.
 *
 * Exits 0 when every assertion holds, 1 when one does not, 2 on bad usage.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "..");
const check = join(repoRoot, "scripts", "check-showcase.ts");
const tmp = mkdtempSync(join(tmpdir(), "showcase-"));
const publicDir = join(tmp, "public");
mkdirSync(join(publicDir, "games"), { recursive: true });
writeFileSync(join(publicDir, "games", "one.jpg"), "not really a jpeg");
writeFileSync(join(tmp, "releases.json"), `${JSON.stringify({ games: [] })}\n`);

let failures = 0;
let assertions = 0;

function usage(): void {
  console.log(
    [
      "Usage",
      "  bun run test:showcase",
      "",
      "  Runs check:showcase over temp fixtures: a clean entry passes, and a",
      "  missing clid, a public playgama.com page, a missing thumbnail, a",
      "  duplicate slug and an http wrap URL are each refused.",
      "",
      "Exits 0 when every assertion holds, 1 when one does not, 2 on bad usage.",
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

function run(data: unknown): Run {
  const file = join(tmp, "games.json");
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
  const result = Bun.spawnSync(
    [process.execPath, check, "--data", file, "--public", publicDir, "--ledger", join(tmp, "releases.json")],
    { cwd: tmp, env: { ...process.env, NO_COLOR: "1" }, stdout: "pipe", stderr: "pipe" },
  );
  return {
    code: result.exitCode ?? 1,
    out: `${result.stdout.toString()}${result.stderr.toString()}`.trim(),
  };
}

const valid = {
  title: "Test Game",
  slug: "test-game",
  tagline: "A test entry.",
  thumbnail: "games/one.jpg",
  embedUrl: "https://embed.example.test/play/test-game?clid=p_1a2b3c&theme=dark",
  wrapUrl: "https://wrap.example.test/test-game",
};

console.log("\nShowcase data\n");

const ok = run([valid]);
report("a clean entry passes", ok.code === 0, ok.out);
report(
  "the passing report names the Partners embed",
  /Partners embed/.test(ok.out) && /1 with a Partners embed/.test(ok.out),
  ok.out,
);

const noClid = run([{ ...valid, embedUrl: "https://embed.example.test/play/test-game" }]);
report(
  "an embed without clid is refused, naming the rule",
  noClid.code === 1 && /clid/.test(noClid.out),
  noClid.out,
);

const publicPage = run([{ ...valid, embedUrl: "https://playgama.com/game/test-game?clid=p_1" }]);
report(
  "the public playgama.com game page is refused as an embed",
  publicPage.code === 1 && /public playgama\.com game page/.test(publicPage.out),
  publicPage.out,
);

const noThumb = run([{ ...valid, thumbnail: "games/missing.jpg" }]);
report(
  "a thumbnail that is not on disk is refused",
  noThumb.code === 1 && /not on disk/.test(noThumb.out),
  noThumb.out,
);

const duplicate = run([valid, { ...valid, title: "Test Game Again" }]);
report(
  "a duplicate slug is refused",
  duplicate.code === 1 && /duplicate slug/.test(duplicate.out),
  duplicate.out,
);

const httpWrap = run([{ ...valid, wrapUrl: "http://wrap.example.test/test-game" }]);
report(
  "a non-https wrap URL is refused",
  httpWrap.code === 1 && /wrapUrl must be https/.test(httpWrap.out),
  httpWrap.out,
);

const comingSoon = run([{ ...valid, embedUrl: "", wrapUrl: "" }]);
report(
  "a blank embed is allowed and reported as Coming soon",
  comingSoon.code === 0 && /Coming soon/.test(comingSoon.out) && /0 with a Partners embed/.test(comingSoon.out),
  comingSoon.out,
);

const real = Bun.spawnSync([process.execPath, check], {
  cwd: repoRoot,
  env: { ...process.env, NO_COLOR: "1" },
  stdout: "pipe",
  stderr: "pipe",
});
report(
  "the repo's own src/games.json passes",
  (real.exitCode ?? 1) === 0,
  `${real.stdout.toString()}${real.stderr.toString()}`,
);

rmSync(tmp, { recursive: true, force: true });

if (failures === 0) {
  console.log(`\nThe showcase rules hold — ${assertions} assertions\n`);
  process.exit(0);
}

console.log(`\nThe showcase rules broke — ${failures} of ${assertions} assertions\n`);
process.exit(1);

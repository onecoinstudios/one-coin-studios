#!/usr/bin/env bun
/**
 * test:origin — the deploy's origin rewrite still replaces every placeholder.
 *
 * The deploy rewrites https://example.com to the resolved Pages origin inside
 * the Build step, and the source relies on it: the canonical link, the OG tags,
 * the JSON-LD graph, sitemap.xml and robots.txt all carry the placeholder, so a
 * missed file would publish a canonical URL for somebody else's domain.
 *
 * Nothing tested it. The workflow's inline `sed` had no fixture of its own, and
 * a file it skipped was only noticed if the grep after it happened to run. Both
 * halves are now one command (scripts/rewrite-origin.ts) that the workflow and
 * this fixture run, against a temp copy — never the repo.
 *
 * Covered:
 *
 *   - each rewritten file type (.html, .xml, .txt), at the root and nested,
 *     ends up with the real origin and no placeholder
 *   - a placeholder in a file the rewrite does not cover is a failure, named
 *   - the command is idempotent, so a second run does not double the origin
 *   - a missing argument and an unknown option are usage errors
 *   - a copy of this repo's dist/, when there is one, comes out clean
 *
 * Exits 0 when every assertion holds, 1 when one does not, 2 on bad usage.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "..");
const rewrite = join(repoRoot, "scripts", "rewrite-origin.ts");
const origin = "https://onecoinstudios.github.io/one-coin-studios";
const placeholder = "https://example.com";

let failures = 0;
let assertions = 0;

function usage(): void {
  console.log(
    [
      "Usage",
      "  bun run test:origin",
      "",
      "  Runs scripts/rewrite-origin.ts, the command the deploy uses, against a",
      "  temp fixture and a copy of dist/: every .html, .xml and .txt loses the",
      "  https://example.com placeholder and gains the real origin, a missed",
      "  placeholder fails, and a second run changes nothing.",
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

function run(args: string[]): Run {
  const result = Bun.spawnSync([process.execPath, rewrite, ...args], {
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

function occurrences(file: string, needle: string): number {
  return readFileSync(file, "utf8").split(needle).length - 1;
}

const fixture = mkdtempSync(join(tmpdir(), "origin-rewrite-"));
const fixtureFiles = {
  html: join(fixture, "index.html"),
  nested: join(fixture, "play", "index.html"),
  sitemap: join(fixture, "sitemap.xml"),
  robots: join(fixture, "robots.txt"),
};

function writeFixture(): void {
  for (const dir of [join(fixture, "play"), join(fixture, "assets")]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(
    fixtureFiles.html,
    `<link rel="canonical" href="${placeholder}/" />\n<meta property="og:image" content="${placeholder}/brand/banner.webp" />\n`,
  );
  writeFileSync(
    fixtureFiles.nested,
    `<link rel="canonical" href="${placeholder}/play/" />\n`,
  );
  writeFileSync(fixtureFiles.sitemap, `<urlset><url><loc>${placeholder}/</loc></url></urlset>\n`);
  writeFileSync(fixtureFiles.robots, `Sitemap: ${placeholder}/sitemap.xml\n`);
  writeFileSync(join(fixture, "assets", "app.js"), `const origin = window.location.origin;\n`);
}

writeFixture();

console.log(`\nThe deploy's origin rewrite  fixture at ${fixture}\n`);

const first = run([fixture, origin]);
report("the rewrite exits 0 on a fixture whose placeholders it covers", first.code === 0, first.out);

for (const [name, path] of Object.entries(fixtureFiles)) {
  const text = readFileSync(path, "utf8");
  report(
    `${name} carries the real origin and no placeholder`,
    text.includes(origin) && !text.includes(placeholder),
    text,
  );
}

const before = Object.fromEntries(
  Object.entries(fixtureFiles).map(([name, path]) => [name, occurrences(path, origin)]),
);

const second = run([fixture, origin]);
report("a second run still exits 0", second.code === 0, second.out);
report(
  "a second run does not duplicate the origin",
  Object.entries(fixtureFiles).every(([name, path]) => occurrences(path, origin) === before[name]),
  Object.entries(fixtureFiles)
    .map(([name, path]) => `${name}: ${before[name]} -> ${occurrences(path, origin)}`)
    .join("\n"),
);

const missed = join(fixture, "assets", "theme.css");
writeFileSync(missed, `/* ${placeholder}/brand/ */\n`);
const leftOver = run([fixture, origin]);
report(
  "a placeholder in a file the rewrite does not cover fails, and names it",
  leftOver.code === 1 && /Placeholder origin left in assets[\\/]theme\.css/.test(leftOver.out),
  `exit ${leftOver.code}\n${leftOver.out}`,
);
rmSync(missed);

const noOrigin = run([fixture]);
report("a missing origin is exit 2, not a silent rewrite", noOrigin.code === 2, noOrigin.out);

const badOption = run([fixture, origin, "--nope"]);
report("an unknown option is exit 2", badOption.code === 2 && /Unknown option/.test(badOption.out), badOption.out);

const dist = join(repoRoot, "dist");
if (existsSync(dist)) {
  const copyRoot = mkdtempSync(join(tmpdir(), "origin-dist-"));
  try {
    const copy = join(copyRoot, "dist");
    cpSync(dist, copy, { recursive: true });
    const real = run([copy, origin]);
    report("a copy of this repo's dist/ rewrites cleanly", real.code === 0, real.out);
    report(
      "the copied dist/ has no placeholder anywhere",
      !readFileSync(join(copy, "index.html"), "utf8").includes(placeholder) &&
        !readFileSync(join(copy, "sitemap.xml"), "utf8").includes(placeholder),
      `index.html or sitemap.xml still names ${placeholder}`,
    );
  } finally {
    rmSync(copyRoot, { recursive: true, force: true });
  }
} else {
  console.log("SKIP  no dist/ to copy — run `bun run build` to cover the real files");
}

rmSync(fixture, { recursive: true, force: true });

if (failures === 0) {
  console.log(`\nThe origin rewrite holds — ${assertions} assertions\n`);
  process.exit(0);
}

console.log(`\nThe origin rewrite broke — ${failures} of ${assertions} assertions\n`);
process.exit(1);

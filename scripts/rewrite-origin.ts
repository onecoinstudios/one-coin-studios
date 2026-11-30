#!/usr/bin/env bun
/**
 * rewrite-origin — point the build at the address it is actually published from.
 *
 *   bun scripts/rewrite-origin.ts <dir> <origin>
 *
 * The source carries a placeholder origin (https://example.com) in the canonical
 * link, the OG tags, the JSON-LD graph, sitemap.xml and robots.txt, so the repo
 * does not have to know where it will be served. The deploy rewrites it to the
 * resolved Pages origin just before upload. That rewrite used to live only as a
 * `sed` inside the workflow, where nothing exercised it: a file that the loop
 * missed (a new extension, a deeper folder) would still be caught by the grep
 * that follows, but no test ever ran either half.
 *
 * This is that rewrite, in one place the workflow and a fixture can both run.
 * HTML, XML and TXT are rewritten; every file left under <dir>, whatever its
 * extension, is then scanned for the placeholder, because a leftover one ships
 * a canonical URL pointing at example.com.
 *
 * Exits 0 when the placeholder is gone, 1 when it survives anywhere, 2 on bad
 * usage.
 */
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const PLACEHOLDER = "https://example.com";
const REWRITTEN_SUFFIXES = [".html", ".xml", ".txt"];

function usage(): void {
  console.log(
    [
      "Usage",
      "  bun scripts/rewrite-origin.ts <dir> <origin>",
      "",
      "  Replaces https://example.com with <origin> in every .html, .xml and .txt",
      "  under <dir>, then fails if the placeholder survives in any file.",
      "  <origin> is what the site is served from, e.g.",
      "  https://onecoinstudios.github.io/one-coin-studios (no trailing slash).",
      "",
      "Exits 0 when the placeholder is gone, 1 when it survives, 2 on bad usage.",
    ].join("\n"),
  );
}

function unknownOption(argv: string[]): string | undefined {
  return argv.find((arg) => arg.startsWith("-"));
}

function collect(dir: string, files: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) collect(path, files);
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

function main(argv: string[]): number {
  if (argv.includes("--help") || argv.includes("-h")) {
    usage();
    return 0;
  }

  const option = unknownOption(argv);
  if (option) {
    console.error(`Unknown option ${option}`);
    return 2;
  }

  const [directory, origin] = argv;
  if (!directory || !origin) {
    console.error("Expected a directory and an origin");
    usage();
    return 2;
  }

  if (!/^https?:\/\/[^\s/]+(\/[^\s/]+)*$/.test(origin) || origin.includes(PLACEHOLDER)) {
    console.error(`Not a usable origin: ${origin}`);
    return 2;
  }

  const root = resolve(directory);
  if (!statSync(root).isDirectory()) {
    console.error(`Not a directory: ${directory}`);
    return 2;
  }

  const files = collect(root);
  let rewritten = 0;

  for (const file of files) {
    if (!REWRITTEN_SUFFIXES.some((suffix) => file.endsWith(suffix))) continue;
    const before = readFileSync(file, "utf8");
    if (!before.includes(PLACEHOLDER)) continue;
    writeFileSync(file, before.split(PLACEHOLDER).join(origin));
    rewritten += 1;
  }

  const survivors = files.filter((file) => readFileSync(file, "utf8").includes(PLACEHOLDER));

  if (survivors.length > 0) {
    for (const file of survivors) {
      console.error(`Placeholder origin left in ${file.slice(root.length + 1)}`);
    }
    return 1;
  }

  console.log(`Rewrote ${rewritten} file${rewritten === 1 ? "" : "s"} to ${origin}`);
  return 0;
}

process.exit(main(process.argv.slice(2)));

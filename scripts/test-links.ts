#!/usr/bin/env bun
/**
 * test:links — every internal link on every built page has to land.
 *
 *   bun run test:links
 *
 * The site is a set of real files at real URLs, and the chrome is copied into
 * each one: the nav is written four times, the footer three, and every card
 * links to a route by name ("/games/", "/studio/"). Nothing joins those
 * strings to the files on disk until a visitor clicks, so a renamed folder, a
 * page that stops being emitted, a thumbnail that moves, or an anchor that
 * loses its id ships green and dead.
 *
 * This crawls dist/ — not the source — because the base path and the hashed
 * asset names only exist after a build, and it is the built href that a
 * browser follows. For each page:
 *
 *   - every internal href/src is resolved against the base the page's own
 *     asset URLs carry: page URLs to their index.html, assets to the emitted
 *     file, so a link to a route that no longer exists fails here
 *   - every anchor (#main) has an element with that id, and a fragment on a link
 *     to another page (/games/#lucky-nines) is checked against the target page,
 *     because that is the id a browser would scroll to
 *   - external, protocol-relative, mailto: and data: URLs are left alone: this
 *     is a check of what the build owns, and it never touches the network
 *
 * One limit worth knowing: this reads built markup, so an href a page script
 * writes at runtime — the home lineup builds /games/#<slug> in src/home.ts — is
 * not here to check. Those are covered by test:showcase and test:published; a
 * fragment that names no element is invisible to a static crawl.
 *
 * Game builds under dist/builds/ are skipped. Those are Playgama exports with
 * their own links, verified by check:games and test:runtime, and not ours to
 * rewrite.
 *
 * Exits 0 when every link resolves, 1 when one does not, 2 on bad usage.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "..");
const distDir = join(repoRoot, "dist");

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
      "  bun run test:links",
      "",
      "  Crawls the built pages and fails when an internal link, asset URL or",
      "  in-page anchor does not resolve — a renamed route breaks the chain here",
      "  from every page's nav, not only from the page that changed.",
      "",
      "  Needs a build: run `bun run build` first.",
      "",
      "Exits 0 when every link resolves, 1 when one does not, 2 on bad usage.",
    ].join("\n"),
  );
}

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  usage();
  process.exit(0);
}

const unknown = process.argv.slice(2).find((arg) => arg.startsWith("-"));
if (unknown) {
  console.error(red(`Unknown option ${unknown}`));
  process.exit(2);
}

if (!existsSync(distDir) || !statSync(distDir).isDirectory()) {
  console.error(red("\nNo dist/ to crawl. Run `bun run build` first.\n"));
  process.exit(2);
}

let failures = 0;
let assertions = 0;

function report(name: string, ok: boolean, detail = ""): void {
  assertions += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
  if (ok) return;
  failures += 1;
  for (const line of detail.trim().split("\n").slice(-12)) {
    if (line.trim()) console.log(`      ${yellow(line)}`);
  }
}

/** Every .html under dist/, minus the game builds that are not ours. */
function pages(root: string, dir = root, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    const rel = relative(root, abs).split("\\").join("/");
    if (entry.isDirectory()) {
      if (rel === "builds") continue;
      pages(root, abs, out);
    } else if (entry.isFile() && entry.name.endsWith(".html")) {
      out.push(rel);
    }
  }
  return out.sort();
}

/**
 * The base the build was made for, read from one page's hashed asset URL:
 * Vite writes /<base>/assets/<name>-<hash>.js, so everything before /assets/ is
 * the base — "/" at a domain root, "/one-coin-studios/" on a project site.
 */
function baseOf(root: string): string {
  const index = join(root, "index.html");
  if (!existsSync(index)) return "/";
  const html = readFileSync(index, "utf8");
  const asset = [...html.matchAll(/(?:src|href)="(\/[^"]*\/assets\/[^"]+)"/g)].map((match) => match[1]).find(Boolean);
  if (!asset) return "/";
  return asset.slice(0, asset.indexOf("/assets/") + 1);
}

const base = baseOf(distDir);
const found = pages(distDir);
const pagesByPath = new Map(found.map((page) => [page, readFileSync(join(distDir, page), "utf8")]));

/** Where an internal URL lands inside dist/, or null if it escapes the build. */
function targetOf(url: string): string | null {
  const withoutBase = base === "/" ? url.slice(1) : url.startsWith(base) ? url.slice(base.length) : null;
  if (withoutBase === null) return null;
  const path = withoutBase.split("?")[0].split("#")[0];
  const rel = path === "" || path.endsWith("/") ? `${path}index.html` : path;
  const file = resolve(distDir, rel);
  if (!file.startsWith(distDir)) return null;
  return file;
}

/** Whether a fragment names an element (or an <a name>) on the page at `file`. */
function hasAnchor(file: string, fragment: string): boolean {
  if (!file.endsWith(".html") || !existsSync(file)) return false;
  const html = readFileSync(file, "utf8");
  const escaped = fragment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:id|name)="${escaped}"`).test(html);
}

console.log(bold("\nLinks") + dim(`  dist/ — ${found.length} pages, base ${base}`));

report(
  "the crawl finds the site's pages",
  found.length >= 5 && pagesByPath.has("404.html"),
  `found ${found.length}: ${found.join(", ") || "(none)"} — run \`bun run build\` first`,
);

for (const page of found) {
  const html = pagesByPath.get(page) ?? "";
  const file = join(distDir, page);
  const problems: string[] = [];

  for (const [, url] of html.matchAll(/(?:href|src)="([^"]*)"/g)) {
    if (!url || url.startsWith("#") || url.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(url)) {
      // In-page anchors are checked below; external, mailto:, data: and
      // protocol-relative URLs are not the build's to resolve.
      if (url.startsWith("#") && url.length > 1 && !hasAnchor(file, url.slice(1))) {
        problems.push(`${url} — no element with that id on this page`);
      }
      continue;
    }

    // Relative URLs resolve against the folder of the page they sit on, so they
    // point somewhere else on every page that shares the chrome.
    if (!url.startsWith("/")) {
      problems.push(`${url} — relative, so it resolves against this page's folder`);
      continue;
    }

    const target = targetOf(url);
    if (!target || !existsSync(target) || !statSync(target).isFile()) {
      problems.push(`${url} — ${target ? relative(distDir, target) : "outside dist/"} does not exist`);
      continue;
    }

    const fragment = url.split("#")[1] ?? "";
    if (fragment && !hasAnchor(target, fragment)) {
      problems.push(`${url} — ${relative(distDir, target)} has no element with id "${fragment}"`);
    }
  }

  report(`${page}: every internal link and anchor resolves`, problems.length === 0, problems.join("\n"));
}

if (failures === 0) {
  console.log(`\n${green(bold("Every link lands"))} ${dim(`— ${assertions} assertions, base ${base}`)}\n`);
  process.exit(0);
}

console.log(`\n${red(bold("A link does not land"))} — ${failures} of ${assertions} assertions\n`);
process.exit(1);

#!/usr/bin/env bun
/**
 * check:404 — the not-found page has to work where Pages serves it.
 *
 *   bun run check:404
 *
 * GitHub Pages answers a missing path with dist/404.html, and it does that at
 * any depth: /games/nope/ and /studio/old/2024/report/ both get the same file,
 * whose own URL is neither of them. That is what makes this page different from
 * every other one — a relative link would resolve against the missing path and
 * 404 again, so every URL on it must be absolute and carry the deploy's base.
 *
 * It is also the page nobody loads on purpose, so nothing else on the site
 * would notice it going stale: a renamed route, a dropped asset, a placeholder
 * origin pasted back in, or the page vanishing from dist/ would all look fine
 * until a visitor mistyped an address. This checks the built file, not the
 * source, because the base path and the hashed asset names only exist after the
 * build:
 *
 *   - dist/404.html is there, at the publish root, as a file
 *   - it carries the site chrome — header, brand mark, the nav, a stylesheet
 *   - every internal URL is absolute and starts with the base the page's own
 *     asset URLs use, so it resolves identically at any depth
 *   - every one of those URLs resolves inside dist/: pages to their index.html,
 *     assets to the emitted file
 *   - the pages it links to are pages the build actually emits (page-routes.ts),
 *     so a link to a route that was renamed fails here
 *   - its in-page anchors exist, and it still asks not to be indexed
 *   - no https://example.com survived, and the sitemap leaves it out
 *
 * Exits 0 when the page is servable, 1 when it is not, 2 on bad usage.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

import { pageRoutes } from "./lib/page-routes.ts";

const repoRoot = resolve(import.meta.dir, "..");
const distDir = join(repoRoot, "dist");
const pagePath = join(distDir, "404.html");
const sitemapPath = join(distDir, "sitemap.xml");

const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const paint = (code: string) => (text: string) => (useColor ? `\u001b[${code}m${text}\u001b[0m` : text);
const red = paint("31");
const green = paint("32");
const dim = paint("2");
const bold = paint("1");

function usage(): void {
  console.log(
    [
      bold("Usage"),
      "  bun run check:404",
      "",
      "  Checks the built not-found page: it exists at the publish root, carries",
      "  the site chrome, every URL on it is absolute and base-prefixed so it works",
      "  at any depth, and every link and asset it names resolves inside dist/ —",
      "  including that the pages it points at are pages the build emits.",
      "",
      "  Needs a build: run `bun run build` first.",
      "",
      "Exits 0 when the page is servable, 1 when it is not, 2 on bad usage.",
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

if (!existsSync(pagePath)) {
  console.error(red(`\nNo dist/404.html to check. Run \`bun run build\` first.\n`));
  process.exit(2);
}

let failures = 0;
let assertions = 0;

function report(name: string, ok: boolean, detail = ""): void {
  assertions += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
  if (ok) return;
  failures += 1;
  for (const line of detail.trim().split("\n").slice(-8)) {
    if (line.trim()) console.log(`      ${line}`);
  }
}

const html = readFileSync(pagePath, "utf8");

/** The URLs a page declares, in source order, deduplicated. */
function urlsOf(source: string): string[] {
  const found = [...source.matchAll(/(?:src|href)="([^"]*)"/g)].map((match) => match[1]);
  return [...new Set(found)].filter(Boolean);
}

const urls = urlsOf(html);
const internal = urls.filter((url) => url.startsWith("/") && !url.startsWith("//"));
const inPage = urls.filter((url) => url.startsWith("#"));
const relative = urls.filter(
  (url) => !url.startsWith("/") && !url.startsWith("#") && !url.startsWith("mailto:") && !url.startsWith("data:") && !/^https?:\/\//.test(url),
);

/**
 * The base path, read from the page's own hashed asset URL: Vite writes
 * /<base>/assets/<name>-<hash>.js, so everything before /assets/ is the base
 * the deploy was built for — "/" for a domain root, "/one-coin-studios/" for a
 * project Pages site.
 */
const assetUrl = internal.find((url) => url.includes("/assets/")) ?? "";
const base = assetUrl.includes("/assets/") ? assetUrl.slice(0, assetUrl.indexOf("/assets/") + 1) : "/";

/** Where an internal URL lands inside dist/, or null if it escapes the build. */
function targetOf(url: string): string | null {
  const withoutBase = base === "/" ? url.slice(1) : url.startsWith(base) ? url.slice(base.length) : null;
  if (withoutBase === null) return null;
  const path = withoutBase.split("?")[0].split("#")[0];
  const rel = path === "" || path.endsWith("/") ? `${path}index.html` : path;
  const file = join(distDir, rel);
  if (!file.startsWith(distDir)) return null;
  return file;
}

const routes = new Set(pageRoutes(repoRoot));

console.log(bold("\nNot-found page") + dim(`  dist/404.html (base ${base})`));

report(
  "dist/404.html sits at the publish root, where Pages serves it for any missing path",
  existsSync(pagePath) && statSync(pagePath).isFile(),
  `${pagePath} is not a file`,
);

report(
  "the page carries the site chrome, not a bare error line",
  /<header class="site-header"/.test(html) &&
    /<img[^>]+src="[^"]*\/brand\/one-coin-mark-64\.png"[^>]*width="32"/.test(html) &&
    /<nav class="site-nav"[^>]*>[\s\S]*?<\/nav>/.test(html) &&
    /<link[^>]+rel="stylesheet"/.test(html),
  "expected a header, the 64px brand mark at width 32, the main nav and a stylesheet",
);

report(
  "the page offers a way back to the home page and the slate",
  urls.includes(base) && urls.includes(`${base}games/`),
  `home link ${urls.includes(base) ? "present" : "missing"}, games link ${urls.includes(`${base}games/`) ? "present" : "missing"}`,
);

report(
  "every internal URL is absolute and base-prefixed, so it works at any depth",
  relative.length === 0 && internal.every((url) => base === "/" || url.startsWith(base)),
  [
    relative.length > 0 ? `relative: ${relative.join(", ")}` : "",
    internal.filter((url) => base !== "/" && !url.startsWith(base)).join(", "),
  ]
    .filter(Boolean)
    .join("\n"),
);

report(
  "every internal URL resolves inside dist/",
  internal.every((url) => {
    const target = targetOf(url);
    return target !== null && existsSync(target) && statSync(target).isFile();
  }),
  internal
    .filter((url) => {
      const target = targetOf(url);
      return target === null || !existsSync(target) || !statSync(target).isFile();
    })
    .map((url) => `${url} -> ${targetOf(url) ?? "outside dist/"}`)
    .join("\n"),
);

/** A page link as the route it names: /<base>/games/ -> /games/, /<base>/ -> /. */
function routeFor(url: string): string {
  return url === base ? "/" : `/${url.slice(base.length)}`;
}

const pageLinks = internal.filter((url) => url === base || url.endsWith("/")).map(routeFor);
const unknownPages = pageLinks.filter((url) => !routes.has(url));
report(
  "the pages it links to are pages the build actually emits",
  unknownPages.length === 0,
  `no page for: ${unknownPages.join(", ")}\nknown routes: ${[...routes].join(", ")}`,
);

const anchors = inPage.map((url) => url.slice(1)).filter(Boolean);
report(
  "its in-page anchors exist on the page",
  anchors.every((id) => new RegExp(`id="${id}"`).test(html)),
  `no element for: ${anchors.filter((id) => !new RegExp(`id="${id}"`).test(html)).join(", ")}`,
);

report(
  "it still asks not to be indexed",
  /<meta name="robots" content="noindex"/.test(html),
  "the page has no noindex robots meta",
);

report(
  "no deploy placeholder origin survived into it",
  !urls.some((url) => url.includes("example.com")),
  urls.filter((url) => url.includes("example.com")).join(", "),
);

const sitemap = existsSync(sitemapPath) ? readFileSync(sitemapPath, "utf8") : "";
report(
  "the sitemap leaves the not-found page out",
  sitemap.length > 0 && !sitemap.includes("404"),
  sitemap.length === 0 ? "dist/sitemap.xml is missing" : "sitemap.xml names 404",
);

if (failures === 0) {
  console.log(`\n${green(bold("The not-found page is servable"))} ${dim(`— ${assertions} assertions, base ${base}`)}\n`);
  process.exit(0);
}

console.log(`\n${red(bold("The not-found page cannot ship"))} — ${failures} of ${assertions} assertions\n`);
process.exit(1);

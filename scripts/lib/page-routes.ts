/**
 * The site's pages, discovered once for both the build and check:brand.
 *
 * A page is a real `index.html`: the root one, or a top-level folder holding
 * one. `vite.config.ts` turns these into rollup inputs and `check:brand` walks
 * the same list, so a new folder is a checked page in both with no second list
 * to keep in sync — which is what the README promises.
 *
 * The root `404.html` is the one page without a folder: GitHub Pages serves it
 * for any missing path, at any depth. It is an entry like the rest so it gets
 * the bundled stylesheet and base-prefixed links instead of being copied
 * verbatim out of public/, where it could reference neither.
 */
import { existsSync, readdirSync } from "node:fs";
import { relative, resolve } from "node:path";

// Directories that are never routes: sources, build output, research notes and
// dot-folders. research/ is listed explicitly so a pasted index.html there
// cannot become a public page.
const NOT_ROUTES = new Set(["src", "public", "dist", "node_modules", "research"]);

/** Route name -> absolute path, in the shape rollup's `input` wants. */
export function pageEntries(root: string): Record<string, string> {
  // Named "index" deliberately: it keeps the emitted chunk names identical to
  // what the deploy already publishes (index-<hash>.js).
  const entries: Record<string, string> = { index: resolve(root, "index.html") };

  // Emitted as dist/404.html, which is where Pages looks for the page it serves
  // on a miss. Not a route: it has no URL of its own and never enters the sitemap.
  const notFound = resolve(root, "404.html");
  if (existsSync(notFound)) entries["404"] = notFound;

  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".") || NOT_ROUTES.has(entry.name)) {
      continue;
    }
    const page = resolve(root, entry.name, "index.html");
    if (existsSync(page)) entries[entry.name] = page;
  }

  return entries;
}

/** The same pages as paths relative to the root, for checks and messages. */
export function pageFiles(root: string): string[] {
  return Object.values(pageEntries(root)).map((file) => relative(root, file));
}

/**
 * The same pages as the URLs they are served at: "/" for the root page,
 * "/games/" for games/index.html. A page with no directory of its own — the
 * root 404.html — has no route and is left out, which is what the sitemap and
 * the link checks want.
 */
export function pageRoutes(root: string): string[] {
  return pageFiles(root)
    .map((page) =>
      page === "index.html"
        ? "/"
        : page.endsWith("/index.html")
          ? `/${page.slice(0, -"index.html".length)}`
          : null,
    )
    .filter((route): route is string => route !== null);
}

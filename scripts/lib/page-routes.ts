/**
 * The site's pages, discovered once for both the build and check:brand.
 *
 * A page is a real `index.html`: the root one, or a top-level folder holding
 * one. `vite.config.ts` turns these into rollup inputs and `check:brand` walks
 * the same list, so a new folder is a checked page in both with no second list
 * to keep in sync — which is what the README promises.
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

import { existsSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";

const root = fileURLToPath(new URL(".", import.meta.url));

// Directories that are never routes: sources, build output, research notes and
// dot-folders. research/ is listed explicitly so a pasted index.html there
// cannot become a public page.
const NOT_ROUTES = new Set(["src", "public", "dist", "node_modules", "research"]);

/**
 * Static routes are real directories with a real index.html:
 *
 *   games/index.html    ->  /games/
 *   studio/index.html   ->  /studio/
 *
 * Because every page is a file at its own URL, no host needs rewrite rules and
 * GitHub Pages serves them as-is. To add a page, create the directory with an
 * index.html and rebuild — nothing to register here.
 */
function pageEntries(): Record<string, string> {
  // Named "index" deliberately: it keeps the emitted chunk names identical to
  // what the Freebuff Sites deploy already publishes (index-<hash>.js).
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

/**
 * Vite rebases the `src`/`href` of assets with `base`, but not plain page
 * links: `<a href="/games/">` would keep pointing at the domain root on a
 * project Pages site, where the page is really at /one-coin-studios/games/.
 * Rewriting them here keeps the pages authored in absolute URLs (which work on
 * a custom domain too) without a runtime base calculation in the nav.
 */
function rebasePageLinks(base: string): Plugin {
  return {
    name: "rebase-page-links",
    // Runs after Vite's own asset pass: by then asset hrefs already carry the
    // base, so anything still starting with a single slash is a page link.
    transformIndexHtml: {
      order: "post",
      handler(html) {
        if (base === "/") return html;
        return html.replace(/href="\/([^"]*)"/g, (whole, path: string) =>
          `/${path}`.startsWith(base) ? whole : `href="${base}${path}"`,
        );
      },
    },
  };
}

export default defineConfig(() => ({
  // Multi-page, not a single-page app: every URL is a real file. Without this,
  // the dev server answers unknown paths with index.html, which hides a misnamed
  // route until it 404s in production.
  appType: "mpa",
  // GitHub Pages project sites are served from https://user.github.io/repo/, so
  // asset and page URLs need that prefix (see rebasePageLinks). User sites and
  // custom domains use "/", which is also what Freebuff Sites serves, hence the
  // default.
  base: process.env.BASE_PATH || "/",
  plugins: [rebasePageLinks(process.env.BASE_PATH || "/")],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      input: pageEntries(),
    },
  },
}));

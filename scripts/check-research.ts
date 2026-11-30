#!/usr/bin/env bun
/**
 * check:research — briefs must name real games, and research must stay off the site.
 *
 *   bun run check:research
 *
 * `research/` is the one folder of prose in an otherwise buildable repo, so it
 * can go wrong in two quiet ways. A brief can be filed under a slug no game
 * uses, leaving a document nobody finds from the slate or from the folder. And
 * the folder sits at the repo root, where vite turns every directory holding an
 * `index.html` into a route — a pasted landing page or a design mock dropped in
 * `research/` would publish itself, on a domain players load.
 *
 * Both are cheap to get right once and expensive to notice later, so this check
 * holds three lines:
 *
 *   - every `research/games/<slug>.md` uses a slug from the slate (`_`-prefixed
 *     templates are skipped, they are not games)
 *   - every `research/market/` note carries a real `**Last checked:** YYYY-MM-DD`
 *     date and a `**Source:**` that points at a link, because a platform note
 *     without either is a rumour with a filename (`_` templates skipped)
 *   - nothing under `research/` is an HTML page the build could pick up, and
 *     nothing named research sits under `public/`, which ships verbatim
 *   - `research` is in vite.config.ts's NOT_ROUTES, which is what actually keeps
 *     the folder out of pageEntries()
 *
 * It reads the real slate and the real config, so a renamed game or a relaxed
 * route list fails here rather than after a build.
 *
 * Exits 0 when every brief and every guard is right, 1 when one is not, 2 on bad usage.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, extname, join, relative, resolve } from "node:path";

import { GAMES } from "../src/games.ts";

const RESEARCH_DIR = "research";
const GAMES_DIR = "research/games";
const MARKET_DIR = "research/market";
const VITE_CONFIG = "vite.config.ts";
const PUBLIC_DIR = "public";

const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const paint = (code: string) => (text: string) => (useColor ? `\u001b[${code}m${text}\u001b[0m` : text);
const red = paint("31");
const green = paint("32");
const dim = paint("2");
const bold = paint("1");

type Problem = { where: string; detail: string };

/** Every file under dir, recursively. Missing directories are empty. */
function walkFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walkFiles(abs));
    else if (entry.isFile()) files.push(abs);
  }
  return files;
}

function usage(): void {
  console.log(
    [
      bold("Usage"),
      "  bun run check:research",
      "",
      `  Every file in ${GAMES_DIR}/ must be named after a slug in src/games.ts's`,
      `  slate (templates starting with _ are skipped). Every file in ${MARKET_DIR}/`,
      "  must carry a real \"**Last checked:** YYYY-MM-DD\" and a \"**Source:**\" that",
      "  points at a link. Nothing under research/ may",
      "  be an HTML page, nothing named research may sit in public/, and `research`",
      "  must stay in vite.config.ts's NOT_ROUTES so the build never makes it a route.",
      "",
      "Exits 0 when every brief and every guard is right, 1 when one is not.",
    ].join("\n"),
  );
}

function main(): number {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    usage();
    return 0;
  }
  const unknown = argv.find((arg) => arg.startsWith("-"));
  if (unknown) {
    console.error(red(`Unknown option ${unknown}`));
    return 2;
  }

  const repoRoot = resolve(process.cwd());
  const researchDir = join(repoRoot, RESEARCH_DIR);
  const slate = new Set(GAMES.map((game) => game.slug));
  const problems: Problem[] = [];

  /* 1. Every brief names a game on the slate. */

  const briefProblems: Problem[] = [];
  const briefs: string[] = [];

  const gamesDir = join(repoRoot, GAMES_DIR);
  if (existsSync(gamesDir)) {
    for (const name of readdirSync(gamesDir)) {
      const abs = join(gamesDir, name);
      if (!statSync(abs).isFile() || extname(name) !== ".md") continue;
      if (name.startsWith("_")) continue;
      const slug = basename(name, ".md");
      briefs.push(slug);
      if (statSync(abs).isDirectory()) continue;
      if (!slate.has(slug)) {
        briefProblems.push({
          where: relative(repoRoot, abs),
          detail: `no game on the slate is "${slug}" — name the brief after its slug in src/games.ts (${[...slate].join(", ")})`,
        });
      }
    }
  }

  /* 2. Every market note is dated and sourced. */

  const marketProblems: Problem[] = [];
  const marketFiles: string[] = [];

  const marketDir = join(repoRoot, MARKET_DIR);
  if (existsSync(marketDir)) {
    for (const file of walkFiles(marketDir)) {
      if (basename(file).startsWith("_")) continue;
      marketFiles.push(file);
      const where = relative(repoRoot, file);
      const text = readFileSync(file, "utf8");

      const checked = /^\s*\*\*Last checked:\*\*\s*(\d{4}-\d{2}-\d{2})\s*$/m.exec(text);
      const date = checked?.[1] ?? "";
      const realDate = (() => {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
        const [year, month, day] = date.split("-").map(Number);
        return new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10) === date;
      })();

      if (!checked) {
        marketProblems.push({
          where,
          detail: 'no "**Last checked:** YYYY-MM-DD" line — a platform note ages, so it has to say when it was read',
        });
      } else if (!realDate) {
        marketProblems.push({ where, detail: `"${date}" is not a real date — write YYYY-MM-DD` });
      }

      const source = /^\s*\*\*Source:\*\*\s*(.+)$/m.exec(text);
      if (!source) {
        marketProblems.push({
          where,
          detail: 'no "**Source:**" line — a claim about a platform needs the page it came from',
        });
      } else if (!/https?:\/\/\S+/.test(source[1])) {
        marketProblems.push({
          where,
          detail: `the source "${source[1].trim()}" is not a link — put the URL you read it on there`,
        });
      }
    }
  }

  /* 3. Nothing under research/ is a page, and nothing named research ships from public/. */

  const pageProblems: Problem[] = [];

  const researchFiles = walkFiles(researchDir);
  for (const file of researchFiles) {
    const ext = extname(file).toLowerCase();
    if (ext === ".html" || ext === ".htm") {
      pageProblems.push({
        where: relative(repoRoot, file),
        detail: "an HTML page under research/ — the folder is notes, not routes",
      });
    }
  }
  if (existsSync(join(repoRoot, PUBLIC_DIR, "research"))) {
    pageProblems.push({
      where: `${PUBLIC_DIR}/research`,
      detail: "public/ is copied into dist verbatim, so anything here ships — move it to research/",
    });
  }

  /* 4. The build ignores research/. */

  const viteProblems: Problem[] = [];
  const viteSource = existsSync(join(repoRoot, VITE_CONFIG)) ? readFileSync(join(repoRoot, VITE_CONFIG), "utf8") : "";
  const notRoutes = /NOT_ROUTES\s*=\s*new Set\(\[([^\]]*)\]\)/.exec(viteSource);
  const ignored = notRoutes ? [...notRoutes[1].matchAll(/"([^"]+)"/g)].map((match) => match[1]) : [];
  if (!notRoutes || !ignored.includes(RESEARCH_DIR)) {
    viteProblems.push({
      where: VITE_CONFIG,
      detail:
        "NOT_ROUTES does not list \"research\" — a directory holding an index.html there would become a page on the site",
    });
  }

  /* Report. */

  console.log(bold("\nResearch") + dim(`  ${researchDir}`));

  if (briefProblems.length === 0) {
    console.log(`${green("PASS")}  every brief names a game on the slate  ${dim(`(${briefs.length} brief${briefs.length === 1 ? "" : "s"})`)}`);
  } else {
    console.log(`${red("FAIL")}  every brief names a game on the slate`);
    for (const problem of briefProblems) console.log(`      ${problem.where}  ${dim(problem.detail)}`);
  }

  if (marketProblems.length === 0) {
    console.log(`${green("PASS")}  market notes carry a checked date and a source  ${dim(`(${marketFiles.length} note${marketFiles.length === 1 ? "" : "s"})`)}`);
  } else {
    console.log(`${red("FAIL")}  market notes carry a checked date and a source`);
    for (const problem of marketProblems) console.log(`      ${problem.where}  ${dim(problem.detail)}`);
  }

  if (pageProblems.length === 0) {
    console.log(`${green("PASS")}  research holds no page a build could publish  ${dim(`(${researchFiles.length} files)`)}`);
  } else {
    console.log(`${red("FAIL")}  research holds no page a build could publish`);
    for (const problem of pageProblems) console.log(`      ${problem.where}  ${dim(problem.detail)}`);
  }

  if (viteProblems.length === 0) {
    console.log(`${green("PASS")}  the build ignores research/  ${dim("(vite.config.ts NOT_ROUTES)")}`);
  } else {
    console.log(`${red("FAIL")}  the build ignores research/`);
    for (const problem of viteProblems) console.log(`      ${problem.where}  ${dim(problem.detail)}`);
  }

  problems.push(...briefProblems, ...marketProblems, ...pageProblems, ...viteProblems);

  if (problems.length > 0) {
    console.log(
      `\n${red(bold("Research does not hold"))} ${dim(`— ${problems.length} problem${problems.length === 1 ? "" : "s"}; nothing here is published, which is the point`)}\n`,
    );
    return 1;
  }

  console.log(`\n${green(bold("Research is notes"))} ${dim("— briefs match the slate and none of it can reach the site")}\n`);
  return 0;
}

process.exit(main());

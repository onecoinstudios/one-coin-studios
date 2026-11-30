#!/usr/bin/env bun
/**
 * check:showcase — the games data has to be playable without breaking earning.
 *
 *   bun run check:showcase
 *
 * The studio page renders its cards from src/games.json, so that file is the
 * only thing between a new game and a card. That makes it the right place to
 * enforce the monetization rules, because a mistake here is a card that loads a
 * game for free, or one that cannot load anything at all:
 *
 *   - every entry has a title, a slug, a tagline and a thumbnail that exists
 *   - slugs are unique and look like slugs
 *   - an embed URL is used only when it is https and still carries a non-empty
 *     `clid`; a URL without one would play the game unpaid, and is refused
 *   - the public playgama.com game page is refused as an embed, because the
 *     Partners URL is the one that earns
 *   - a wrap URL, when present, is https
 *   - every approved release in releases.json still has a card, so approved
 *     bytes never deploy with nothing linking to them
 *
 * A blank embedUrl is fine: it renders "Coming soon" with no Play button, and
 * is the state an in-development game belongs in. Nothing here invents a URL.
 *
 * Exits 0 when every entry is usable, 1 when one is not, 2 on bad usage.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

import { validEmbed } from "../src/partners.ts";

const repoRoot = resolve(import.meta.dir, "..");
const DEFAULT_DATA = join(repoRoot, "src", "games.json");
const DEFAULT_PUBLIC = join(repoRoot, "public");
const DEFAULT_LEDGER = join(repoRoot, "releases.json");

type Entry = {
  title?: unknown;
  slug?: unknown;
  tagline?: unknown;
  thumbnail?: unknown;
  embedUrl?: unknown;
  wrapUrl?: unknown;
};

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
      "  bun run check:showcase",
      "  bun scripts/check-showcase.ts [--data <games.json>] [--public <dir>] [--ledger <releases.json>]",
      "",
      "  Validates the games showcase data: required fields, unique slugs, a",
      "  thumbnail on disk, an embed URL only when it is https with a non-empty",
      "  clid, no public playgama.com game page, and an https wrap URL.",
      "",
      "  --data      the showcase file (default: src/games.json)",
      "  --public    where thumbnails resolve from (default: public/)",
      "  --ledger    approved releases that must keep a card (default: releases.json)",
      "",
      "Exits 0 when every entry is usable, 1 when one is not, 2 on bad usage.",
    ].join("\n"),
  );
}

type Problem = { slug: string; detail: string };

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function checkEntry(entry: Entry, index: number, publicDir: string, seen: Set<string>): Problem[] {
  const slug = typeof entry.slug === "string" && entry.slug ? entry.slug : `#${index + 1}`;
  const problems: Problem[] = [];
  const add = (detail: string): void => {
    problems.push({ slug, detail });
  };

  if (!isNonEmptyString(entry.title)) add("no title");
  if (!isNonEmptyString(entry.tagline)) add("no tagline");
  if (!isNonEmptyString(entry.slug)) {
    add("no slug");
  } else if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(entry.slug)) {
    add(`slug "${entry.slug}" is not lowercase words separated by hyphens`);
  } else if (seen.has(entry.slug)) {
    add(`duplicate slug "${entry.slug}"`);
  } else {
    seen.add(entry.slug);
  }

  if (!isNonEmptyString(entry.thumbnail)) {
    add("no thumbnail");
  } else if (entry.thumbnail.includes("://") || entry.thumbnail.startsWith("/")) {
    add(`thumbnail "${entry.thumbnail}" must be a path inside public/, not a URL or absolute path`);
  } else {
    const file = join(publicDir, entry.thumbnail);
    if (!existsSync(file) || !statSync(file).isFile()) add(`thumbnail "${entry.thumbnail}" is not on disk`);
  }

  const embed = entry.embedUrl ?? "";
  if (typeof embed !== "string") {
    add("embedUrl must be a string");
  } else if (embed !== "") {
    const url = validEmbed(embed);
    if (!url) {
      add("embedUrl is not https or has no clid — the game would play unpaid, so it is refused");
    } else {
      const parsed = new URL(url);
      if (parsed.hostname === "playgama.com" && parsed.pathname.startsWith("/game/")) {
        add("embedUrl points at the public playgama.com game page — use the Partners embed URL instead");
      }
    }
  }

  const wrap = entry.wrapUrl ?? "";
  if (typeof wrap !== "string") {
    add("wrapUrl must be a string");
  } else if (wrap !== "") {
    try {
      if (new URL(wrap).protocol !== "https:") add("wrapUrl must be https");
    } catch {
      add(`wrapUrl "${wrap}" is not a URL`);
    }
  }

  return problems;
}

type Ledger = { games?: Array<{ slug?: string; releases?: Array<{ approval?: unknown }> }> };

function main(argv: string[]): number {
  if (argv.includes("--help") || argv.includes("-h")) {
    usage();
    return 0;
  }

  let dataPath = DEFAULT_DATA;
  let publicDir = DEFAULT_PUBLIC;
  let ledgerPath = DEFAULT_LEDGER;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const [name, inline] = arg.split("=", 2);
    const take = (): string | null => {
      if (inline) return inline;
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) return null;
      i += 1;
      return next;
    };
    if (name === "--data") {
      const value = take();
      if (!value) return badOption("--data needs a path");
      dataPath = resolve(value);
    } else if (name === "--public") {
      const value = take();
      if (!value) return badOption("--public needs a directory");
      publicDir = resolve(value);
    } else if (name === "--ledger") {
      const value = take();
      if (!value) return badOption("--ledger needs a path");
      ledgerPath = resolve(value);
    } else if (arg.startsWith("-")) {
      console.error(red(`Unknown option ${arg}`));
      return 2;
    }
  }

  let entries: Entry[];
  try {
    const parsed = JSON.parse(readFileSync(dataPath, "utf8")) as unknown;
    if (!Array.isArray(parsed)) {
      console.error(red(`\n${relative(process.cwd(), dataPath)} is not an array of games\n`));
      return 2;
    }
    entries = parsed as Entry[];
  } catch (error) {
    console.error(red(`\nCould not read ${relative(process.cwd(), dataPath)}: ${(error as Error).message}\n`));
    return 2;
  }

  console.log(bold("\nGames showcase") + dim(`  ${relative(process.cwd(), dataPath)}`));

  if (entries.length === 0) {
    console.log(`\n${red(bold("No games"))} — the showcase would render an empty grid.\n`);
    return 1;
  }

  const seen = new Set<string>();
  const problems: Problem[] = [];

  for (const [index, entry] of entries.entries()) {
    const found = checkEntry(entry, index, publicDir, seen);
    for (const problem of found) problems.push(problem);

    const slug = typeof entry.slug === "string" ? entry.slug : `#${index + 1}`;
    const embed = typeof entry.embedUrl === "string" ? entry.embedUrl : "";
    const state = embed ? (validEmbed(embed) ? "Partners embed" : "bad embed") : "Coming soon";
    console.log(`  ${found.length === 0 ? green("PASS") : red("FAIL")}  ${String(slug).padEnd(18)} ${dim(state)}`);
    for (const problem of found) console.log(`      ${yellow(problem.detail)}`);
  }

  // Approved bytes deploy whether or not a card exists, so a release with no
  // entry would be live and unreachable at once.
  try {
    const ledger = JSON.parse(readFileSync(ledgerPath, "utf8")) as Ledger;
    for (const game of ledger.games ?? []) {
      if (!game.slug) continue;
      const approved = (game.releases ?? []).some((release) => release.approval);
      if (!approved || seen.has(game.slug)) continue;
      problems.push({ slug: game.slug, detail: `approved release (${game.slug}) has no card in the showcase` });
      console.log(`  ${red("FAIL")}  ${game.slug.padEnd(18)} ${dim("approved release, no card")}`);
    }
  } catch (error) {
    console.error(red(`\nCould not read ${relative(process.cwd(), ledgerPath)}: ${(error as Error).message}\n`));
    return 2;
  }

  if (problems.length > 0) {
    console.log(`\n${red(bold("The showcase data cannot ship"))} — ${problems.length} problem${problems.length === 1 ? "" : "s"}:\n`);
    for (const problem of problems) console.log(`      ${yellow(problem.slug)}: ${problem.detail}`);
    console.log(
      dim(
        "\nFix src/games.json. A blank embedUrl is allowed and renders Coming soon;" +
          "\nan embed must be the https Partners URL, clid included, exactly as issued.\n",
      ),
    );
    return 1;
  }

  const embeddable = entries.filter((entry) => typeof entry.embedUrl === "string" && entry.embedUrl !== "").length;
  console.log(
    `\n${green(bold("Every game is usable"))} ${dim(
      `— ${entries.length} card${entries.length === 1 ? "" : "s"}, ${embeddable} with a Partners embed, ${entries.length - embeddable} coming soon`,
    )}\n`,
  );
  return 0;
}

function badOption(message: string): number {
  console.error(red(`\n${message}\n`));
  return 2;
}

process.exit(main(process.argv.slice(2)));

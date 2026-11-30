#!/usr/bin/env bun
/**
 * check:cards — the studio page's game cards, read back against the slate.
 *
 *   bun run check:cards
 *   bun scripts/check-cards.ts index.html
 *
 * index.html is hand-written. Each card carries its own ?game=<slug> link and
 * its own status line, and both rot quietly: a mistyped slug still renders, and
 * the play page silently sends the visitor home; a card keeps saying
 * "Playtesting" long after Playgama approved the build, so the one game that
 * earns is the one the page never tells anyone to play.
 *
 * The slate (src/games.ts) is the single source of truth — it in turn resolves
 * the approval recorded in releases.json — so the cards are checked against it:
 *
 *   - every ?game= link on the page names a slug on the slate
 *   - a game with a playable build carries status-live and a label that says so
 *   - a game without one is not marked live, because its play page can only show
 *     the "not public yet" state and the card must not promise otherwise
 *   - no release in releases.json carries a Playgama approval for a slug the
 *     slate has never heard of. stage-builds keeps every approved build, so
 *     those bytes would deploy with no card and no way for a visitor to reach
 *     them — the same bug as a dead link, from the other side
 *
 * Only the page that ships is checked, so this runs against the source file,
 * before Vite copies it into dist/.
 *
 * Exits 0 when the cards agree with the slate, 1 when one does not, 2 when there
 * is no page to read.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { relative, resolve } from "node:path";

import { GAMES } from "../src/games.ts";
import { LEDGER_FILE, type Ledger } from "./lib/build-ledger.ts";

const DEFAULT_PAGE = "index.html";

/** Wording that promises a visitor the game plays today. */
const PLAYABLE_LABEL = /\bplay(?:able| now)\b|\blive\b|\bout now\b/i;

const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const paint = (code: string) => (text: string) => (useColor ? `\u001b[${code}m${text}\u001b[0m` : text);
const red = paint("31");
const green = paint("32");
const yellow = paint("33");
const dim = paint("2");
const bold = paint("1");

type Card = {
  slug: string;
  href: string;
  /** The status paragraph exists — without it the card says nothing. */
  rated: boolean;
  /** Carries the status-live class: the page's marker for a game you can play. */
  live: boolean;
  label: string;
};

/** Visible text of a fragment, tags and entities removed. */
function textOf(fragment: string): string {
  return fragment
    .replace(/<[^>]*>/g, " ")
    .replace(/&[a-z]+;|&#\d+;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Every <article class="game"> on the page, keyed by the slug its link names. */
function cardsIn(html: string): Card[] {
  const cards: Card[] = [];

  for (const article of html.matchAll(/<article\b([^>]*)>([\s\S]*?)<\/article>/gi)) {
    const attrs = article[1];
    const body = article[2];
    const className = attrs.match(/class="([^"]*)"/)?.[1] ?? "";
    if (!className.split(/\s+/).includes("game")) continue;

    const link = body.match(/href="([^"]*\?game=([^"&#\s>]+)[^"]*)"/);
    if (!link) continue;

    let rated = false;
    let live = false;
    let label = "";

    for (const paragraph of body.matchAll(/<p\b([^>]*)>([\s\S]*?)<\/p>/gi)) {
      const classes = (paragraph[1].match(/class="([^"]*)"/)?.[1] ?? "").split(/\s+/);
      if (!classes.includes("status")) continue;
      rated = true;
      live = classes.includes("status-live");
      label = textOf(paragraph[2]);
      break;
    }

    cards.push({ slug: link[2], href: link[1], rated, live, label });
  }

  return cards;
}

function usage(): void {
  console.log(
    [
      bold("Usage"),
      "  bun run check:cards",
      "  bun scripts/check-cards.ts <page.html> [--ledger <releases.json>]",
      "",
      "  Reads the game cards on the studio page back against the slate in",
      "  src/games.ts: every ?game= link must name a game on the slate, a card",
      "  whose build is playable must carry status-live and a label that says so,",
      "  and a game without one must not be marked live.",
      "",
      "  It also reads the release ledger: an approved release whose slug is not",
      "  on the slate fails, because stage-builds keeps every approved build, so",
      "  its bytes would deploy with no card and no link to reach them.",
      "",
      "  --ledger    the release ledger to read (default: releases.json)",
      "",
      "  Defaults to index.html — the source page, before Vite copies it to dist/.",
      "",
      "Exits 0 when the cards agree with the slate, 1 when one does not, 2 when",
      "there is no page to read.",
    ].join("\n"),
  );
}

function main(): number {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    usage();
    return 0;
  }

  const positional: string[] = [];
  let ledgerArg: string | null = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--ledger" || arg.startsWith("--ledger=")) {
      const inline = arg.startsWith("--ledger=") ? arg.slice("--ledger=".length) : null;
      const value = inline ?? argv[i + 1];
      if (!value || value.startsWith("-")) {
        console.error(red("\n--ledger needs a path.\n"));
        return 2;
      }
      if (inline === null) i += 1;
      ledgerArg = value;
      continue;
    }
    if (arg.startsWith("-")) {
      console.error(red(`Unknown option ${arg}`));
      return 2;
    }
    positional.push(arg);
  }

  const pagePath = resolve(positional[0] ?? DEFAULT_PAGE);
  if (!existsSync(pagePath) || !statSync(pagePath).isFile()) {
    console.error(red(`\nNo ${positional[0] ?? DEFAULT_PAGE} to check.\n`));
    return 2;
  }

  const page = readFileSync(pagePath, "utf8");
  const cards = cardsIn(page);
  const known = new Map(GAMES.map((game) => [game.slug, game]));
  const slugs = [...known.keys()].join(", ");
  const failures = new Set<string>();

  const ledgerPath = resolve(ledgerArg ?? LEDGER_FILE);
  let ledger: Ledger;
  try {
    ledger = JSON.parse(readFileSync(ledgerPath, "utf8")) as Ledger;
  } catch (error) {
    console.error(
      red(`\nCould not read ${relative(process.cwd(), ledgerPath) || ledgerPath}: ${(error as Error).message}\n`),
    );
    return 2;
  }
  if (!ledger || !Array.isArray(ledger.games)) {
    console.error(red(`\n${relative(process.cwd(), ledgerPath) || ledgerPath} has no "games" array\n`));
    return 2;
  }

  console.log(bold(`\nStudio page cards`) + dim(`  ${relative(process.cwd(), pagePath) || pagePath}`));

  if (cards.length === 0) {
    console.log(
      `\n${red(bold("No game cards found"))} — the cards section is missing, or its markup changed and this check no longer reads it.\n`,
    );
    return 1;
  }

  const cardSlugs = new Set<string>();

  for (const card of cards) {
    cardSlugs.add(card.slug);
    const game = known.get(card.slug);
    const problems: string[] = [];

    if (!game) {
      problems.push(`"${card.slug}" is not on the slate — the play page would only send the visitor home (slugs: ${slugs})`);
    } else if (!card.rated) {
      problems.push("no status line, so the card cannot say whether the game plays");
    } else if (game.buildUrl) {
      if (!card.live) {
        problems.push(`build ${game.buildVersion} is playable, but the card is not marked status-live`);
      }
      if (!PLAYABLE_LABEL.test(card.label)) {
        problems.push(`build ${game.buildVersion} is playable, but the label says "${card.label}" instead of something playable`);
      }
    } else if (card.live) {
      problems.push("marked status-live with no playable build — its play page can only show the empty state");
    }

    const mark = problems.length === 0 ? green("PASS") : red("FAIL");
    const state = game?.buildUrl ? dim(`${game.buildVersion} playable`) : dim("not playable");
    console.log(
      `  ${mark}  ${card.slug.padEnd(15)} ${dim(card.href)} ${card.rated ? `"${card.label}"` : dim("no status")} ${state}`,
    );
    for (const problem of problems) console.log(`      ${yellow(problem)}`);

    if (problems.length > 0) failures.add(card.slug);
  }

  // A ?game= link outside a card still sends a visitor somewhere, so it has to
  // name a real game too — a typo is just as silent there.
  for (const match of page.matchAll(/\?game=([^"&#\s>]+)/g)) {
    const slug = match[1];
    if (cardSlugs.has(slug) || known.has(slug)) continue;
    cardSlugs.add(slug);
    failures.add(slug);
    console.log(`  ${red("FAIL")}  ${yellow(slug)} is linked but not on the slate (slugs: ${slugs})`);
  }

  // Playable and unlisted is the same bug from the other side: players can play
  // it, the page never says so.
  for (const game of GAMES) {
    if (!game.buildUrl || cardSlugs.has(game.slug)) continue;
    failures.add(game.slug);
    console.log(
      `  ${red("FAIL")}  ${yellow(game.slug)} has a playable build (${game.buildVersion}) but no card on the page`,
    );
  }

  // Approved and unlisted is the other half of the same bug: approval is what
  // lets stage-builds keep the folder, so the bytes deploy and no card, link or
  // play-page route exists to reach them.
  for (const game of ledger.games) {
    if (known.has(game.slug)) continue;
    const approved = (game.releases ?? []).filter((release) => release.approval).map((release) => release.version);
    if (approved.length === 0) continue;

    failures.add(game.slug);
    console.log(
      `  ${red("FAIL")}  ${yellow(game.slug)} has an approved release (${approved.join(", ")}) but is not on the slate`,
    );
    console.log(
      `      ${dim("stage-builds deploys every approved release, so these bytes ship with nothing linking to them")}`,
    );
  }

  if (failures.size > 0) {
    const count = failures.size;
    console.log(`\n${red(bold("The page does not match the slate"))} — ${count} problem${count === 1 ? "" : "s"}:`);
    for (const failure of failures) console.log(`      ${yellow(failure)}`);
    console.log(
      dim(
        "\nSlugs come from src/games.ts, and a game deploys only once releases.json records" +
          "\na Playgama approval. Fix the card, the slate entry, or the release record.\n",
      ),
    );
    return 1;
  }

  const playable = GAMES.filter((game) => game.buildUrl).length;
  const approved = ledger.games.filter((game) => (game.releases ?? []).some((release) => release.approval)).length;
  console.log(
    `\n${green(bold("Every card matches the slate"))} ${dim(
      `— ${cards.length} cards, ${playable} playable, ${approved} approved in the ledger`,
    )}\n`,
  );
  return 0;
}

process.exit(main());

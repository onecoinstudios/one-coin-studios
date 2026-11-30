#!/usr/bin/env bun
/**
 * check:monetization — Playgama's ads reach the game only with a channel id.
 *
 *   bun run check:monetization
 *
 * The build shows no ads of its own: it calls the Bridge's `interstitial` and
 * `rewarded` placements, and on Playgama's pages Playgama supplies the ad
 * context. On this site the play page loads Playgama's ad SDK and wrap host only
 * when `CLID` in src/games.ts holds your partner channel id. An empty CLID is a
 * supported state — the page plays the game with no third-party scripts and
 * `data-ads="off"` — which is why it survives every other check and is reported
 * here instead of being discovered on the live site.
 *
 * So this check watches the one switch the repo owns:
 *
 *   empty          ads off, game playable, deploy allowed; printed as OFF
 *   placeholder    refused: an id like p_xxxx would load an SDK that cannot
 *   malformed      attribute a single impression
 *   well formed    PASS, naming the channel the ads will be attributed to
 *
 * A custom domain and a root ads.txt belong to the separate self-hosted earning
 * programme (publisher id, Google Ad Exchange, payouts), not to whether ads play
 * in the game, so they are not inspected here and never block a deploy. The
 * research note in research/market/ records what that programme needs.
 *
 * Exits 0 when the channel id is empty or well formed, 1 when it is malformed or
 * a placeholder, 2 on bad usage.
 */
import { CLID } from "../src/games.ts";

const CLID_FILE = "src/games.ts";

/** Values that read as configuration but are not: the shape of a placeholder. */
const PLACEHOLDER = /^(?:x{4,}|0{4,}|p_(?:x+|0+)|your[-_ ].*|example.*|placeholder.*|todo.*|tbd)$/i;
const SHAPE = /^[A-Za-z0-9._:-]{4,}$/;

const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const paint = (code: string) => (text: string) => (useColor ? `\u001b[${code}m${text}\u001b[0m` : text);
const red = paint("31");
const green = paint("32");
const yellow = paint("33");
const dim = paint("2");
const bold = paint("1");

const FIX = `paste your Playgama partner channel id into ${CLID_FILE}:\n  export const CLID = "<channel id from the Playgama console>";`;

function usage(): void {
  console.log(
    [
      bold("Usage"),
      "  bun run check:monetization",
      "",
      "  Checks the Playgama channel id the play page loads its ad SDK for:",
      "  empty is ads off (the game still plays and the deploy is allowed), a",
      "  well-formed id passes, and a placeholder or malformed id fails.",
      "",
      "  No custom domain or ads.txt is needed for the ads in the game; those",
      "  belong to Playgama Ad's self-hosted earning programme.",
      "",
      "Exits 0 when the channel id is empty or valid, 1 when it is malformed,",
      "2 on bad usage.",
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

  const value = CLID.trim();
  console.log(bold("\nPlaygama ads") + dim(`  ${CLID_FILE}`));

  if (!value) {
    console.log(
      `${yellow("OFF")}       ${"Playgama channel id".padEnd(20)} empty, so the play page loads no ad SDK — the game plays, ads are off`,
    );
    console.log(`           ${dim("The deploy is allowed; set the id to put Playgama ads in the game.")}`);
    for (const line of FIX.split("\n")) console.log(`           ${dim(line)}`);
    console.log(`\n${yellow(bold("Ads are off"))} ${dim("— nothing else in the pipeline is waiting on this.\n")}`);
    return 0;
  }

  const fail = (why: string): number => {
    console.log(`${red("FAIL")}       ${"Playgama channel id".padEnd(20)} ${why}`);
    for (const line of FIX.split("\n")) console.log(`           ${dim(line)}`);
    console.log(`\n${red(bold("The channel id cannot attribute ads"))}\n`);
    return 1;
  };

  if (/\s/.test(value)) return fail("the channel id contains whitespace");
  if (PLACEHOLDER.test(value)) return fail(`"${value}" is a placeholder, not a channel id`);
  if (!SHAPE.test(value)) return fail(`"${value}" does not look like a channel id`);

  console.log(
    `${green("PASS")}       ${"Playgama channel id".padEnd(20)} ${value.slice(0, 6)}… (from ${CLID_FILE})`,
  );
  console.log(
    `\n${green(bold("Playgama ads can run"))} ${dim("— the play page loads the ad SDK with this channel id.\n")}`,
  );
  return 0;
}

process.exit(main());

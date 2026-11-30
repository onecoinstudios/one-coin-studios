#!/usr/bin/env bun
/**
 * test:embeds — a Partners embed is only used when it can still earn.
 *
 * Playgama's Partners embed URL carries the `clid` that attributes the session,
 * and the URL is the dashboard's, not ours: rebuilding it, reordering its query
 * parameters or dropping one silently plays the game unpaid. So the play page
 * frames the string exactly as configured, and only after it parses as https
 * with a non-empty clid.
 *
 * This runs that decision (src/partners.ts) against fixtures rather than a
 * browser: the exact string comes back unchanged, an http URL, a missing or
 * empty clid, surrounding whitespace and a non-URL are all refused, and every
 * entry actually configured in the repo passes the same check. It also asserts
 * the frame permissions the monetization rules require.
 *
 * With no URLs configured — the current state — the fixture still passes and
 * says so: the self-hosted lane is what players get until a Partners embed is
 * pasted in.
 *
 * Exits 0 when every assertion holds, 1 when one does not, 2 on bad usage.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import showcase from "../src/games.json";
import { EMBED_ALLOW, validEmbed } from "../src/partners.ts";

let failures = 0;
let assertions = 0;

function usage(): void {
  console.log(
    [
      "Usage",
      "  bun run test:embeds",
      "",
      "  Checks the Partners embed rule: the configured URL is returned verbatim,",
      "  must be https with a non-empty clid, and the frame permissions include",
      "  autoplay, fullscreen and gamepad with no sandbox.",
      "",
      "Exits 0 when every assertion holds, 1 when one does not, 2 on bad usage.",
    ].join("\n"),
  );
}

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  usage();
  process.exit(0);
}

const unknownOption = process.argv.slice(2).find((arg) => arg.startsWith("-"));
if (unknownOption) {
  console.error(`Unknown option ${unknownOption}`);
  process.exit(2);
}

function report(name: string, ok: boolean, detail = ""): void {
  assertions += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
  if (ok) return;
  failures += 1;
  for (const line of detail.trim().split("\n").slice(-8)) {
    if (line.trim()) console.log(`      ${line}`);
  }
}

console.log("\nPartners embeds\n");

const earning =
  "https://partners.example.test/game/lucky-nines?clid=p_1a2b3c4d&theme=dark&utm_source=studio";

report(
  "a valid embed comes back byte-for-byte, with every query parameter",
  validEmbed(earning) === earning,
  `got ${JSON.stringify(validEmbed(earning))}`,
);
report(
  "the clid survives and no parameter is reordered or dropped",
  (() => {
    const out = validEmbed(earning);
    if (!out) return false;
    const params = new URL(out).searchParams;
    return params.get("clid") === "p_1a2b3c4d" && params.get("theme") === "dark" && params.get("utm_source") === "studio";
  })(),
  String(validEmbed(earning)),
);
report("http is refused, because the embed is served over https", validEmbed("http://x.test/game?clid=p_1") === null);
report("a URL without a clid is refused", validEmbed("https://x.test/game/one") === null);
report("an empty clid is refused", validEmbed("https://x.test/game/one?clid=") === null);
report("a blank clid is refused", validEmbed("https://x.test/game/one?clid=%20") === null);
report("surrounding whitespace is refused rather than trimmed", validEmbed(` ${earning} `) === null);
report("a non-URL is refused", validEmbed("playgama") === null);
report("an empty value is refused", validEmbed("") === null && validEmbed(undefined) === null);

const configured = (showcase as Array<{ slug: string; embedUrl?: string }>).filter(
  (entry) => (entry.embedUrl ?? "") !== "",
);
report(
  `every configured embed (${configured.length}) is https with a clid and used verbatim`,
  configured.every((entry) => validEmbed(entry.embedUrl) === entry.embedUrl),
  configured
    .filter((entry) => validEmbed(entry.embedUrl) !== entry.embedUrl)
    .map((entry) => `${entry.slug}: ${entry.embedUrl} is not a usable embed`)
    .join("\n"),
);

const allow = EMBED_ALLOW.split(";").map((token) => token.trim());
report(
  "the embed iframe allows autoplay, fullscreen and gamepad",
  ["autoplay", "fullscreen", "gamepad"].every((token) => allow.includes(token)),
  EMBED_ALLOW,
);

const source = (file: string): string =>
  readFileSync(join(resolve(import.meta.dir, ".."), "src", file), "utf8");

for (const file of ["play.ts", "showcase.ts"]) {
  const text = source(file);
  report(
    `${file} never sandboxes the game frame`,
    !/\.sandbox\b|setAttribute\(\s*["']sandbox|\bsandbox\s*=/.test(text),
    `src/${file} sets a sandbox attribute, which can block Playgama's ads`,
  );
  report(
    `${file} gives the frame the configured URL verbatim`,
    /frame\.src = (url|embed);/.test(text),
    `src/${file} no longer assigns the configured URL directly`,
  );
}

const play = source("play.ts");
report(
  "a configured embed is preferred over the self-hosted lane",
  /else if \(embed\) \{/.test(play) && /mountEmbed\(embed, game\.slug\)/.test(play),
  "src/play.ts no longer takes the embed branch before the build branch",
);

if (failures === 0) {
  if (configured.length === 0) {
    console.log(
      "SKIP  no Partners embeds configured — players get the self-hosted lane until one is pasted into src/games.json",
    );
  }
  console.log(`\nThe embed rule holds — ${assertions} assertions\n`);
  process.exit(0);
}

console.log(`\nThe embed rule broke — ${failures} of ${assertions} assertions\n`);
process.exit(1);

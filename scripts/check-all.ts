#!/usr/bin/env bun
/**
 * check:all — the whole verification chain, locally, in CI's order.
 *
 *   bun run check:all
 *
 * Every guard in this factory is its own command, and CI runs them one after
 * another (see .github/workflows/deploy-pages.yml). Running them by hand means
 * remembering nineteen names and the order, which is exactly what gets skipped at
 * the end of a long session — and then a mistyped slug or a build that no longer
 * matches its recorded digest is discovered by the push, after the commit exists.
 *
 * This is that same chain, once:
 *
 *   check:games       every build folder is submittable to Playgama
 *   test:approval     an unapproved build cannot reach dist/
 *   test:gate-cache   a skipped browser pass is keyed on the build and the gate
 *   test:runtime      a build whose ads cannot complete never passes, on desktop or on a phone
 *   test:play-ads     the built play page hands the game to the ads wrap host
 *   test:dev          the dev server's play page mounts the dev-only build
 *   test:help         every command still answers --help and refuses what it does not know
 *   check:builds      every released build still matches its recorded digest, and its approval is a real record
 *   test:approvals    a shared, backdated or placeholder approval is refused
 *   check:showcase  the games data can render cards and every embed can earn
 *   test:showcase   an embed with no clid, a public game page or a missing thumbnail is refused
 *   test:published  an approved build is served intact at the project path and the root
 *   test:origin     the deploy's origin rewrite replaces every placeholder and misses nothing
 *   test:embeds     a Playgama Partners embed is used verbatim, and only with a clid
 *   check:brand     the icons match the sizes the page and manifest use, and stay within budget
 *   check:monetization  the deploy can earn: domain, ads.txt, channel id
 *   check:404       the not-found page is servable at any depth, and links only to pages that exist
 *   test:links      every internal link and in-page anchor on every built page resolves
 *   check:size      dist/ fits the fixed 25 MB deploy budget
 *
 * Each step runs as `bun run <name>` — the command CI runs, not a copy of its
 * logic — so this runner cannot drift from the pipeline. The steps stop at the
 * first failure because CI does: a later step often reports on state an earlier
 * one was supposed to guarantee (a size figure for a dist/ the gate rejected is
 * noise), and the point is to reproduce what the push would have said.
 *
 * check:size measures dist/, so it needs a build. Without one the step is
 * skipped and the summary says so, rather than claiming a pass it did not earn.
 *
 * Exits 0 when every step that ran passed, 1 when one failed, 2 on bad usage.
 */
import { existsSync } from "node:fs";

type Step = {
  script: string;
  what: string;
  /** Something that must exist for the step to mean anything. */
  needs?: string;
};

const CHAIN: Step[] = [
  { script: "check:games", what: "every build folder is submittable to Playgama" },
  { script: "test:approval", what: "an unapproved build cannot reach dist/" },
  { script: "test:gate-cache", what: "a skipped browser pass is keyed on the build and the gate" },
  {
    script: "test:runtime",
    what: "a build whose interstitial or rewarded ad cannot complete on desktop or on a phone is refused",
  },
  {
    script: "test:play-ads",
    what: "the built play page gives the game platform_id=standalone with the permissions Playgama's guide lists, hands the ads host the channel id, game id and frame origin, and falls back to a playable frame when either script fails",
  },
  {
    script: "test:dev",
    what: "the dev server's play page mounts the dev-only build on the mock platform",
  },
  { script: "test:help", what: "every command still answers --help and refuses bad options" },
  {
    script: "check:builds",
    what: "released builds match their recorded digests, and each approval is unique, correctly dated and not a placeholder",
  },
  {
    script: "test:approvals",
    what: "a shared approval reference, one dated before its release, or a fixture/placeholder reference is refused",
  },
  { script: "check:showcase", what: "the games data renders cards, its embeds are https with a clid, and approved releases keep a card" },
  {
    script: "test:showcase",
    what: "an embed without a clid, the public playgama.com page and a missing thumbnail are refused",
  },
  {
    script: "test:published",
    what: "an approved build, its assets and its Bridge config resolve under both the /one-coin-studios/ path and a domain root, and each shape's not-found page is served for a miss at depth with every link rooted at that base",
  },
  {
    script: "test:origin",
    what: "the deploy's placeholder-origin rewrite replaces every canonical, OG, sitemap and robots URL and fails on one it missed",
  },
  {
    script: "test:embeds",
    what: "a Playgama Partners embed is framed verbatim, only when it is https with a clid, and never sandboxed",
  },
  {
    script: "check:brand",
    what: "the brand icons are on disk at the size the page and manifest use, and within their byte budgets",
  },
  {
    script: "check:monetization",
    what: "Playgama ads can run: the channel id is well formed, or reported off while it is empty",
  },
  {
    script: "check:404",
    what: "the not-found page serves at any depth with absolute, base-prefixed links that all resolve, and points only at pages the build emits",
    needs: "dist",
  },
  {
    script: "test:links",
    what: "every internal link and in-page anchor on every built page resolves, so a renamed route breaks the chain from each page's nav",
    needs: "dist",
  },
  { script: "check:size", what: "dist/ fits the fixed 25 MB deploy budget", needs: "dist" },
];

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
      "  bun run check:all",
      "",
      "  Runs the nineteen verification steps a push would run, in the same order,",
      "  and stops at the first one that fails.",
      "  check:size is skipped when there is no dist/ to measure.",
      "",
      "Exits 0 when every step that ran passed, 1 when one failed.",
    ].join("\n"),
  );
}

function humanMs(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

async function main(): Promise<number> {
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

  const total = CHAIN.length;
  const started = Date.now();
  const skipped: Step[] = [];

  console.log(bold("\nVerification chain") + dim(`  ${total} steps, in the order CI runs them`));

  for (const [index, step] of CHAIN.entries()) {
    const position = `${index + 1}/${total}`;

    if (step.needs && !existsSync(step.needs)) {
      skipped.push(step);
      console.log(`\n${yellow(bold(`▸ ${position} ${step.script}`))} ${dim(step.what)}`);
      console.log(
        `${yellow("SKIP")} ${step.script} ${dim(`— no ${step.needs}/ to measure. Run \`bun run build\` first.`)}`,
      );
      continue;
    }

    console.log(`\n${bold(`▸ ${position} ${step.script}`)} ${dim(step.what)}`);

    const stepStarted = Date.now();
    const proc = Bun.spawn([process.execPath, "run", step.script], {
      stdout: "inherit",
      stderr: "inherit",
    });
    await proc.exited;

    const elapsed = humanMs(Date.now() - stepStarted);
    const rest = CHAIN.slice(index + 1).map((entry) => entry.script);

    if (proc.exitCode !== 0) {
      const how =
        proc.exitCode === null ? `killed by ${proc.signalCode ?? "a signal"}` : `exit ${proc.exitCode}`;
      // The step has already explained itself; name the one that stopped the
      // chain, and say plainly what never got a chance to run.
      console.log(`\n${red(bold(`${step.script} failed`))} ${dim(`— ${how} after ${elapsed}`)}`);
      if (rest.length > 0) console.log(dim(`Not run: ${rest.join(", ")}`));
      console.log(
        dim("\nCI runs this same chain in this order, so this is the failure the push would have hit.\n"),
      );
      return 1;
    }

    console.log(`${green("PASS")} ${step.script} ${dim(elapsed)}`);
  }

  const elapsed = humanMs(Date.now() - started);
  const ran = total - skipped.length;

  if (skipped.length === 0) {
    console.log(`\n${green(bold("All clear"))} ${dim(`— ${total} steps passed in ${elapsed}`)}\n`);
    return 0;
  }

  console.log(
    `\n${green(bold("Passed"))} ${dim(
      `— ${ran} of ${total} steps in ${elapsed}, skipped: ${skipped.map((step) => step.script).join(", ")}`,
    )}`,
  );
  console.log(
    yellow("The size budget was not checked") +
      dim(" — run `bun run build`, then this again, before pushing a change to public/ or the page.\n"),
  );
  return 0;
}

process.exit(await main());

#!/usr/bin/env bun
/**
 * test:runtime — a build that cannot show an ad has to fail the gate.
 *
 * The runtime gate runs every build as a fake but real Playgama platform
 * (Bridge's qa_tool), so an interstitial and a rewarded ad actually execute
 * before Playgama review sees the build. The failure modes of that check were
 * only ever proven by editing runtime-gate.ts by hand, watching a run go red,
 * and editing it back — a demonstration that leaves nothing behind to notice
 * when the check stops working.
 *
 * So the gate gets a fixture. It builds five throwaway games around the real
 * vendored Bridge SDK: one whose ads work, one whose shipped config disables
 * interstitials, one whose config disables rewarded ads, one whose own game
 * code replaces the interstitial call, and one whose game code replaces the
 * rewarded call. The config pair are ordinary export mistakes — the Bridge
 * config offers those switches, and the SDK folds them into the support flags —
 * and either one leaves the build unable to earn from that ad type; they fail
 * on the support flag, before an ad is ever requested. The two stubs never
 * reach a support flag: they claim to be wired up, so Bridge is asked for an ad
 * and no state follows. The interstitial one is the only way the never-closed
 * branch is exercised; the rewarded one is the only way a build is refused
 * because an ad closed without paying out, which is what a placeholder where
 * the reward callback should be looks like from the player's side. Running the
 * real `package:game` over them must:
 *
 *   - pass the working build, with both ad state sequences in the log, so the
 *     failures mean "this ad path breaks the build", not "the fixture is
 *     broken"
 *   - refuse each broken build with a FAIL Revenue line whose reason names the
 *     ad path that broke, while the game itself still passes the runtime line —
 *     the point is that a build can run perfectly and still not earn
 *   - delete the archive of every build it refused, since a refused archive on
 *     disk is one somebody could otherwise upload
 *
 * Chrome is what lets the gate answer at all, so the fixture skips — exit 0 and
 * a line saying so — when no browser is found. CI installs none and must not
 * gain a dependency on this test finding one; a machine without Chrome can
 * still run every other gate.
 *
 * Everything happens in a temp copy of scripts/, deleted on the way out.
 *
 * Exits 0 when every assertion passes, 1 when one fails, 2 on bad usage.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { findBrowser } from "./lib/runtime-gate.ts";

const repoRoot = resolve(import.meta.dir, "..");

function usage(): void {
  console.log(
    [
      "Usage",
      "  bun run test:runtime",
      "",
      "  Runs the real package:game over five throwaway builds — one that can",
      "  show ads, one with interstitials disabled in its config, one with",
      "  rewarded ads disabled, one whose game code replaces the interstitial",
      "  call and one whose game code replaces the rewarded call, so no ad state",
      "  ever arrives — and proves the gate passes the first and refuses the rest",
      "  with the reason that path produces, leaving no archive.",
      "  Skips, exit 0, when there is no Chrome or Chromium to run them in.",
      "",
      "Exits 0 when every assertion passes, 1 when one fails, 2 on bad usage.",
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

/** The real SDK, so the ads run Bridge's own advertisement module. */
const BRIDGE = join(repoRoot, "node_modules", "@playgama", "bridge", "dist", "playgama-bridge.js");

const FIXTURE_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Runtime gate fixture</title>
    <script src="playgama-bridge.js"></script>
  </head>
  <body>
    <canvas width="320" height="240"></canvas>
    <script src="game.js"></script>
  </body>
</html>
`;

/** The minimum a build owes the platform: initialize, then game_ready. */
const FIXTURE_GAME_START = `(function () {
  "use strict";

  var bridge = window.bridge;
`;

const FIXTURE_GAME_END = `
  bridge
    .initialize()
    .then(function () {
      return bridge.storage.get(["coins"]);
    })
    .catch(function () {
      /* storage is never allowed to stop the game starting */
    })
    .then(function () {
      bridge.platform.sendMessage("game_ready");
    });
})();
`;

const FIXTURE_GAME = `${FIXTURE_GAME_START}${FIXTURE_GAME_END}`;

/**
 * The same game with no ad integration behind the call: the build replaces
 * showInterstitial with a placeholder as soon as initialize resolves, before it
 * reports ready. Bridge only exposes advertisement once initialised, which is
 * why the assignment sits inside the promise; from then on the object the gate
 * calls is the one the game patched. It loads and reports ready like any good
 * build, and the ad it claims to show never starts — which is precisely what a
 * stub left in a shipped build does to the studio's revenue.
 */
const FIXTURE_GAME_STUBBED_AD = `(function () {
  "use strict";

  var bridge = window.bridge;

  bridge
    .initialize()
    .then(function () {
      // TODO: wire up the real ad call. The placeholder answers the game's call
      // and never asks the platform for anything.
      bridge.advertisement.showInterstitial = function () {};
      bridge.platform.sendMessage("game_ready");
    });
})();
`;

/**
 * The same game with no reward behind the rewarded call: the build replaces
 * showRewarded with a placeholder as soon as initialize resolves, then reports
 * ready. The interstitial is untouched, so the gate drives it, Bridge runs it
 * and this build clears the support flags and the interstitial branch — the
 * plainest proof that the rewarded branch fails on its own. As far as the game
 * can tell the rewarded ad closes and the player is never rewarded, because the
 * platform was never asked.
 */
const FIXTURE_GAME_STUBBED_REWARD = `(function () {
  "use strict";

  var bridge = window.bridge;

  bridge
    .initialize()
    .then(function () {
      // TODO: wire up the real rewarded ad. The placeholder answers the game's
      // call and never asks the platform for anything, so no reward arrives.
      bridge.advertisement.showRewarded = function () {};
      bridge.platform.sendMessage("game_ready");
    });
})();
`;

const CONFIG_OK = `{
  "advertisement": {
    "interstitial": {
      "placements": [{ "id": "level_completed" }]
    }
  }
}
`;

/** An export with the ad type switched off: the build can never be paid. */
const CONFIG_NO_INTERSTITIAL = `{
  "advertisement": {
    "interstitial": {
      "disable": true
    }
  }
}
`;

const CONFIG_NO_REWARDED = `{
  "advertisement": {
    "rewarded": {
      "disable": true
    }
  }
}
`;

type Case = {
  /** Also the build folder's name, and what the report calls it. */
  slug: string;
  config: string;
  /** The build's own game code; the working fixture unless stated. */
  game?: string;
  /** What the gate must say, or null when the build is expected to pass. */
  reason: RegExp | null;
};

const CASES: Case[] = [
  { slug: "ads-work", config: CONFIG_OK, reason: null },
  { slug: "no-interstitial", config: CONFIG_NO_INTERSTITIAL, reason: /does not support interstitials/ },
  { slug: "no-rewarded", config: CONFIG_NO_REWARDED, reason: /does not support rewarded ads/ },
  // Ads are supported, so the gate only finds this one by driving the ad and
  // waiting: the reason has to be the missing close, not a support flag.
  {
    slug: "stubbed-ad",
    config: CONFIG_OK,
    game: FIXTURE_GAME_STUBBED_AD,
    reason: /the interstitial never closed \(states: none\)/,
  },
  // Interstitials still work and both support flags are set, so the only way
  // this one fails is the reward never arriving: the gate has to name the
  // reward, not a support flag or a missing close.
  {
    slug: "stubbed-reward",
    config: CONFIG_OK,
    game: FIXTURE_GAME_STUBBED_REWARD,
    reason: /the rewarded ad closed without rewarding \(states: none\)/,
  },
];

let failures = 0;
let assertions = 0;

function report(name: string, ok: boolean, detail = ""): void {
  assertions += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
  if (ok) return;
  failures += 1;
  for (const line of detail.trim().split("\n").slice(-10)) {
    if (line.trim()) console.log(`      ${line}`);
  }
}

type Run = { code: number; out: string };

const tmp = mkdtempSync(join(tmpdir(), "runtime-gate-"));

function run(args: string[]): Run {
  const result = Bun.spawnSync([process.execPath, join(tmp, "scripts", "package-game.ts"), ...args], {
    cwd: tmp,
    env: { ...process.env, NO_COLOR: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: result.exitCode ?? 1,
    out: `${result.stdout.toString()}${result.stderr.toString()}`.trim(),
  };
}

function writeBuild(slug: string, config: string, game = FIXTURE_GAME): { folder: string; archive: string } {
  const folder = join(tmp, "games", slug);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "index.html"), FIXTURE_HTML.replace("Runtime gate fixture", `Runtime gate fixture — ${slug}`));
  writeFileSync(join(folder, "game.js"), game);
  writeFileSync(join(folder, "playgama-bridge-config.json"), config);
  cpSync(BRIDGE, join(folder, "playgama-bridge.js"));
  return { folder, archive: join(tmp, "out", `${slug}.zip`) };
}

try {
  const browser = findBrowser();
  if (!browser) {
    console.log(
      "\nSKIP  test:runtime — no Chrome or Chromium found, and the ad check needs one to run in.\n",
    );
    process.exit(0);
  }

  if (!existsSync(BRIDGE)) {
    console.error(`\nNo Bridge SDK at ${BRIDGE} — run bun install first.\n`);
    process.exit(1);
  }

  cpSync(join(repoRoot, "scripts"), join(tmp, "scripts"), { recursive: true });
  mkdirSync(join(tmp, "out"), { recursive: true });
  writeFileSync(join(tmp, "releases.json"), `${JSON.stringify({ games: [] }, null, 2)}\n`);

  console.log(`\nThe gate on builds that cannot earn  ${tmp}\n`);

  for (const testCase of CASES) {
    const { folder, archive } = writeBuild(testCase.slug, testCase.config, testCase.game);
    const result = run([folder, "--out", archive]);
    const passed = result.code === 0;
    const kept = existsSync(archive);

    report(
      `${testCase.slug}: the runtime check ${passed ? "passes" : "still passes"}`,
      /^PASS {2}Runtime: Bridge initialises and game_ready fires/m.test(result.out),
      result.out,
    );
    report(
      `${testCase.slug}: the revenue check ${passed ? "passes" : "fails"}`,
      passed ? /^PASS {2}Revenue:/m.test(result.out) : /^FAIL {2}Revenue:/m.test(result.out),
      result.out,
    );

    if (testCase.reason) {
      report(
        `${testCase.slug}: the gate names the ad path that broke`,
        testCase.reason.test(result.out),
        result.out,
      );
      report(
        `${testCase.slug}: the build is refused and its archive deleted`,
        result.code === 1 && !kept && /Deleted the archive/.test(result.out),
        `exit ${result.code}, archive ${kept ? "kept" : "deleted"}\n${result.out}`,
      );
    } else {
      // The states prove the ads ran: a gate that only checked support flags
      // would still print a PASS here, and this is the line that shows it did
      // not.
      report(
        `${testCase.slug}: both ads ran to completion`,
        /interstitial loading → opened → closed/.test(result.out) &&
          /rewarded loading → opened → rewarded → closed/.test(result.out),
        result.out,
      );
      report(
        `${testCase.slug}: the build is packaged for review`,
        result.code === 0 && kept && /Upload this file/.test(result.out),
        `exit ${result.code}, archive ${kept ? "written" : "missing"}\n${result.out}`,
      );
    }
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

if (failures === 0) {
  console.log(`\nA build that cannot show an ad is refused — ${assertions} assertions\n`);
  process.exit(0);
}

console.log(`\nThe revenue gate let something through — ${failures} of ${assertions} assertions\n`);
process.exit(1);

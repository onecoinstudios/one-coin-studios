# Lucky Nines

**Slug:** `lucky-nines`
**Status:** playtesting — staged, awaiting Playgama review
**Last updated:** 2026-11-30

## Hook

A merge board that wipes every ninety seconds, with a permanent unlock track
underneath.

## Core loop

Tap an empty square to drop the next tile. Equal neighbours merge into the next
step of the ladder — 1 · 3 · 9 · 27 · 81 · 243 · 729 · 2187. The clock is the
opponent: the board is wiped at ninety seconds, and the coins made in that run
are banked.

## Session shape

90 seconds per run, starting when the player presses Start (or *Play again*).
The run ends when the clock reaches zero; the overlay offers *Play again*
immediately, so a second run is one tap away. A rewarded ad can extend a
finished run by 30 seconds, once per run.

## Progression

Three things persist through Playgama Bridge Storage, under the keys `coins`,
`best` and `unlocks`: the coin balance, the highest tile ever reached, and the
unlock flags, re-derived from the best tile when a save predates them. The unlock
track is four milestones — 9, 27, 81, 243 — shown under the board, each marked as
soon as the best tile reaches it. Nothing is stored in the browser.

## Monetisation

- Interstitial on `run_over`, after the result overlay is on screen, with
  `minimumDelayBetweenInterstitial: 60`.
- Rewarded on `revive` — "+30s", offered once per run, and hidden when
  `bridge.advertisement.isRewardedSupported` is false.
- Ads are off entirely while `CLID` in `src/games.ts` is empty, which is the
  current state: the page loads no ad SDK and earns nothing.

## State in this repo

- Build in `games/lucky-nines/`, archive `builds/lucky-nines-1.0.0.zip` (113 kB).
- Release `1.0.0` is staged in `releases.json` with `"approval": null`, so
  `dist/` withholds it and the card on `index.html` reads **Playtesting**.
- The headless gate passes it on desktop and on a phone: Bridge initialises,
  `game_ready` fires, and both the interstitial and the rewarded ad complete.

## Risks

- The first-run experience has no tutorial; a merge ladder that triples is quick
  to grasp but the "tap an empty square" input is the whole game.
- Four milestones may be too few to hold a returning player past the first
  session.
- The ninety-second wipe makes a bad run unrecoverable except by the one rewarded
  revive.

## Open questions

- Does the unlock track need a visible reward, or is the badge enough?
- Is a 60-second interstitial delay right for 90-second runs — one ad every two
  runs, or too many?
- What is the first-session retention target before Playgama review, and how is
  it measured without third-party analytics in the build?

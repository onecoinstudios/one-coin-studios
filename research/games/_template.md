# <Game title>

**Slug:** `<slug>` (must match `SLATE` in `src/games.ts`)
**Status:** idea · in development · playtesting · submitted · approved
**Last updated:** YYYY-MM-DD

## Hook

One sentence a stranger repeats to a friend. No genre words, no "reimagined".

## Core loop

What the player does, in order, in one run. Actions, not systems.

## Session shape (90 seconds)

How long a run is, what ends it, and what makes someone start another one
immediately. One-Coin's bar is a 90-second run — short enough for a coffee break —
so a game that needs five minutes to become interesting is a different plan, not
this one.

## Progression

What persists between runs, and why it is worth coming back for. In-game
progress is stored through Playgama Bridge Storage, never browser storage.

## Monetisation

Which ad placements this game would use and when they are allowed to appear.
Playgama's bridge takes named placements (`interstitial`, `rewarded`); the
config is `games/<slug>/playgama-bridge-config.json` and must declare every
placement the game calls. Anything that interrupts a run is a decision, not a
default.

## References

Comparable games, and what specifically is borrowed. Link, name the mechanic,
say what is different here.

## Risks

What would make this fail: a loop that needs a tutorial, a size that breaks the
25 MB deploy budget, an ad placement that punishes the player, art that cannot
be produced on schedule.

## Open questions

-

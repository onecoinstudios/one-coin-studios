# Market Day

**Slug:** `market-day`
**Status:** in development — no build in `games/`, no release in `releases.json`
**Last updated:** 2026-11-30

## Hook

Run one market stall, then buy the street.

## Core loop

The page describes a management loop in days: run one stall, then use what the
day made to buy the street. What a day actually asks of the player — stock,
pricing, serving customers, choosing what to buy next — is not written down in
this repo yet.

## Session shape

One in-game day is a five-minute session. A day is what a session *is*, so the
player can stop at a day boundary without losing the run.

## Progression

The town keeps its state between visits — stock, regulars, grudges. That is the
stated pitch: the interesting part is what a previous day left behind, not a
number that goes up. Where that state lives is decided by the repo's rules, not
by the card: progress goes through Playgama Bridge Storage, never browser
storage, so the same town has to be readable on every platform.

## Monetisation

Nothing is declared yet: there is no `games/market-day/playgama-bridge-config.json`
and no placements to name. The five-minute day is the natural boundary for an
ad, and the card promises nothing about one.

## State in this repo

- On the slate in `src/games.ts` as `market-day`, titled *Market Day*.
- Card on `index.html`: kicker "Cozy management · 5-minute days", badge
  **In development**, link `play/?game=market-day`.
- No build folder, no archive, no release — the play page shows the
  "not public yet" state, and `dist/` carries nothing for it.

## Risks

- A day-based loop still has no build, so the runtime gate has never seen it:
  Bridge initialisation, `game_ready` and both ad types are unproven for this
  game.
- Persistent town state is the whole promise; if it lives in the wrong store it
  breaks platform review and saves vanish between devices.
- Five minutes is long enough that a badly timed interstitial interrupts a
  session rather than bookending it.

## Open questions

- What does the player actually do during a day — stock, price, serve, or all
  three?
- How many days does a run last, and is "buy the street" one goal or a ladder?
- Which placements would this use, and at which day boundary?
- Is the town single-save or per-run, and what resets when a player returns?

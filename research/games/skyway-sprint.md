# Skyway Sprint

**Slug:** `skyway-sprint`
**Status:** prototype — no build in `games/`, no release in `releases.json`
**Last updated:** 2026-11-30

## Hook

One input: tap.

## Core loop

A one-thumb runner: tap is the only control. What a tap does — jump, dash,
switch lane — is not specified in this repo; only that the whole game is played
with one input.

## Session shape

A run is a course, and there is a new one every day. The daily reset is the
session boundary: the board clears at midnight, so a run is measured against
today's course and today's ghosts rather than an endless accumulation.

## Progression

Two things are promised: ghost replays of your own runs, and a board that resets
at midnight. Ghosts imply a recorded run replayed against a course; the board
implies a daily comparison rather than a permanent climb. Any stored data —
personal best, ghost data, streaks — follows the repo's rule and goes through
Playgama Bridge Storage, never browser storage.

## Monetisation

Nothing declared: no `games/skyway-sprint/playgama-bridge-config.json`, no
placements. A daily runner has obvious reward moments (a failed run, a new
course), but the card promises nothing and no config exists.

## State in this repo

- On the slate in `src/games.ts` as `skyway-sprint`, titled *Skyway Sprint*.
- Card on `index.html`: kicker "One-thumb runner · daily tracks", badge
  **Prototype**, link `play/?game=skyway-sprint`.
- No build folder, no archive, no release — the play page shows the
  "not public yet" state, and `dist/` carries nothing for it.

## Risks

- No build exists, so the gate has never run: Bridge, `game_ready`, interstitial
  and rewarded are all unproven for this game.
- "A new course every day" needs a way to generate or select courses without a
  server; nothing in this repo provides one.
- Ghost replays and a midnight board both need stored data that survives a
  platform change of device.
- One input can be too little: if tapping has one meaning, difficulty has to
  come from course design alone.

## Open questions

- What does a tap do, and is there any second interaction (hold, double tap)?
- Are courses authored, generated from a daily seed, or shipped as a set?
- What is stored for a ghost — input timings, positions, or a replay file — and
  how large can it get inside the 25 MB deploy budget?
- Where does the daily board live without a backend, and whose board is it?

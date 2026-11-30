# Playgama submission and review

**Platform / channel:** Playgama catalog, uploaded through developer.playgama.com
**Last checked:** 2026-11-30
**Source:** https://wiki.playgama.com/playgama/submitting-a-game and https://wiki.playgama.com/playgama/game-requirements

## What it says

- Games are added by uploading a **ZIP archive** through the developer account
  ("Add Game"); the "main technical requirement is Playgama Bridge SDK
  integration".
- **"The archive root must contain `index.html`"** and **"the total game size
  inside the archive must not exceed 300 MB"**.
- The upload form asks for title (2–4 words, matching the game), engine,
  description, how-to-play, supported devices, screen orientation, features,
  languages, media and distribution to partner platforms. Declared features are
  checked individually — the requirements list numbers such rules (e.g. 1.1.3)
  so they can be cited to the moderation team.
- Before submitting, **"Test Game"** opens the QA Tool to test against platform
  requirements; **"Submit Game"** then sends the build for moderation.
- Timing, in the wiki's words: **"Publishing on Playgama usually takes 1-5
  business days if there are no issues; partner platforms can take up to 2
  weeks."** The first game also gets a moderation chat.
- Requirements apply to every upload — first build, update, and Sandbox. Sandbox
  skips moderation, **"but a Sandbox game reaches the main catalog only through
  moderation"**. After a change, the new archive must pass moderation again
  before users see it.
- Passing moderation does not confirm legal compliance or third-party rights.

## What it changes for us

- The archive `package:game --release` writes is already the required shape:
  `index.html` at the root, `playgama-bridge-config.json` and the vendored SDK
  beside it, four files, ~400 kB — far inside 300 MB.
- Our headless gate stands in for "Test Game" locally (Bridge initialises,
  `game_ready`, interstitial and rewarded complete, desktop and phone); it is
  not the QA Tool, so the first real upload still needs "Test Game" in the
  console.
- Review time is the reason the first-deploy window is dated: the site must be
  live before the console and Playgama can open anything.
- Approval is not machine-readable from here. We record what the console shows
  as `approval.reference` in `releases.json`, and the card only claims a build
  once that record exists (`check:cards` enforces the pairing).
- A future update means a **new version folder and a new archive**, then a new
  approval before the new build is served — the same path as the first release.

## What is still unknown

- Whether the ad console's `ads.txt` seller line or domain verification is
  required before or after a game can be submitted; the submission page does not
  mention either.
- Whether the Playgama MCP server counts as a catalog submission or only a
  Sandbox publication — it advertises Sandbox publishing without moderation.
- Typical review time for *this* account, and whether a first game really needs
  a chat before anything is queued.
- What the QA Tool checks that our gate does not (it may cover display, device
  and stability rules from the numbered requirements).

## Follow-ups

- [ ] Upload `builds/lucky-nines-1.0.0.zip` through "Add Game", run "Test Game",
      then "Submit Game", and keep the console record it returns.
- [ ] On approval: `bun run package:game games/lucky-nines --approve 1.0.0 --reference "<console id>"`,
      then set the card to `status-live` / "Play now".
- [ ] Read `game-requirements/platform-specific-requirements` before opting into
      partner distribution on the upload form.

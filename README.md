# One-Coin Studios

A static studio site, published to GitHub Pages from `dist/`. The games are
Playgama exports served from `public/builds/<slug>/<version>/`; nothing else is
a backend, and no build reaches a player until Playgama has approved it.

Game briefs and market notes live in `research/` — plain Markdown beside the
games they describe. Research is not deployed: only `index.html`, `play/` and
`public/` are built, and `research/` is excluded from the page routes.

```
bun install
bun run dev          # vite dev server, serves staged builds too
bun run check:all     # every check CI runs, in CI's order
bun run build        # tsc + vite + prune dist/ to approved builds
```

Needs Bun and Chrome/Chromium for the runtime gate (`CHROME_PATH` to point at a
specific one).

`bun run dev` also serves the Bridge test build from `games/test-build` at
`play/?game=test-build`. It is dev-only: it has no release in `releases.json`, so
it never reaches `public/builds/`, the CI gate or a deploy — `test:play-ads`
stages its own copy in a throwaway site.

## Adding a game

1. Unzip the Playgama export into `games/<slug>/`: `index.html` at the folder
   root, `playgama-bridge-config.json` beside it, no external URLs and no
   browser storage in the game's own files.
2. Add `{ slug, title }` to `SLATE` in `src/games.ts`.
3. Add a card to `index.html`: `<article class="game">` with a
   `play/?game=<slug>` link and a `<p class="status">` badge. Until a release is
   approved the badge must not carry `status-live`; once one is, it must carry
   `status-live` and wording like "Play now" — `check:cards` fails both ways.
4. `bun run check:cards`.

## Release: stage it, don't deploy it

```
bun run package:game games/<slug> --release 1.0.0
```

This runs the static checks, then loads the build in headless Chrome as a fake
Playgama platform: Bridge must initialise, the game must send `game_ready`, and
an interstitial and a rewarded ad must both run to completion. The gate fails if
either errors, never opens or closes, never reaches the platform, or the game
throws while the ad is up — mock would have answered "not supported" and let a
broken advertising path through to review. It then copies the build to the
immutable `public/builds/<slug>/1.0.0/` and records its content digest and
archive hash in `releases.json`. The archive to submit is written to
`builds/<slug>-1.0.0.zip` (gitignored). A released folder is never edited — a
fix is `1.0.1`. Commit `public/builds/` and `releases.json`.

Before it archives anything, `--release` refuses a build that would push `dist/`
past the 25 MB deploy budget: approving the build is what adds its bytes to the
site, so an over-budget game is stopped here instead of at the end of CI. The
report shows the page shell, the approved games and this build's share. The cap
is fixed in `scripts/lib/size-budget.ts`; it is not a flag, because quietly
raising it for one title is how a site stops loading on a phone.

The build is staged, not live: `dist/` and the play page leave unapproved
releases out.

## Submit to Playgama

Upload `builds/<slug>-1.0.0.zip` to your Playgama channel and put it through
review. The site does not change while that happens.

## Approve

```
bun run package:game games/<slug> --approve 1.0.0 --reference <console id or review email>
```

Records the approval against that version and points `active` at it. The
reference is required: `--approve` refuses to write an approval it cannot trace,
and `check:builds` then refuses a ledger where two releases share one reference,
where the date precedes the release, or where the string is a fixture or
placeholder. Then make
the card claim it (`status-live`, e.g. "Play now") and push — the deploy carries
only approved builds, and the play page loads the pinned one.

## Roll back

```
bun run package:game games/<slug> --pin 0.9.0
```

`--pin` moves the page to an earlier approved release and refuses a staged one.
`dist/` carries every approved version, so a rollback ships no new game bytes.

## First deploy: the Pages address, then a dated window

GitHub Pages gives this repo an address the moment the workflow publishes it —
`https://onecoinstudios.github.io/one-coin-studios/` — and that address is the
first deploy's target. `check:monetization` treats it as a real site with a real
deployable origin, but not as one that can earn: no ad platform can verify a
`github.io` hostname for your account, so it stays deferred until you own a
domain. The seller line in `ads.txt` only exists after the ad console verifies
the domain, and it verifies the domain by loading the live site — so the order
is fixed, and the check enforces it:

1. **Address.** Without a `CNAME` (or `CUSTOM_DOMAIN`) the site deploys on the
   Pages hostname. Commit `CNAME` with the bare hostname when you own one, and
   Pages moves there.
2. **Window.** Commit `monetization-bootstrap.json`:

   ```json
   { "deadline": "2026-12-15", "reason": "waiting on the ad console to verify the domain" }
   ```

   The deadline must be at most 21 days out and the reason must say what is
   awaited. That deploy goes live with the ad SDK off and no seller declared: it
   exists to give the console and Playgama a URL they can open, and it covers a
   pending custom domain along with `ads.txt` and the channel id. It earns
   nothing, and the Actions log carries a warning on the run that used it.
3. **Verify, then write.** Verify the domain in the ad console and commit
   `public/ads.txt`:

   ```
   google.com, pub-<your publisher id>, DIRECT, f08c47fec0942fa0
   ```

   Create the Playgama channel and paste its id into `src/games.ts`
   (`export const CLID = "…"`).
4. **Close the window.** Delete `monetization-bootstrap.json`. Every later
   deploy must print "The deploy can earn".

What a window never covers: a repo with no Pages address to publish at all, a
`CNAME` that is wrong (a `github.io` hostname, a URL, a placeholder), an
`ads.txt` that exists but is wrong (placeholder id, comments only, bad relation,
bad tag id), a placeholder `CLID`, an expired deadline, one past the cap, or a
leftover window after everything is set. "Not obtained yet" is the only
deferrable state, so the bootstrap cannot become where a placeholder lives.

## What runs on every push to `main`

| step | proves |
| --- | --- |
| `check:games` | every build folder is submittable (Bridge runs in Chrome at desktop size, then as a phone — viewport, touch and user agent — and both ads complete in each) |
| `test:approval` | a staged build cannot reach `dist/`, `--pin` or the page |
| `test:gate-cache` | a skipped browser pass is keyed on the build and the gate |
| `test:runtime` | a build whose interstitial or rewarded ad cannot complete on desktop or on a phone is refused (skips without a browser) |
| `test:play-ads` | the built play page gives the game `platform_id=standalone` and the wrap host the channel id, game id and frame origin, then falls back to a plain playable frame when either script fails (skips without a browser) |
| `test:dev` | the dev server's play page mounts the dev-only build from `games/` on the mock platform, with no console warnings or errors (skips without a browser) |
| `test:bootstrap` | the first-deploy window expires, caps and refuses on its own |
| `test:help` | every command still prints `--help`/`-h` and refuses options it does not know |
| `check:builds` | released builds still match their recorded digests, and each approval is a real record — unique, dated on or after its release, never a placeholder |
| `test:approvals` | a shared approval reference, one dated before its release, or a fixture/placeholder reference is refused |
| `check:cards` | the page's cards match the slate, the pin and the ledger — an approved release whose slug is not on the slate fails |
| `check:research` | every `research/games/` brief is named after a slate slug, every `research/market/` note carries a real `Last checked` date and a source link, and nothing under `research/` can become a page (`public/research` and stray HTML fail) |
| `test:cards` | an approved release off the slate is refused, a staged one is not, and the checked-in page still passes |
| `test:published` | an approved build, its assets and the Bridge config beside it resolve under `/one-coin-studios/` **and** at `/` for a custom domain, and `ads.txt` stays absent (synthetic approval in a temp copy) |
| `check:monetization` | the deploy can earn: domain, `ads.txt`, `CLID` |
| `check:size` | `dist/` fits the fixed 25 MB budget (`--release` enforces the same number first) |

The workflow then rewrites `https://example.com` to the real origin, writes
`dist/CNAME`, prunes `dist/` to approved builds and publishes. Pages must be set
to deploy from **GitHub Actions** (Settings → Pages) once, by hand.

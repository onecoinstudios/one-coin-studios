# One-Coin Studios

A static studio site, published to GitHub Pages from `dist/`. The games play
through Playgama's Partners embeds, configured in `src/games.json`; a separate
lane can serve a Playgama-approved export from `public/builds/<slug>/<version>/`.
Nothing else is a backend, and no self-hosted build reaches a player until
Playgama has approved it.

Game briefs and market notes live in `research/` — plain Markdown beside the
games they describe. Research is not deployed: the site is five page folders
(`index.html`, `games/`, `studio/`, `contact/`, `play/`) plus `public/`, and
`research/` is excluded from the page routes.

A sixth entry, the root `404.html`, is what Pages serves for any missing path.
It is a build entry rather than a file in `public/` so it gets the bundled
stylesheet and base-prefixed links: a verbatim copy could name neither, and it
is served at whatever depth the visitor mistyped. `check:404` reads the built
file and fails if any URL on it is relative, drops the base, or points at a page
the build does not emit.

```
bun install
bun run dev          # vite dev server, serves staged builds too
bun run check:all     # every check CI runs, in CI's order
bun run build        # tsc + vite + prune dist/ to approved builds
```

Needs Bun and Chrome/Chromium for the runtime gate (`CHROME_PATH` to point at a
specific one).

## Pages

Every route is a real file at its own URL, so no host needs rewrite rules:

| route | file | what it is |
| --- | --- | --- |
| `/` | `index.html` | studio introduction, the slate as a teaser, and the playtest call to action |
| `/games/` | `games/index.html` | the full data-driven grid, with the in-page game player |
| `/studio/` | `studio/index.html` | how the studio works: the three principles and the desk |
| `/contact/` | `contact/index.html` | playtest builds, publishing and press enquiries |
| `/play/` | `play/index.html` | the game shell, `?game=<slug>`, `noindex` |

Each page carries its own copy of the header and footer (there is no template
engine, and a build-time include would be one more thing to keep working), and
loads `src/site.ts` for the stylesheet and the mobile menu. Adding a page is a
directory with an `index.html`: the discovery in `scripts/lib/page-routes.ts`
turns it into a route on the next build, and `check:brand` checks its icons from
that same list — no second list to keep in sync.

`bun run dev` also serves the Bridge test build from `games/test-build` at
`play/?game=test-build`. It is dev-only: it has no release in `releases.json`, so
it never reaches `public/builds/`, the CI gate or a deploy — `test:play-ads`
stages its own copy in a throwaway site.

## Brand assets

The header mark, tab icon, touch icon and manifest icons are all cut from
`public/brand/one-coin-logo.webp` — nothing else supplies them. Regenerate the
set with `bun run build:brand` (needs Python 3 with Pillow); it clips the coin
mascot to its own rim, writes the six files, and compresses the 512px mark on
the way out, from about 160 kB down to about 84 kB. That 512px mark is only for
the manifest's icon entry; each place the page draws it requests a copy cut to
its display size instead — `one-coin-mark-64.png` for the 32px header (about
4.8 kB) and `one-coin-mark-144.png` for the 72px empty-state badge on the play
page — rather than pulling the 84 kB download for pixels nobody sees. A file that lands over its
budget in `scripts/lib/brand-budgets.json` is refused, and `check:brand`
re-checks the committed files on every push, so a hand export cannot quietly
put the heavy version back. The run also stamps the logo's SHA-256 into
`scripts/lib/brand-source.json`; replace `one-coin-logo.webp` without
regenerating and `check:brand` fails, rather than shipping icons cut from the
old artwork.

## Adding a game to the showcase

The grid on `/games/` is generated from `src/games.json`; adding a game is one
entry and its thumbnail, with no markup, style or script change. The home page's
lineup reads the same file.

1. Publish the game on Playgama with a web build that integrates the Playgama
   Bridge — the ads inside the game come from it.
2. In the Playgama Partners dashboard, copy the game's embed URL and confirm it
   contains `clid=`. That parameter is the commission; the site refuses an embed
   without one rather than play the game unpaid.
3. Optional: give the game a Playgama Wrap domain and copy its URL for the
   full-screen link.
4. Add the entry to `src/games.json`:

   ```json
   {
     "title": "Game name",
     "slug": "game-name",
     "tagline": "One sentence for the card.",
     "thumbnail": "games/game-name.jpg",
     "embedUrl": "https://…?clid=…",
     "wrapUrl": ""
   }
   ```

   Put the thumbnail in `public/games/`. Leave `embedUrl` blank while the game
   is in development: the card says "Coming soon" with no Play button, and no
   placeholder or guessed URL is ever used. `bun run check:showcase` refuses an
   embed that is not https, has lost its `clid`, or is the public playgama.com
   page, and `bun run build` runs the same check before Vite.
5. On the live site, open the game from its card, trigger an ad if the game
   offers one, then close the player. Closing sets the frame to `about:blank`,
   so the game and its audio stop; fullscreen works from the player bar.
6. A day or two later, confirm plays appear under your `clid` in the Partners
   dashboard.

A card's iframe is created on the click, never on page load, so nothing is
requested from Playgama until someone presses Play now. The frame is not
sandboxed and allows autoplay, fullscreen and gamepad.

Self-hosting a build is a separate, optional lane for games Playgama has
approved but not embedded: unzip the export into `games/<slug>/`, add it to
`SLATE`, and follow the release and approve sections below. Those cards get a
Play link automatically once `releases.json` records the approval. The play
page is the host page Playgama's [Deploy by
yourself](https://wiki.playgama.com/playgama/guides/deploy-a-game-on-your-own-domain/deploy-by-yourself)
guide describes: `?platform_id=standalone` on the frame, the ads SDK then
`wrap-host.v1.js` in that order, and `init` with the channel id, game id and the
frame's own origin. Without a channel id in `src/games.ts` there is no host to
answer Bridge, so the build runs on its mock platform and ads stay off.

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
placeholder. The card follows the ledger: an approved build gets a Play now
link to its play page, so there is no badge to edit by hand. Push, and the
deploy carries only approved builds.

## Roll back

```
bun run package:game games/<slug> --pin 0.9.0
```

`--pin` moves the page to an earlier approved release and refuses a staged one.
`dist/` carries every approved version, so a rollback ships no new game bytes.

## Playgama ads need a channel id, not a domain

The game's ads are Playgama's: the build calls the Bridge's `interstitial` and
`rewarded` placements, and on Playgama's own pages Playgama supplies the ad
context. A game with a Partners embed (below) is played that way and needs
nothing here. For a game without one, the self-hosted lane loads Playgama's ad
SDK and wrap host only when `CLID` in `src/games.ts` holds your partner channel
id; while it is empty the page still plays the game, with ads off and no
third-party scripts.

`check:monetization` watches exactly that switch. An empty id is reported as
**OFF** and the deploy is allowed — the game is playable, ads simply do not run.
A well-formed id passes and names the channel the ads will be attributed to. A
placeholder or malformed id fails, because it would load an SDK that cannot
attribute an impression.

### Partners embeds are the default

**TODO:** all three entries in `src/games.json` currently have an empty
`embedUrl`, so their cards say "Coming soon". Paste the Partners URL (with
`clid`) for each game when you have it — nothing else needs to change.

Paste a game's embed URL from the Playgama Partners dashboard into its entry in
`src/games.json` — the same file the cards read:

```json
{ "slug": "lucky-nines", "embedUrl": "https://…?clid=…" }
```

The card then opens a modal that frames that URL **verbatim** — the `clid` and
every other query parameter stay as issued — with
`allow="autoplay; fullscreen; gamepad"` and `allowfullscreen`, and no `sandbox`
attribute, so Playgama's ads keep running. No game file is copied into this
repo; Playgama serves the build. A URL that is not https or has lost its `clid`
is refused rather than played unpaid, and the game keeps using its approved
self-hosted build until a valid embed is pasted in. `check:showcase` and
`test:embeds` guard the rules, and `/play/?game=<slug>` uses the same URL.

A custom domain and a root `ads.txt` belong to Playgama Ad's separate
self-hosted earning programme (publisher id, Google Ad Exchange, payouts), which
this site does not use. They are not needed for the ads in the game, so they are
not gated: commit `CNAME` (or set `CUSTOM_DOMAIN`) when you have a domain and
Pages moves there, and the workflow's origin rewrite follows it.

## What runs on every push to `main`

| step | proves |
| --- | --- |
| `check:games` | every build folder is submittable (Bridge runs in Chrome at desktop size, then as a phone — viewport, touch and user agent — and both ads complete in each) |
| `test:approval` | a staged build cannot reach `dist/`, `--pin` or the page |
| `test:gate-cache` | a skipped browser pass is keyed on the build and the gate |
| `test:runtime` | a build whose interstitial or rewarded ad cannot complete on desktop or on a phone is refused (skips without a browser) |
| `test:play-ads` | the built play page gives the game `platform_id=standalone` and the permissions Playgama's standalone guide lists, hands the wrap host the channel id, game id and frame origin, and falls back to a plain playable frame when either script fails (skips without a browser) |
| `test:dev` | the dev server's play page mounts the dev-only build from `games/` on the mock platform, with no console warnings or errors (skips without a browser) |
| `test:help` | every command still prints `--help`/`-h` and refuses options it does not know |
| `check:builds` | released builds still match their recorded digests, and each approval is a real record — unique, dated on or after its release, never a placeholder |
| `test:approvals` | a shared approval reference, one dated before its release, or a fixture/placeholder reference is refused |
| `check:showcase` | `src/games.json` can render cards: required fields, a thumbnail on disk, unique slugs, an https embed with a `clid`, no public playgama.com page, and a card for every approved release |
| `test:showcase` | an embed with no `clid`, the public game page, a missing thumbnail, a duplicate slug and an http wrap URL are each refused, and the checked-in file passes |
| `test:published` | an approved build, its assets and the Bridge config beside it resolve under `/one-coin-studios/` **and** at `/` for a custom domain, each shape answers a missing path several segments deep with the branded not-found page whose URLs are rooted at that base and resolve, and `ads.txt` stays absent (synthetic approval in a temp copy) |
| `test:embeds` | a Playgama Partners embed URL is framed verbatim — every query parameter kept — only when it is https with a non-empty `clid`, and the frame allows autoplay/fullscreen/gamepad with no `sandbox` |
| `check:brand` | the mark, its 64 and 144px page copies, the favicons, touch icon and manifest all exist at the pixel size they are used at, each page draws the mark from the copy cut for its display size (never the 512px manifest icon), alpha survives where it matters, the mark is the only 512px asset, no file has outgrown `scripts/lib/brand-budgets.json`, and the logo still matches the hash recorded when the set was generated |
| `test:origin` | the deploy's rewrite of `https://example.com` to the real Pages origin replaces every canonical, OG, JSON-LD, `sitemap.xml` and `robots.txt` URL, refuses a placeholder it missed, and is idempotent (temp fixture + a copy of `dist/`) |
| `check:monetization` | Playgama ads can run: the channel id is well formed, or reported off while it is empty (no domain or `ads.txt` is needed) |
| `check:404` | the built not-found page sits at the publish root, every URL on it is absolute and carries the deploy's base so it works at any depth, each one resolves inside `dist/`, and the pages it links to are pages the build emits |
| `test:links` | every internal link and asset URL on every built page resolves, and every anchor names a real `id` (on the page itself, or on the page a fragment points into), so a renamed route fails from each page's nav, not only the page that changed |
| `check:size` | `dist/` fits the fixed 25 MB budget (`--release` enforces the same number first) |

The workflow then rewrites `https://example.com` to the real origin, writes
`dist/CNAME`, prunes `dist/` to approved builds and publishes. Pages must be set
to deploy from **GitHub Actions** (Settings → Pages) once, by hand.

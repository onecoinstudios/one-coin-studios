# Playgama advertising requirements, placements and ads.txt

**Platform / channel:** Playgama Bridge ad rules (game moderation) and Playgama Ad (self-hosted earning)
**Last checked:** 2026-11-30
**Source:** https://wiki.playgama.com/playgama/game-requirements/advertising-requirements · https://wiki.playgama.com/playgama/bridge-sdk/api/advertisement/interstitial · https://wiki.playgama.com/playgama-ad/getting-started/ads-txt

## What it says

### Ad rules the moderation team applies (numbered, 2.x)

- **2.1.1** No third-party advertisers at all — "ads are displayed only through
  the Playgama Bridge".
- **2.1.2** The game shows interstitials; **2.1.3** they appear "during logical
  pauses — between levels, after the game ends, after pressing pause — and never
  interrupt active gameplay".
- **2.1.6** During an interstitial or rewarded video the game's sound and
  gameplay pause, and the game "continues where it was"; **2.1.7** if an ad fails
  to load, the game continues normally.
- **2.2.1–2.2.3** Rewarded ads are opt-in from a button that names the ad and the
  reward, can always be declined, and grant only a bonus.
- **2.2.4** A recovery reward — "an extra life, a revive, a continue, extra moves
  or extra time — is offered at most once per attempt".
- **2.2.5** The reward is granted only for an ad watched to the end, and matches
  what the button promised.
- **2.3** Only Bridge banners (sticky/advanced); custom RTB and full-screen
  banners are prohibited. **2.4** payments only through the Bridge payments
  module. **2.5** no real-money winnings, stores or gambling.

### Placement configuration (Bridge)

Interstitial settings live under `advertisement` in the build's
`playgama-bridge-config.json`:

```json
{ "advertisement": {
    "minimumDelayBetweenInterstitial": 60,
    "interstitial": { "disable": false, "placements": [ { "id": "level_completed" } ] } } }
```

- The delay defaults to **60 seconds** and the SDK tracks it internally: "leave
  them as they are unless the platform asks otherwise… do not keep your own
  timer: if the call comes too early, the Bridge skips it (the state becomes
  `failed`) and the game continues."
- `showInterstitial(placement)` takes an optional placement id; `disable: true`
  turns interstitials off entirely (and a game that can show no interstitial
  "can never be paid for an ad").
- States are `loading`, `opened`, `closed`, `failed`; muting and pausing should
  come from the universal `AUDIO_STATE_CHANGED` / `PAUSE_STATE_CHANGED` events
  rather than per-ad handlers.

### ads.txt and the channel id (Playgama Ad, self-hosted)

- A `playgama_clid` (shape `p_xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`) is copied
  from the profile at `widgets.playgama.com` and "must be passed during
  initialization of the Ad SDK, so statistics are attributed correctly".
- ads.txt "must be live before we can submit your domain to Google Ad Exchange
  and other partners for approval". Most premium demand, "including Google Ad
  Exchange, will not bid on inventory from domains without a valid ads.txt".
- The file must be at the **root of the domain** (`example.com/ads.txt`, never a
  subdirectory), declares `OWNERDOMAIN=…`, a Google `DIRECT` line with your
  publisher id, and a Playgama line using the clid:
  `playgama.com, p_xxxxxxxx-…, DIRECT`. "The required ads.txt entries are
  actively being updated. Contact your account manager to receive the complete
  and current list."
- Onboarding runs Order Form → MCM connection → clid → ads.txt → **domain
  approval by Playgama/Google** → Ad SDK integration and testing → CMP/consent
  → go live, "typically a couple of days" once accepted.

## What it changes for us

- The Lucky Nines build already follows the 2.x rules: interstitial on
  `run_over` (after the result is on screen, not mid-run), rewarded revive
  gated to once per run (2.2.4), reward granted only on the `rewarded` state
  (2.2.5), and pause/audio taken from the platform events (2.1.6). The config
  declares both placements with the default 60-second delay.
- No custom ad timer exists in the game, which is what the docs ask for: an
  early call is skipped by the Bridge, not queued.
- ads.txt at the domain root is impossible on the project Pages address — the
  site is served under `/one-coin-studios/`, and a `github.io` hostname is not a
  domain you can declare. That matters only for self-hosted payouts: the Playgama
  ads inside the game run through the channel id, so this repo gates that id and
  leaves the domain and ads.txt to whoever joins the earning programme.
- The earn gate's CLID slot (`src/games.ts`) expects the `p_…` channel id that
  Playgama Ad attributes revenue to; empty means the play page loads no ad SDK,
  which the gate reports rather than hides.
- Digital advertising ids (a Google publisher id) are console-issued: nothing in
  the repo may invent one, and none is needed for the ads in the game — only for
  the self-hosted earning programme.

## What is still unknown

- Whether the `p_…` clid from `widgets.playgama.com` (Playgama Ad) is the same
  value as the "partner channel id" the developer console shows for a published
  game — the docs describe them in different places and the repo has one slot.
- Which ads script version self-hosted standalone should load: the docs say
  "v0.2 is still supported, but new integrations should use v0.3" with
  `?clid=`, while `src/play.ts` loads the v0.2 ads script and the v1 wrap host.
- Whether a CMP (consent) is required for our own site or only for partners
  embedding Playgama's catalogue.
- The exact, current ads.txt line list for a domain — the page says to ask an
  account manager, so it cannot be copied from the wiki.
- Whether Google's domain review needs the site live for days or only to answer
  `ads.txt` and a crawl.

## Follow-ups

- [ ] When the Playgama Ad account exists: copy the `p_…` clid into
      `src/games.ts`, then confirm which console value the developer channel id
      is before trusting the two to be the same.
- [ ] Ask the account manager for the current ads.txt lines and commit them to
      `public/ads.txt` once a custom domain serves the site at its root.
- [ ] Re-read the v0.2-vs-v0.3 ads script note before changing `src/play.ts`; the
      gate pins the current scripts and would need updating with the page.

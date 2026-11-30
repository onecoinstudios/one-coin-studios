# Research

Game briefs and market notes, as plain Markdown, kept beside the games they
describe. Nothing here is built or published: the site is generated from
`index.html`, `play/` and `public/`, and `research/` is excluded from the page
routes so a stray file here can never become a URL.

## What belongs here

| Path | What it holds |
| --- | --- |
| `research/games/<slug>.md` | one brief per game on the slate — the idea, the loop, what it earns, what could go wrong |
| `research/market/<topic>.md` | platform requirements, competitor notes, channel research, each with the date it was checked and a link to the source |

## What does not belong here

- **Builds.** A game's files live in `games/<slug>/`; nothing in `research/` is
  ever packaged or released.
- **Marketing copy.** Player-facing words are the cards in `index.html`; a brief
  can draft them, but the page is the source of truth and `check:cards` reads it.
- **Decisions disguised as findings.** Anything that changes the slate, a
  release, or the pricing gets written as a commit (or in `README.md`), not left
  in a note nobody re-reads.

## Rules

- `research/games/<slug>.md` must use the slug from `SLATE` in `src/games.ts`,
  so a brief and its game can be found from either side. A game with no brief is
  fine; a brief with an invented slug is not.
- Market notes carry **`Last checked: YYYY-MM-DD`** and a **source** link, because
  platform terms change and an undated note quietly becomes wrong.
- Say what is known and what is not. Open questions are a section in the
  template on purpose — an empty one is more useful than a guess.
- No secrets, no API keys, no account credentials. Playgama's channel id lives in
  `src/games.ts`; ad-console values live in `public/ads.txt` when they exist.

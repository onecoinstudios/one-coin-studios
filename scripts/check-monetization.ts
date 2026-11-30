#!/usr/bin/env bun
/**
 * check:monetization — a site that cannot earn must not deploy, except once.
 *
 *   bun run check:monetization
 *
 * Every other guard here checks that the site is *correct*: builds are
 * submittable, releases are immutable, only approved games are deployed, the
 * cards match the slate, the artifact fits. None of them checks that the site is
 * *paid*, and all three monetization inputs fail silently:
 *
 *   CNAME / CUSTOM_DOMAIN  absent -> Pages serves a github.io address nobody can
 *                          verify with an ad platform, and no ads.txt is served
 *                          for a domain that was never configured
 *   public/ads.txt         absent -> the site declares no ad seller, so a buyer
 *                          has nothing to authorise serving against
 *   CLID in src/games.ts   empty  -> the play page loads no ad SDK at all, by
 *                          design: playable, ads off, earning nothing
 *
 * Each one is a line of configuration away from being right, which is why they
 * get skipped — and a site in that state looks exactly like a finished one.
 *
 * Why the first deploy has to be an exception. The seller line in ads.txt only
 * exists once the ad console has verified the domain, and the console verifies
 * the domain by loading the live site; Playgama likewise reviews a channel
 * against a URL it can open. A gate that demands ads.txt before the first deploy
 * can never be satisfied: the site waits offline for a file that only an online
 * site can produce. So the order is fixed, and this check enforces the order:
 *
 *   1. Address. The site is published somewhere either way: a CNAME (or
 *      CUSTOM_DOMAIN) when you own one, otherwise the Pages address GitHub
 *      assigns this repo. That assigned address is enough to open the site and
 *      hand Playgama a URL to review; it is not enough to earn, because no ad
 *      platform can verify a github.io hostname for your account.
 *   2. First deploy. Allowed with the custom domain, ads.txt and CLID still
 *      missing, but only while monetization-bootstrap.json declares a deadline
 *      and a reason. That deploy puts the site on the assigned address with the
 *      ad SDK off; it earns nothing, and the log says so.
 *   3. Verification, then the sell. Domain verified -> publisher id -> ads.txt;
 *      Playgama channel -> CLID. Both committed, window deleted, and every later
 *      deploy is held to the full standard.
 *
 * The window is a dated file rather than a flag because a flag is a permanent
 * permission: one commit away from being forgotten, after which the site earns
 * nothing for a year and every check stays green. A deadline fails the deploy by
 * itself; it may be at most 21 days out, so extending it means writing a new
 * date in a new commit where the change is visible.
 *
 * What a window never covers: a malformed domain, a malformed ads.txt, a
 * placeholder publisher id, a placeholder channel id, or a repo with no Pages
 * address at all. It defers exactly one state — "not obtained yet" — and
 * anything already written is
 * held to the finished-site standard, so a bootstrap deploy cannot become the
 * place a placeholder quietly lives until someone notices.
 *
 * The three findings are reported separately rather than as one verdict,
 * because "set CLID" and "buy a domain" are different tasks with different
 * owners, and a single "monetization is not configured" would not say which one
 * is left.
 *
 * What it does not do: verify the domain resolves, that the seller id belongs to
 * you, or that ads actually fill. Those need the network and your ad console;
 * this only proves the deploy carries what a platform needs to look at.
 *
 * Exits 0 when nothing is blocked — everything set, or an active window covering
 * what has not arrived yet — 1 when something is blocked, 2 on bad usage.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

import { CLID } from "../src/games.ts";

const CNAME_FILE = "CNAME";
const ADS_FILE = "public/ads.txt";
const CLID_FILE = "src/games.ts";
const BOOTSTRAP_FILE = "monetization-bootstrap.json";

/** How far ahead a window may be declared. Long enough for a review, too short to forget. */
const BOOTSTRAP_MAX_DAYS = 21;

const DAY_MS = 86_400_000;
const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const paint = (code: string) => (text: string) => (useColor ? `\u001b[${code}m${text}\u001b[0m` : text);
const red = paint("31");
const green = paint("32");
const yellow = paint("33");
const dim = paint("2");
const bold = paint("1");

type Finding = {
  label: string;
  ok: boolean;
  /** What is true on disk right now, in one line. */
  detail: string;
  /** What to do about it. Only set when ok is false. */
  fix?: string;
  /** "missing" is the one state a window may defer; "invalid" never is. */
  state?: "missing" | "invalid";
  /** Set when an active window covers this finding for now. */
  deferred?: { until: string; reason: string; daysLeft: number };
};

/** A hostname: labels of letters, digits and inner hyphens, at least one dot. */
const HOSTNAME = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** Values that read as configuration but are not: the shape of a placeholder. */
const PLACEHOLDER = /^(?:x{4,}|0{4,}|(?:pub-|p_)(?:x+|0+)|your[-_ ].*|example.*|placeholder.*|todo.*|tbd)$/i;
const PLACEHOLDER_DOMAIN = /(?:^|\.)(?:example\.(?:com|org|net)|yourdomain\.[a-z]+|domain\.(?:com|tld))$/i;

const DOMAIN_FIX = `put your domain alone on one line of ${CNAME_FILE} at the repo root (no scheme, no path):\n  printf '%s\\n' your-domain.com > ${CNAME_FILE}`;
const DOMAIN_FIX_DEFAULT = `${DOMAIN_FIX}\nor buy a domain and point it at Pages, then commit it — the assigned github.io\naddress deploys today but no ad platform can verify it`;
const ADS_FIX = `create ${ADS_FILE} with the seller line from your ad console, one record per line:\n  google.com, pub-<your publisher id>, DIRECT, f08c47fec0942fa0`;
const CLID_FIX = `paste your Playgama partner channel id into ${CLID_FILE}:\n  export const CLID = "<channel id from the Playgama console>";`;
const BOOTSTRAP_FIX = `declare the first deploy in ${BOOTSTRAP_FILE}, at most ${BOOTSTRAP_MAX_DAYS} days out:\n  { "deadline": "<YYYY-MM-DD>", "reason": "<what you are waiting on>" }`;

/** First non-blank line, trimmed — a CNAME carries exactly one hostname. */
function firstLine(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return "";
}

/** A file's contents, or "" when it is missing or not a regular file. */
function readIfFile(path: string): string {
  return existsSync(path) && statSync(path).isFile() ? readFileSync(path, "utf8") : "";
}

/** Midnight UTC of a date, so day arithmetic is not shifted by a clock. */
function utcDay(date: Date): number {
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

type Bootstrap =
  | { kind: "absent" }
  | { kind: "refused"; detail: string; fix: string }
  | { kind: "active"; deadline: string; reason: string; daysLeft: number };

/**
 * The declared first-deploy window. Anything wrong with it is a refusal, not a
 * smaller window: a deadline nobody can read is a deadline nobody can meet.
 */
function readBootstrap(repoRoot: string, today: number): Bootstrap {
  const path = join(repoRoot, BOOTSTRAP_FILE);
  if (!existsSync(path)) return { kind: "absent" };

  const text = readIfFile(path);
  if (!text.trim()) {
    return { kind: "refused", detail: `${BOOTSTRAP_FILE} is empty — a window needs a deadline and a reason`, fix: BOOTSTRAP_FIX };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return {
      kind: "refused",
      detail: `${BOOTSTRAP_FILE} is not valid JSON (${(error as Error).message})`,
      fix: BOOTSTRAP_FIX,
    };
  }

  const record = (typeof parsed === "object" && parsed !== null ? parsed : {}) as Record<string, unknown>;
  const deadline = typeof record.deadline === "string" ? record.deadline.trim() : "";
  const reason = typeof record.reason === "string" ? record.reason.trim() : "";

  if (!deadline || !reason) {
    return { kind: "refused", detail: `${BOOTSTRAP_FILE} needs both "deadline" and "reason"`, fix: BOOTSTRAP_FIX };
  }
  if (reason.length < 10 || PLACEHOLDER.test(reason)) {
    return {
      kind: "refused",
      detail: `the reason "${reason}" does not say what the first deploy is waiting on`,
      fix: BOOTSTRAP_FIX,
    };
  }

  const match = ISO_DAY.exec(deadline);
  const at = match ? Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : Number.NaN;
  // Date.UTC rolls 2026-02-31 over into March; a date that came back different
  // was not a date.
  if (!match || new Date(at).toISOString().slice(0, 10) !== deadline) {
    return { kind: "refused", detail: `"${deadline}" is not a date — write YYYY-MM-DD`, fix: BOOTSTRAP_FIX };
  }

  const daysLeft = Math.round((at - today) / DAY_MS);
  if (daysLeft < 0) {
    return {
      kind: "refused",
      detail: `the window closed on ${deadline} — the deploy was allowed until then, and is not any more`,
      fix: `finish what it deferred, or declare a new window in a commit you can see:\n  ${BOOTSTRAP_FIX}`,
    };
  }
  if (daysLeft > BOOTSTRAP_MAX_DAYS) {
    return {
      kind: "refused",
      detail: `the deadline is ${daysLeft} days out — a window runs at most ${BOOTSTRAP_MAX_DAYS} days, so it cannot become the permanent state`,
      fix: BOOTSTRAP_FIX,
    };
  }

  return { kind: "active", deadline, reason, daysLeft };
}

/** Where GitHub serves this repo when no custom domain is configured. */
type PagesAddress = { host: string; origin: string; base: string };

/** owner/repo, from CI first, then the checkout's origin remote. */
function repoSlug(repoRoot: string): { owner: string; repo: string } | null {
  const fromEnv = (process.env.GITHUB_REPOSITORY ?? "").trim();
  if (/^[^/\s]+\/[^/\s]+$/.test(fromEnv)) {
    const [owner, repo] = fromEnv.split("/");
    return { owner, repo };
  }
  try {
    const url = execFileSync("git", ["remote", "get-url", "origin"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const match = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?$/.exec(url);
    if (match) return { owner: match[1], repo: match[2] };
  } catch {
    /* no checkout, no assigned address */
  }
  return null;
}

/**
 * The address Pages assigns this repo: <owner>.github.io, under /<repo>/ for a
 * project site. This is the real deploy target when no CNAME exists — the
 * workflow resolves the same origin for the build, so the check and the deploy
 * cannot disagree about where the site lives.
 */
function pagesAddress(repoRoot: string): PagesAddress | null {
  const slug = repoSlug(repoRoot);
  if (!slug) return null;
  const owner = slug.owner.toLowerCase();
  const host = `${owner}.github.io`;
  if (slug.repo.toLowerCase() === host) return { host, origin: `https://${host}`, base: "/" };
  return { host, origin: `https://${host}/${slug.repo}`, base: `/${slug.repo}/` };
}

/**
 * The domain the site will be published on. A CNAME or CUSTOM_DOMAIN is the
 * address you own; without one, Pages still publishes the repo on its assigned
 * hostname, and that is the address the first deploy uses. Either is a real
 * address the site is served from — but only the owned one can earn.
 */
function domainFinding(repoRoot: string): Finding {
  const label = "custom domain";
  const cname = firstLine(readIfFile(join(repoRoot, CNAME_FILE)));
  const fromEnv = (process.env.CUSTOM_DOMAIN ?? "").trim();
  const raw = (cname || fromEnv).toLowerCase();
  const where = cname ? CNAME_FILE : "CUSTOM_DOMAIN";

  if (!raw) {
    const pages = pagesAddress(repoRoot);
    if (!pages) {
      return {
        label,
        ok: false,
        state: "invalid",
        detail: `no ${CNAME_FILE}, CUSTOM_DOMAIN is unset, and there is no GitHub remote or GITHUB_REPOSITORY to read the Pages address from — there is nowhere for the deploy to publish`,
        fix: DOMAIN_FIX,
      };
    }
    return {
      label,
      ok: false,
      state: "missing",
      detail: `no ${CNAME_FILE} and CUSTOM_DOMAIN is unset — Pages publishes this repo on ${pages.origin}, which no ad platform can verify for your account`,
      fix: DOMAIN_FIX_DEFAULT,
    };
  }

  const bad = (why: string): Finding => ({
    label,
    ok: false,
    state: "invalid",
    detail: `${where} is "${raw}" — ${why}`,
    fix: DOMAIN_FIX,
  });

  if (cname && fromEnv && cname.toLowerCase() !== fromEnv.toLowerCase()) {
    return {
      label,
      ok: false,
      state: "invalid",
      detail: `${CNAME_FILE} says "${cname.toLowerCase()}" but CUSTOM_DOMAIN says "${fromEnv.toLowerCase()}" — the deploy would pick one and the site would be configured for the other`,
      fix: `make them agree, or set only one: ${DOMAIN_FIX}`,
    };
  }

  if (raw.includes("://") || raw.includes("/")) return bad("a hostname, not a URL — no scheme and no path");
  if (/\s/.test(raw)) return bad("a hostname cannot contain spaces");
  if (raw === "example.com" || raw.endsWith(".example.com")) return bad("the placeholder this repo uses in its own markup");
  if (raw.endsWith(".github.io")) {
    return bad("an address you do not own, so no ad platform can verify this domain for your account");
  }
  if (!HOSTNAME.test(raw)) return bad('not a hostname — expected something like "onecoinstudios.com"');

  return { label, ok: true, detail: `${raw} (from ${where})` };
}

type Seller = { domain: string; id: string; relation: string };

/**
 * ads.txt in the IAB form: `domain, publisher-id, DIRECT|RESELLER[, tag-id]`.
 * Comments (`#`) and blank lines are ignored; a file with only those declares
 * nothing, which is the state this check exists to catch.
 *
 * A file that exists is judged here in full, even inside a window: parking an
 * empty or placeholder ads.txt and calling it "pending" is how a broken
 * declaration survives to production.
 */
function adsFinding(repoRoot: string): Finding {
  const label = "ads.txt";
  const path = join(repoRoot, ADS_FILE);
  const text = readIfFile(path);

  if (!text) {
    return {
      label,
      ok: false,
      state: "missing",
      detail: `no ${ADS_FILE} — the published site declares no ad seller, so a buyer has nothing to authorise`,
      fix: ADS_FIX,
    };
  }

  const sellers: Seller[] = [];
  const problems: string[] = [];

  for (const [index, rawLine] of text.split(/\r?\n/).entries()) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;

    const at = `${ADS_FILE}:${index + 1}`;
    const fields = line.split(",").map((field) => field.trim());
    const [domain, id, relation, tagId] = fields;

    if (fields.length < 3 || fields.length > 4 || fields.some((field) => field === "")) {
      problems.push(`${at} is not a record — expected "domain, publisher-id, DIRECT|RESELLER[, tag-id]"`);
    } else if (!HOSTNAME.test(domain.toLowerCase())) {
      problems.push(`${at} has no seller domain ("${domain}")`);
    } else if (!["DIRECT", "RESELLER"].includes(relation.toUpperCase())) {
      problems.push(`${at} says "${relation}" — the third field is DIRECT or RESELLER`);
    } else if (PLACEHOLDER.test(id)) {
      problems.push(`${at} still has a placeholder publisher id ("${id}")`);
    } else if (!/^[A-Za-z0-9._-]{3,}$/.test(id)) {
      problems.push(`${at} has "${id}" as a publisher id — letters, digits, dot, dash or underscore`);
    } else if (PLACEHOLDER_DOMAIN.test(domain.toLowerCase())) {
      problems.push(`${at} names ${domain}, which is an example rather than a seller`);
    } else if (tagId && !/^[0-9a-f]{16}$/i.test(tagId)) {
      problems.push(`${at} has "${tagId}" as a tag id — that field is 16 hex characters`);
    } else {
      sellers.push({ domain: domain.toLowerCase(), id, relation: relation.toUpperCase() });
    }
  }

  if (problems.length > 0) {
    return {
      label,
      ok: false,
      state: "invalid",
      detail: problems.join("; "),
      fix: `fix the record${problems.length === 1 ? "" : "s"} above, or replace the file:\n  ${ADS_FIX}`,
    };
  }
  if (sellers.length === 0) {
    return {
      label,
      ok: false,
      state: "invalid",
      detail: `${ADS_FILE} has no records — comments only, so no seller is declared`,
      fix: `fill it in, or delete it until you have the seller line — an empty declaration is not a pending one:\n  ${ADS_FIX}`,
    };
  }

  const declared = sellers.map((seller) => `${seller.domain} (${seller.relation.toLowerCase()})`).join(", ");
  return { label, ok: true, detail: `${sellers.length} seller${sellers.length === 1 ? "" : "s"}: ${declared}` };
}

/**
 * The Playgama partner channel the ads are attributed to. An empty CLID is a
 * supported state — the game plays, the ad SDK is simply never loaded — which is
 * exactly why it survives review.
 */
function clidFinding(): Finding {
  const label = "Playgama channel id";
  const value = CLID.trim();

  if (!value) {
    return {
      label,
      ok: false,
      state: "missing",
      detail: `CLID in ${CLID_FILE} is empty, so the play page loads no ad SDK and earns nothing`,
      fix: CLID_FIX,
    };
  }
  if (/\s/.test(value)) return { label, ok: false, state: "invalid", detail: "the channel id contains whitespace", fix: CLID_FIX };
  if (PLACEHOLDER.test(value)) {
    return { label, ok: false, state: "invalid", detail: `"${value}" is a placeholder, not a channel id`, fix: CLID_FIX };
  }
  if (!/^[A-Za-z0-9._:-]{4,}$/.test(value)) {
    return { label, ok: false, state: "invalid", detail: `"${value}" does not look like a channel id`, fix: CLID_FIX };
  }
  return { label, ok: true, detail: `${value.slice(0, 6)}… (from ${CLID_FILE})` };
}

function days(count: number): string {
  return count === 0 ? "last day" : `${count} day${count === 1 ? "" : "s"} left`;
}

function usage(): void {
  console.log(
    [
      bold("Usage"),
      "  bun run check:monetization",
      "",
      `  Fails unless the deploy can earn: a custom domain (${CNAME_FILE} or`,
      "  CUSTOM_DOMAIN), a seller in public/ads.txt, and a Playgama channel id.",
      "  With no custom domain, the repo is still published on the Pages address",
      "  GitHub assigns it — the address the first deploy uses — but no ad",
      "  platform can verify a github.io hostname for your account.",
      "",
      `  The first deploy may defer the domain, ads.txt and the channel id through`,
      `  ${BOOTSTRAP_FILE} (a deadline at most ${BOOTSTRAP_MAX_DAYS} days out, and a`,
      "  reason), because the ad console verifies the domain by loading the live",
      "  site. Nothing already written may be malformed or a placeholder.",
      "",
      "Exits 0 when nothing is blocked, 1 when something is.",
    ].join("\n"),
  );
}

function main(): number {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    usage();
    return 0;
  }
  const unknown = argv.find((arg) => arg.startsWith("-"));
  if (unknown) {
    console.error(red(`Unknown option ${unknown}`));
    return 2;
  }

  const repoRoot = resolve(process.cwd());
  const today = utcDay(new Date());
  const bootstrap = readBootstrap(repoRoot, today);
  const active = bootstrap.kind === "active" ? bootstrap : null;

  const domain = domainFinding(repoRoot);
  const findings = [domain, adsFinding(repoRoot), clidFinding()];

  // A window covers "not obtained yet" — including the custom domain while the
  // site is served from the Pages address — and never anything already written.
  const deferred = active ? findings.filter((finding) => !finding.ok && finding.state === "missing") : [];
  for (const finding of deferred) {
    if (active) finding.deferred = { until: active.deadline, reason: active.reason, daysLeft: active.daysLeft };
  }

  let window: Finding | null = null;
  if (bootstrap.kind === "refused") {
    window = { label: "bootstrap window", ok: false, detail: bootstrap.detail, fix: bootstrap.fix };
  } else if (active) {
    if (deferred.length === 0) {
      window = {
        label: "bootstrap window",
        ok: false,
        detail: `declared until ${active.deadline} but nothing is deferred — every input is set, so the window is left over`,
        fix: `delete ${BOOTSTRAP_FILE}; it is a permission you no longer need`,
      };
    } else {
      window = {
        label: "bootstrap window",
        ok: true,
        detail: `${deferred.length} deferred to ${active.deadline}, ${days(active.daysLeft)} — ${active.reason}`,
      };
    }
  }

  const all = window ? [...findings, window] : findings;
  // The window is a mechanism, not an input: it is counted and named apart from
  // the three things the site needs, so "2 of 3 missing" always means inputs.
  const blocked = findings.filter((finding) => !finding.ok && !finding.deferred);
  const windowBlocks = window !== null && !window.ok;

  console.log(bold("\nMonetization") + dim(`  ${repoRoot}`));

  for (const finding of all) {
    const word = finding.ok ? "PASS" : finding.deferred ? "BOOTSTRAP" : "MISSING";
    const mark = finding.ok ? green(word) : finding.deferred ? yellow(word) : red(word);
    console.log(`${mark}${" ".repeat(9 - word.length)}  ${finding.label.padEnd(20)} ${finding.detail}`);
    if (!finding.ok && finding.deferred) {
      console.log(`           ${dim(`deferred to ${finding.deferred.until} by ${BOOTSTRAP_FILE} — ${days(finding.deferred.daysLeft)}`)}`);
    }
    if (!finding.ok && finding.fix) {
      for (const line of finding.fix.split("\n")) console.log(`           ${dim(line)}`);
    }
  }

  if (blocked.length > 0) {
    console.log(
      `\n${red(bold("The deploy would go live earning nothing"))} — ${blocked.length} of ${findings.length} missing:`,
    );
    for (const finding of blocked) console.log(`      ${yellow(finding.label)}`);
    if (windowBlocks) {
      console.log(
        `      ${yellow("bootstrap window")} ${dim("— it cannot cover a malformed domain, anything already written, or a repo with no address")}`,
      );
    }
    console.log(
      dim(
        "\nEvery other check passes in this state: they prove the site is correct, not that it is paid." +
          "\nPages keeps the last deployment until what is listed above is set.\n",
      ),
    );
    return 1;
  }

  if (windowBlocks) {
    console.log(
      `\n${red(bold("The bootstrap window is the only blocker"))} ${dim(
        "— the three inputs are set, so the deploy waits on the window: fix it, or delete it to run without one",
      )}\n`,
    );
    return 1;
  }

  if (deferred.length > 0 && active) {
    // A window is a warning in the deploy log, on the run that used it, so the
    // exception is visible where the site actually went out.
    if (process.env.GITHUB_ACTIONS) {
      console.log(
        `::warning title=Bootstrap deploy::${deferred.map((finding) => finding.label).join(", ")} deferred to ${active.deadline}. This deploy serves the site with ads off and earns nothing until they land.`,
      );
    }
    console.log(
      `\n${yellow(bold("Bootstrap deploy"))} — ${deferred.length} of ${findings.length} deferred to ${active.deadline}, ${days(active.daysLeft)}`,
    );
    for (const finding of deferred) console.log(`      ${yellow(finding.label)}`);
    console.log(
      dim(
        "\nThis goes live with the ad SDK off and no seller declared, which is the only way to get a URL" +
          "\nthe ad console and Playgama can open. It earns nothing until both are committed.",
      ) +
        dim(
          `\nAfter ${active.deadline} this same check refuses the deploy, and deleting ${BOOTSTRAP_FILE}` +
            "\nends the window early — do that as soon as the seller line and the channel id are in.\n",
        ),
    );
    return 0;
  }

  console.log(
    `\n${green(bold("The deploy can earn"))} ${dim(
      "— ads.txt is served, the play page loads the ad SDK, and the domain is one you own",
    )}\n`,
  );
  return 0;
}

process.exit(main());

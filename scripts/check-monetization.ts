#!/usr/bin/env bun
/**
 * check:monetization — a site that cannot earn must not deploy.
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
 * get skipped — and a site in that state looks exactly like a finished one. So
 * this runs before the deploy resolves its URL: no domain, no seller, no
 * channel, no publish.
 *
 * The three are reported separately rather than as one verdict, because "set
 * CLID" and "buy a domain" are different tasks with different owners, and a
 * single "monetization is not configured" would not say which one is left.
 *
 * What it does not do: verify the domain resolves, that the seller id belongs to
 * you, or that ads actually fill. Those need the network and your ad console;
 * this only proves the deploy carries what a platform needs to look at.
 *
 * Exits 0 when all three are set, 1 when one is not, 2 on bad usage.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

import { CLID } from "../src/games.ts";

const CNAME_FILE = "CNAME";
const ADS_FILE = "public/ads.txt";
const CLID_FILE = "src/games.ts";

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
};

/** A hostname: labels of letters, digits and inner hyphens, at least one dot. */
const HOSTNAME = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** Values that read as configuration but are not: the shape of a placeholder. */
const PLACEHOLDER = /^(?:x{4,}|0{4,}|(?:pub-|p_)(?:x+|0+)|your[-_ ].*|example.*|placeholder.*|todo.*|tbd)$/i;
const PLACEHOLDER_DOMAIN = /(?:^|\.)(?:example\.(?:com|org|net)|yourdomain\.[a-z]+|domain\.(?:com|tld))$/i;

const DOMAIN_FIX = `put your domain alone on one line of ${CNAME_FILE} at the repo root (no scheme, no path):\n  printf '%s\\n' your-domain.com > ${CNAME_FILE}`;
const ADS_FIX = `create ${ADS_FILE} with the seller line from your ad console, one record per line:\n  google.com, pub-<your publisher id>, DIRECT, f08c47fec0942fa0`;
const CLID_FIX = `paste your Playgama partner channel id into ${CLID_FILE}:\n  export const CLID = "<channel id from the Playgama console>";`;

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

/**
 * The domain the site will be published on. The workflow reads CNAME first and
 * falls back to the CUSTOM_DOMAIN repository variable, so this accepts either —
 * but never both disagreeing, because then the site and the deploy would be
 * configured for different addresses.
 */
function domainFinding(repoRoot: string): Finding {
  const label = "custom domain";
  const cname = firstLine(readIfFile(join(repoRoot, CNAME_FILE)));
  const fromEnv = (process.env.CUSTOM_DOMAIN ?? "").trim();
  const raw = (cname || fromEnv).toLowerCase();
  const where = cname ? CNAME_FILE : "CUSTOM_DOMAIN";

  if (!raw) {
    return {
      label,
      ok: false,
      detail: `no ${CNAME_FILE} at the repo root and CUSTOM_DOMAIN is unset — Pages would publish this on a github.io address`,
      fix: DOMAIN_FIX,
    };
  }

  const bad = (why: string): Finding => ({ label, ok: false, detail: `${where} is "${raw}" — ${why}`, fix: DOMAIN_FIX });

  if (cname && fromEnv && cname.toLowerCase() !== fromEnv.toLowerCase()) {
    return {
      label,
      ok: false,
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
 */
function adsFinding(repoRoot: string): Finding {
  const label = "ads.txt";
  const path = join(repoRoot, ADS_FILE);
  const text = readIfFile(path);

  if (!text) {
    return {
      label,
      ok: false,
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
      detail: problems.join("; "),
      fix: `fix the record${problems.length === 1 ? "" : "s"} above, or replace the file:\n  ${ADS_FIX}`,
    };
  }
  if (sellers.length === 0) {
    return {
      label,
      ok: false,
      detail: `${ADS_FILE} has no records — comments only, so no seller is declared`,
      fix: ADS_FIX,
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
      detail: `CLID in ${CLID_FILE} is empty, so the play page loads no ad SDK and earns nothing`,
      fix: CLID_FIX,
    };
  }
  if (/\s/.test(value)) return { label, ok: false, detail: "the channel id contains whitespace", fix: CLID_FIX };
  if (PLACEHOLDER.test(value)) {
    return { label, ok: false, detail: `"${value}" is a placeholder, not a channel id`, fix: CLID_FIX };
  }
  if (!/^[A-Za-z0-9._:-]{4,}$/.test(value)) {
    return { label, ok: false, detail: `"${value}" does not look like a channel id`, fix: CLID_FIX };
  }
  return { label, ok: true, detail: `${value.slice(0, 6)}… (from ${CLID_FILE})` };
}

function usage(): void {
  console.log(
    [
      bold("Usage"),
      "  bun run check:monetization",
      "",
      `  Fails unless the deploy can earn: a custom domain (${CNAME_FILE} or`,
      "  CUSTOM_DOMAIN), a seller in public/ads.txt, and a Playgama channel id.",
      "",
      "Exits 0 when all three are set, 1 when one is not.",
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
  const findings = [domainFinding(repoRoot), adsFinding(repoRoot), clidFinding()];
  const missing = findings.filter((finding) => !finding.ok);

  console.log(bold("\nMonetization") + dim(`  ${repoRoot}`));

  for (const finding of findings) {
    const word = finding.ok ? "PASS" : "MISSING";
    const mark = finding.ok ? green(word) : red(word);
    console.log(`${mark}${" ".repeat(7 - word.length)}  ${finding.label.padEnd(20)} ${finding.detail}`);
    if (!finding.ok && finding.fix) {
      for (const line of finding.fix.split("\n")) console.log(`         ${dim(line)}`);
    }
  }

  if (missing.length > 0) {
    console.log(
      `\n${red(bold("The deploy would go live earning nothing"))} — ${missing.length} of ${findings.length} missing:`,
    );
    for (const finding of missing) console.log(`      ${yellow(finding.label)}`);
    console.log(
      dim(
        "\nEvery other check passes in this state: they prove the site is correct, not that it is paid." +
          "\nPages keeps the last deployment until all three are set.\n",
      ),
    );
    return 1;
  }

  console.log(
    `\n${green(bold("The deploy can earn"))} ${dim(
      "— ads.txt is served, the play page loads the ad SDK, and the domain is one you own",
    )}\n`,
  );
  return 0;
}

process.exit(main());

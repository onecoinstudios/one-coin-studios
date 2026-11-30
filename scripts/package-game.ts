#!/usr/bin/env bun
/**
 * package-game — turn a game build folder into a Playgama submission archive,
 * or refuse, with reasons.
 *
 *   bun run package:game games/test-build
 *   bun run package:game games/market-day --out builds/market-day-1.0.0.zip
 *   bun run package:game games/test-build --check         # validate, no zip
 *   bun run package:game games/test-build --release 1.0.0 # stage at a pinned path
 *   bun run package:game games/test-build --approve 1.0.0 --reference 42 # go live
 *   bun run package:game games/test-build --pin 0.9.0     # roll the page back
 *   bun run package:game public --all                     # validate every served build
 *
 * A failed check means no archive is written at all: the point is to lose ten
 * seconds here rather than 1-5 business days in review. `--all` is what CI runs,
 * so a broken build folder cannot be pushed.
 *
 * The runtime gate is the slow one, so `--all` remembers each build's pass by
 * content digest (`.cache/gate-cache.json`): pushing an unchanged catalogue
 * does not relaunch a browser per folder, while a changed build is a new digest
 * and still runs.
 *
 * `--release` closes the loop between the two copies of a build. It validates,
 * gates, archives, then copies the folder to public/builds/<slug>/<version>/
 * and records both the archive's hash and the folder's content digest in
 * releases.json. That folder is never written again: a new build is a new
 * version, and `--pin` moves the play page to an older one without touching a
 * single file on disk.
 *
 * A release is staged, not published. Advertising is paid on builds Playgama
 * has approved, so an unapproved build earns nothing and must not be on the
 * site: `--approve` records the approval against that exact digest and points
 * the play page at it, and `stage-builds` keeps every staged build out of
 * dist/, so it is never uploaded at all.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { openGateCache, type GateCacheEntry } from "./lib/gate-cache.ts";
import { PHONE_VIEWPORT_LABEL, gateArchive, type GateResult } from "./lib/runtime-gate.ts";
import { SIZE_BUDGET_BYTES, SIZE_BUDGET_MB, bytesIn } from "./lib/size-budget.ts";
import {
  BUILDS_DIR,
  approvedKeys,
  archiveContentsDigest,
  copyBuild,
  type Ledger,
  fileSha256,
  findRelease,
  folderDigest,
  gameReleases,
  isPlaceholderReference,
  readLedger,
  releaseDir,
  servedPath,
  writeLedger,
  type Release,
} from "./lib/build-ledger.ts";

/** Playgama: "the total size of all files in the archive does not exceed 300 MB". */
const MAX_BYTES = 300 * 1024 * 1024;
/** Don't try to regex a 200 MB minified bundle; this is a smell check, not a proof. */
const TEXT_SCAN_LIMIT = 8 * 1024 * 1024;

/**
 * The Bridge SDK legitimately references platform URLs (it loads the store
 * adapter it runs in) and touches localStorage internally. It is required
 * boilerplate, so it is scanned for size and name, but not for content.
 */
const SDK_FILES = new Set(["playgama-bridge.js", "playgama-bridge.min.js"]);

/** XML/SVG namespaces are not network requests. */
const ALLOWED_URL_HOSTS = new Set(["www.w3.org", "w3.org"]);

/** The one file every Playgama build must have; also how `--all` finds builds. */
const CONFIG_FILE = "playgama-bridge-config.json";

const STORAGE_PATTERNS: Array<[RegExp, string]> = [
  [/\blocalStorage\b/, "localStorage"],
  [/\bsessionStorage\b/, "sessionStorage"],
  [/\bindexedDB\b/, "IndexedDB"],
  [/\bdocument\.cookie\b/, "document.cookie"],
];

const ANALYTICS_PATTERNS: Array<[RegExp, string]> = [
  [/googletagmanager\.com/, "Google Tag Manager"],
  [/\bgtag\s*\(/, "gtag()"],
  [/google-analytics\.com/, "Google Analytics"],
  [/analytics\.js\b/, "analytics.js"],
  [/googlesyndication\.com|doubleclick\.net/, "Google ads"],
  [/plausible\.io/, "Plausible"],
  [/mixpanel/i, "Mixpanel"],
  [/amplitude\.com|amplitude\.(getInstance|init)/i, "Amplitude"],
  [/hotjar/i, "Hotjar"],
  [/segment\.(com|io)/, "Segment"],
  [/posthog/i, "PostHog"],
  [/matomo|piwik/i, "Matomo"],
  [/umami/i, "Umami"],
  [/clarity\.ms/, "Microsoft Clarity"],
  [/fullstory/i, "FullStory"],
  [/heapanalytics/i, "Heap"],
];

type FileEntry = {
  /** Path inside the folder, always forward slashes. */
  rel: string;
  abs: string;
  size: number;
  /** True when it is the vendored Bridge SDK. */
  sdk: boolean;
};

type Finding = { where: string; detail: string };
type CheckResult = { id: string; title: string; ok: boolean; findings: Finding[]; note?: string };

const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const paint = (code: string) => (text: string) => (useColor ? `\u001b[${code}m${text}\u001b[0m` : text);
const red = paint("31");
const green = paint("32");
const yellow = paint("33");
const dim = paint("2");
const bold = paint("1");

/* ------------------------------- helpers ------------------------------- */

function usage(): void {
  console.log(
    [
      bold("Usage"),
      "  bun run package:game <game-folder> [--out <archive.zip>] [--check]",
      "  bun run package:game <game-folder> --release <version>",
      "  bun run package:game <game-folder> --approve <version> --reference <record>",
      "  bun run package:game <game-folder> --pin <version>",
      "  bun run package:game <root> --all",
      "",
      "  --out       where to write the archive (default: builds/<folder>.zip)",
      "  --check     static checks only: no archive, no browser",
      "  --release   validate and gate, then stage the build at the immutable",
      "              path public/builds/<slug>/<version>/ and record its digest.",
      "              A staged build is verified but never deployed. Refused first",
      "              if approving it would push dist/ past the fixed 25 MB budget",
      "  --approve   record Playgama's approval of a staged release and publish it",
      "  --reference what that approval is recorded as: console id, review email, anything",
      "              (required with --approve: an approval nobody can trace is not a record)",
      "  --pin       move the play page to another approved release (rollback)",
      "  --all       find every build folder under <root> and validate each, no archive",
      "              (a build whose digest already passed skips the browser)",
      "  --no-runtime  skip the headless browser gate (static checks only)",
      "",
      "A released version is immutable: the folder and the submitted archive keep",
      "the same content digest, checked by `bun run check:builds` on every push.",
      "Only an approved release is deployed or served; staged builds stay offline.",
      "",
      "A packaged archive is also unpacked, served and loaded in headless Chrome as",
      "a fake Playgama platform: Bridge must initialise, the game must send",
      "game_ready, and an interstitial and a rewarded ad must both complete — in a",
      "desktop window and again at a phone viewport with touch. Any failure leaves",
      "no archive behind. Needs Chrome/Chromium (set CHROME_PATH to choose one).",
      "",
      "  A repo with no released builds yet passes: there is nothing to gate, and",
      "  a test build used only by the dev server never lives under public/.",
      "",
      "Exits 0 when every folder is submittable, 1 when a check fails.",
    ].join("\n"),
  );
}

function humanBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} kB`;
  return `${bytes} B`;
}

function walk(root: string, dir = root, out: FileEntry[] = []): FileEntry[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    // Build junk and nested archives never belong in a submission.
    if (entry.name === ".git" || entry.name === "node_modules" || entry.name === ".DS_Store") continue;
    if (entry.name.toLowerCase().endsWith(".zip")) continue;

    const abs = join(dir, entry.name);
    const rel = abs.slice(root.length + 1).split("\\").join("/");

    if (entry.isDirectory()) {
      walk(root, abs, out);
    } else if (entry.isFile()) {
      out.push({
        rel,
        abs,
        size: statSync(abs).size,
        sdk: SDK_FILES.has(entry.name),
      });
    }
  }
  return out;
}

/**
 * A Playgama build is identified by its bridge config, so that is the marker.
 * The search stops at a match: a folder that is itself a build must not also
 * report a nested copy of one.
 */
function findGameFolders(root: string, dir = root, found: string[] = []): string[] {
  const entries = readdirSync(dir, { withFileTypes: true });
  if (entries.some((entry) => entry.isFile() && entry.name === CONFIG_FILE)) {
    found.push(dir);
    return found;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    // `builds` is not skipped: the released copies under public/builds/ are
    // exactly what must be validated. Submission archives are .zip files in a
    // sibling folder, so they are never mistaken for a build.
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    findGameFolders(root, join(dir, entry.name), found);
  }
  return found;
}

/** Returns null for binaries and oversized files, which are not scanned. */
function readText(entry: FileEntry): string | null {
  if (entry.size > TEXT_SCAN_LIMIT) return null;
  const buffer = readFileSync(entry.abs);
  if (buffer.includes(0)) return null;
  return buffer.toString("utf8");
}

/** Locate matches with a line number, for a report someone can act on. */
function scan(text: string, pattern: RegExp): Array<{ line: number; snippet: string }> {
  const hits: Array<{ line: number; snippet: string }> = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const found = lines[i].match(pattern);
    if (!found) continue;
    const snippet = lines[i].trim();
    hits.push({
      line: i + 1,
      snippet: snippet.length > 110 ? `${snippet.slice(0, 107)}…` : snippet,
    });
    if (hits.length >= 12) break;
  }
  return hits;
}

function addFindings(result: CheckResult, files: FileEntry[], pattern: RegExp, label: string): void {
  for (const file of files) {
    const text = readText(file);
    if (text === null) continue;
    for (const hit of scan(text, pattern)) {
      result.findings.push({
        where: `${file.rel}:${hit.line}`,
        detail: `${label} — ${hit.snippet}`,
      });
    }
  }
}

/* -------------------------------- checks ------------------------------- */

function checkIndexAtRoot(files: FileEntry[], root: string): CheckResult {
  const result: CheckResult = {
    id: "index-at-root",
    title: "index.html sits at the archive root",
    ok: false,
    findings: [],
  };

  if (existsSync(join(root, "index.html"))) {
    result.ok = true;
    return result;
  }

  const elsewhere = files.filter((f) => basename(f.rel).toLowerCase() === "index.html");
  result.findings.push({
    where: "index.html",
    detail: "missing from the folder root",
  });
  for (const file of elsewhere) {
    result.findings.push({
      where: file.rel,
      detail: "found here instead — the archive must have index.html at the top, not in a folder",
    });
  }
  return result;
}

function checkSize(files: FileEntry[]): CheckResult {
  const total = files.reduce((sum, file) => sum + file.size, 0);
  const ok = total <= MAX_BYTES;
  return {
    id: "size",
    title: "Total size within 300 MB",
    ok,
    findings: ok
      ? []
      : [{ where: humanBytes(total), detail: `over the limit by ${humanBytes(total - MAX_BYTES)}` }],
    note: `${humanBytes(total)} across ${files.length} files`,
  };
}

function checkFilenames(files: FileEntry[]): CheckResult {
  const result: CheckResult = {
    id: "filenames",
    title: "File and folder names are plain ASCII",
    ok: true,
    findings: [],
  };

  for (const file of files) {
    const bad = file.rel.match(/[^\x20-\x7E]/g);
    if (bad) {
      result.ok = false;
      result.findings.push({
        where: file.rel,
        detail: `non-Latin or control characters: ${[...new Set(bad)].join(" ")}`,
      });
    } else if (/(^|\/) | $| {2,}/.test(file.rel)) {
      result.ok = false;
      result.findings.push({
        where: file.rel,
        detail: "leading, trailing or repeated spaces — rename before packaging",
      });
    }
  }
  return result;
}

function checkConfig(files: FileEntry[], root: string): CheckResult {
  const result: CheckResult = {
    id: "bridge-config",
    title: "playgama-bridge-config.json is next to index.html and parses",
    ok: false,
    findings: [],
  };

  const configPath = join(root, CONFIG_FILE);
  const elsewhere = files.filter((f) => basename(f.rel) === CONFIG_FILE);

  if (!existsSync(configPath)) {
    result.findings.push({ where: CONFIG_FILE, detail: "missing from the folder root" });
    for (const file of elsewhere) {
      result.findings.push({ where: file.rel, detail: "found here instead — move it next to index.html" });
    }
    return result;
  }

  try {
    JSON.parse(readFileSync(configPath, "utf8"));
  } catch (error) {
    result.findings.push({
      where: CONFIG_FILE,
      detail: `not valid JSON: ${(error as Error).message}`,
    });
    return result;
  }

  result.ok = true;
  return result;
}

function checkExternalUrls(files: FileEntry[]): CheckResult {
  const result: CheckResult = {
    id: "external-urls",
    title: "No external URLs in the game's own files",
    ok: true,
    findings: [],
  };

  const skipped: string[] = [];
  for (const file of files) {
    if (file.sdk) {
      skipped.push(file.rel);
      continue;
    }
    const text = readText(file);
    if (text === null) continue;

    for (const hit of scan(text, /https?:\/\/[^\s"'<>()\\]*/g)) {
      const url = hit.snippet.match(/https?:\/\/[^\s"'<>()\\]*/)?.[0] ?? "";
      const host = url.replace(/^https?:\/\//, "").split("/")[0].toLowerCase();
      if (ALLOWED_URL_HOSTS.has(host)) continue;
      result.ok = false;
      result.findings.push({ where: `${file.rel}:${hit.line}`, detail: url || hit.snippet });
    }
  }

  if (skipped.length > 0) {
    result.note = `not scanned (vendored Playgama SDK): ${skipped.join(", ")}`;
  }
  return result;
}

function checkStorage(files: FileEntry[]): CheckResult {
  const result: CheckResult = {
    id: "storage",
    title: "Progress goes through Bridge, not browser storage",
    ok: true,
    findings: [],
  };

  // Only the game's own code is judged; the SDK's internal fallback is not ours.
  const scanned = files.filter((f) => !f.sdk);
  for (const [pattern, label] of STORAGE_PATTERNS) {
    addFindings(result, scanned, pattern, label);
  }
  result.ok = result.findings.length === 0;
  return result;
}

function checkAnalytics(files: FileEntry[]): CheckResult {
  const result: CheckResult = {
    id: "analytics",
    title: "No third-party analytics or tag managers",
    ok: true,
    findings: [],
  };

  const scanned = files.filter((f) => !f.sdk);
  for (const [pattern, label] of ANALYTICS_PATTERNS) {
    addFindings(result, scanned, pattern, label);
  }
  result.ok = result.findings.length === 0;
  return result;
}

function runChecks(root: string): { results: CheckResult[]; files: FileEntry[] } {
  const files = walk(root);
  return {
    files,
    results: [
      checkIndexAtRoot(files, root),
      checkConfig(files, root),
      checkSize(files),
      checkFilenames(files),
      checkExternalUrls(files),
      checkStorage(files),
      checkAnalytics(files),
    ],
  };
}

/* -------------------------------- report ------------------------------- */

function printResult(result: CheckResult): void {
  const mark = result.ok ? green("PASS") : red("FAIL");
  const note = result.note ? dim(`  (${result.note})`) : "";
  console.log(`${mark}  ${result.title}${note}`);
  for (const finding of result.findings) {
    console.log(`      ${yellow(finding.where)}  ${finding.detail}`);
  }
}

/* -------------------------------- archive ------------------------------ */

function buildArchive(
  root: string,
  outPath: string | null,
  options: { quiet?: boolean } = {},
): { code: number; archive: string | null } {
  const archive = resolve(outPath ?? join(process.cwd(), "builds", `${basename(root)}.zip`));
  if (!existsSync(dirname(archive))) {
    mkdirSync(dirname(archive), { recursive: true });
  }
  rmSync(archive, { force: true });

  // Run from inside the folder so index.html lands at the archive root, and
  // strip extended attributes so the zip unpacks the same on every OS.
  const zip = spawnSync("zip", ["-r", "-X", "-q", archive, ".", "-x", "*.DS_Store", "-x", "*.zip"], {
    cwd: root,
    encoding: "utf8",
  });

  if (zip.error || zip.status !== 0) {
    console.error(red(`\nzip failed: ${zip.error?.message ?? zip.stderr ?? "unknown error"}`));
    return { code: 2, archive: null };
  }

  // Prove the layout rather than assume it, then report what Playgama receives.
  const listing = spawnSync("unzip", ["-l", archive], { encoding: "utf8" });
  if (listing.status !== 0) {
    console.error(red(`\nCould not read back the archive: ${listing.stderr ?? "unzip failed"}`));
    return { code: 2, archive: null };
  }

  const entries = listing.stdout
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((cols) => cols.length >= 4 && /^\d+$/.test(cols[0]));

  const atRoot = entries.some((cols) => cols[cols.length - 1] === "index.html");
  if (!atRoot) {
    console.error(red("\nThe archive does not have index.html at its root — deleted."));
    rmSync(archive, { force: true });
    return { code: 1, archive: null };
  }

  const archiveSize = statSync(archive).size;
  if (!options.quiet) {
    console.log(
      `\n${green(bold("Archive"))} ${dim("·")} ${humanBytes(archiveSize)} zipped ${dim("·")} ${entries.length} entries`,
    );
    console.log(`${dim("archive")}  ${archive}`);
    console.log(`${dim("layout")}   index.html at root ✓  bridge config at root ✓`);
  }
  return { code: 0, archive };
}

/**
 * The runtime and revenue gates, reported like any other check — once per
 * viewport, because a build has to boot and earn on a phone as well as on a
 * desktop window.
 */
function printGate(label: string, result: GateResult): void {
  if (result.passes.length === 0) {
    console.log(
      `${red("FAIL")}  Runtime: Bridge initialises and game_ready fires${dim(`  (${result.durationMs} ms)`)}`,
    );
    console.log(`      ${yellow(label)}  ${result.reason ?? "unknown failure"}`);
    return;
  }

  for (const pass of result.passes) {
    const where = pass.viewport === "desktop" ? "" : ` (${pass.viewport})`;
    const platform = pass.probe?.platform;
    const ready = Boolean(pass.probe?.ready);
    const timing = dim(`  (${platform ? `${platform}, ` : ""}${pass.durationMs} ms)`);

    console.log(
      `${ready ? green("PASS") : red("FAIL")}  Runtime${where}: Bridge initialises and game_ready fires${timing}`,
    );
    if (!ready) {
      console.log(`      ${yellow(label)}  ${pass.reason ?? "unknown failure"}`);
      for (const error of (pass.probe?.errors ?? []).slice(0, 5)) {
        console.log(`      ${yellow("script error")}  ${error}`);
      }
    }

    // The revenue path: a staged build that cannot show an ad cannot earn. On a
    // pass, print the states so the log shows the ads actually ran.
    const revenue = pass.revenue;
    if (!revenue) continue;

    const detail = revenue.ok
      ? `  (${platform ?? "platform"} — interstitial ${revenue.interstitial.join(
          " → ",
        )}; rewarded ${revenue.rewarded.join(" → ")})`
      : `  (${platform ?? "no platform"})`;
    console.log(
      `${revenue.ok ? green("PASS") : red("FAIL")}  Revenue${where}: interstitial and rewarded ads complete${dim(detail)}`,
    );
    if (!revenue.ok) {
      console.log(`      ${yellow(label)}  ${revenue.reason ?? "the ad path did not complete"}`);
    }
  }

  if (!result.ok) {
    for (const exception of result.exceptions.slice(0, 5)) {
      console.log(`      ${yellow("uncaught")}  ${exception}`);
    }
  }

  // The static check forbids these; seeing one here means it loaded at runtime.
  for (const url of result.externalRequests.slice(0, 5)) {
    console.log(`      ${yellow("external request")}  ${url}`);
  }
}

/**
 * A pass the browser already gave this exact build. Same check, same wording,
 * so a green log still means "this build runs" — only the timing and the source
 * of the verdict change.
 */
function printCachedGate(cached: GateCacheEntry): void {
  const when = `${cached.at}, ${cached.platform ?? "browser"}`;
  const note = dim(`  (cached — unchanged build, passed ${when})`);
  const same = dim("  (same run)");
  console.log(`${green("PASS")}  Runtime: Bridge initialises and game_ready fires${note}`);
  console.log(`${green("PASS")}  Revenue: interstitial and rewarded ads complete${same}`);
  console.log(`${green("PASS")}  Runtime (${PHONE_VIEWPORT_LABEL}): Bridge initialises and game_ready fires${same}`);
  console.log(`${green("PASS")}  Revenue (${PHONE_VIEWPORT_LABEL}): interstitial and rewarded ads complete${same}`);
}

/* ------------------------------- release ------------------------------- */

function parseVersion(value: string | undefined, flag: string): string | null {
  if (!value || !/^\d+\.\d+\.\d+$/.test(value)) {
    console.error(red(`${flag} needs a version like 1.0.0`));
    return null;
  }
  return value;
}

/**
 * Record Playgama's approval and publish it. Approval is the deploy: ads are
 * only paid on approved builds, so this is the one step that lets a game earn.
 */
function approveGame(repoRoot: string, slug: string, version: string, reference: string): number {
  let ledger;
  try {
    ledger = readLedger(repoRoot);
  } catch (error) {
    console.error(red(`\nCould not read the release ledger: ${(error as Error).message}\n`));
    return 2;
  }

  const releases = gameReleases(ledger, slug);
  const release = findRelease(ledger, slug, version);
  if (!releases || !release) {
    const known = releases?.releases.map((entry) => entry.version).join(", ") || "none";
    console.error(red(`\n${slug} has no release ${version}. Recorded: ${known}\n`));
    return 1;
  }

  const dir = join(repoRoot, releaseDir(slug, version));
  if (!existsSync(dir)) {
    console.error(red(`\n${releaseDir(slug, version)} is missing — the approved build has to be the one on record.\n`));
    return 1;
  }

  // An approval names one exact build, so the copy on disk must still be it.
  const served = folderDigest(dir);
  if (served.digest !== release.digest) {
    console.error(red(`\n${releaseDir(slug, version)} no longer matches release ${version}.`));
    console.error(dim(`recorded ${release.digest}`));
    console.error(dim(`on disk  ${served.digest}`));
    console.error(dim("Restore the released files, or cut a new version and get that approved.\n"));
    return 1;
  }

  const date = new Date().toISOString().slice(0, 10);
  const recorded = (reference || release.approval?.reference || "").trim();

  // check:builds refuses both of these, so refuse them at the moment the record
  // is written rather than a commit later with no context for the person who
  // typed it.
  if (!recorded) {
    console.error(red(`\n--approve needs --reference: the console id or review email Playgama returned for ${version}.`));
    console.error(dim("An approval with no record cannot be told apart from an assumption.\n"));
    return 1;
  }
  if (isPlaceholderReference(recorded)) {
    console.error(red(`\n"${recorded}" is a fixture or placeholder, not an approval record.`));
    console.error(dim("Paste what Playgama actually returned: the console build id or the review email.\n"));
    return 1;
  }

  release.approval = { date: release.approval?.date ?? date, reference: recorded };

  const previous = releases.active;
  releases.active = version;
  writeLedger(repoRoot, ledger);

  console.log(
    `\n${green(bold("Approved"))} ${slug} ${version} ${dim(`— ${recorded}`)}`,
  );
  console.log(`${dim("the page now loads")}  ${servedPath(slug, version)}`);
  if (previous && previous !== version) {
    console.log(`${dim("was serving")}         ${servedPath(slug, previous)}`);
  }
  console.log(dim(`\nCheck the deploy with: bun scripts/check-builds.ts --dist dist\n`));
  return 0;
}

/**
 * Roll back (or forward) by moving one pointer. The released folders are never
 * touched, so a rollback cannot half-apply: the page either names an approved
 * version or it names none. Approval and publication are separate on purpose:
 * `--approve` is the decision, `--pin` is the switch.
 */
function pinGame(repoRoot: string, slug: string, version: string): number {
  let ledger;
  try {
    ledger = readLedger(repoRoot);
  } catch (error) {
    console.error(red(`\nCould not read the release ledger: ${(error as Error).message}\n`));
    return 2;
  }

  const releases = gameReleases(ledger, slug);
  const release = findRelease(ledger, slug, version);
  if (!releases || !release) {
    const known = releases?.releases.map((entry) => entry.version).join(", ") || "none";
    console.error(red(`\n${slug} has no release ${version}. Recorded: ${known}\n`));
    return 1;
  }

  const dir = join(repoRoot, releaseDir(slug, version));
  if (!existsSync(dir)) {
    console.error(red(`\n${releaseDir(slug, version)} is missing — restore it, or pick another version.\n`));
    return 1;
  }

  // Never point the page at a copy that no longer matches what was reviewed.
  const served = folderDigest(dir);
  if (served.digest !== release.digest) {
    console.error(red(`\n${releaseDir(slug, version)} no longer matches release ${version}.`));
    console.error(dim(`recorded ${release.digest}`));
    console.error(dim(`on disk  ${served.digest}`));
    console.error(dim("A released build is immutable: restore it, or cut a new version.\n"));
    return 1;
  }

  if (!release.approval) {
    console.error(red(`\n${slug} ${version} is staged: Playgama has not approved it, so it cannot be served.`));
    console.error(
      dim(`Approve it first: bun run package:game games/${slug} --approve ${version} --reference <record>\n`),
    );
    return 1;
  }

  const previous = releases.active;
  if (previous === version) {
    console.log(`\n${green(bold("Already pinned"))} ${slug} → ${version}\n`);
    return 0;
  }

  releases.active = version;
  writeLedger(repoRoot, ledger);

  console.log(`\n${green(bold("Pinned"))} ${slug} → ${version} ${dim(`(was ${previous || "nothing"})`)}`);
  console.log(`${dim("the page now loads")}  ${servedPath(slug, version)}`);
  console.log(`${dim("submitted as")}       ${release.archive}`);
  if (previous) console.log(dim(`\nSet it back with: bun run package:game games/${slug} --pin ${previous}\n`));
  else console.log("");
  return 0;
}

type DeployProjection = {
  /** Pages plus public/ assets: the part of dist/ that is not game builds. */
  base: number;
  approved: number;
  incoming: number;
  total: number;
  /** False when there is no dist/ to read the page shell from. */
  shellMeasured: boolean;
};

/**
 * What dist/ would weigh once this build is approved and deployed.
 *
 * A deploy is the page shell plus public/ with staged builds pruned, so the
 * projection adds up: the non-build part of public/, every approved release
 * folder, and this build (approval is what this step prepares). The shell is
 * measured from the last `bun run build`, minus the builds that build copied
 * from public/ — without one it cannot be measured, and the report says so
 * instead of pretending it was.
 */
function projectedDeploy(repoRoot: string, incomingDir: string, ledger: Ledger): DeployProjection {
  const publicDir = join(repoRoot, "public");
  const siteAssets = Math.max(0, bytesIn(publicDir) - bytesIn(join(publicDir, "builds")));

  let approved = 0;
  for (const key of approvedKeys(ledger)) {
    const [slug, version] = key.split("/");
    approved += bytesIn(join(repoRoot, releaseDir(slug, version)));
  }

  // dist/ is the deploy artifact: public/ copied in, plus the page shell. Taking
  // the larger of that and today's public/ means a heavy file added after the
  // last build still counts, and a missing dist/ degrades to public/ alone.
  const distDir = join(repoRoot, "dist");
  const shellMeasured = existsSync(join(distDir, "index.html"));
  const built = Math.max(0, bytesIn(distDir) - bytesIn(join(distDir, "builds")));
  const base = Math.max(built, siteAssets);
  const incoming = bytesIn(incomingDir);

  return {
    base,
    approved,
    incoming,
    total: base + approved + incoming,
    shellMeasured,
  };
}

/**
 * Validate, gate, archive, then publish the validated copy under a versioned
 * immutable path and record the digests that tie the two copies together.
 */
async function releaseGame(
  repoRoot: string,
  root: string,
  version: string,
  noRuntime: boolean,
): Promise<number> {
  const slug = basename(root);
  const target = join(repoRoot, BUILDS_DIR, slug, version);

  let ledger;
  try {
    ledger = readLedger(repoRoot);
  } catch (error) {
    console.error(red(`\nCould not read the release ledger: ${(error as Error).message}\n`));
    return 2;
  }

  if (findRelease(ledger, slug, version)) {
    console.error(red(`\n${slug} ${version} is already in the ledger. A released version never changes.`));
    console.error(dim("Bump the version for a new build; --pin moves the page back to this one.\n"));
    return 1;
  }
  if (existsSync(target)) {
    console.error(red(`\n${releaseDir(slug, version)} already exists on disk.`));
    console.error(dim("Released folders are immutable — bump the version rather than overwrite it.\n"));
    return 1;
  }

  // Refused before an archive exists or an approval can be recorded: the bytes
  // only reach players once Playgama approves, so this is the moment the
  // deploy's size becomes a commitment. CI's check:size still measures the real
  // artifact; this makes sure it never has to say this after a push.
  const projection = projectedDeploy(repoRoot, root, ledger);
  console.log(bold(`\nDeploy budget`) + dim(`  if ${slug} ${version} is approved`));
  console.log(
    `  ${`pages & assets`.padEnd(16)} ${humanBytes(projection.base).padStart(9)}${projection.shellMeasured ? "" : dim("  (no dist/ to measure the pages)")}`,
  );
  console.log(`  ${`approved games`.padEnd(16)} ${humanBytes(projection.approved).padStart(9)}`);
  console.log(`  ${`+ ${slug}`.padEnd(16)} ${humanBytes(projection.incoming).padStart(9)}`);
  console.log(
    `  ${`total`.padEnd(16)} ${humanBytes(projection.total).padStart(9)} ${dim(`of ${SIZE_BUDGET_MB} MB`)}`,
  );

  if (projection.total > SIZE_BUDGET_BYTES) {
    console.error(
      red(
        `\nOver the ${SIZE_BUDGET_MB} MB deploy budget by ${humanBytes(projection.total - SIZE_BUDGET_BYTES)}.`,
      ),
    );
    console.error(dim("Nothing was archived and nothing was recorded. Shrink the build: the budget is"));
    console.error(dim("fixed, so there is no flag or environment variable to raise for one game.\n"));
    return 1;
  }

  const archiveRel = `builds/${slug}-${version}.zip`;
  const archiveAbs = join(repoRoot, archiveRel);

  const built = buildArchive(root, archiveAbs);
  if (built.code !== 0 || !built.archive) return built.code;

  const discard = (): void => {
    rmSync(archiveAbs, { force: true });
    rmSync(target, { recursive: true, force: true });
  };

  if (noRuntime) {
    console.log(dim("\nRuntime gate skipped (--no-runtime).\n"));
  } else {
    const gate = await gateArchive(built.archive, { label: `${slug} ${version}` });
    printGate(`${slug} ${version}`, gate);
    if (!gate.ok) {
      discard();
      console.log(`\n${red(bold("Nothing released"))} ${dim("— the build would show a black screen.")}\n`);
      return 1;
    }
  }

  // Digest what the reviewer would run, copy the folder, then digest that. If
  // the two disagree nothing is published, so the page can never serve a copy
  // that differs from the archive.
  const archived = archiveContentsDigest(built.archive);
  const copied = copyBuild(root, target);
  const served = folderDigest(target);

  if (served.digest !== archived.digest || copied !== archived.files) {
    discard();
    console.error(red("\nThe copied build does not match the archive — nothing released."));
    console.error(dim(`archive  ${archived.digest}  ${archived.files} files`));
    console.error(dim(`served   ${served.digest}  ${served.files} files`));
    console.log(dim("\nA .DS_Store, a symlink or a file that changed mid-copy can do this.\n"));
    return 1;
  }

  const release: Release = {
    version,
    releasedAt: new Date().toISOString().slice(0, 10),
    digest: served.digest,
    archive: archiveRel,
    archiveSha256: fileSha256(archiveAbs),
    files: served.files,
    bytes: served.bytes,
    approval: null,
  };

  let game = gameReleases(ledger, slug);
  if (!game) {
    game = { slug, active: "", releases: [] };
    ledger.games.push(game);
  }
  game.releases.push(release);
  writeLedger(repoRoot, ledger);

  const live = game.active ? game.releases.find((entry) => entry.version === game.active) : undefined;

  console.log(`\n${green(bold("Staged"))} ${slug} ${version} ${dim("— not deployed until Playgama approves it")}`);
  console.log(`${dim("content digest")}   ${release.digest}`);
  console.log(`${dim("submitted as")}     ${release.archive}`);
  console.log(`${dim("archive sha256")}   ${release.archiveSha256}`);
  console.log(
    dim(
      live
        ? `\nThe site still serves ${servedPath(slug, live.version)}\n`
        : "\nNothing of this game is on the site yet.\n",
    ),
  );
  console.log(
    dim("Upload that archive, and once Playgama approves this build:\n") +
      `  bun run package:game games/${slug} --approve ${version} --reference <record>\n`,
  );
  return 0;
}

/* ------------------------------- all mode ------------------------------ */

/** True when there is a <slug>/<version>/ row under root/builds, config or not. */
function hasVersionFolders(root: string): boolean {
  const builds = join(root, "builds");
  if (!existsSync(builds)) return false;
  return readdirSync(builds, { withFileTypes: true }).some(
    (slug) =>
      slug.isDirectory() &&
      readdirSync(join(builds, slug.name), { withFileTypes: true }).some((entry) => entry.isDirectory()),
  );
}

async function runAll(root: string, noRuntime: boolean, repoRoot: string): Promise<number> {
  const folders = findGameFolders(root);
  const label = basename(root);
  // Opening the cache costs one `browser --version`, so it is only worth doing
  // when the gate is going to run at all.
  const cache = noRuntime ? null : openGateCache(repoRoot);
  let reused = 0;

  if (folders.length === 0) {
    // Before the first release, public/builds holds nothing at all, and a
    // vacuous pass is the honest answer: there is no game to gate yet. A folder
    // under builds/ that no config was found in is the failure this check is
    // for — a half-unpacked or stale release must not vanish from the gate.
    if (!hasVersionFolders(root)) {
      console.log(dim(`\nNo game builds under ${root} yet — nothing to gate.\n`));
      return 0;
    }
    console.error(red(`\nNo build folders under ${root}`));
    console.error(
      dim(
        `A build folder is one containing ${CONFIG_FILE}. If you expected games here, ` +
          "one has lost its bridge config — that alone would fail review.\n",
      ),
    );
    return 1;
  }

  console.log(bold(`\nValidating ${folders.length} build ${folders.length === 1 ? "folder" : "folders"}`) + dim(` under ${root}\n`));

  const failed: string[] = [];
  for (const folder of folders) {
    console.log(bold(`▸ ${folder.slice(root.length + 1) || basename(folder)}`));
    const { results } = runChecks(folder);
    for (const result of results) printResult(result);

    const name = folder.slice(root.length + 1) || basename(folder);
    const failures = results.filter((result) => !result.ok);

    if (failures.length > 0) {
      failed.push(`${name} (${failures.map((f) => f.id).join(", ")})`);
      console.log("");
      continue;
    }

    if (noRuntime) {
      console.log("");
      continue;
    }

    // Package it and run it: in CI this is the last thing standing between a
    // green build and a reviewer staring at a black screen. It is also the slow
    // check, so a build whose bytes have not changed since the browser last
    // passed it skips the launch; anything else is a new digest and gates.
    const digest = folderDigest(folder).digest;
    const cached = cache?.hit(digest);
    const tempDir = mkdtempSync(join(tmpdir(), "playgama-gate-"));
    const tempArchive = join(tempDir, "build.zip");
    const built = buildArchive(folder, tempArchive, { quiet: true });
    if (built.code !== 0 || !built.archive) {
      failed.push(`${name} (archive)`);
    } else if (cached) {
      printCachedGate(cached);
      reused += 1;
    } else {
      const gate = await gateArchive(built.archive, { label: name });
      printGate(name, gate);
      if (!gate.ok) failed.push(`${name} (runtime)`);
      else cache?.remember(digest, gate);
    }
    rmSync(tempDir, { recursive: true, force: true });
    console.log("");
  }

  // Passes earned by folders that checked out are worth keeping even when a
  // later one failed: the next run then spends its browser time on the failure.
  cache?.save();

  if (failed.length > 0) {
    console.log(`${red(bold("Refusing"))} — ${failed.length} of ${folders.length} not submittable:`);
    for (const entry of failed) console.log(`      ${yellow(entry)}`);
    console.log("");
    return 1;
  }

  console.log(
    `${green(bold("All clear"))} ${dim(`— ${label}: ${folders.length} submittable build ${folders.length === 1 ? "folder" : "folders"}`)}`,
  );
  if (reused > 0) {
    console.log(
      dim(`        ${reused} of ${folders.length} skipped the browser — build digest unchanged since its last pass`),
    );
  }
  console.log("");
  return 0;
}

/* --------------------------------- main -------------------------------- */

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    usage();
    return argv.length === 0 ? 2 : 0;
  }

  const positional: string[] = [];
  let outPath: string | null = null;
  let checkOnly = false;
  let allMode = false;
  let noRuntime = false;
  let releaseVersion: string | null = null;
  let pinVersion: string | null = null;
  let approveVersion: string | null = null;
  let approvalRef = "";

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") {
      checkOnly = true;
    } else if (arg === "--all") {
      allMode = true;
    } else if (arg === "--no-runtime") {
      noRuntime = true;
    } else if (arg === "--out") {
      outPath = argv[i + 1] ?? null;
      i += 1;
      if (!outPath) {
        console.error(red("--out needs a path"));
        return 2;
      }
    } else if (arg.startsWith("--out=")) {
      outPath = arg.slice("--out=".length);
    } else if (arg === "--release" || arg.startsWith("--release=")) {
      const value = arg === "--release" ? argv[(i += 1)] : arg.slice("--release=".length);
      const parsed = parseVersion(value, "--release");
      if (!parsed) return 2;
      releaseVersion = parsed;
    } else if (arg === "--pin" || arg.startsWith("--pin=")) {
      const value = arg === "--pin" ? argv[(i += 1)] : arg.slice("--pin=".length);
      const parsed = parseVersion(value, "--pin");
      if (!parsed) return 2;
      pinVersion = parsed;
    } else if (arg === "--approve" || arg.startsWith("--approve=")) {
      const value = arg === "--approve" ? argv[(i += 1)] : arg.slice("--approve=".length);
      const parsed = parseVersion(value, "--approve");
      if (!parsed) return 2;
      approveVersion = parsed;
    } else if (arg === "--reference" || arg.startsWith("--reference=")) {
      approvalRef = (arg === "--reference" ? argv[(i += 1)] : arg.slice("--reference=".length)) ?? "";
      if (!approvalRef) {
        console.error(red("--reference needs the approval record, e.g. the Playgama console id"));
        return 2;
      }
    } else if (arg.startsWith("-")) {
      console.error(red(`Unknown option ${arg}`));
      usage();
      return 2;
    } else {
      positional.push(arg);
    }
  }

  if (positional.length !== 1) {
    console.error(red("Give exactly one folder."));
    usage();
    return 2;
  }

  const root = resolve(positional[0]);
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    console.error(red(`Not a folder: ${positional[0]}`));
    return 2;
  }

  const modes = [releaseVersion, approveVersion, pinVersion].filter(Boolean).length;
  if (modes > 1) {
    console.error(red("Pick one: --release stages a build, --approve publishes an approved one, --pin moves the page."));
    return 2;
  }
  if (approvalRef && !approveVersion) {
    console.error(red("--reference belongs with --approve."));
    return 2;
  }
  if (releaseVersion && (allMode || outPath || checkOnly)) {
    console.error(red("--release validates, gates and archives on its own. Drop --all, --out and --check."));
    return 2;
  }
  if ((pinVersion || approveVersion) && (allMode || outPath || checkOnly || noRuntime)) {
    console.error(red("--pin and --approve only touch the ledger. Drop the other options."));
    return 2;
  }

  if (approveVersion) {
    return approveGame(resolve("."), basename(root), approveVersion, approvalRef);
  }
  if (pinVersion) {
    return pinGame(resolve("."), basename(root), pinVersion);
  }

  if (allMode) {
    if (outPath) {
      console.error(red("--all validates every folder; it cannot write one archive. Drop --out."));
      return 2;
    }
    return runAll(root, noRuntime, resolve("."));
  }

  const { files, results } = runChecks(root);
  if (files.length === 0) {
    console.error(red(`No files in ${positional[0]} — nothing to package.`));
    return 2;
  }

  console.log(bold(`\nPackaging ${basename(root)}`) + dim(`  (${root})`));
  console.log(dim(`${files.length} files\n`));

  for (const result of results) printResult(result);

  const failures = results.filter((result) => !result.ok);
  if (failures.length > 0) {
    console.log(
      `\n${red(bold("Refusing to build the archive"))} — ${failures.length} ${
        failures.length === 1 ? "check" : "checks"
      } failed: ${failures.map((f) => f.id).join(", ")}`,
    );
    console.log(dim("Fix these, run again. Nothing was written.\n"));
    return 1;
  }

  if (checkOnly) {
    console.log(`\n${green(bold("Submittable"))} ${dim("(--check: no archive written)")}\n`);
    return 0;
  }

  if (releaseVersion) {
    return releaseGame(resolve("."), root, releaseVersion, noRuntime);
  }

  const built = buildArchive(root, outPath);
  if (built.code !== 0 || !built.archive) return built.code;

  if (noRuntime) {
    console.log(dim("\nRuntime gate skipped (--no-runtime).\n"));
    return 0;
  }

  // The archive just built is what review would receive, so it is what runs.
  const gate = await gateArchive(built.archive, { label: basename(root) });
  printGate(basename(root), gate);

  if (!gate.ok) {
    rmSync(built.archive, { force: true });
    console.log(
      `\n${red(bold("Deleted the archive"))} ${dim("— it would show a black screen in review.")}\n`,
    );
    return 1;
  }

  console.log(dim("\nUpload this file at Playgama → your game → Build.\n"));
  return 0;
}

process.exit(await main());

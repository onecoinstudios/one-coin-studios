#!/usr/bin/env bun
/**
 * package-game — turn a game build folder into a Playgama submission archive,
 * or refuse, with reasons.
 *
 *   bun run package:game public/test-build
 *   bun run package:game games/market-day --out builds/market-day-1.0.0.zip
 *   bun run package:game public/test-build --check        # validate, no zip
 *   bun run package:game public --all                     # validate every build folder
 *
 * A failed check means no archive is written at all: the point is to lose ten
 * seconds here rather than 1-5 business days in review. `--all` is what CI runs,
 * so a broken build folder cannot be pushed.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { gateArchive, type GateResult } from "./lib/runtime-gate.ts";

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
      "  bun run package:game <root> --all",
      "",
      "  --out     where to write the archive (default: builds/<folder>.zip)",
      "  --check   static checks only: no archive, no browser",
      "  --all     find every build folder under <root> and validate each, no archive",
      "  --no-runtime  skip the headless browser gate (static checks only)",
      "",
      "A packaged archive is also unpacked, served and loaded in headless Chrome:",
      "Bridge must initialise and the game must send game_ready, or no archive is",
      "left behind. Needs Chrome/Chromium (set CHROME_PATH to choose one).",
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
    if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "builds") continue;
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

/** The runtime gate, reported like any other check. */
function printGate(label: string, result: GateResult): void {
  const mark = result.ok ? green("PASS") : red("FAIL");
  const timing = dim(
    result.probe?.platform
      ? `  (${result.probe.platform}, ${result.durationMs} ms)`
      : `  (${result.durationMs} ms)`,
  );
  console.log(`${mark}  Runtime: Bridge initialises and game_ready fires${timing}`);

  if (!result.ok) {
    console.log(`      ${yellow(label)}  ${result.reason ?? "unknown failure"}`);
    for (const error of (result.probe?.errors ?? []).slice(0, 5)) {
      console.log(`      ${yellow("script error")}  ${error}`);
    }
    for (const exception of result.exceptions.slice(0, 5)) {
      console.log(`      ${yellow("uncaught")}  ${exception}`);
    }
  }

  // The static check forbids these; seeing one here means it loaded at runtime.
  for (const url of result.externalRequests.slice(0, 5)) {
    console.log(`      ${yellow("external request")}  ${url}`);
  }
}

/* ------------------------------- all mode ------------------------------ */

async function runAll(root: string, noRuntime: boolean): Promise<number> {
  const folders = findGameFolders(root);
  const label = basename(root);

  if (folders.length === 0) {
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
    // green build and a reviewer staring at a black screen.
    const tempDir = mkdtempSync(join(tmpdir(), "playgama-gate-"));
    const tempArchive = join(tempDir, "build.zip");
    const built = buildArchive(folder, tempArchive, { quiet: true });
    if (built.code !== 0 || !built.archive) {
      failed.push(`${name} (archive)`);
    } else {
      const gate = await gateArchive(built.archive, { label: name });
      printGate(name, gate);
      if (!gate.ok) failed.push(`${name} (runtime)`);
    }
    rmSync(tempDir, { recursive: true, force: true });
    console.log("");
  }

  if (failed.length > 0) {
    console.log(`${red(bold("Refusing"))} — ${failed.length} of ${folders.length} not submittable:`);
    for (const entry of failed) console.log(`      ${yellow(entry)}`);
    console.log("");
    return 1;
  }

  console.log(`${green(bold("All clear"))} ${dim(`— ${label}: ${folders.length} submittable build ${folders.length === 1 ? "folder" : "folders"}`)}\n`);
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

  if (allMode) {
    if (outPath) {
      console.error(red("--all validates every folder; it cannot write one archive. Drop --out."));
      return 2;
    }
    return runAll(root, noRuntime);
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

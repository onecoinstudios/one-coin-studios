#!/usr/bin/env bun
/**
 * package-game — turn a game build folder into a Playgama submission archive,
 * or refuse, with reasons.
 *
 *   bun run package:game public/test-build
 *   bun run package:game games/market-day --out builds/market-day-1.0.0.zip
 *   bun run package:game games/market-day --check        # validate, no zip
 *
 * A failed check means no archive is written at all: the point is to lose ten
 * seconds here rather than 1-5 business days in review.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";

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
      "",
      "  --out     where to write the archive (default: builds/<folder>.zip)",
      "  --check   run the checks and report, but build nothing",
      "",
      "Exits 0 when the folder is submittable, 1 when a check fails.",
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
    title: `Total size within 300 MB`,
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

  const configPath = join(root, "playgama-bridge-config.json");
  const elsewhere = files.filter((f) => basename(f.rel) === "playgama-bridge-config.json");

  if (!existsSync(configPath)) {
    result.findings.push({ where: "playgama-bridge-config.json", detail: "missing from the folder root" });
    for (const file of elsewhere) {
      result.findings.push({ where: file.rel, detail: "found here instead — move it next to index.html" });
    }
    return result;
  }

  try {
    JSON.parse(readFileSync(configPath, "utf8"));
  } catch (error) {
    result.findings.push({
      where: "playgama-bridge-config.json",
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
  addFindings(result, files.filter((f) => !f.sdk), STORAGE_PATTERNS[0][0], STORAGE_PATTERNS[0][1]);
  addFindings(result, files.filter((f) => !f.sdk), STORAGE_PATTERNS[1][0], STORAGE_PATTERNS[1][1]);
  addFindings(result, files.filter((f) => !f.sdk), STORAGE_PATTERNS[2][0], STORAGE_PATTERNS[2][1]);
  addFindings(result, files.filter((f) => !f.sdk), STORAGE_PATTERNS[3][0], STORAGE_PATTERNS[3][1]);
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

/* -------------------------------- report ------------------------------- */

function printResult(result: CheckResult): void {
  const mark = result.ok ? green("PASS") : red("FAIL");
  const note = result.note ? dim(`  (${result.note})`) : "";
  console.log(`${mark}  ${result.title}${note}`);
  for (const finding of result.findings) {
    console.log(`      ${yellow(finding.where)}  ${finding.detail}`);
  }
}

/* --------------------------------- main -------------------------------- */

function main(): number {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    usage();
    return argv.length === 0 ? 2 : 0;
  }

  const positional: string[] = [];
  let outPath: string | null = null;
  let checkOnly = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") {
      checkOnly = true;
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
    console.error(red("Give exactly one game folder."));
    usage();
    return 2;
  }

  const root = resolve(positional[0]);
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    console.error(red(`Not a folder: ${positional[0]}`));
    return 2;
  }

  const files = walk(root);
  if (files.length === 0) {
    console.error(red(`No files in ${positional[0]} — nothing to package.`));
    return 2;
  }

  console.log(bold(`\nPackaging ${basename(root)}`) + dim(`  (${root})`));
  console.log(dim(`${files.length} files\n`));

  const results: CheckResult[] = [
    checkIndexAtRoot(files, root),
    checkConfig(files, root),
    checkSize(files),
    checkFilenames(files),
    checkExternalUrls(files),
    checkStorage(files),
    checkAnalytics(files),
  ];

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

  const archive = resolve(outPath ?? join(process.cwd(), "builds", `${basename(root)}.zip`));
  if (dirname(archive) !== "" && !existsSync(dirname(archive))) {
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
    return 2;
  }

  // Prove the layout rather than assume it, then report what Playgama receives.
  const listing = spawnSync("unzip", ["-l", archive], { encoding: "utf8" });
  if (listing.status !== 0) {
    console.error(red(`\nCould not read back the archive: ${listing.stderr ?? "unzip failed"}`));
    return 2;
  }

  const entries = listing.stdout
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((cols) => cols.length >= 4 && /^\d+$/.test(cols[0]));

  const atRoot = entries.some((cols) => cols[cols.length - 1] === "index.html");
  if (!atRoot) {
    console.error(red("\nThe archive does not have index.html at its root — deleted."));
    rmSync(archive, { force: true });
    return 1;
  }

  const archiveSize = statSync(archive).size;
  console.log(
    `\n${green(bold("Ready"))} ${dim("·")} ${humanBytes(archiveSize)} zipped ${dim("·")} ${entries.length} entries`,
  );
  console.log(`${dim("archive")}  ${archive}`);
  console.log(`${dim("layout")}   index.html at root ✓  bridge config at root ✓`);
  console.log(dim("\nUpload this file at Playgama → your game → Build.\n"));
  return 0;
}

process.exit(main());

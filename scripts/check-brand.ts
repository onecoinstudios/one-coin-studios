#!/usr/bin/env bun
/**
 * check:brand — the icons on the page are the ones the generator makes, at the
 * size the page asks for, and they stay small.
 *
 *   bun run check:brand
 *
 * `bun run build:brand` (scripts/build-brand-icons.py) cuts every icon from the
 * one brand logo, and compresses the 512px mark on the way out. That script is
 * the only thing allowed to write those files, but nothing stops someone from
 * exporting the logo by hand instead — which is exactly how a 160 kB PNG ends up
 * on a page that draws it at 32 px. A straight re-export of the artwork is about
 * twice the bytes, and no test would have noticed.
 *
 * So the committed files are measured here, on every push:
 *
 *   - every icon exists, is a real PNG or ICO, and has the pixel size the page
 *     and manifest advertise (the mark is 512, and the manifest says 512x512)
 *   - each place the mark is drawn requests a copy cut to its display size: the
 *     header's 64px file at 32px, the play page badge's 144px file at 72px —
 *     never the 512px manifest mark, which costs about 80 kB for pixels nobody
 *     sees
 *   - the logo on disk is still the one the set was cut from: build:brand
 *     records its SHA-256 in scripts/lib/brand-source.json, so replacing the
 *     artwork without regenerating fails here instead of shipping icons that
 *     no longer match the brand
 *   - the mark and the favicons keep their alpha, so a soft edge stays soft
 *   - no file exceeds its budget in scripts/lib/brand-budgets.json — the same
 *     numbers build:brand enforces after it writes
 *   - the duplicate 512px file that used to ship beside the mark is gone
 *   - every page the build emits (found the same way vite.config.ts finds
 *     routes, in scripts/lib/page-routes.ts) draws the mark from the copy cut
 *     for its display size, and every /brand/ URL it names resolves
 *
 * Exits 0 when the icon set is usable, 1 when it is not, 2 on bad usage.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

import { pageFiles } from "./lib/page-routes.ts";

const repoRoot = resolve(import.meta.dir, "..");
const publicDir = join(repoRoot, "public");
const brandDir = join(publicDir, "brand");
const budgetPath = join(repoRoot, "scripts", "lib", "brand-budgets.json");
const sourcePath = join(brandDir, "one-coin-logo.webp");
const recordPath = join(repoRoot, "scripts", "lib", "brand-source.json");
const manifestPath = join(publicDir, "site.webmanifest");
// Discovered, not listed: a new page folder is checked with no edit here.
const PAGES = pageFiles(repoRoot);
// Only the play page carries the empty-state badge; the rest are studio pages.
const PLAY_PAGE = join("play", "index.html");
const MARK = "one-coin-mark.png";
const HEADER_MARK = "one-coin-mark-64.png";
const BADGE_MARK = "one-coin-mark-144.png";

const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const paint = (code: string) => (text: string) => (useColor ? `\u001b[${code}m${text}\u001b[0m` : text);
const red = paint("31");
const green = paint("32");
const yellow = paint("33");
const dim = paint("2");
const bold = paint("1");

function usage(): void {
  console.log(
    [
      bold("Usage"),
      "  bun run check:brand",
      "",
      "  Checks the committed brand icons: every file exists at the pixel size the",
      "  pages and manifest use, the pages draw the 64 and 144px copies instead of",
      "  the 512px mark, alpha is intact, no file is over its budget in",
      "  scripts/lib/brand-budgets.json, and the logo still hashes to what",
      "  build:brand recorded in scripts/lib/brand-source.json — so a replaced logo",
      "  with a stale icon set fails instead of shipping.",
      "",
      "Exits 0 when the icon set is usable, 1 when it is not, 2 on bad usage.",
    ].join("\n"),
  );
}

const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) {
  usage();
  process.exit(0);
}

const unknown = argv.find((arg) => arg.startsWith("-"));
if (unknown) {
  console.error(red(`Unknown option ${unknown}`));
  process.exit(2);
}

type Problem = { where: string; detail: string };
const problems: Problem[] = [];
let passed = 0;

function check(label: string, problemsHere: Problem[]): void {
  if (problemsHere.length === 0) {
    passed += 1;
    console.log(`  ${green("PASS")}  ${label}`);
    return;
  }
  console.log(`  ${red("FAIL")}  ${label}`);
  for (const problem of problemsHere) console.log(`      ${yellow(problem.detail)}`);
  problems.push(...problemsHere);
}

/** The pixel size and colour type in a PNG's IHDR, or null if it is not a PNG. */
function pngHeader(bytes: Buffer): { width: number; height: number; colourType: number } | null {
  const signature = "89504e470d0a1a0a";
  if (bytes.length < 26 || bytes.subarray(0, 8).toString("hex") !== signature) return null;
  return {
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
    colourType: bytes.readUInt8(25),
  };
}

/** The sizes an ICO holds. */
function icoSizes(bytes: Buffer): number[] | null {
  if (bytes.length < 6 || bytes.readUInt16LE(0) !== 0 || bytes.readUInt16LE(2) !== 1) return null;
  const count = bytes.readUInt16LE(4);
  const sizes: number[] = [];
  for (let index = 0; index < count; index += 1) {
    const entry = 6 + index * 16;
    if (entry + 1 >= bytes.length) return null;
    sizes.push(bytes.readUInt8(entry) || 256);
  }
  return sizes;
}

const EXPECTED = [
  { file: MARK, width: 512, height: 512, alpha: true, note: "the manifest's 512px icon" },
  { file: HEADER_MARK, width: 64, height: 64, alpha: true, note: "the header, drawn at 32px" },
  { file: BADGE_MARK, width: 144, height: 144, alpha: true, note: "the play page badge, drawn at 72px" },
  { file: "favicon-192.png", width: 192, height: 192, alpha: true, note: "manifest" },
  { file: "favicon-32.png", width: 32, height: 32, alpha: true, note: "tab" },
  { file: "apple-touch-icon.png", width: 180, height: 180, alpha: false, note: "iOS home screen" },
];

const budgets = JSON.parse(readFileSync(budgetPath, "utf8")) as Record<string, number>;

console.log(bold("\nBrand icons") + dim(`  ${brandDir.slice(repoRoot.length + 1)}/`));

check(
  "the logo the icons are cut from is still here",
  existsSync(sourcePath)
    ? []
    : [{ where: "one-coin-logo.webp", detail: "public/brand/one-coin-logo.webp is missing, so the set cannot be regenerated" }],
);

// The set is only valid for the artwork it was cut from. A new logo with old
// icons is the quiet kind of wrong: everything renders, and the wrong mark.
const sourceProblems: Problem[] = [];
if (existsSync(sourcePath)) {
  const actual = createHash("sha256").update(readFileSync(sourcePath)).digest("hex");
  try {
    const record = JSON.parse(readFileSync(recordPath, "utf8")) as { sha256?: unknown };
    if (typeof record.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(record.sha256)) {
      sourceProblems.push({
        where: "brand-source.json",
        detail: "holds no usable sha256 for the logo, so it is unknown which artwork the icons came from — run `bun run build:brand`",
      });
    } else if (record.sha256 !== actual) {
      sourceProblems.push({
        where: "one-coin-logo.webp",
        detail: `does not match the logo the icons were generated from (on disk ${actual.slice(0, 12)}…, recorded ${record.sha256.slice(0, 12)}…) — the icon set is stale, so run \`bun run build:brand\``,
      });
    }
  } catch (error) {
    sourceProblems.push({
      where: "brand-source.json",
      detail: `could not be read (${(error as Error).message}) — run \`bun run build:brand\` to record the logo's hash`,
    });
  }
}
check("the icons were generated from the logo on disk", sourceProblems);

for (const expected of EXPECTED) {
  const path = join(brandDir, expected.file);
  const found: Problem[] = [];
  if (!existsSync(path) || !statSync(path).isFile()) {
    found.push({ where: expected.file, detail: "missing from public/brand/" });
    check(`${expected.file} is ${expected.width}x${expected.height}`, found);
    continue;
  }
  const bytes = readFileSync(path);
  const header = pngHeader(bytes);
  if (!header) {
    found.push({ where: expected.file, detail: "is not a PNG" });
  } else {
    if (header.width !== expected.width || header.height !== expected.height) {
      found.push({
        where: expected.file,
        detail: `is ${header.width}x${header.height}, but the page and manifest use ${expected.width}x${expected.height} (${expected.note})`,
      });
    }
    const hasAlpha = header.colourType === 6;
    if (expected.alpha && !hasAlpha) {
      found.push({ where: expected.file, detail: "lost its alpha channel, so the soft edge turns into a hard rim" });
    }
    if (!expected.alpha && hasAlpha) {
      found.push({ where: expected.file, detail: "should be opaque — iOS paints transparency black" });
    }
  }
  check(`${expected.file} is ${expected.width}x${expected.height}`, found);
}

const ico = join(brandDir, "favicon.ico");
const icoProblems: Problem[] = [];
if (!existsSync(ico)) {
  icoProblems.push({ where: "favicon.ico", detail: "missing from public/brand/" });
} else {
  const sizes = icoSizes(readFileSync(ico));
  if (!sizes) icoProblems.push({ where: "favicon.ico", detail: "is not an ICO" });
  else if (![16, 32, 48].every((size) => sizes.includes(size))) {
    icoProblems.push({ where: "favicon.ico", detail: `holds ${sizes.join(", ") || "no"} sizes; 16, 32 and 48 are expected` });
  }
}
check("favicon.ico holds 16, 32 and 48px", icoProblems);

const budgetProblems: Problem[] = [];
for (const [file, limit] of Object.entries(budgets)) {
  const path = join(brandDir, file);
  if (!existsSync(path)) {
    budgetProblems.push({ where: file, detail: "has a budget but is not on disk" });
    continue;
  }
  const size = statSync(path).size;
  if (size > limit) {
    budgetProblems.push({
      where: file,
      detail: `${(size / 1024).toFixed(1)} kB over its ${(limit / 1024).toFixed(1)} kB budget — a plain re-export of the artwork lands near 160 kB, which is what these budgets keep out. Run \`bun run build:brand\`.`,
    });
  }
}
check("every file is within its byte budget", budgetProblems);

check(
  "the duplicate 512px file is still gone",
  existsSync(join(brandDir, "favicon-512.png"))
    ? [{ where: "favicon-512.png", detail: "is back beside the mark — the mark is the one 512px asset, so delete this copy" }]
    : [],
);

// The page and the manifest must ask for that one mark, at the size it is.
const manifestProblems: Problem[] = [];
let markIconSizes: string | null = null;
try {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    icons?: Array<{ src?: string; sizes?: string }>;
  };
  const icons = manifest.icons ?? [];
  if (icons.length === 0) manifestProblems.push({ where: "site.webmanifest", detail: "lists no icons" });
  for (const icon of icons) {
    if (!icon.src) {
      manifestProblems.push({ where: "site.webmanifest", detail: "has an icon with no src" });
      continue;
    }
    if (!existsSync(join(publicDir, icon.src))) {
      manifestProblems.push({ where: "site.webmanifest", detail: `points at ${icon.src}, which is not in public/` });
    }
    if (icon.src === `brand/${MARK}`) markIconSizes = icon.sizes ?? null;
  }
  if (markIconSizes === null) {
    manifestProblems.push({ where: "site.webmanifest", detail: `no icon entry points at brand/${MARK}` });
  } else if (markIconSizes !== "512x512") {
    manifestProblems.push({
      where: "site.webmanifest",
      detail: `advertises ${MARK} as ${markIconSizes}; the file is 512x512, so the launcher would scale a lie`,
    });
  }
} catch (error) {
  manifestProblems.push({ where: "site.webmanifest", detail: `could not be read: ${(error as Error).message}` });
}
check("the manifest points at the one mark, as 512x512", manifestProblems);

const pageProblems: Problem[] = [];
for (const page of PAGES) {
  const path = join(repoRoot, page);
  if (!existsSync(path)) {
    pageProblems.push({ where: page, detail: "is missing" });
    continue;
  }
  const html = readFileSync(path, "utf8");

  // The page must draw the copy cut for its display size, and say so with the
  // same width the stylesheet uses, so the space is reserved before it loads.
  const draw = (file: string, width: number, what: string): Problem[] => {
    const tag = new RegExp(`<img[^>]+src="/brand/${file}"[^>]*>`).exec(html);
    if (!tag) {
      return [{ where: page, detail: `has no <img src="/brand/${file}"> for the ${what} — it draws at ${width}px, so the 512px mark downloads about 80 kB for nothing` }];
    }
    if (!new RegExp(`width="${width}"`).test(tag[0])) {
      return [{ where: page, detail: `${what} <img> does not declare width="${width}", the size the stylesheet draws it at` }];
    }
    return [];
  };

  pageProblems.push(...draw(HEADER_MARK, 32, "header mark"));
  if (page === PLAY_PAGE) pageProblems.push(...draw(BADGE_MARK, 72, "empty-state badge"));

  if (new RegExp(`<img[^>]+src="/brand/${MARK}"`).test(html)) {
    pageProblems.push({
      where: page,
      detail: `draws the 512px /brand/${MARK} in an <img>; pages draw the ${HEADER_MARK} or ${BADGE_MARK} copy instead`,
    });
  }

  for (const [, url] of html.matchAll(/(?:href|src)="(\/brand\/[^"]+)"/g)) {
    const file = join(publicDir, url.replace(/^\/+/, ""));
    if (!existsSync(file)) pageProblems.push({ where: page, detail: `references ${url}, which is not in public/` });
    if (url.endsWith("favicon-512.png")) {
      pageProblems.push({ where: page, detail: `references the duplicate ${url}; point it at /brand/${MARK}` });
    }
  }
}
check("each page draws the mark from its own small copy, and every /brand/ URL resolves", pageProblems);

if (problems.length === 0) {
  console.log(`\n${green(bold("Icons are in shape"))} ${dim(`— ${passed} checks passed`)}\n`);
  process.exit(0);
}

console.log(`\n${red(bold("The brand icons cannot ship"))} — ${problems.length} problem${problems.length === 1 ? "" : "s"}:\n`);
for (const problem of problems) console.log(`      ${yellow(problem.where)}: ${problem.detail}`);
console.log(dim("\nRegenerate the set with `bun run build:brand` rather than exporting the logo by hand.\n"));
process.exit(1);

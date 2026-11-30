/**
 * build-ledger — the record that ties a submission archive to the build a
 * player is served, and the Playgama approval that allows it to be served.
 *
 * Two copies of every game exist: the archive uploaded to Playgama for review,
 * and the folder under public/builds/<slug>/<version>/ that the play page
 * loads. They are only the same build if their contents match, so both are
 * identified by one content digest and that digest is what releases.json holds.
 *
 * The digest is deliberately simple, and stable across machines and time:
 *
 *   for each file, in sorted path order:   "<sha256 of bytes>  <path>"
 *   digest = sha256 of those lines joined with "\n" plus a trailing "\n"
 *
 * It covers names and bytes only — no mtimes, permissions, zip metadata or
 * directory entries — so unpacking the archive and digesting the result gives
 * exactly the digest of the folder it was built from. Paths are relative to
 * the build root and forward-slashed, so a Windows checkout agrees too.
 *
 * The archive's own bytes are hashed separately (`archiveSha256`): that is the
 * file you upload, and its hash proves the upload is the one on record.
 *
 * `approval` is the revenue gate. Advertising is paid on approved builds, and
 * an unapproved build must not be on the site at all, so a release without an
 * approval record is staged: kept, verified, and pruned out of dist/.
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

/** Where the ledger lives, relative to the repo root. Committed on purpose. */
export const LEDGER_FILE = "releases.json";

/** Published builds, inside public/ so they are served by the same static host. */
export const BUILDS_DIR = "public/builds";

/** Build junk that must never reach a release (packaging skips the same names). */
const IGNORED = new Set([".DS_Store", ".git", "node_modules"]);

/** Playgama's decision on a build. Absent means staged: not deployable. */
export type Approval = {
  /** Day the build was approved, YYYY-MM-DD. */
  date: string;
  /** Where that approval is recorded: console game id, review email, anything checkable. */
  reference: string;
};

export type Release = {
  /** Immutable path segment. Once published, this version never changes. */
  version: string;
  /** Day the release was cut, YYYY-MM-DD. */
  releasedAt: string;
  /** Content digest of public/builds/<slug>/<version>/ — what players load. */
  digest: string;
  /** Submission archive, path relative to the repo root. */
  archive: string;
  /** Hash of the archive's bytes — the file handed to Playgama. */
  archiveSha256: string;
  files: number;
  bytes: number;
  /** null until Playgama approves this exact build. */
  approval: Approval | null;
};

export type GameReleases = {
  slug: string;
  /**
   * The approved release the play page loads. Empty means nothing is published:
   * every release is still waiting for approval. Change this line and only this
   * line to roll back.
   */
  active: string;
  releases: Release[];
};

export type Ledger = { games: GameReleases[] };

/* ------------------------------- ledger I/O ---------------------------- */

export function ledgerPath(repoRoot: string): string {
  return join(repoRoot, LEDGER_FILE);
}

export function readLedger(repoRoot: string): Ledger {
  const file = ledgerPath(repoRoot);
  if (!existsSync(file)) return { games: [] };
  const parsed = JSON.parse(readFileSync(file, "utf8")) as Ledger;
  if (!parsed || !Array.isArray(parsed.games)) {
    throw new Error(`${LEDGER_FILE} has no "games" array`);
  }
  return parsed;
}

export function writeLedger(repoRoot: string, ledger: Ledger): void {
  writeFileSync(ledgerPath(repoRoot), `${JSON.stringify(ledger, null, 2)}\n`);
}

export function gameReleases(ledger: Ledger, slug: string): GameReleases | undefined {
  return ledger.games.find((game) => game.slug === slug);
}

export function findRelease(ledger: Ledger, slug: string, version: string): Release | undefined {
  return gameReleases(ledger, slug)?.releases.find((release) => release.version === version);
}

export function isApproved(release: Release | undefined): boolean {
  return Boolean(release?.approval);
}

/**
 * References that read as an approval but are a fixture, a placeholder or a TODO.
 * One review approves one build, so a string like this in a real ledger is either
 * a leftover from a test or a promise nobody has kept yet.
 */
export const PLACEHOLDER_REFERENCE =
  /^(?:fixture|dummy|fake|placeholder|todo|tbd|example|sample|n\/a|none|x{3,}|0{3,})\b|not-a-playgama-record|not-a-real|not a real/i;

export function isPlaceholderReference(reference: string): boolean {
  return PLACEHOLDER_REFERENCE.test(reference.trim());
}

/** The release the play page may serve: `active`, only if Playgama approved it. */
export function approvedActive(ledger: Ledger, slug: string): Release | undefined {
  const game = gameReleases(ledger, slug);
  if (!game || !game.active) return undefined;
  const release = game.releases.find((entry) => entry.version === game.active);
  return isApproved(release) ? release : undefined;
}

/** Every release of every game that carries a Playgama approval. */
export function approvedKeys(ledger: Ledger): Set<string> {
  const keys = new Set<string>();
  for (const game of ledger.games) {
    for (const release of game.releases) {
      if (release.approval) keys.add(`${game.slug}/${release.version}`);
    }
  }
  return keys;
}

/* --------------------------------- paths ------------------------------- */

/** URL of the build, relative to the site base. What the play page loads. */
export function servedPath(slug: string, version: string): string {
  return `builds/${slug}/${version}/index.html`;
}

/** Folder of the build, relative to the repo root. */
export function releaseDir(slug: string, version: string): string {
  return `${BUILDS_DIR}/${slug}/${version}`;
}

/* -------------------------------- digests ------------------------------ */

export function sha256(value: string | Uint8Array): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

export function fileSha256(path: string): string {
  return sha256(readFileSync(path));
}

/**
 * Every file under dir, as forward-slashed relative paths, sorted. Nested
 * archives are skipped because packaging refuses to put one in a submission.
 */
export function listFiles(dir: string, base = dir, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED.has(entry.name)) continue;
    if (entry.name.toLowerCase().endsWith(".zip")) continue;
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) listFiles(abs, base, out);
    else if (entry.isFile()) out.push(relative(base, abs).split(sep).join("/"));
  }
  return out;
}

export type FolderDigest = { digest: string; files: number; bytes: number };

export function folderDigest(dir: string): FolderDigest {
  const paths = listFiles(dir).sort();
  const lines: string[] = [];
  let bytes = 0;

  for (const rel of paths) {
    const abs = join(dir, rel);
    bytes += statSync(abs).size;
    lines.push(`${fileSha256(abs)}  ${rel}`);
  }

  return { digest: sha256(`${lines.join("\n")}\n`), files: paths.length, bytes };
}

/** Unpack a submission archive and digest exactly what a reviewer would run. */
export function archiveContentsDigest(archivePath: string): FolderDigest {
  const dir = mkdtempSync(join(tmpdir(), "build-digest-"));
  try {
    const unpack = Bun.spawnSync(["unzip", "-q", "-o", archivePath, "-d", dir], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (unpack.exitCode !== 0) {
      throw new Error(
        `could not unpack ${basename(archivePath)}: ${unpack.stderr.toString().trim() || "unzip failed"}`,
      );
    }
    return folderDigest(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Copy a build exactly as it was walked — no stray .DS_Store, no build junk —
 * so the served folder holds the same file set the archive was made from.
 */
export function copyBuild(source: string, dest: string): number {
  const paths = listFiles(source);
  for (const rel of paths) {
    const to = join(dest, rel);
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, readFileSync(join(source, rel)));
  }
  return paths.length;
}

/** Absolute path of a release folder recorded in the ledger. */
export function releaseAbsPath(repoRoot: string, slug: string, version: string): string {
  return resolve(repoRoot, releaseDir(slug, version));
}

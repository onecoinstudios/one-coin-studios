/**
 * gate-cache — remember a passing runtime gate, keyed by build digest.
 *
 * The runtime gate is the only check that launches a browser, so it is the one
 * whose cost grows with the catalogue: every push re-proved the same bytes with
 * the same browser. A verdict is a function of exactly two things — the build's
 * contents, and the gate that ran it — so both go into the key:
 *
 *   digest   the same content digest releases.json records for a build
 *   harness  hash of runtime-gate.ts (probe, launch flags, timeouts) plus the
 *            browser binary that would run it (its version, or its size and
 *            mtime when `--version` is unavailable)
 *
 * An unchanged build under an unchanged gate is a hit and skips the launch. A
 * changed build is a new digest; an upgraded browser or an edited probe is a new
 * harness, which invalidates every entry at once. Either way it gates in full.
 *
 * Only passes are stored. A failure is never remembered: a red build must be
 * re-run and seen rather than reported from a file, and caching it would pin a
 * broken verdict in place after the cause was fixed.
 *
 * The cache is an optimisation and nothing more. A missing, stale, truncated or
 * unreadable file just means everything gates as it used to, and a read-only
 * checkout costs a missed write, not a failed build.
 */
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { sha256 } from "./build-ledger.ts";
import { findBrowser, type GateResult } from "./runtime-gate.ts";

/** Where the cache lives, relative to the repo root. Gitignored. */
export const GATE_CACHE_FILE = ".cache/gate-cache.json";

/** Newest entries kept. Well past any plausible catalogue; bounds the file. */
const MAX_ENTRIES = 200;

export type GateCacheEntry = {
  /** Fingerprint of the gate that produced this verdict — see harnessFingerprint. */
  harness: string;
  /** Day the browser last passed this exact build, YYYY-MM-DD. */
  at: string;
  /** Platform id the game reported, for the log line. */
  platform: string | null;
  /** How long that run took, so a skipped run still reports something real. */
  durationMs: number;
};

export type GateCache = {
  /** A previous pass for this digest under the current gate, if there is one. */
  hit(digest: string): GateCacheEntry | undefined;
  /** Remember a pass. Never called with a failure. */
  remember(digest: string, result: GateResult): void;
  save(): void;
};

type CacheFile = { version: number; entries: Record<string, GateCacheEntry> };

function readEntries(file: string): Record<string, GateCacheEntry> {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<CacheFile>;
    if (parsed?.version !== 1 || !parsed.entries || typeof parsed.entries !== "object") return {};
    return parsed.entries;
  } catch {
    return {};
  }
}

/**
 * Which browser would run the gate. Upgrading it can change a verdict, so the
 * version belongs in the key. `--version` is a fraction of a launch; the stat
 * fallback covers builds that do not answer it.
 */
function browserIdentity(browser: string | null): string {
  if (!browser) return "no-browser";
  const banner = Bun.spawnSync([browser, "--version"], { stdout: "pipe", stderr: "ignore" });
  const version = banner.exitCode === 0 ? banner.stdout.toString().trim() : "";
  if (version) return `${browser} ${version}`;
  try {
    const info = statSync(browser);
    return `${browser} ${info.size}:${Math.round(info.mtimeMs)}`;
  } catch {
    return browser;
  }
}

/**
 * Hash of everything a verdict depends on besides the build: the gate's source
 * and the browser that runs it. Editing the probe or the launch flags retires
 * every cached pass, which is what keeps this from vouching for a gate that no
 * longer exists.
 */
export function harnessFingerprint(gateSourcePath: string, browser: string | null): string {
  return sha256(`${readFileSync(gateSourcePath, "utf8")}\n${browserIdentity(browser)}`);
}

export function openGateCache(repoRoot: string): GateCache {
  const file = join(repoRoot, GATE_CACHE_FILE);
  const harness = harnessFingerprint(join(import.meta.dir, "runtime-gate.ts"), findBrowser());
  const entries = readEntries(file);

  return {
    hit(digest) {
      const entry = entries[digest];
      return entry && entry.harness === harness ? entry : undefined;
    },
    remember(digest, result) {
      entries[digest] = {
        harness,
        at: new Date().toISOString().slice(0, 10),
        platform: result.probe?.platform ?? null,
        durationMs: result.durationMs,
      };
    },
    save() {
      // Entries from another harness can never match again; keeping only the
      // current one keeps the file from carrying a history of every browser.
      const kept = Object.entries(entries)
        .filter(([, entry]) => entry.harness === harness)
        .sort((a, b) => (a[1].at < b[1].at ? 1 : -1))
        .slice(0, MAX_ENTRIES);
      try {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, `${JSON.stringify({ version: 1, entries: Object.fromEntries(kept) }, null, 2)}\n`);
      } catch {
        /* read-only checkout: the next run simply gates in full again */
      }
    },
  };
}

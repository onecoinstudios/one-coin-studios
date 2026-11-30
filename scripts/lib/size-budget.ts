/**
 * size-budget — the one number that decides whether a deploy fits.
 *
 * It is a property of the site, not of a run: the cap is not a flag and not an
 * environment variable, because "raise the budget until it passes" is the
 * failure mode this number exists to prevent. `check:size` enforces it on the
 * built artifact, and `package:game --release` refuses a game that would push
 * dist/ past it, so a heavy title is caught before an archive exists rather than
 * at the end of CI.
 */
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/** What a player may download. Fixed on purpose; changing it is a commit. */
export const SIZE_BUDGET_MB = 25;
export const SIZE_BUDGET_BYTES = SIZE_BUDGET_MB * 1024 * 1024;

/** Bytes of every file under dir, recursively. A missing folder counts as zero. */
export function bytesIn(dir: string): number {
  let total = 0;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) total += bytesIn(abs);
    else if (entry.isFile()) total += statSync(abs).size;
  }
  return total;
}

export function humanBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} kB`;
  return `${bytes} B`;
}

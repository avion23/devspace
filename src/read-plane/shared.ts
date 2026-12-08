import type { Dirent } from "node:fs";
import { sep } from "node:path";

/** Directory names skipped across read-only filesystem traversal and search. */
export const ALWAYS_SKIPPED_DIRS = new Set([".git", "node_modules"]);

/** Clamps a finite numeric option into `[min, max]`, falling back when unset or non-finite. */
export function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;

  const truncated = Math.trunc(value);

  if (truncated < min) return min;

  if (truncated > max) return max;

  return truncated;
}

/** Converts platform path separators to POSIX `/` segments. */
export function toPosixPath(pathValue: string): string {
  return sep === "/" ? pathValue : pathValue.split(sep).join("/");
}

/** Lexicographic code-unit comparator for deterministic listings. */
export function compareLexicographically(a: string, b: string): number {
  if (a < b) return -1;

  if (a > b) return 1;

  return 0;
}

/** Returns directory entries sorted deterministically by name. */
export function sortDirents(entries: Dirent[]): Dirent[] {
  return [...entries].sort((a, b) => compareLexicographically(a.name, b.name));
}

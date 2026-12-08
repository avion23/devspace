import type { Dirent } from "node:fs";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { AccessDeniedError, isPathInsideRoot } from "../roots.js";
import type { Workspace, WorkspaceRegistry } from "../workspaces.js";

const DEFAULT_MAX_DEPTH = 4;
const MIN_MAX_DEPTH = 1;
const MAX_MAX_DEPTH = 10;

const DEFAULT_MAX_ENTRIES = 300;
const MIN_MAX_ENTRIES = 1;
const MAX_MAX_ENTRIES = 2000;

const ALWAYS_SKIPPED_DIRS = new Set([".git", "node_modules"]);

/** Input options for listing workspace files and directories. */
export interface ListFilesInput {
  path?: string;
  maxDepth?: number;
  maxEntries?: number;
  includeHidden?: boolean;
}

/** Deterministic, root-contained directory listing result. */
export interface ListFilesResult {
  root: string;
  entries: string[];
  truncated: boolean;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;

  const truncated = Math.trunc(value);

  if (truncated < min) return min;

  if (truncated > max) return max;

  return truncated;
}

function toPosixPath(pathValue: string): string {
  return sep === "/" ? pathValue : pathValue.split(sep).join("/");
}

function compareLexicographically(a: string, b: string): number {
  if (a < b) return -1;

  if (a > b) return 1;

  return 0;
}

function sortDirents(entries: Dirent[]): Dirent[] {
  return [...entries].sort((a, b) => compareLexicographically(a.name, b.name));
}

interface ClassifiedEntry {
  isDirectory: boolean;
  canonicalPath: string;
}

async function classifyEntry(
  entry: Dirent,
  entryPath: string,
  canonicalRoot: string,
): Promise<ClassifiedEntry | undefined> {
  if (entry.isSymbolicLink()) {
    return classifySymbolicPath(entryPath, canonicalRoot);
  }

  let entryStat;

  try {
    entryStat = await lstat(entryPath);
  } catch {
    return undefined;
  }

  if (entryStat.isSymbolicLink()) {
    return classifySymbolicPath(entryPath, canonicalRoot);
  }

  let canonicalPath: string;

  try {
    canonicalPath = await realpath(entryPath);
  } catch {
    return undefined;
  }

  if (!isPathInsideRoot(canonicalPath, canonicalRoot)) {
    return undefined;
  }

  return {
    isDirectory: entryStat.isDirectory(),
    canonicalPath,
  };
}

async function classifySymbolicPath(
  entryPath: string,
  canonicalRoot: string,
): Promise<ClassifiedEntry | undefined> {
  let targetCanonical: string;

  try {
    targetCanonical = await realpath(entryPath);
  } catch {
    return undefined;
  }

  if (!isPathInsideRoot(targetCanonical, canonicalRoot)) {
    return undefined;
  }

  try {
    const targetStat = await stat(targetCanonical);

    return {
      isDirectory: targetStat.isDirectory(),
      canonicalPath: targetCanonical,
    };
  } catch {
    return undefined;
  }
}

/**
 * List files and directories inside a workspace path with strict canonical root
 * containment, symlink escape prevention, and bounded depth/entry counts.
 *
 * Returned `root` is relative to the workspace root (`"."` when listing the root),
 * and `entries` are lexicographically sorted POSIX paths relative to `root` with
 * directories suffixed by `"/"`.
 */
export async function listFilesTool(
  workspace: Workspace,
  workspaces: WorkspaceRegistry,
  input?: ListFilesInput,
): Promise<ListFilesResult> {
  const requestedPath = input?.path ?? ".";
  const resolvedBase = await workspaces.resolvePath(workspace, requestedPath);

  if (!isPathInsideRoot(resolvedBase, workspace.canonicalRoot)) {
    throw new AccessDeniedError(`Path is outside workspace root: ${requestedPath}`);
  }

  const baseStat = await stat(resolvedBase);

  if (!baseStat.isDirectory()) {
    throw new Error(`Path is not a directory: ${requestedPath}`);
  }

  const maxDepth = clampInt(input?.maxDepth, DEFAULT_MAX_DEPTH, MIN_MAX_DEPTH, MAX_MAX_DEPTH);
  const maxEntries = clampInt(input?.maxEntries, DEFAULT_MAX_ENTRIES, MIN_MAX_ENTRIES, MAX_MAX_ENTRIES);
  const includeHidden = input?.includeHidden === true;

  const entries: string[] = [];
  const visitedDirs = new Set<string>([resolvedBase]);
  let truncated = false;

  async function walk(currentDir: string, currentRelPrefix: string, depth: number): Promise<void> {
    if (truncated) return;

    const dirents = sortDirents(await readdir(currentDir, { withFileTypes: true }));

    for (const entry of dirents) {
      if (truncated) return;

      if (!includeHidden && entry.name.startsWith(".")) continue;

      const entryPath = join(currentDir, entry.name);
      const classified = await classifyEntry(entry, entryPath, workspace.canonicalRoot);

      if (!classified) continue;

      if (classified.isDirectory && ALWAYS_SKIPPED_DIRS.has(entry.name)) continue;

      const relativeEntry = currentRelPrefix ? `${currentRelPrefix}/${entry.name}` : entry.name;
      const formattedEntry = classified.isDirectory ? `${relativeEntry}/` : relativeEntry;

      if (entries.length >= maxEntries) {
        truncated = true;

        return;
      }

      entries.push(formattedEntry);

      if (classified.isDirectory && depth < maxDepth && !visitedDirs.has(classified.canonicalPath)) {
        visitedDirs.add(classified.canonicalPath);
        await walk(classified.canonicalPath, relativeEntry, depth + 1);
      }
    }
  }

  await walk(resolvedBase, "", 1);
  entries.sort(compareLexicographically);

  const relRoot = relative(workspace.canonicalRoot, resolvedBase);

  return {
    root: relRoot ? toPosixPath(relRoot) : ".",
    entries,
    truncated,
  };
}

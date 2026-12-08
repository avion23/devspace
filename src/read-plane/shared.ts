import { readdir, realpath, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { errorCode } from "../core/error-code.js";
import { AccessDeniedError, isPathInsideRoot } from "../roots.js";
import type { Workspace, WorkspaceRegistry } from "../workspaces.js";

/** Directory names skipped across read-only filesystem traversal and search. */
export const ALWAYS_SKIPPED_DIRS: ReadonlySet<string> = new Set([".git", "node_modules"]);

/** Inclusive integer range and default for one numeric tool option; the schema and the tool share it. */
export interface IntBounds {
  readonly min: number;
  readonly max: number;
  readonly fallback: number;
}

/** Returns `bounds.fallback` when `value` is omitted; rejects anything outside the inclusive integer range. */
export function resolveBoundedInt(value: number | undefined, label: string, bounds: IntBounds): number {
  if (value === undefined) return bounds.fallback;

  if (!Number.isInteger(value) || value < bounds.min || value > bounds.max) {
    throw new RangeError(`${label} must be an integer in [${bounds.min}, ${bounds.max}]; received ${value}.`);
  }

  return value;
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

/**
 * Resolves a model-supplied path to its canonical location and proves it lies inside the
 * workspace's canonical root. Missing paths fail here rather than deep inside a traversal.
 */
export async function resolveContainedPath(
  workspace: Workspace,
  workspaces: WorkspaceRegistry,
  requestedPath: string,
): Promise<string> {
  const canonicalPath = await realpath(await workspaces.resolvePath(workspace, requestedPath));

  if (!isPathInsideRoot(canonicalPath, workspace.canonicalRoot)) {
    throw new AccessDeniedError(`Path is outside workspace root: ${requestedPath}`);
  }

  return canonicalPath;
}

/** POSIX path of a canonical in-workspace path relative to the workspace root (`"."` for the root itself). */
export function workspaceRelativePath(workspace: Workspace, canonicalPath: string): string {
  const relPath = relative(workspace.canonicalRoot, canonicalPath);

  return relPath ? toPosixPath(relPath) : ".";
}

/** A directory child proven to live inside the workspace's canonical root. */
export interface ContainedEntry {
  name: string;
  /** Canonical absolute path; for a symlink this is its in-root target. */
  canonicalPath: string;
  kind: "directory" | "file";
}

const UNREADABLE_ENTRY_CODES: ReadonlySet<string> = new Set(["EACCES", "EPERM", "ENOENT", "ENOTDIR", "ELOOP"]);

/** Whether a traversal may step over this failure: the entry vanished or the user cannot read it. */
export function isUnreadableEntryError(cause: unknown): boolean {
  const code = errorCode(cause);

  return code !== undefined && UNREADABLE_ENTRY_CODES.has(code);
}

async function resolveSymlinkEntry(name: string, linkPath: string, canonicalRoot: string): Promise<ContainedEntry | undefined> {
  try {
    const canonicalPath = await realpath(linkPath);

    if (!isPathInsideRoot(canonicalPath, canonicalRoot)) return undefined;

    const targetStat = await stat(canonicalPath);

    if (targetStat.isDirectory()) return { name, canonicalPath, kind: "directory" };

    if (targetStat.isFile()) return { name, canonicalPath, kind: "file" };

    return undefined;
  } catch (error) {
    if (isUnreadableEntryError(error)) return undefined;

    throw error;
  }
}

/**
 * Reads one canonical in-root directory and returns its files and directories sorted by name.
 *
 * Cost is one `realpath` per directory rather than two syscalls per entry: a non-symlink child of
 * a contained directory is itself contained. The directory is re-resolved here, immediately before
 * it is read, so one that was swapped for a link leaving the root mid-walk yields nothing. Symlink
 * children are resolved and kept only when their target is inside `canonicalRoot`. Sockets, FIFOs,
 * devices, and dangling or escaping links are dropped.
 */
export async function readContainedDir(
  canonicalDir: string,
  canonicalRoot: string,
  includeName: (name: string) => boolean,
): Promise<ContainedEntry[]> {
  const resolvedDir = await realpath(canonicalDir);

  if (!isPathInsideRoot(resolvedDir, canonicalRoot)) return [];

  const dirents = await readdir(resolvedDir, { withFileTypes: true });
  const entries: ContainedEntry[] = [];

  for (const dirent of dirents) {
    if (!includeName(dirent.name)) continue;

    const entryPath = join(resolvedDir, dirent.name);

    if (dirent.isDirectory()) {
      entries.push({ name: dirent.name, canonicalPath: entryPath, kind: "directory" });
    } else if (dirent.isFile()) {
      entries.push({ name: dirent.name, canonicalPath: entryPath, kind: "file" });
    } else if (dirent.isSymbolicLink()) {
      const resolved = await resolveSymlinkEntry(dirent.name, entryPath, canonicalRoot);

      if (resolved) entries.push(resolved);
    }
  }

  entries.sort((a, b) => compareLexicographically(a.name, b.name));

  return entries;
}

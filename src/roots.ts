import { unsafeNarrow } from "./unsafe-narrow.js";
import { isObjectValue } from "./json-value.js";
import type { WireInput } from "./json-value.js";
import { homedir } from "node:os";
import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

export class AccessDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AccessDeniedError";
  }
}

export function expandHomePath(path: string): string {
  if (path === "~") return homedir();

  if (path.startsWith("~/") || (process.platform === "win32" && path.startsWith("~\\"))) {
    return resolve(homedir(), path.slice(2));
  }

  return path;
}

export function isPathInsideRoot(path: string, root: string): boolean {
  const resolvedPath = resolve(expandHomePath(path));
  const resolvedRoot = resolve(expandHomePath(root));
  const relationship = relative(resolvedRoot, resolvedPath);

  if (relationship === "") return true;

  return (
    !isAbsolute(relationship)
    && relationship !== ".."
    && !relationship.startsWith(`..${sep}`)
    && (process.platform !== "win32" || !relationship.startsWith("../"))
  );
}

export function assertAllowedPath(path: string, allowedRoots: string[]): string {
  const resolvedPath = resolve(expandHomePath(path));

  if (allowedRoots.some((root) => isPathInsideRoot(resolvedPath, root))) {
    return resolvedPath;
  }

  throw new AccessDeniedError(`Path is outside allowed roots: ${path}`);
}

export function resolveAllowedPath(inputPath: string, cwd: string, allowedRoots: string[]): string {
  const absolutePath = resolve(cwd, expandHomePath(inputPath));

  return assertAllowedPath(absolutePath, allowedRoots);
}

export async function resolveCanonicalAllowedPath(
  inputPath: string,
  cwd: string,
  allowedRoots: string[],
): Promise<string> {
  const absolutePath = resolve(cwd, expandHomePath(inputPath));
  const canonicalPath = await canonicalizePath(absolutePath);

  for (const root of allowedRoots) {
    let canonicalRoot: string;

    try {
      canonicalRoot = await realpath(resolve(expandHomePath(root)));
    } catch (error) {
      if (isMissingPathError(error)) continue;
      throw error;
    }

    if (isPathInsideRoot(canonicalPath, canonicalRoot)) return canonicalPath;
  }

  throw new AccessDeniedError(`Path is outside allowed roots: ${inputPath}`);
}

export async function resolvePathInsideCanonicalRoot(
  inputPath: string,
  cwd: string,
  _logicalRoot: string,
  canonicalRoot: string,
): Promise<string> {
  const absolutePath = resolve(cwd, expandHomePath(inputPath));
  const canonicalPath = await canonicalizePath(absolutePath);

  if (isPathInsideRoot(canonicalPath, canonicalRoot)) return canonicalPath;
  throw new AccessDeniedError(`Path is outside allowed roots: ${inputPath}`);
}

/**
 * Reject already-swapped symlink ancestors before a path-based file open.
 *
 * Only the directories between `path` and `root` are checked: `root` is a
 * canonical directory the caller already confined `path` to, and directories
 * above it may legitimately be symlinks (`/tmp`, `/var` on macOS, symlinked
 * home directories).
 */
export async function assertNoSymlinkPathAncestors(path: string, root: string): Promise<void> {
  let directory = dirname(resolve(path));
  const stop = resolve(root);

  if (directory !== stop && !isPathInsideRoot(directory, stop)) {
    throw new AccessDeniedError(`Path is outside its root: ${path}`);
  }

  for (;;) {
    if (!(await lstat(directory)).isDirectory()) {
      throw new AccessDeniedError(`Path has a non-directory or symbolic-link ancestor: ${directory}`);
    }

    if (directory === stop) return;
    directory = dirname(directory);
  }
}

export async function canonicalizePath(path: string): Promise<string> {
  const absolutePath = resolve(expandHomePath(path));
  let candidate = absolutePath;

  for (;;) {
    try {
      const boundaryPath = await realpath(candidate);
      const suffix = relative(candidate, absolutePath);

      return suffix ? resolve(boundaryPath, suffix) : boundaryPath;
    } catch (error) {
      if (!isMissingPathError(error)) throw error;

      try {
        const stats = await lstat(candidate);

        if (stats.isSymbolicLink()) {
          throw new AccessDeniedError(`Cannot resolve symbolic link: ${path}`);
        }
      } catch (lstatError) {
        if (!isMissingPathError(lstatError)) throw lstatError;
      }

      const parent = dirname(candidate);

      if (parent === candidate) throw error;
      candidate = parent;
    }
  }
}

function isMissingPathError(error: WireInput): boolean {
  return Boolean(
    isObjectValue(error) &&
      error &&
      "code" in error &&
      // SAFETY: The surrounding checks or construction already match this type.
      (unsafeNarrow<NodeJS.ErrnoException>(error).code === "ENOENT" ||
        unsafeNarrow<NodeJS.ErrnoException>(error).code === "ENOTDIR"),
  );
}

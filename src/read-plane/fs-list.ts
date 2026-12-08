import { stat } from "node:fs/promises";
import type { Workspace, WorkspaceRegistry } from "../workspaces.js";
import {
  ALWAYS_SKIPPED_DIRS,
  compareLexicographically,
  isUnreadableEntryError,
  readContainedDir,
  resolveBoundedInt,
  resolveContainedPath,
  workspaceRelativePath,
  type IntBounds,
} from "./shared.js";

/** Traversal depth in directory levels below `path` (1 lists only its direct children). */
export const LIST_DEPTH_BOUNDS: IntBounds = { min: 1, max: 10, fallback: 4 };

/** Number of returned entries. */
export const LIST_ENTRY_BOUNDS: IntBounds = { min: 1, max: 2000, fallback: 300 };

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

interface PendingDir {
  canonicalPath: string;
  relPrefix: string;
}

/**
 * List files and directories inside a workspace path with strict canonical root
 * containment, symlink escape prevention, and bounded depth/entry counts.
 *
 * Traversal is breadth-first, so a truncated listing still shows every shallow entry
 * before any deeper one instead of exhausting the budget inside the first subtree.
 * Work is bounded by `maxEntries` plus the size of the directories actually read, and
 * stops before the next directory read once `signal` aborts.
 *
 * Returned `root` is relative to the workspace root (`"."` when listing the root),
 * and `entries` are lexicographically sorted POSIX paths relative to `root` with
 * directories suffixed by `"/"`.
 */
export async function listFilesTool(
  workspace: Workspace,
  workspaces: WorkspaceRegistry,
  input?: ListFilesInput,
  signal?: AbortSignal,
): Promise<ListFilesResult> {
  if (signal?.aborted) throw listAbortedError();

  const requestedPath = input?.path ?? ".";
  const maxDepth = resolveBoundedInt(input?.maxDepth, "max_depth", LIST_DEPTH_BOUNDS);
  const maxEntries = resolveBoundedInt(input?.maxEntries, "max_entries", LIST_ENTRY_BOUNDS);
  const includeHidden = input?.includeHidden === true;
  const canonicalBase = await resolveContainedPath(workspace, workspaces, requestedPath);

  if (!(await stat(canonicalBase)).isDirectory()) {
    throw new Error(`Path is not a directory: ${requestedPath}`);
  }

  const includeName = (name: string): boolean => (
    !ALWAYS_SKIPPED_DIRS.has(name) && (includeHidden || !name.startsWith("."))
  );

  const entries: string[] = [];
  const visitedDirs = new Set<string>([canonicalBase]);
  let level: PendingDir[] = [{ canonicalPath: canonicalBase, relPrefix: "" }];
  let truncated = false;

  for (let depth = 1; depth <= maxDepth && level.length > 0 && !truncated; depth++) {
    const nextLevel: PendingDir[] = [];

    for (const dir of level) {
      if (signal?.aborted) throw listAbortedError();

      const children = await readListedDir(dir.canonicalPath, workspace.canonicalRoot, includeName, depth === 1);

      for (const child of children) {
        if (entries.length >= maxEntries) {
          truncated = true;
          break;
        }

        const relPath = dir.relPrefix ? `${dir.relPrefix}/${child.name}` : child.name;

        if (child.kind === "file") {
          entries.push(relPath);
          continue;
        }

        entries.push(`${relPath}/`);

        // A directory reachable twice (symlink alias or loop) is listed each time but descended once.
        if (!visitedDirs.has(child.canonicalPath)) {
          visitedDirs.add(child.canonicalPath);
          nextLevel.push({ canonicalPath: child.canonicalPath, relPrefix: relPath });
        }
      }

      if (truncated) break;
    }

    level = nextLevel;
  }

  entries.sort(compareLexicographically);

  return {
    root: workspaceRelativePath(workspace, canonicalBase),
    entries,
    truncated,
  };
}

function listAbortedError(): Error {
  return new Error("Listing aborted.");
}

/** The requested directory must be readable; an unreadable or vanished subdirectory is listed but not descended. */
async function readListedDir(
  canonicalDir: string,
  canonicalRoot: string,
  includeName: (name: string) => boolean,
  isRequestedDir: boolean,
) {
  try {
    return await readContainedDir(canonicalDir, canonicalRoot, includeName);
  } catch (error) {
    if (!isRequestedDir && isUnreadableEntryError(error)) return [];

    throw error;
  }
}

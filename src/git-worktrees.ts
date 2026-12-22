import { unsafeNarrow } from "./unsafe-narrow.js";
import { isErrorValue, isObjectValue, optionalFields } from "./json-value.js";
import type { WireInput } from "./json-value.js";
import { randomBytes } from "node:crypto";
import { lstat, mkdir, realpath, rm, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { Result, TaggedError, type Result as BetterResult } from "better-result";
import type { AgentConfig } from "./config.js";
import { git as runGit, validateGitRefInput } from "./git.js";
import {
  assertAllowedPath,
  isPathInsideRoot,
  resolveCanonicalAllowedPath,
} from "./roots.js";
import type {
  WorkspaceRecoveryKind,
  WorkspaceSession,
  WorkspaceStore,
  WorkspaceStoreError,
} from "./workspace-store.js";

export class GitWorktreeError extends Error {
  constructor(
    readonly code:
      | "GIT_NOT_AVAILABLE"
      | "GIT_REPOSITORY_NOT_FOUND"
      | "GIT_REPOSITORY_HAS_NO_COMMITS"
      | "GIT_INVALID_BASE_REF"
      | "GIT_WORKTREE_CREATE_FAILED",
    message: string,
  ) {
    super(message);
    this.name = "GitWorktreeError";
  }
}

export interface ManagedWorktree {
  sourceRoot: string;
  path: string;
  baseRef: string;
  baseSha: string;
  dirtySource: boolean;
  detached: boolean;
  managed: boolean;
  /** Set when the worktree was created on a new branch instead of a detached HEAD. */
  branch?: string;
}

export type ManagedWorktreeErrorCode =
  | "WORKTREE_INVALID_STATE"
  | "WORKTREE_PATH_INVALID"
  | "WORKTREE_GIT_FAILED"
  | "WORKTREE_SNAPSHOT_FAILED"
  | "WORKTREE_RESTORE_FAILED";

export class ManagedWorktreeError extends TaggedError("ManagedWorktreeError")<{
  code: ManagedWorktreeErrorCode;
  workspaceId: string;
  operation: string;
  cause?: unknown;
  message: string;
}>() {}

export type ManagedWorktreeFeatureError = ManagedWorktreeError | WorkspaceStoreError;

export const DEFAULT_MANAGED_WORKTREE_RETENTION_MS = 3 * 24 * 60 * 60 * 1000;
const WORKTREE_REMOVE_TIMEOUT_MS = 120_000;

export interface ManagedWorktreeCleanupResult {
  removed: Array<{
    workspaceId: string;
    recoveryRef?: string;
    recoverySha?: string;
  }>;
  missing: string[];
  skipped: Array<{
    workspaceId: string;
    reason: "untracked_files";
  }>;
  failed: Array<{
    workspaceId: string;
    error: ManagedWorktreeFeatureError;
  }>;
}

export async function createManagedWorktree(input: {
  sourcePath: string;
  baseRef?: string;
  /** Create a new branch at the base commit instead of detaching HEAD. */
  branch?: string;
  config: Pick<AgentConfig, "allowedRoots" | "worktreeRoot">;
}): Promise<ManagedWorktree> {
  const sourcePath = assertAllowedPath(input.sourcePath, input.config.allowedRoots);

  try {
    const sourceStats = await stat(sourcePath);

    if (!sourceStats.isDirectory()) {
      throw new GitWorktreeError(
        "GIT_REPOSITORY_NOT_FOUND",
        `Cannot open workspace in worktree mode because the source path is not a directory: ${input.sourcePath}`,
      );
    }
  } catch (error) {
    if (error instanceof GitWorktreeError) throw error;
    throw new GitWorktreeError(
      "GIT_REPOSITORY_NOT_FOUND",
      `Cannot open workspace in worktree mode because the source path does not exist: ${input.sourcePath}`,
    );
  }

  const sourceRoot = await resolveGitRoot(sourcePath, input.config.allowedRoots);
  const baseRef = input.baseRef ?? "HEAD";
  const baseSha = await resolveBaseCommit(sourceRoot, baseRef);

  if (input.branch) await validateBranch(sourceRoot, input.branch);

  const dirtySource = (await git(["status", "--porcelain=v1"], sourceRoot)).trim().length > 0;

  const worktreePath = managedWorktreePath({
    worktreeRoot: input.config.worktreeRoot,
    repoRoot: sourceRoot,
  });

  await mkdir(input.config.worktreeRoot, { recursive: true });
  assertAllowedPath(worktreePath, [input.config.worktreeRoot]);

  try {
    await git(
      input.branch
        ? ["worktree", "add", "-b", input.branch, "--", worktreePath, baseSha]
        : ["worktree", "add", "--detach", "--", worktreePath, baseSha],
      sourceRoot,
    );
  } catch (error) {
    await rm(worktreePath, { recursive: true, force: true });
    const message = error instanceof Error ? error.message : String(error);
    throw new GitWorktreeError(
      "GIT_WORKTREE_CREATE_FAILED",
      `Git failed to create the managed worktree. ${message}`,
    );
  }

  return {
    sourceRoot,
    path: worktreePath,
    baseRef,
    baseSha,
    dirtySource,
    detached: !input.branch,
    managed: true,
    ...optionalFields(input.branch ? { branch: input.branch } : undefined),
  };
}

export async function cleanupManagedWorktrees(input: {
  store: WorkspaceStore;
  worktreeRoot: string;
  allowedRoots: string[];
  staleBefore: Date;
}): Promise<BetterResult<ManagedWorktreeCleanupResult, WorkspaceStoreError>> {
  const result: ManagedWorktreeCleanupResult = {
    removed: [],
    missing: [],
    skipped: [],
    failed: [],
  };

  const staleSessions = input.store.listStaleManagedWorktrees(input.staleBefore);

  if (staleSessions.isErr()) return staleSessions;

  for (const session of staleSessions.value) {
    const cleaned = await cleanupManagedWorktree({ ...input, session });

    if (cleaned.isErr()) {
      result.failed.push({
        workspaceId: session.id,
        error: cleaned.error,
      });
      continue;
    }

    switch (cleaned.value.kind) {
      case "removed":
        result.removed.push(cleaned.value.entry);
        break;
      case "missing":
        result.missing.push(session.id);
        break;
      case "skipped":
        result.skipped.push({ workspaceId: session.id, reason: "untracked_files" });
        break;
    }
  }

  return Result.ok(result);
}

export async function restoreManagedWorktree(input: {
  session: WorkspaceSession;
  worktreeRoot: string;
  allowedRoots: string[];
}): Promise<BetterResult<void, ManagedWorktreeError>> {
  const { session } = input;

  if (session.mode !== "worktree" || !session.managed || !session.sourceRoot) {
    return Result.err(worktreeError(
      session.id,
      "WORKTREE_INVALID_STATE",
      "restore",
      `Workspace ${session.id} is not a recoverable managed worktree.`,
    ));
  }

  const sourceRootPath = session.sourceRoot;

  const recoveryRef = managedWorktreeRecoveryRef(session.id);

  const restoreRef = session.recoveryKind === "stash"
    ? `${recoveryRef}^1`
    : session.recoveryKind === "head"
      ? recoveryRef
      : session.baseSha;

  if (!restoreRef) {
    return Result.err(worktreeError(
      session.id,
      "WORKTREE_INVALID_STATE",
      "restore",
      `Cannot restore workspace ${session.id} because its base commit is unknown.`,
    ));
  }

  return captureManagedWorktreeResult(session.id, "restore", async () => {
    const worktreePath = assertAllowedPath(session.root, [input.worktreeRoot]);

    if (await isDirectory(worktreePath)) {
      throw new Error(`Cannot restore workspace ${session.id} because its worktree path already exists.`);
    }

    const sourceRoot = await assertCleanupSourceRootAllowed(sourceRootPath, input.allowedRoots);
    await mkdir(input.worktreeRoot, { recursive: true });
    await resolveCanonicalAllowedPath(worktreePath, input.worktreeRoot, [input.worktreeRoot]);

    let created = false;

    try {
      await git(["worktree", "add", "--detach", "--", worktreePath, restoreRef], sourceRoot);
      created = true;

      if (session.recoveryKind === "stash") {
        await git(["stash", "apply", "--index", recoveryRef], worktreePath);
      }
    } catch (cause) {
      if (created) {
        try {
          await git(["worktree", "remove", "--force", "--", worktreePath], sourceRoot, { timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS });
        } catch (cleanupCause) {
          throw new AggregateError(
            [cause, cleanupCause],
            `Failed to restore workspace ${session.id} and remove its partial worktree.`,
          );
        }
      }

      throw cause;
    }
  }, "WORKTREE_RESTORE_FAILED");
}

export async function discardRestoredManagedWorktree(input: {
  session: WorkspaceSession;
  worktreeRoot: string;
  allowedRoots: string[];
}): Promise<BetterResult<void, ManagedWorktreeError>> {
  const { session } = input;

  if (!session.sourceRoot) {
    return Result.err(worktreeError(
      session.id,
      "WORKTREE_INVALID_STATE",
      "discard_restored",
      `Stored managed worktree is missing sourceRoot: ${session.id}`,
    ));
  }

  const sourceRootPath = session.sourceRoot;

  return captureManagedWorktreeResult(session.id, "discard", async () => {
    const worktreePath = assertAllowedPath(session.root, [input.worktreeRoot]);

    if (!(await isDirectory(worktreePath))) return;

    const sourceRoot = await assertCleanupSourceRootAllowed(sourceRootPath, input.allowedRoots);
    await assertManagedWorktreePath(worktreePath, input.worktreeRoot);
    await git(["worktree", "remove", "--force", "--", worktreePath], sourceRoot, { timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS });
  }, "WORKTREE_PATH_INVALID");
}

type CleanupOutcome =
  | {
      kind: "removed";
      entry: ManagedWorktreeCleanupResult["removed"][number];
    }
  | { kind: "missing" }
  | { kind: "skipped" };

async function cleanupManagedWorktree(input: {
  session: WorkspaceSession;
  store: WorkspaceStore;
  worktreeRoot: string;
  allowedRoots: string[];
}): Promise<BetterResult<CleanupOutcome, ManagedWorktreeFeatureError>> {
  const { session } = input;

  const prepared = await captureManagedWorktreeResult(session.id, "prune", async () => {
    // A row left behind by an earlier worktree root points outside the current one. When nothing
    // is left at its path there is nothing to protect, so only the row goes. Anything that still
    // exists there, or cannot be inspected, is rejected below and never touched.
    if (!isPathInsideRoot(session.root, input.worktreeRoot) && await isGoneFromDisk(session.root)) {
      return { kind: "missing" } as const;
    }

    const worktreePath = assertAllowedPath(session.root, [input.worktreeRoot]);

    if (!(await isDirectory(worktreePath))) {
      return { kind: "missing" } as const;
    }

    if (!session.sourceRoot) {
      throw new Error(`Stored managed worktree is missing sourceRoot: ${session.id}`);
    }

    const { canonicalSourceRoot: sourceRoot, logicalSourceRoot } = await resolveCleanupSourceRoot(
      session.sourceRoot,
      worktreePath,
      input.worktreeRoot,
      input.allowedRoots,
    );

    await assertManagedWorktreePath(worktreePath, input.worktreeRoot);
    await assertManagedWorktreeGitFile(worktreePath);

    const status = await git(
      ["status", "--porcelain=v1", "--untracked-files=normal", "--ignored=no"],
      worktreePath,
    );

    if (status.split("\n").some((line) => line.startsWith("?? "))) {
      return { kind: "skipped" } as const;
    }

    const hasTrackedChanges = status.trim().length > 0;
    const headSha = (await git(["rev-parse", "HEAD"], worktreePath)).trim();
    let recoverySha: string | undefined;
    let recoveryKind: WorkspaceRecoveryKind | undefined;

    if (hasTrackedChanges) {
      recoverySha = (await git(
        ["stash", "create", `DevSpace recovery ${session.id}`],
        worktreePath,
      )).trim();

      if (!recoverySha) {
        throw new Error(`Git could not snapshot tracked changes for ${session.id}.`);
      }

      recoveryKind = "stash";
    } else if (!session.baseSha || headSha !== session.baseSha) {
      recoverySha = headSha;
      recoveryKind = "head";
    }

    const recoveryRef = recoverySha ? managedWorktreeRecoveryRef(session.id) : undefined;

    if (recoveryRef && recoverySha) {
      await git(["update-ref", recoveryRef, recoverySha], sourceRoot);
    }

    // Revalidate immediately before the only destructive filesystem operation.
    await assertManagedWorktreePath(worktreePath, input.worktreeRoot);
    await git(["worktree", "remove", "--force", "--", worktreePath], sourceRoot, { timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS });

    return {
      kind: "removed",
      entry: { workspaceId: session.id, recoveryRef, recoverySha },
      recoveryKind,
      sourceRoot: logicalSourceRoot,
    } as const;
  });

  if (prepared.isErr()) return prepared;

  if (prepared.value.kind === "missing") {
    const deleted = input.store.deleteSession(session.id);

    return deleted.isErr() ? deleted : Result.ok(prepared.value);
  }

  if (prepared.value.kind === "skipped") return Result.ok(prepared.value);

  const markedPruned = input.store.markSessionPruned(session.id, prepared.value.recoveryKind);

  if (markedPruned.isOk()) {
    return Result.ok({ kind: "removed", entry: prepared.value.entry });
  }

  const restored = await restoreManagedWorktree({
    session: {
      ...session,
      sourceRoot: prepared.value.sourceRoot,
      recoveryKind: prepared.value.recoveryKind,
    },
    worktreeRoot: input.worktreeRoot,
    allowedRoots: input.allowedRoots,
  });

  if (restored.isErr()) {
    const markedAfterRestoreFailure = input.store.markSessionPruned(
      session.id,
      prepared.value.recoveryKind,
    );

    return Result.err(worktreeError(
      session.id,
      "WORKTREE_RESTORE_FAILED",
      "prune_compensation",
      `Failed to persist pruning for ${session.id} and could not restore its removed worktree.`,
      {
        persistence: markedPruned.error,
        restore: restored.error,
        fallbackPersistence: markedAfterRestoreFailure.isErr()
          ? markedAfterRestoreFailure.error
          : undefined,
      },
    ));
  }

  return Result.err(markedPruned.error);
}

function worktreeError(
  workspaceId: string,
  code: ManagedWorktreeErrorCode,
  operation: string,
  message: string,
  cause?: unknown,
): ManagedWorktreeError {
  return new ManagedWorktreeError({ workspaceId, code, operation, message, cause });
}

async function captureManagedWorktreeResult<T>(
  workspaceId: string,
  operation: string,
  run: () => Promise<T>,
  code: ManagedWorktreeErrorCode = "WORKTREE_GIT_FAILED",
): Promise<BetterResult<T, ManagedWorktreeError>> {
  try {
    return Result.ok(await run());
  } catch (cause) {
    if (isProgrammerDefect(cause)) throw cause;

    return Result.err(worktreeError(
      workspaceId,
      code,
      operation,
      cause instanceof Error ? cause.message : String(cause),
      cause,
    ));
  }
}

function isProgrammerDefect(error: WireInput): boolean {
  return error instanceof TypeError
    || error instanceof ReferenceError
    || error instanceof SyntaxError
    || error instanceof RangeError
    || (error instanceof Error && error.name === "AssertionError");
}

export function managedWorktreeRecoveryRef(workspaceId: string): string {
  return `refs/devspace/recovery/${workspaceId}`;
}

async function assertManagedWorktreePath(worktreePath: string, worktreeRoot: string): Promise<void> {
  const entry = await lstat(worktreePath);

  if (entry.isSymbolicLink()) {
    throw new Error(`Managed worktree path was replaced by a symbolic link: ${worktreePath}`);
  }

  if (!entry.isDirectory()) {
    throw new Error(`Managed worktree path is not a directory: ${worktreePath}`);
  }

  const [canonicalPath, canonicalRoot] = await Promise.all([
    realpath(worktreePath),
    realpath(worktreeRoot),
  ]);

  if (!isPathInsideRoot(canonicalPath, canonicalRoot)) {
    throw new Error(`Managed worktree resolves outside the configured worktree root: ${worktreePath}`);
  }
}

async function assertManagedWorktreeGitFile(worktreePath: string): Promise<void> {
  const gitFilePath = join(worktreePath, ".git");
  let entry;

  try {
    entry = await lstat(gitFilePath);
  } catch (error) {
    if (isNoEntryError(error)) {
      throw new Error(
        `Managed worktree is missing its .git metadata file (possibly from an interrupted removal) and was left untouched: ${worktreePath}`,
      );
    }

    throw error;
  }

  if (!entry.isFile()) {
    throw new Error(
      `Managed worktree is missing its .git metadata file (possibly from an interrupted removal) and was left untouched: ${worktreePath}`,
    );
  }
}

/**
 * Resolve the cleanup repository root for a managed worktree, falling back to its Git common
 * dir when an intermediate source worktree was removed on disk.
 */
async function resolveCleanupSourceRoot(
  sessionSourceRoot: string,
  worktreePath: string,
  worktreeRoot: string,
  allowedRoots: string[],
): Promise<{ canonicalSourceRoot: string; logicalSourceRoot: string }> {
  try {
    return {
      logicalSourceRoot: sessionSourceRoot,
      canonicalSourceRoot: await assertCleanupSourceRootAllowed(sessionSourceRoot, allowedRoots),
    };
  } catch (error) {
    if (!isNoEntryError(error)) throw error;

    await assertManagedWorktreePath(worktreePath, worktreeRoot);
    const commonDir = (await git(["rev-parse", "--path-format=absolute", "--git-common-dir"], worktreePath)).trim();

    if (!commonDir) {
      throw new Error(`Could not resolve common Git directory for managed worktree: ${worktreePath}`);
    }

    const derivedRoot = basename(commonDir) === ".git" ? dirname(commonDir) : commonDir;
    const logicalDerivedRoot = await assertGitRootAllowed(derivedRoot, allowedRoots);

    return {
      logicalSourceRoot: logicalDerivedRoot,
      canonicalSourceRoot: await assertCleanupSourceRootAllowed(logicalDerivedRoot, allowedRoots),
    };
  }
}

async function assertCleanupSourceRootAllowed(sourceRoot: string, allowedRoots: string[]): Promise<string> {
  const logicalRoot = assertAllowedPath(sourceRoot, allowedRoots);
  const canonicalSourceRoot = await realpath(logicalRoot);

  for (const allowedRoot of allowedRoots) {
    const canonicalAllowedRoot = await realpath(allowedRoot).catch(() => undefined);

    if (canonicalAllowedRoot && isPathInsideRoot(canonicalSourceRoot, canonicalAllowedRoot)) {
      return canonicalSourceRoot;
    }
  }

  throw new Error(`Stored managed worktree source resolves outside allowed roots: ${sourceRoot}`);
}

async function resolveGitRoot(path: string, allowedRoots: string[]): Promise<string> {
  try {
    const output = await git(["rev-parse", "--show-toplevel"], path);

    return await assertGitRootAllowed(output.trim(), allowedRoots);
  } catch (error) {
    if (isGitUnavailable(error)) {
      throw new GitWorktreeError(
        "GIT_NOT_AVAILABLE",
        "Cannot open workspace in worktree mode because Git is not available on this machine.",
      );
    }

    throw new GitWorktreeError(
      "GIT_REPOSITORY_NOT_FOUND",
      `Cannot open workspace in worktree mode because this path is not inside a Git repository: ${path}. Use mode="checkout" to work directly in this directory, or initialize Git and create an initial commit first.`,
    );
  }
}

async function assertGitRootAllowed(gitRoot: string, allowedRoots: string[]): Promise<string> {
  try {
    return assertAllowedPath(gitRoot, allowedRoots);
  } catch {
    const canonicalGitRoot = await realpath(gitRoot);

    for (const allowedRoot of allowedRoots) {
      const canonicalAllowedRoot = await realpath(allowedRoot).catch(() => undefined);

      if (!canonicalAllowedRoot || !isPathInsideRoot(canonicalGitRoot, canonicalAllowedRoot)) {
        continue;
      }

      const logicalGitRoot = resolve(allowedRoot, relative(canonicalAllowedRoot, canonicalGitRoot));

      return assertAllowedPath(logicalGitRoot, allowedRoots);
    }

    return assertAllowedPath(canonicalGitRoot, allowedRoots);
  }
}

async function resolveBaseCommit(sourceRoot: string, baseRef: string): Promise<string> {
  try {
    validateGitRefInput(baseRef, "Git base ref");
  } catch (error) {
    throw new GitWorktreeError(
      "GIT_INVALID_BASE_REF",
      error instanceof Error ? error.message : "Invalid Git base ref.",
    );
  }

  try {
    return (await git(["rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`], sourceRoot)).trim();
  } catch {
    if (baseRef === "HEAD") {
      throw new GitWorktreeError(
        "GIT_REPOSITORY_HAS_NO_COMMITS",
        "Cannot open workspace in worktree mode because the repository has no commits yet. Create an initial commit first, or use mode=\"checkout\".",
      );
    }

    throw new GitWorktreeError(
      "GIT_INVALID_BASE_REF",
      `Cannot open workspace in worktree mode because baseRef ${JSON.stringify(baseRef)} does not resolve to a commit.`,
    );
  }
}

async function validateBranch(sourceRoot: string, branch: string): Promise<void> {
  try {
    validateGitRefInput(branch, "Git branch name");
  } catch (error) {
    throw new GitWorktreeError(
      "GIT_WORKTREE_CREATE_FAILED",
      error instanceof Error ? error.message : "Invalid Git branch name.",
    );
  }

  try {
    await git(["check-ref-format", "--branch", branch], sourceRoot);
  } catch {
    throw new GitWorktreeError("GIT_WORKTREE_CREATE_FAILED", `Invalid Git branch name: ${JSON.stringify(branch)}.`);
  }
}

function managedWorktreePath(input: { worktreeRoot: string; repoRoot: string }): string {
  const repoName = sanitizePathSegment(basename(input.repoRoot)) || "repo";
  const worktreeId = randomBytes(4).toString("hex");

  return join(input.worktreeRoot, `${repoName}-${worktreeId}`);
}

function sanitizePathSegment(value: string): string {
  return value
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

function isNoEntryError(error: WireInput): boolean {
  // SAFETY: Node fs errors are Error objects with an optional string code.
  return isErrorValue(error) && (error as NodeJS.ErrnoException).code === "ENOENT";
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    if (isNoEntryError(error)) return false;

    throw error;
  }
}

/**
 * True only when the path itself is provably absent. A dangling symlink still exists, and an
 * entry that cannot be inspected (EACCES, ENOTDIR, ...) is not known to be gone.
 */
async function isGoneFromDisk(path: string): Promise<boolean> {
  try {
    await lstat(path);

    return false;
  } catch (error) {
    return isNoEntryError(error);
  }
}

async function git(args: string[], cwd: string, options?: { timeoutMs?: number }): Promise<string> {
  try {
    const { stdout } = await runGit(cwd, args, options);

    return stdout;
  } catch (error) {
    if (isGitUnavailable(error)) throw error;

    const stderr = isObjectValue(error) && error && "stderr" in error
      // SAFETY: The surrounding checks or construction already match this type.
      ? String(unsafeNarrow<{ stderr?: WireInput }>(error).stderr ?? "").trim()
      : "";

    const stdout = isObjectValue(error) && error && "stdout" in error
      // SAFETY: The surrounding checks or construction already match this type.
      ? String(unsafeNarrow<{ stdout?: WireInput }>(error).stdout ?? "").trim()
      : "";

    const details = stderr || stdout || (error instanceof Error ? error.message : String(error));
    throw new Error(details);
  }
}

function isGitUnavailable(error: WireInput): boolean {
  return Boolean(
    isObjectValue(error) &&
      error &&
      "code" in error &&
      // SAFETY: The surrounding checks or construction already match this type.
      (error as { code?: unknown }).code === "ENOENT",
  );
}

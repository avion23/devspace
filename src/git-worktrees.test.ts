import { isErrorValue, type WireInput } from "./json-value.js";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { platform } from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { Result, type Result as BetterResult } from "better-result";
import { validateGitRefInput } from "./git.js";
import {
  cleanupManagedWorktrees,
  createManagedWorktree,
  GitWorktreeError,
  ManagedWorktreeError,
  managedWorktreeRecoveryRef,
  restoreManagedWorktree,
} from "./git-worktrees.js";
import {
  SqliteWorkspaceStore,
  WorkspaceStoreError,
  type WorkspaceRecoveryKind,
} from "./workspace-store.js";

const execFileAsync = promisify(execFile);

test("caller-provided base refs and branch names are bounded and option-safe", async (t) => {
  const fixture = await worktreeFixture(t, "ws_git_args");
  const config = { allowedRoots: [fixture.root], worktreeRoot: fixture.worktreeRoot };

  await assert.rejects(
    createManagedWorktree({ sourcePath: fixture.sourceRoot, baseRef: "--help", config }),
    /cannot start with '-'/,
  );
  await assert.rejects(
    createManagedWorktree({ sourcePath: fixture.sourceRoot, baseRef: "nonexistent-base-ref", config }),
    /does not resolve to a commit/,
  );
  await assert.rejects(
    createManagedWorktree({ sourcePath: fixture.sourceRoot, baseRef: "x".repeat(257), config }),
    /1\.\.256 characters/,
  );
  await assert.rejects(
    createManagedWorktree({ sourcePath: fixture.sourceRoot, branch: "--help", config }),
    /cannot start with '-'/,
  );
});

test("stale clean worktrees at their base are removed without recovery refs", async (t) => {
  const fixture = await worktreeFixture(t, "ws_clean");

  const result = unwrap(await cleanupManagedWorktrees({
    store: fixture.store,
    worktreeRoot: fixture.worktreeRoot,
    allowedRoots: [fixture.root],
    staleBefore: futureCutoff(),
  }));

  assert.equal(result.removed.length, 1);
  assert.equal(result.removed[0]?.recoverySha, undefined);
  assert.equal(await pathExists(fixture.worktreePath), false);
  assert.equal(fixture.store.getSession("ws_clean")?.status, "pruned");
  assert.equal(fixture.store.getSession("ws_clean")?.recoveryKind, undefined);
  await assert.rejects(() => git(
    fixture.sourceRoot,
    ["show-ref", "--verify", managedWorktreeRecoveryRef("ws_clean")],
  ));

  const session = fixture.store.getSession("ws_clean");
  assert.ok(session);
  unwrap(await restoreManagedWorktree({
    session,
    worktreeRoot: fixture.worktreeRoot,
    allowedRoots: [fixture.root],
  }));
  assert.equal(await git(fixture.worktreePath, ["rev-parse", "HEAD"]), session.baseSha);
});

test("detached commits remain reachable through a recovery ref", async (t) => {
  const fixture = await worktreeFixture(t, "ws_committed");
  await writeFile(join(fixture.worktreePath, "committed.txt"), "kept\n");
  await git(fixture.worktreePath, ["add", "committed.txt"]);
  await git(fixture.worktreePath, ["commit", "-m", "Worktree change"]);
  const head = await git(fixture.worktreePath, ["rev-parse", "HEAD"]);

  const result = unwrap(await cleanupManagedWorktrees({
    store: fixture.store,
    worktreeRoot: fixture.worktreeRoot,
    allowedRoots: [fixture.root],
    staleBefore: futureCutoff(),
  }));

  assert.equal(result.removed[0]?.recoverySha, head);
  assert.equal(fixture.store.getSession("ws_committed")?.status, "pruned");
  assert.equal(fixture.store.getSession("ws_committed")?.recoveryKind, "head");
  assert.equal(
    await git(fixture.sourceRoot, ["show", `${managedWorktreeRecoveryRef("ws_committed")}:committed.txt`]),
    "kept",
  );

  const session = fixture.store.getSession("ws_committed");
  assert.ok(session);
  unwrap(await restoreManagedWorktree({
    session,
    worktreeRoot: fixture.worktreeRoot,
    allowedRoots: [fixture.root],
  }));
  assert.equal(await git(fixture.worktreePath, ["show", "HEAD:committed.txt"]), "kept");
});

test("tracked worktree changes are snapshotted before cleanup", async (t) => {
  const fixture = await worktreeFixture(t, "ws_dirty");
  await writeFile(join(fixture.worktreePath, "README.md"), "changed in worktree\n");

  const result = unwrap(await cleanupManagedWorktrees({
    store: fixture.store,
    worktreeRoot: fixture.worktreeRoot,
    allowedRoots: [fixture.root],
    staleBefore: futureCutoff(),
  }));

  assert.equal(result.removed.length, 1);
  assert.equal(await pathExists(fixture.worktreePath), false);
  assert.equal(fixture.store.getSession("ws_dirty")?.status, "pruned");
  assert.equal(fixture.store.getSession("ws_dirty")?.recoveryKind, "stash");
  assert.equal(
    await git(fixture.sourceRoot, ["show", `${managedWorktreeRecoveryRef("ws_dirty")}:README.md`]),
    "changed in worktree",
  );

  const session = fixture.store.getSession("ws_dirty");
  assert.ok(session);
  unwrap(await restoreManagedWorktree({
    session,
    worktreeRoot: fixture.worktreeRoot,
    allowedRoots: [fixture.root],
  }));
  assert.equal(await git(fixture.worktreePath, ["status", "--short"]), "M README.md");
});

test("non-ignored untracked files keep a stale worktree alive", async (t) => {
  const fixture = await worktreeFixture(t, "ws_untracked");
  await writeFile(join(fixture.worktreePath, "new-file.ts"), "important work\n");

  const result = unwrap(await cleanupManagedWorktrees({
    store: fixture.store,
    worktreeRoot: fixture.worktreeRoot,
    allowedRoots: [fixture.root],
    staleBefore: futureCutoff(),
  }));

  assert.deepEqual(result.skipped, [{ workspaceId: "ws_untracked", reason: "untracked_files" }]);
  assert.equal(await pathExists(fixture.worktreePath), true);
  assert.ok(fixture.store.getSession("ws_untracked"));
});

test("ignored worktree files are discarded during cleanup", async (t) => {
  const fixture = await worktreeFixture(t, "ws_ignored", { gitignore: "cache/\n" });
  await mkdir(join(fixture.worktreePath, "cache"));
  await writeFile(join(fixture.worktreePath, "cache", "artifact.bin"), "reproducible\n");

  const result = unwrap(await cleanupManagedWorktrees({
    store: fixture.store,
    worktreeRoot: fixture.worktreeRoot,
    allowedRoots: [fixture.root],
    staleBefore: futureCutoff(),
  }));

  assert.equal(result.removed.length, 1);
  assert.equal(await pathExists(fixture.worktreePath), false);
});

test("missing worktree directories only clear stale persisted sessions", async (t) => {
  const fixture = await worktreeFixture(t, "ws_missing");
  await git(fixture.sourceRoot, ["worktree", "remove", fixture.worktreePath]);

  const result = unwrap(await cleanupManagedWorktrees({
    store: fixture.store,
    worktreeRoot: fixture.worktreeRoot,
    allowedRoots: [fixture.root],
    staleBefore: futureCutoff(),
  }));

  assert.deepEqual(result.missing, ["ws_missing"]);
  assert.equal(fixture.store.getSession("ws_missing"), undefined);
});

test("a stale session whose directory is gone is cleared even outside the current worktree root", async (t) => {
  const fixture = await worktreeFixture(t, "ws_inside");
  const formerRoot = join(fixture.root, "former-worktrees");
  await mkdir(formerRoot);
  fixture.store.createSession({
    id: "ws_moved_root",
    root: join(formerRoot, "gone"),
    mode: "worktree",
    sourceRoot: fixture.sourceRoot,
    managed: true,
  });

  const result = unwrap(await cleanupManagedWorktrees({
    store: fixture.store,
    worktreeRoot: fixture.worktreeRoot,
    allowedRoots: [fixture.root],
    staleBefore: futureCutoff(),
  }));

  assert.deepEqual(result.missing, ["ws_moved_root"]);
  assert.deepEqual(result.failed, []);
  assert.equal(fixture.store.getSession("ws_moved_root"), undefined);
  assert.deepEqual(await readdir(formerRoot), [], "nothing was created or removed outside the worktree root");
});

test("a stale session whose directory still exists outside the worktree root is never touched", async (t) => {
  const fixture = await worktreeFixture(t, "ws_inside");
  const outsidePath = join(fixture.root, "former-worktrees", "kept");
  await mkdir(outsidePath, { recursive: true });
  await writeFile(join(outsidePath, "work.txt"), "unsaved work\n");
  fixture.store.createSession({
    id: "ws_outside",
    root: outsidePath,
    mode: "worktree",
    sourceRoot: fixture.sourceRoot,
    managed: true,
  });

  const result = unwrap(await cleanupManagedWorktrees({
    store: fixture.store,
    worktreeRoot: fixture.worktreeRoot,
    allowedRoots: [fixture.root],
    staleBefore: futureCutoff(),
  }));

  assert.deepEqual(result.missing, []);
  assert.deepEqual(result.failed.map((entry) => entry.workspaceId), ["ws_outside"]);
  assert.equal(ManagedWorktreeError.is(result.failed[0]?.error), true);
  assert.match(result.failed[0]!.error.message, /outside allowed roots/);
  assert.equal(await readFile(join(outsidePath, "work.txt"), "utf8"), "unsaved work\n");
  assert.ok(fixture.store.getSession("ws_outside"));
  assert.equal(result.removed.some((entry) => entry.workspaceId === "ws_inside"), true, "the rejection does not block other sessions");
});

test("one broken stale session does not block cleanup of another", async (t) => {
  const fixture = await worktreeFixture(t, "ws_good");
  const brokenPath = join(fixture.worktreeRoot, "broken");
  await mkdir(brokenPath);
  fixture.store.createSession({
    id: "ws_broken",
    root: brokenPath,
    mode: "worktree",
    managed: true,
  });

  const result = unwrap(await cleanupManagedWorktrees({
    store: fixture.store,
    worktreeRoot: fixture.worktreeRoot,
    allowedRoots: [fixture.root],
    staleBefore: futureCutoff(),
  }));

  assert.equal(result.removed.some((entry) => entry.workspaceId === "ws_good"), true);
  assert.equal(result.failed.some((entry) => entry.workspaceId === "ws_broken"), true);
  assert.equal(ManagedWorktreeError.is(result.failed[0]?.error), true);
  assert.ok(fixture.store.getSession("ws_broken"));
});

test("cleanup refuses a stale managed worktree missing its .git metadata file and does not traverse parent git repo", async (t) => {
  const fixture = await worktreeFixture(t, "ws_missing_git");
  const parentRepo = fixture.worktreeRoot;
  await git(parentRepo, ["init"]);
  await git(parentRepo, ["config", "user.email", "devspace@example.com"]);
  await git(parentRepo, ["config", "user.name", "DevSpace Test"]);

  await rm(join(fixture.worktreePath, ".git"), { force: true });
  await writeFile(join(fixture.worktreePath, "kept.txt"), "do not delete\n");

  const result = unwrap(await cleanupManagedWorktrees({
    store: fixture.store,
    worktreeRoot: fixture.worktreeRoot,
    allowedRoots: [fixture.root],
    staleBefore: futureCutoff(),
  }));

  assert.equal(result.removed.length, 0);
  assert.deepEqual(result.failed.map((entry) => entry.workspaceId), ["ws_missing_git"]);
  assert.match(result.failed[0]!.error.message, /missing its \.git metadata file/);
  assert.equal(await readFile(join(fixture.worktreePath, "kept.txt"), "utf8"), "do not delete\n");
  assert.equal(fixture.store.getSession("ws_missing_git")?.status, "active");
});

test("prune persistence failure restores the removed worktree", async (t) => {
  class FailPruneStore extends SqliteWorkspaceStore {
    override markSessionPruned(
      id: string,
      _recoveryKind?: WorkspaceRecoveryKind,
    ): BetterResult<void, WorkspaceStoreError> {
      return Result.err(new WorkspaceStoreError(
        "mark_session_pruned",
        new Error("injected persistence failure"),
        id,
      ));
    }
  }

  const fixture = await worktreeFixture(t, "ws_store_failure", {
    createStore: (stateDir) => new FailPruneStore(stateDir),
  });

  await writeFile(join(fixture.worktreePath, "README.md"), "recover me\n");

  const result = unwrap(await cleanupManagedWorktrees({
    store: fixture.store,
    worktreeRoot: fixture.worktreeRoot,
    allowedRoots: [fixture.root],
    staleBefore: futureCutoff(),
  }));

  assert.equal(result.failed.length, 1);
  assert.equal(WorkspaceStoreError.is(result.failed[0]?.error), true);
  assert.equal(await pathExists(fixture.worktreePath), true);
  assert.equal(await git(fixture.worktreePath, ["status", "--short"]), "M README.md");
  assert.equal(fixture.store.getSession("ws_store_failure")?.status, "active");
});

test("failed prune compensation leaves the session pruned for later recovery", async (t) => {
  class FailOnceAndBreakRecoveryStore extends SqliteWorkspaceStore {
    sourceRoot?: string;
    private failNextPrune = true;

    override markSessionPruned(
      id: string,
      recoveryKind?: WorkspaceRecoveryKind,
    ): BetterResult<void, WorkspaceStoreError> {
      if (this.failNextPrune) {
        this.failNextPrune = false;
        assert.ok(this.sourceRoot);
        execFileSync("git", ["update-ref", "-d", managedWorktreeRecoveryRef(id)], {
          cwd: this.sourceRoot,
        });

        return Result.err(new WorkspaceStoreError(
          "mark_session_pruned",
          new Error("injected persistence failure"),
          id,
        ));
      }

      return super.markSessionPruned(id, recoveryKind);
    }
  }

  let store!: FailOnceAndBreakRecoveryStore;

  const fixture = await worktreeFixture(t, "ws_failed_compensation", {
    createStore: (stateDir) => {
      store = new FailOnceAndBreakRecoveryStore(stateDir);

      return store;
    },
  });

  store.sourceRoot = fixture.sourceRoot;
  await writeFile(join(fixture.worktreePath, "README.md"), "recover later\n");

  const result = unwrap(await cleanupManagedWorktrees({
    store: fixture.store,
    worktreeRoot: fixture.worktreeRoot,
    allowedRoots: [fixture.root],
    staleBefore: futureCutoff(),
  }));

  assert.equal(result.failed.length, 1);
  assert.equal(ManagedWorktreeError.is(result.failed[0]?.error), true);
  assert.equal(await pathExists(fixture.worktreePath), false);
  assert.equal(fixture.store.getSession("ws_failed_compensation")?.status, "pruned");
  assert.equal(fixture.store.getSession("ws_failed_compensation")?.recoveryKind, "stash");
});

test("restore rejects a pruned worktree path through an escaping symlink", async (t) => {
  const fixture = await worktreeFixture(t, "ws_restore_guard");
  const outsideParent = join(fixture.root, "outside-worktrees");
  const escapedParent = join(fixture.worktreeRoot, "escaped-parent");
  const escapedWorktree = join(escapedParent, "restored");
  await mkdir(outsideParent);
  await symlink(
    outsideParent,
    escapedParent,
    platform() === "win32" ? "junction" : "dir",
  );

  const session = fixture.store.createSession({
    id: "ws_restore_escape",
    root: escapedWorktree,
    mode: "worktree",
    sourceRoot: fixture.sourceRoot,
    baseRef: "HEAD",
    baseSha: await git(fixture.sourceRoot, ["rev-parse", "HEAD"]),
    managed: true,
  });

  unwrap(fixture.store.markSessionPruned(session.id));
  const pruned = fixture.store.getSession(session.id);
  assert.ok(pruned);

  const restored = await restoreManagedWorktree({
    session: pruned,
    worktreeRoot: fixture.worktreeRoot,
    allowedRoots: [fixture.root],
  });

  assert.equal(restored.isErr(), true);
  assert.equal(await pathExists(join(outsideParent, "restored")), false);
});

test("cleanup rejects a managed worktree path replaced by a symlink", { skip: platform() === "win32" }, async (t) => {
  const fixture = await worktreeFixture(t, "ws_symlink");
  const victimRoot = join(fixture.root, "victim");
  await mkdir(victimRoot);
  await writeFile(join(victimRoot, "KEEP.txt"), "keep\n");
  await git(victimRoot, ["init"]);
  await git(victimRoot, ["config", "user.email", "devspace@example.com"]);
  await git(victimRoot, ["config", "user.name", "DevSpace Test"]);
  await git(victimRoot, ["add", "."]);
  await git(victimRoot, ["commit", "-m", "Victim commit"]);

  await rm(fixture.worktreePath, { recursive: true, force: true });
  await symlink(victimRoot, fixture.worktreePath, "dir");

  const result = unwrap(await cleanupManagedWorktrees({
    store: fixture.store,
    worktreeRoot: fixture.worktreeRoot,
    allowedRoots: [fixture.root],
    staleBefore: futureCutoff(),
  }));

  assert.equal(result.failed.some((entry) => entry.workspaceId === "ws_symlink"), true);
  assert.equal(await pathExists(join(victimRoot, "KEEP.txt")), true);
  assert.equal(fixture.store.getSession("ws_symlink")?.status, "active");
});

test("nested managed worktree falls back to git common dir when its source worktree is removed", async (t) => {
  const fixture = await worktreeFixture(t, "ws_parent");

  const nested = await createManagedWorktree({
    sourcePath: fixture.worktreePath,
    config: {
      allowedRoots: [fixture.root],
      worktreeRoot: fixture.worktreeRoot,
    },
  });

  t.after(async () => {
    await git(fixture.sourceRoot, ["worktree", "remove", "--force", nested.path]).catch(() => undefined);
  });

  fixture.store.createSession({
    id: "ws_nested",
    root: nested.path,
    mode: "worktree",
    sourceRoot: nested.sourceRoot,
    baseRef: nested.baseRef,
    baseSha: nested.baseSha,
    managed: true,
  });

  await writeFile(join(nested.path, "README.md"), "nested worktree change\n");

  // Remove the intermediate parent worktree so ws_nested.sourceRoot is ENOENT on disk.
  await git(fixture.sourceRoot, ["worktree", "remove", "--force", fixture.worktreePath]);
  unwrap(fixture.store.deleteSession("ws_parent"));
  assert.equal(await pathExists(nested.sourceRoot), false);

  const result = unwrap(await cleanupManagedWorktrees({
    store: fixture.store,
    worktreeRoot: fixture.worktreeRoot,
    allowedRoots: [fixture.root],
    staleBefore: futureCutoff(),
  }));

  assert.deepEqual(result.failed, []);
  assert.equal(result.removed.length, 1);
  assert.equal(result.removed[0]?.workspaceId, "ws_nested");
  assert.equal(await pathExists(nested.path), false);
  assert.equal(fixture.store.getSession("ws_nested")?.status, "pruned");
  assert.equal(fixture.store.getSession("ws_nested")?.recoveryKind, "stash");
  assert.equal(
    await git(fixture.sourceRoot, ["show", `${managedWorktreeRecoveryRef("ws_nested")}:README.md`]),
    "nested worktree change",
  );
});

test("cleanup rejects a nested worktree whose git common dir resolves outside allowed roots", async (t) => {
  const fixture = await worktreeFixture(t, "ws_parent_allowed");
  const outsideRoot = await mkdtemp(join(tmpdir(), "devspace-outside-common-dir-"));
  const outsideRepo = join(outsideRoot, "outside-repo");
  const escapedWorktree = join(fixture.worktreeRoot, "escaped-nested");

  await mkdir(outsideRepo);
  await writeFile(join(outsideRepo, "README.md"), "outside\n");
  await git(outsideRepo, ["init"]);
  await git(outsideRepo, ["config", "user.email", "devspace@example.com"]);
  await git(outsideRepo, ["config", "user.name", "DevSpace Test"]);
  await git(outsideRepo, ["add", "."]);
  await git(outsideRepo, ["commit", "-m", "Outside initial commit"]);
  await git(outsideRepo, ["worktree", "add", "--detach", escapedWorktree, "HEAD"]);
  await writeFile(join(escapedWorktree, "README.md"), "keep untouched\n");

  t.after(async () => {
    await git(outsideRepo, ["worktree", "remove", "--force", escapedWorktree]).catch(() => undefined);
    await rm(outsideRoot, { recursive: true, force: true });
  });

  // Stored sourceRoot is inside allowedRoots and missing (ENOENT), forcing fallback to --git-common-dir.
  const deletedAllowedSourceRoot = join(fixture.worktreeRoot, "deleted-intermediate-worktree");
  fixture.store.createSession({
    id: "ws_escaped",
    root: escapedWorktree,
    mode: "worktree",
    sourceRoot: deletedAllowedSourceRoot,
    baseRef: "HEAD",
    baseSha: await git(outsideRepo, ["rev-parse", "HEAD"]),
    managed: true,
  });

  const result = unwrap(await cleanupManagedWorktrees({
    store: fixture.store,
    worktreeRoot: fixture.worktreeRoot,
    allowedRoots: [fixture.root],
    staleBefore: futureCutoff(),
  }));

  assert.equal(result.failed.some((entry) => entry.workspaceId === "ws_escaped"), true);
  assert.equal(result.removed.some((entry) => entry.workspaceId === "ws_escaped"), false);
  assert.equal(await pathExists(escapedWorktree), true);
  assert.equal(await readFile(join(escapedWorktree, "README.md"), "utf8"), "keep untouched\n");
  assert.equal(fixture.store.getSession("ws_escaped")?.status, "active");
});

test("validateGitRefInput rejects leading-dash option injection and invalid ref sequences", () => {
  for (const invalid of [
    "--upload-pack=evil",
    "--upload-pack",
    "-c",
    "-c core.sshCommand=evil",
    "-",
    "",
    "main\0",
    "main\n--flag",
    "main\r--flag",
    "a".repeat(257),
  ]) {
    assert.throws(() => validateGitRefInput(invalid, "Git ref"), /cannot start with '-'/);
  }

  for (const valid of ["HEAD", "main", "feature/my-branch_1", "a".repeat(256)]) {
    assert.doesNotThrow(() => validateGitRefInput(valid, "Git ref"));
  }
});

test("createManagedWorktree rejects leading-dash option injection and invalid branch ref sequences", async (t) => {
  const fixture = await worktreeFixture(t, "ws_ref_validation");

  for (const dangerousRef of ["--upload-pack=evil", "-c", "-q", "main\n--upload-pack=evil"]) {
    await assert.rejects(
      () => createManagedWorktree({
        sourcePath: fixture.sourceRoot,
        baseRef: dangerousRef,
        config: {
          allowedRoots: [fixture.root],
          worktreeRoot: fixture.worktreeRoot,
        },
      }),
      (error: WireInput) => error instanceof GitWorktreeError && error.code === "GIT_INVALID_BASE_REF",
    );
  }

  for (const invalidBranch of ["--upload-pack=evil", "-c", "bad..branch", "refs//bad", ".hidden", "bad branch", "bad.lock"]) {
    await assert.rejects(
      () => createManagedWorktree({
        sourcePath: fixture.sourceRoot,
        branch: invalidBranch,
        config: {
          allowedRoots: [fixture.root],
          worktreeRoot: fixture.worktreeRoot,
        },
      }),
      (error: WireInput) => error instanceof GitWorktreeError && error.code === "GIT_WORKTREE_CREATE_FAILED",
    );
  }
});

interface WorktreeFixture {
  root: string;
  sourceRoot: string;
  worktreeRoot: string;
  worktreePath: string;
  store: SqliteWorkspaceStore;
}

async function worktreeFixture(
  t: TestContext,
  workspaceId: string,
  options: {
    gitignore?: string;
    createStore?: (stateDir: string) => SqliteWorkspaceStore;
  } = {},
): Promise<WorktreeFixture> {
  const root = await mkdtemp(join(tmpdir(), "devspace-worktree-cleanup-test-"));
  const sourceRoot = join(root, "repo");
  const worktreeRoot = join(root, "worktrees");
  const worktreePath = join(worktreeRoot, workspaceId);
  const stateDir = join(root, "state");
  await mkdir(sourceRoot);
  await mkdir(worktreeRoot);
  await writeFile(join(sourceRoot, "README.md"), "initial\n");

  if (options.gitignore) await writeFile(join(sourceRoot, ".gitignore"), options.gitignore);
  await git(sourceRoot, ["init"]);
  await git(sourceRoot, ["config", "user.email", "devspace@example.com"]);
  await git(sourceRoot, ["config", "user.name", "DevSpace Test"]);
  await git(sourceRoot, ["add", "."]);
  await git(sourceRoot, ["commit", "-m", "Initial commit"]);
  await git(sourceRoot, ["worktree", "add", "--detach", worktreePath, "HEAD"]);

  const store = options.createStore?.(stateDir) ?? new SqliteWorkspaceStore(stateDir);
  store.createSession({
    id: workspaceId,
    root: worktreePath,
    mode: "worktree",
    sourceRoot,
    baseRef: "HEAD",
    baseSha: await git(sourceRoot, ["rev-parse", "HEAD"]),
    managed: true,
  });

  t.after(async () => {
    store.close();
    await git(sourceRoot, ["worktree", "remove", "--force", worktreePath]).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  });

  return { root, sourceRoot, worktreeRoot, worktreePath, store };
}

function futureCutoff(): Date {
  return new Date(Date.now() + 60_000);
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, encoding: "utf8" });

  return stdout.trim();
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);

    return true;
  } catch (error) {
    // SAFETY: Node fs errors are Error objects with an optional string code.
    if (isErrorValue(error) && (error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }

    throw error;
  }
}

function unwrap<T, E>(result: BetterResult<T, E>): T {
  if (result.isErr()) throw result.error;

  return result.value;
}

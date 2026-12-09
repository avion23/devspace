import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig } from "../config.js";
import { git } from "../git.js";
import { AccessDeniedError } from "../roots.js";
import { writeTestDevspaceConfig } from "../test-support/config.js";
import { WorkspaceRegistry, type Workspace } from "../workspaces.js";
import { listFilesTool } from "./fs-list.js";
import { readContainedDir } from "./shared.js";
import { searchFilesTool } from "./fs-search.js";
import { gitReadTool } from "./git-read.js";

async function createTempWorkspace(
  t: test.TestContext,
  prefix = "devspace-read-plane-",
): Promise<{
  baseDir: string;
  repoDir: string;
  outsideDir: string;
  registry: WorkspaceRegistry;
  workspace: Workspace;
}> {
  const baseDir = await mkdtemp(join(tmpdir(), prefix));
  const repoDir = join(baseDir, "repo");
  const configDir = join(baseDir, "config");
  const outsideDir = join(baseDir, "outside");

  t.after(async () => {
    await rm(baseDir, { recursive: true, force: true });
  });

  await mkdir(repoDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });

  const config = loadConfig(writeTestDevspaceConfig(configDir, {
    workspaces: { allowedRoots: [repoDir] },
  }));

  const registry = new WorkspaceRegistry(config);
  const { workspace } = await registry.openWorkspace({ path: repoDir });

  return { baseDir, repoDir, outsideDir, registry, workspace };
}

async function initGitRepo(repoDir: string): Promise<void> {
  await git(repoDir, ["init", "-b", "main"]);
  await git(repoDir, ["config", "user.email", "test@example.com"]);
  await git(repoDir, ["config", "user.name", "Test User"]);
}

test("listFilesTool respects depth, hidden toggle, deterministic sort, skipped dirs, and maxEntries", async (t) => {
  const { repoDir, registry, workspace } = await createTempWorkspace(t);

  await mkdir(join(repoDir, ".git"), { recursive: true });
  await writeFile(join(repoDir, ".git", "HEAD"), "ref: refs/heads/main\n");
  await mkdir(join(repoDir, "node_modules", "pkg"), { recursive: true });
  await writeFile(join(repoDir, "node_modules", "pkg", "index.js"), "export {};\n");
  await writeFile(join(repoDir, ".env"), "SECRET=1\n");
  await writeFile(join(repoDir, "z.txt"), "z\n");
  await writeFile(join(repoDir, "a.txt"), "a\n");
  await mkdir(join(repoDir, "src", "nested"), { recursive: true });
  await writeFile(join(repoDir, "src", "b.ts"), "export const b = 1;\n");
  await writeFile(join(repoDir, "src", "nested", "deep.ts"), "export const d = 2;\n");

  const depthOne = await listFilesTool(workspace, registry, { maxDepth: 1 });

  assert.equal(depthOne.root, ".");
  assert.equal(depthOne.truncated, false);
  assert.deepEqual(depthOne.entries, ["a.txt", "src/", "z.txt"]);

  const hiddenIncluded = await listFilesTool(workspace, registry, {
    maxDepth: 3,
    includeHidden: true,
  });

  assert.deepEqual(hiddenIncluded.entries, [
    ".env",
    "a.txt",
    "src/",
    "src/b.ts",
    "src/nested/",
    "src/nested/deep.ts",
    "z.txt",
  ]);
  assert.equal(hiddenIncluded.entries.some((entry) => entry.includes(".git") || entry.includes("node_modules")), false);

  const subDirResult = await listFilesTool(workspace, registry, { path: "src" });

  assert.equal(subDirResult.root, "src");
  assert.deepEqual(subDirResult.entries, ["b.ts", "nested/", "nested/deep.ts"]);

  const bounded = await listFilesTool(workspace, registry, { maxDepth: 3, maxEntries: 2 });

  assert.equal(bounded.truncated, true);
  assert.equal(bounded.entries.length, 2);
});

test("listFilesTool truncates breadth-first and fails fast on out-of-range bounds", async (t) => {
  const { repoDir, registry, workspace } = await createTempWorkspace(t);

  await mkdir(join(repoDir, "a", "deep"), { recursive: true });

  for (let index = 0; index < 20; index++) {
    await writeFile(join(repoDir, "a", `f${String(index).padStart(2, "0")}.txt`), "x\n");
  }

  await writeFile(join(repoDir, "a", "deep", "leaf.txt"), "x\n");
  await writeFile(join(repoDir, "b.txt"), "b\n");
  await mkdir(join(repoDir, "c"));

  // A depth-first walk would spend all five slots inside a/ and hide b.txt and c/.
  const shallowFirst = await listFilesTool(workspace, registry, { maxDepth: 3, maxEntries: 5 });

  assert.equal(shallowFirst.truncated, true);
  assert.equal(shallowFirst.entries.length, 5);
  assert.deepEqual(shallowFirst.entries, ["a/", "a/deep/", "a/f00.txt", "b.txt", "c/"]);

  const exact = await listFilesTool(workspace, registry, { maxDepth: 1, maxEntries: 3 });

  assert.equal(exact.truncated, false, "reaching the budget exactly drops nothing");

  await assert.rejects(() => listFilesTool(workspace, registry, { maxEntries: 0 }), RangeError);
  await assert.rejects(() => listFilesTool(workspace, registry, { maxEntries: 2001 }), RangeError);
  await assert.rejects(() => listFilesTool(workspace, registry, { maxDepth: 1.5 }), RangeError);
  await assert.rejects(() => listFilesTool(workspace, registry, { path: "b.txt" }), /not a directory/);
  await assert.rejects(() => listFilesTool(workspace, registry, { path: "missing" }));
});

test("listFilesTool blocks outside paths, skips escaping symlinks, and avoids symlink loops", {
  skip: process.platform === "win32",
}, async (t) => {
  const { repoDir, outsideDir, registry, workspace } = await createTempWorkspace(t);

  await mkdir(join(repoDir, "sub"), { recursive: true });
  await writeFile(join(repoDir, "sub", "inside.txt"), "inside\n");
  await writeFile(join(outsideDir, "secret.txt"), "secret\n");
  await mkdir(join(outsideDir, "escape-dir"), { recursive: true });
  await writeFile(join(outsideDir, "escape-dir", "hidden.txt"), "hidden\n");

  await symlink(join(outsideDir, "secret.txt"), join(repoDir, "escape-file.txt"));
  await symlink(join(outsideDir, "escape-dir"), join(repoDir, "escape-dir"));
  await symlink(join(repoDir, "dangling-target"), join(repoDir, "dangling-link"));
  await symlink(join(repoDir, "sub"), join(repoDir, "sub", "loop"));

  const listed = await listFilesTool(workspace, registry, { maxDepth: 5 });

  assert.deepEqual(listed.entries, [
    "sub/",
    "sub/inside.txt",
    "sub/loop/",
  ]);

  await assert.rejects(
    () => listFilesTool(workspace, registry, { path: "../outside" }),
    (error) => error instanceof AccessDeniedError,
  );

  // A directory swapped for an outside link after its parent was read is re-resolved before reading.
  const swapped = join(workspace.canonicalRoot, "swapped");

  await symlink(join(outsideDir, "escape-dir"), swapped);
  assert.deepEqual(await readContainedDir(swapped, workspace.canonicalRoot, () => true), []);
});

test("searchFilesTool supports regex, literal, glob, caseSensitive, dash-prefixed patterns, and rejects escapes", {
  skip: process.platform === "win32",
}, async (t) => {
  const { repoDir, outsideDir, registry, workspace } = await createTempWorkspace(t);

  await mkdir(join(repoDir, "src"), { recursive: true });
  await writeFile(join(repoDir, "src", "app.ts"), "const Flag = '-e --option';\nconst needle = 'AlphaOne';\n");
  await writeFile(join(repoDir, "src", "notes.md"), "alphaone a.b\n");
  await writeFile(join(outsideDir, "outside.ts"), "AlphaOne outside\n");
  await symlink(join(outsideDir, "outside.ts"), join(repoDir, "src", "escape.ts"));

  const regexMatches = await searchFilesTool(workspace, registry, {
    pattern: "Alpha\\w+",
    glob: "*.ts",
  });

  assert.equal(regexMatches.engine, "rg");
  assert.equal(regexMatches.truncated, false);
  assert.deepEqual(regexMatches.matches, [
    { path: "src/app.ts", line: 2, text: "const needle = 'AlphaOne';" },
  ]);

  const caseInsensitive = await searchFilesTool(workspace, registry, {
    pattern: "alphaone",
    caseSensitive: false,
  });

  assert.equal(caseInsensitive.matches.length, 2);

  const literalDot = await searchFilesTool(workspace, registry, {
    pattern: "a.b",
    literal: true,
  });

  assert.deepEqual(literalDot.matches, [
    { path: "src/notes.md", line: 1, text: "alphaone a.b" },
  ]);

  const dashPattern = await searchFilesTool(workspace, registry, {
    pattern: "-e --option",
    literal: true,
  });

  assert.deepEqual(dashPattern.matches, [
    { path: "src/app.ts", line: 1, text: "const Flag = '-e --option';" },
  ]);

  const emptyResult = await searchFilesTool(workspace, registry, {
    pattern: "definitely-not-present-anywhere",
    literal: true,
  });

  assert.deepEqual(emptyResult, {
    matches: [],
    truncated: false,
    engine: "rg",
  });

  await assert.rejects(
    () => searchFilesTool(workspace, registry, { pattern: "[unclosed" }),
    Error,
  );

  await assert.rejects(
    () => searchFilesTool(workspace, registry, { pattern: "Alpha", path: "../outside" }),
    (error) => error instanceof AccessDeniedError,
  );
});

test("searchFilesTool keeps paths containing ':<digits>:' intact and stops rg at maxMatches", {
  skip: process.platform === "win32",
}, async (t) => {
  const { repoDir, registry, workspace } = await createTempWorkspace(t);

  await writeFile(join(repoDir, "x:3:y.txt"), "needle here\n");

  const colonPath = await searchFilesTool(workspace, registry, { pattern: "needle" });

  assert.deepEqual(colonPath.matches, [{ path: "x:3:y.txt", line: 1, text: "needle here" }]);

  // ~5.6 MiB of matching lines: more than any fixed output buffer, yet only maxMatches are read.
  await writeFile(join(repoDir, "big.txt"), "needle padding padding padding padding padding\n".repeat(120_000));

  const startedAt = performance.now();
  const capped = await searchFilesTool(workspace, registry, { pattern: "needle", path: "big.txt", maxMatches: 5 });

  assert.equal(capped.engine, "rg");
  assert.equal(capped.truncated, true);
  assert.equal(capped.matches.length, 5);
  assert.deepEqual(capped.matches.map((match) => match.line), [1, 2, 3, 4, 5]);
  assert.ok(performance.now() - startedAt < 5_000);

  const emoji = `${"a".repeat(299)}😀 needle-emoji\n`;

  await writeFile(join(repoDir, "emoji.txt"), emoji);

  const cut = await searchFilesTool(workspace, registry, { pattern: "needle-emoji", literal: true });

  const cutText = cut.matches[0]?.text ?? "";

  assert.equal(cutText, "a".repeat(299), "a cut line never ends on half a surrogate pair");
  assert.equal(Buffer.from(cutText, "utf8").toString("utf8"), cutText);

  const aborted = new AbortController();

  aborted.abort();
  await assert.rejects(
    () => searchFilesTool(workspace, registry, { pattern: "needle" }, aborted.signal),
    /Search aborted/,
  );
  await assert.rejects(() => searchFilesTool(workspace, registry, { pattern: "x", maxMatches: 501 }), RangeError);
  await assert.rejects(() => searchFilesTool(workspace, registry, { pattern: "x", glob: "*".repeat(257) }), /glob must be/);
});

test("searchFilesTool node engine interrupts catastrophic regex backtracking and mirrors rg defaults", {
  skip: process.platform === "win32",
}, async (t) => {
  const { repoDir, registry, workspace } = await createTempWorkspace(t);

  await mkdir(join(repoDir, "src"), { recursive: true });
  await mkdir(join(repoDir, ".hidden"), { recursive: true });
  await writeFile(join(repoDir, "src", "evil.txt"), `${"a".repeat(64)}!\n`);
  await writeFile(join(repoDir, "src", "many.txt"), "hit\n".repeat(50));
  await writeFile(join(repoDir, ".hidden", "secret.txt"), "hit\n");
  await writeFile(join(repoDir, ".env"), "hit\n");

  const originalPath = process.env.PATH;

  process.env.PATH = "/nonexistent-bin-dir";

  try {
    const startedAt = performance.now();

    // (a+)+$ on 64 'a's followed by '!' needs ~2^64 steps: without interruption it never returns.
    await assert.rejects(
      () => searchFilesTool(workspace, registry, { pattern: "(a+)+$", path: "src/evil.txt" }),
      /per-file matching budget/,
    );
    assert.ok(performance.now() - startedAt < 3_000, "a pathological pattern must fail fast, not stall the event loop");

    const capped = await searchFilesTool(workspace, registry, { pattern: "hit", maxMatches: 7 });

    assert.equal(capped.engine, "node");
    assert.equal(capped.truncated, true);
    assert.equal(capped.matches.length, 7);
    assert.ok(capped.matches.every((match) => match.path === "src/many.txt"), "dot-entries are skipped like rg does");

    const exact = await searchFilesTool(workspace, registry, { pattern: "hit", maxMatches: 50 });

    assert.equal(exact.truncated, false, "returning every match is not truncation");
    assert.equal(exact.matches.length, 50);

    const repeatedGlobstar = await searchFilesTool(workspace, registry, {
      pattern: "hit",
      glob: `${"**/".repeat(40)}many.txt`,
      maxMatches: 1,
    });

    assert.equal(repeatedGlobstar.matches.length, 1);
  } finally {
    process.env.PATH = originalPath;
  }
});

test("searchFilesTool falls back cleanly to node engine when rg is missing", {
  skip: process.platform === "win32",
}, async (t) => {
  const { repoDir, outsideDir, registry, workspace } = await createTempWorkspace(t);

  await mkdir(join(repoDir, "src"), { recursive: true });
  await mkdir(join(repoDir, "node_modules", "dep"), { recursive: true });
  await writeFile(join(repoDir, "node_modules", "dep", "mod.ts"), "TargetToken\n");
  await writeFile(join(repoDir, "src", "code.ts"), `const value = "TargetToken";\n${"x".repeat(350)}\n`);
  await writeFile(join(repoDir, "src", "doc.md"), "TargetToken in markdown\n");
  await writeFile(join(repoDir, "src", "oversized.ts"), `${"TargetToken ".repeat(200_000)}\n`);
  await writeFile(join(repoDir, "src", "binary.dat"), Buffer.from([0x54, 0x61, 0x72, 0x00, 0x67]));
  await writeFile(join(outsideDir, "secret.ts"), "TargetToken\n");
  await symlink(join(outsideDir, "secret.ts"), join(repoDir, "src", "link.ts"));

  const originalPath = process.env.PATH;
  process.env.PATH = "/nonexistent-bin-dir";

  try {
    const result = await searchFilesTool(workspace, registry, {
      pattern: "targettoken",
      caseSensitive: false,
      glob: "{*.ts,*.md}",
      literal: true,
    });

    assert.equal(result.engine, "node");
    assert.equal(result.truncated, false);
    assert.deepEqual(result.matches, [
      { path: "src/code.ts", line: 1, text: 'const value = "TargetToken";' },
      { path: "src/doc.md", line: 1, text: "TargetToken in markdown" },
    ]);

    const longLineResult = await searchFilesTool(workspace, registry, {
      pattern: "^x+$",
      glob: "*.ts",
    });

    assert.equal(longLineResult.engine, "node");
    assert.equal(longLineResult.matches.length, 1);
    assert.equal(longLineResult.matches[0]?.text.length, 300);
  } finally {
    process.env.PATH = originalPath;
  }
});

test("gitReadTool supports all 6 operations, validates refs and paths, and truncates cleanly at 16KB UTF-8", async (t) => {
  const { baseDir, repoDir, registry, workspace } = await createTempWorkspace(t);

  await initGitRepo(repoDir);
  await mkdir(join(repoDir, "src"), { recursive: true });
  await writeFile(join(repoDir, "README.md"), "hello\n");
  await writeFile(join(repoDir, "src", "tracked.txt"), "v1\n");
  await git(repoDir, ["add", "."]);
  await git(repoDir, ["commit", "-m", "initial commit"]);

  await writeFile(join(repoDir, "src", "tracked.txt"), "v2 unstaged\n");
  await writeFile(join(repoDir, "README.md"), "staged update\n");
  await git(repoDir, ["add", "README.md"]);

  const statusResult = await gitReadTool(workspace, registry, { op: "status" });

  assert.equal(statusResult.op, "status");
  assert.match(statusResult.output, /## main/);
  assert.match(statusResult.output, /M\s+README\.md/);
  assert.match(statusResult.output, /M src\/tracked\.txt/);

  const unstagedDiff = await gitReadTool(workspace, registry, {
    op: "diff",
    path: "src/tracked.txt",
  });

  assert.match(unstagedDiff.output, /\+v2 unstaged/);
  assert.doesNotMatch(unstagedDiff.output, /staged update/);

  const stagedDiff = await gitReadTool(workspace, registry, {
    op: "diff",
    staged: true,
    statOnly: true,
  });

  assert.match(stagedDiff.output, /README\.md/);

  const logResult = await gitReadTool(workspace, registry, {
    op: "log",
    limit: 5,
  });

  assert.match(logResult.output, /initial commit/);

  const branchResult = await gitReadTool(workspace, registry, { op: "branch" });

  assert.match(branchResult.output, /\*\s+main/);

  const showResult = await gitReadTool(workspace, registry, {
    op: "show",
    ref: "HEAD",
    statOnly: true,
  });

  assert.match(showResult.output, /initial commit/);
  assert.match(showResult.output, /README\.md/);

  const worktreeResult = await gitReadTool(workspace, registry, { op: "worktree_list" });

  assert.match(worktreeResult.output, /worktree /);
  assert.match(worktreeResult.output, /branch refs\/heads\/main/);

  const showDefaultResult = await gitReadTool(workspace, registry, {
    op: "show",
    statOnly: true,
  });

  assert.match(showDefaultResult.output, /initial commit/);
  assert.match(showDefaultResult.output, /README\.md/);

  await assert.rejects(
    () => gitReadTool(workspace, registry, { op: "diff", ref: "-badflag" }),
    Error,
  );

  await assert.rejects(
    () => gitReadTool(workspace, registry, { op: "show", ref: "--exec=evil" }),
    Error,
  );

  await assert.rejects(
    () => gitReadTool(workspace, registry, { op: "diff", path: "../outside" }),
    (error) => error instanceof AccessDeniedError,
  );

  await git(repoDir, ["rm", "-q", "-f", "README.md"]);
  await git(repoDir, ["commit", "-q", "-m", "remove readme"]);

  const deletedFileLog = await gitReadTool(workspace, registry, { op: "log", path: "README.md" });

  assert.match(deletedFileLog.output, /remove readme/, "a pathspec may name a file no longer in the working tree");
  await assert.rejects(() => gitReadTool(workspace, registry, { op: "log", limit: 201 }), RangeError);

  // Verify 16KB UTF-8 byte cap with multi-byte characters ("é" is 2 UTF-8 bytes)
  const largeUtf8 = `${"é".repeat(12_000)}\n`;

  await writeFile(join(repoDir, "src", "tracked.txt"), largeUtf8);

  const largeDiff = await gitReadTool(workspace, registry, {
    op: "diff",
    path: "src/tracked.txt",
  });

  assert.equal(largeDiff.truncated, true);
  assert.equal(largeDiff.totalBytes > 16 * 1024, true);
  assert.equal(Buffer.byteLength(largeDiff.output, "utf8") <= 16 * 1024, true);
  assert.equal(largeDiff.output.includes("\ufffd"), false);
  assert.equal(baseDir.length > 0, true);
});

test("an aborted signal stops directory traversal before the next read", async (t) => {
  const { repoDir, registry, workspace } = await createTempWorkspace(t);
  let deepest = repoDir;

  for (let depth = 0; depth < 8; depth++) {
    deepest = join(deepest, `level-${depth}`);
    await mkdir(deepest);
    await writeFile(join(deepest, "file.txt"), "x\n");
  }

  const preAborted = new AbortController();

  preAborted.abort();
  await assert.rejects(listFilesTool(workspace, registry, { maxDepth: 10 }, preAborted.signal), /Listing aborted/);

  // Aborting after the walk has started stops it at the next directory instead of finishing the tree.
  const midWalk = new AbortController();
  const listing = listFilesTool(workspace, registry, { maxDepth: 10 }, midWalk.signal);

  setImmediate(() => midWalk.abort());
  await assert.rejects(listing, /Listing aborted/);

  const unaborted = await listFilesTool(workspace, registry, { maxDepth: 10 }, new AbortController().signal);

  assert.equal(unaborted.entries.length, 16);
});

test("an aborted signal terminates the spawned git process instead of waiting for its timeout", async (t) => {
  const { repoDir, registry, workspace } = await createTempWorkspace(t);

  await initGitRepo(repoDir);

  // `cat-file --batch` reads stdin until EOF, which never comes: without the signal it would run to the 10 s timeout.
  const controller = new AbortController();
  const startedAt = performance.now();
  const blocked = git(repoDir, ["cat-file", "--batch"], { signal: controller.signal });

  setTimeout(() => controller.abort(), 100);
  await assert.rejects(blocked, /git cat-file --batch aborted/);
  assert.ok(performance.now() - startedAt < 5_000, "git was terminated by the signal, not by its timeout");

  await assert.rejects(git(repoDir, ["status"], { signal: controller.signal }), /git status aborted/);
  await assert.rejects(gitReadTool(workspace, registry, { op: "status" }, controller.signal), /aborted/);

  const live = await gitReadTool(workspace, registry, { op: "status" }, new AbortController().signal);

  assert.match(live.output, /main/);
});

test("gitReadTool show returns a file's content at a commit, and diff compares what its description says", async (t) => {
  const { repoDir, registry, workspace } = await createTempWorkspace(t);

  await initGitRepo(repoDir);
  await writeFile(join(repoDir, "app.ts"), "export const version = 1;\n");
  await git(repoDir, ["add", "."]);
  await git(repoDir, ["commit", "-m", "first"]);
  await writeFile(join(repoDir, "app.ts"), "export const version = 2;\n");
  await git(repoDir, ["commit", "-am", "second"]);
  await writeFile(join(repoDir, "app.ts"), "export const version = 3;\n");

  const atFirst = await gitReadTool(workspace, registry, { op: "show", ref: "HEAD~1:app.ts" });

  assert.equal(atFirst.output, "export const version = 1;\n");

  const unstaged = await gitReadTool(workspace, registry, { op: "diff" });

  assert.match(unstaged.output, /-export const version = 2;\n\+export const version = 3;/);

  const againstFirst = await gitReadTool(workspace, registry, { op: "diff", ref: "HEAD~1" });

  assert.match(againstFirst.output, /-export const version = 1;\n\+export const version = 3;/);

  const range = await gitReadTool(workspace, registry, { op: "diff", ref: "HEAD~1..HEAD" });

  assert.match(range.output, /-export const version = 1;\n\+export const version = 2;/);

  await git(repoDir, ["add", "app.ts"]);

  const staged = await gitReadTool(workspace, registry, { op: "diff", staged: true });

  assert.match(staged.output, /-export const version = 2;\n\+export const version = 3;/);
  assert.equal((await gitReadTool(workspace, registry, { op: "diff" })).output, "");
});

test("gitReadTool show defaults ref to HEAD while still rejecting invalid refs", async (t) => {
  const { repoDir, registry, workspace } = await createTempWorkspace(t);

  await initGitRepo(repoDir);
  await writeFile(join(repoDir, "app.ts"), "export const v = 1;\n");
  await git(repoDir, ["add", "."]);
  await git(repoDir, ["commit", "-m", "head commit subject"]);

  const headShow = await gitReadTool(workspace, registry, { op: "show" });

  assert.equal(headShow.op, "show");
  assert.match(headShow.output, /head commit subject/);
  assert.match(headShow.output, /\+export const v = 1;/);

  await assert.rejects(
    () => gitReadTool(workspace, registry, { op: "show", ref: "--option" }),
    Error,
  );
});

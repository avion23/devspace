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

  await assert.rejects(
    () => gitReadTool(workspace, registry, { op: "show" }),
    Error,
  );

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

import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig } from "./config.js";
import { editFileTool, readFileTool, writeFileTool } from "./pi-tools.js";
import { AccessDeniedError } from "./roots.js";
import { writeTestDevspaceConfig } from "./test-support/config.js";
import { WorkspaceRegistry } from "./workspaces.js";

test("read refuses a symlink swapped in after workspace path resolution", { skip: process.platform === "win32" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "devspace-read-symlink-race-"));
  const outside = await mkdtemp(join(tmpdir(), "devspace-read-symlink-outside-"));

  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  await mkdir(root, { recursive: true });
  const target = join(root, "note.txt");
  const outsideFile = join(outside, "secret.txt");
  await writeFile(target, "inside\n");
  await writeFile(outsideFile, "outside secret\n");

  const config = loadConfig(writeTestDevspaceConfig(join(root, "config"), {
    workspaces: { allowedRoots: [root] },
  }));

  const registry = new WorkspaceRegistry(config);
  const { workspace } = await registry.openWorkspace({ path: root });
  const checked = await registry.resolveReadPath(workspace, "note.txt");

  await rm(target);
  await symlink(outsideFile, target);
  const result = await readFileTool({ path: checked.absolutePath }, { cwd: workspace.root });

  assert.equal(result.isError, true);
  assert.doesNotMatch(result.content.map((item) => item.type === "text" ? item.text : "").join("\n"), /outside secret/);
});

test("readFileTool awaits readTextFile cleanly and handles EOF without ERR_STREAM_PREMATURE_CLOSE", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "devspace-read-eof-"));

  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const emptyFile = join(root, "empty.txt");
  const smallFile = join(root, "small.txt");
  const largeFile = join(root, "large.txt");

  await writeFile(emptyFile, "");
  await writeFile(smallFile, "alpha\nbeta\ngamma\n");
  const largeLines = Array.from({ length: 1_500 }, (_, index) => `line-${index}-${"x".repeat(60)}`);
  await writeFile(largeFile, `${largeLines.join("\n")}\n`);

  const emptyResult = await readFileTool({ path: emptyFile }, { cwd: root });
  assert.equal(emptyResult.isError, undefined);
  assert.equal(emptyResult.content[0]?.type, "text");
  assert.equal(emptyResult.content[0]?.type === "text" ? emptyResult.content[0].text : undefined, "");

  const fullSmall = await readFileTool({ path: smallFile }, { cwd: root });
  assert.equal(fullSmall.isError, undefined);
  assert.equal(fullSmall.content[0]?.type === "text" ? fullSmall.content[0].text : undefined, "alpha\nbeta\ngamma\n");

  const boundedSmall = await readFileTool({ path: smallFile, offset: 2, limit: 1 }, { cwd: root });
  assert.equal(boundedSmall.isError, undefined);
  const boundedText = boundedSmall.content[0]?.type === "text" ? boundedSmall.content[0].text : "";
  assert.match(boundedText, /^beta/);
  assert.match(boundedText, /Use offset=3 to continue/);

  const multiChunkFull = await readFileTool({ path: largeFile }, { cwd: root });
  assert.equal(multiChunkFull.isError, undefined);
  const multiChunkText = multiChunkFull.content[0]?.type === "text" ? multiChunkFull.content[0].text : "";
  assert.match(multiChunkText, /^line-0-/);
  assert.doesNotMatch(multiChunkText, /ERR_STREAM_PREMATURE_CLOSE/);

  const multiChunkBounded = await readFileTool({ path: largeFile, offset: 10, limit: 5 }, { cwd: root });
  assert.equal(multiChunkBounded.isError, undefined);
  const boundedLargeText = multiChunkBounded.content[0]?.type === "text" ? multiChunkBounded.content[0].text : "";
  assert.match(boundedLargeText, /^line-9-/);
  assert.match(boundedLargeText, /Showing lines 10-14/);
});

test("pi-tools and workspace read resolution reject out-of-root paths", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "devspace-pi-tools-out-of-root-"));
  const root = join(base, "workspace");
  const outside = join(base, "outside");

  t.after(async () => {
    await rm(base, { recursive: true, force: true });
  });

  await mkdir(root, { recursive: true });
  await mkdir(outside, { recursive: true });
  const outsideSecret = join(outside, "secret.txt");
  await writeFile(outsideSecret, "do-not-touch\n");

  const config = loadConfig(writeTestDevspaceConfig(join(base, "config"), {
    workspaces: { allowedRoots: [root] },
  }));

  const registry = new WorkspaceRegistry(config);
  const { workspace } = await registry.openWorkspace({ path: root });

  await assert.rejects(
    () => registry.resolveReadPath(workspace, "../outside/secret.txt"),
    AccessDeniedError,
  );

  const dirRead = await readFileTool({ path: root }, { cwd: workspace.root });
  assert.equal(dirRead.isError, true);

  const writeOutside = await writeFileTool({ path: "../outside/pwned.txt", content: "escaped" }, { cwd: workspace.root });
  assert.equal(writeOutside.isError, true);

  const editOutside = await editFileTool({
    path: "../outside/secret.txt",
    edits: [{ oldText: "do-not-touch", newText: "modified" }],
  }, { cwd: workspace.root });

  assert.equal(editOutside.isError, true);
  assert.equal(await readFile(outsideSecret, "utf8"), "do-not-touch\n");

  if (process.platform !== "win32") {
    const escapingDir = join(workspace.root, "escape-dir");
    await symlink(outside, escapingDir, "dir");

    const writeThroughSymlink = await writeFileTool({
      path: "escape-dir/via-symlink.txt",
      content: "escaped",
    }, { cwd: workspace.root });

    assert.equal(writeThroughSymlink.isError, true);

    const editThroughSymlink = await editFileTool({
      path: "escape-dir/secret.txt",
      edits: [{ oldText: "do-not-touch", newText: "modified" }],
    }, { cwd: workspace.root });

    assert.equal(editThroughSymlink.isError, true);
    assert.equal(await readFile(outsideSecret, "utf8"), "do-not-touch\n");
  }
});

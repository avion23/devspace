import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig } from "./config.js";
import { readFileTool } from "./pi-tools.js";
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
  const result = await readFileTool({ path: checked.absolutePath }, { cwd: workspace.root }, checked.ancestorRoot);

  assert.equal(result.isError, true);
  assert.doesNotMatch(result.content.map((item) => item.type === "text" ? item.text : "").join("\n"), /outside secret/);
});

test("read refuses a parent directory symlink swapped after workspace path resolution", { skip: process.platform === "win32" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "devspace-read-parent-race-"));
  const outside = await mkdtemp(join(tmpdir(), "devspace-read-parent-outside-"));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });
  const nested = join(root, "nested");
  const outsideFile = join(outside, "secret.txt");
  await mkdir(nested);
  await writeFile(join(nested, "note.txt"), "inside\n");
  await writeFile(outsideFile, "outside secret\n");

  const config = loadConfig(writeTestDevspaceConfig(join(root, "config"), {
    workspaces: { allowedRoots: [root] },
  }));

  const registry = new WorkspaceRegistry(config);
  const { workspace } = await registry.openWorkspace({ path: root });
  const checked = await registry.resolveReadPath(workspace, "nested/note.txt");

  await rm(nested, { recursive: true });
  await symlink(outside, nested, "dir");
  const result = await readFileTool({ path: checked.absolutePath }, { cwd: workspace.root }, checked.ancestorRoot);

  assert.equal(result.isError, true);
  assert.doesNotMatch(result.content.map((item) => item.type === "text" ? item.text : "").join("\n"), /outside secret/);
});

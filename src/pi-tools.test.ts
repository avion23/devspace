import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig } from "./config.js";
import { readFileTool } from "./pi-tools.js";
import { writeTestDevspaceConfig } from "./test-support/config.js";
import { WorkspaceRegistry } from "./workspaces.js";

test("read converts and resizes BMP images through Pi's image processor", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "devspace-read-bmp-"));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const width = 2001;
  const rowSize = Math.ceil(width * 3 / 4) * 4;
  const bmp = Buffer.alloc(54 + rowSize);
  bmp.write("BM");
  bmp.writeUInt32LE(bmp.length, 2);
  bmp.writeUInt32LE(54, 10);
  bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(width, 18);
  bmp.writeInt32LE(1, 22);
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(24, 28);
  bmp.writeUInt32LE(rowSize, 34);
  const path = join(root, "wide.bmp");
  await writeFile(path, bmp);

  const result = await readFileTool({ path }, { cwd: root }, root);
  assert.equal(result.isError, undefined);
  assert.equal(result.content[0].type, "image");

  if (result.content[0].type !== "image") return;

  assert.equal(result.content[0].mimeType, "image/png");
  assert.equal(Buffer.from(result.content[0].data, "base64").readUInt32BE(16), 2000);
});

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

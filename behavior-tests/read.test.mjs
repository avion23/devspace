// Fork deltas on the read path (see PATCHES.md "Read"), checked against dist/.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, open, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readFileTool } from "../dist/pi-tools.js";
import { loadConfig } from "../dist/config.js";
import { createWorkspaceStore } from "../dist/workspace-store.js";
import { WorkspaceRegistry } from "../dist/workspaces.js";
import { writeDevspaceConfig } from "../dist/user-config.js";

function writeTestDevspaceConfig(configDir, sections) {
  const env = { DEVSPACE_CONFIG_DIR: configDir };
  writeDevspaceConfig({ configVersion: 1, ...sections }, env);

  return { ...env, DEVSPACE_OAUTH_OWNER_TOKEN: "behavior-test-owner-token" };
}

async function tempDir(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));

  return dir;
}

test("text reads stream the requested range of a file larger than a V8 string", async (t) => {
  const root = await tempDir(t, "devspace-read-");
  const path = join(root, "huge.log");
  const file = await open(path, "w");
  const chunk = Buffer.from(`${"y".repeat(99)}\n`.repeat(100_000));

  for (let index = 0; index < 60; index += 1) await file.write(chunk); // 600 MB
  await file.close();

  const head = await readFileTool({ path, limit: 2 }, { cwd: root }, root);
  assert.equal(head.isError, undefined);
  assert.match(head.content[0].text, /^y{99}\ny{99}\n\n\[Showing lines 1-2\. Use offset=3 to continue\.\]$/);

  const tail = await readFileTool({ path, offset: 5_999_999, limit: 5 }, { cwd: root }, root);
  assert.equal(tail.isError, undefined);
  assert.match(tail.content[0].text, /^y{99}\ny{99}/);
});

test("only images keep the 5 MB cap; non-regular files are rejected", async (t) => {
  const root = await tempDir(t, "devspace-read-");

  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]),
    Buffer.from("IHDR"),
    Buffer.alloc(6 * 1024 * 1024),
  ]);

  await writeFile(join(root, "big.png"), png);
  const image = await readFileTool({ path: join(root, "big.png") }, { cwd: root }, root);
  assert.equal(image.isError, true);
  assert.match(image.content[0].text, /exceeds the 5 MB image read limit/);

  await writeFile(join(root, "big.txt"), "z".repeat(6 * 1024 * 1024));
  const text = await readFileTool({ path: join(root, "big.txt") }, { cwd: root }, root);
  assert.equal(text.isError, undefined);

  const directory = await readFileTool({ path: root }, { cwd: root }, root);
  assert.equal(directory.isError, true);
  assert.match(directory.content[0].text, /is not a regular file/);
});

test("~/.claude/CLAUDE.md is readable from any workspace, nothing else beside it", async (t) => {
  const home = await tempDir(t, "devspace-home-");
  const project = await tempDir(t, "devspace-project-");
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { process.env.HOME = previousHome; });
  await mkdir(join(home, ".claude"));
  await writeFile(join(home, ".claude", "CLAUDE.md"), "global rules\n");
  await writeFile(join(home, ".claude", "secret.txt"), "secret\n");

  const config = loadConfig(writeTestDevspaceConfig(join(home, "config"), {
    storage: { stateDir: join(home, "state") },
    workspaces: { allowedRoots: [project] },
    logging: { level: "silent" },
  }));

  const store = createWorkspaceStore(config.stateDir);
  t.after(() => store.close?.());
  const registry = new WorkspaceRegistry(config, store);
  const { workspace } = await registry.openWorkspace({ path: project });

  const allowed = await registry.resolveReadPath(workspace, "~/.claude/CLAUDE.md");
  assert.equal(allowed.absolutePath, join(await realpath(home), ".claude", "CLAUDE.md"));
  const read = await readFileTool({ path: allowed.absolutePath }, { cwd: workspace.root }, allowed.ancestorRoot);
  assert.match(read.content[0].text, /global rules/);

  for (const path of ["~/.claude/secret.txt", "~/.claude"]) {
    await assert.rejects(registry.resolveReadPath(workspace, path), (error) => error.name === "AccessDeniedError", path);
  }

  await rm(join(home, ".claude", "CLAUDE.md"));
  await writeFile(join(home, "elsewhere.md"), "redirected\n");
  await symlink(join(home, "elsewhere.md"), join(home, ".claude", "CLAUDE.md"));
  await assert.rejects(registry.resolveReadPath(workspace, "~/.claude/CLAUDE.md"), (error) => error.name === "AccessDeniedError");
});

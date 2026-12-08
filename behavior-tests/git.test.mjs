// Fork deltas on git subprocesses and instruction discovery (see PATCHES.md "Git"), against dist/.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { git, isInsideGitWorkTree } from "../dist/git.js";
import { loadConfig } from "../dist/config.js";
import { createWorkspaceStore } from "../dist/workspace-store.js";
import { WorkspaceRegistry } from "../dist/workspaces.js";
import { writeDevspaceConfig } from "../dist/user-config.js";

function writeTestDevspaceConfig(configDir, sections) {
  const env = { DEVSPACE_CONFIG_DIR: configDir };
  writeDevspaceConfig({ configVersion: 1, ...sections }, env);

  return { ...env, DEVSPACE_OAUTH_OWNER_TOKEN: "behavior-test-owner-token" };
}

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "devspace-git-"));
  t.after(async () => {
    await chmod(join(dir, "plain", "locked"), 0o700).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  });

  return dir;
}

test("git calls are bounded and locale independent", async (t) => {
  const root = await tempDir(t);
  // `hash-object --stdin` waits on stdin, which execFile never closes.
  await assert.rejects(git(root, ["hash-object", "--stdin"], { timeoutMs: 200 }), /git hash-object --stdin timed out after 200ms/);
  assert.equal(await isInsideGitWorkTree(root), false);
  execFileSync("git", ["init", "-q"], { cwd: root });
  assert.equal(await isInsideGitWorkTree(root), true);
  const previous = process.env.LC_ALL;
  process.env.LC_ALL = "de_DE.UTF-8";
  t.after(() => { if (previous === undefined) delete process.env.LC_ALL; else process.env.LC_ALL = previous; });
  assert.equal(await isInsideGitWorkTree(tmpdir()), false);
});

test("nested instruction files honor .gitignore and stop at nested repositories", async (t) => {
  const root = await tempDir(t);
  const project = join(root, "gitproj");
  const plain = join(root, "plain");

  for (const dir of [join(project, "src"), join(project, "ignored"), join(project, "nested"), join(plain, "a"), join(plain, "subrepo"), join(plain, "locked")]) {
    await mkdir(dir, { recursive: true });
  }

  for (const repo of [project, join(project, "nested"), join(plain, "subrepo")]) execFileSync("git", ["init", "-q"], { cwd: repo });
  await writeFile(join(project, ".gitignore"), "ignored/\n");

  for (const file of [join(project, "src", "AGENTS.md"), join(project, "ignored", "AGENTS.md"), join(project, "nested", "AGENTS.md"), join(plain, "a", "CLAUDE.md"), join(plain, "subrepo", "AGENTS.md"), join(plain, "locked", "AGENTS.md")]) {
    await writeFile(file, "x\n");
  }

  await chmod(join(plain, "locked"), 0o000);

  const config = loadConfig(writeTestDevspaceConfig(join(root, "config"), {
    storage: { stateDir: join(root, "state") },
    workspaces: { allowedRoots: [root] },
    logging: { level: "silent" },
  }));

  const store = createWorkspaceStore(config.stateDir);
  t.after(() => store.close?.());
  const registry = new WorkspaceRegistry(config, store);
  const found = async (path) => (await registry.openWorkspace({ path })).availableAgentsFiles.map((file) => file.path);

  assert.deepEqual(await found(project), [join(project, "src", "AGENTS.md")]);
  assert.deepEqual(await found(plain), [join(plain, "a", "CLAUDE.md")]);
});

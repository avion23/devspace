import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LocalAgentClient, resolveDaemonNodeExecutable } from "./local-agent-client.js";

test("resolveDaemonNodeExecutable uses execPath when present and falls back to node", () => {
  assert.equal(resolveDaemonNodeExecutable("/opt/node/bin/node", () => true), "/opt/node/bin/node");
  assert.equal(resolveDaemonNodeExecutable("/gone/node/bin/node", () => false), "node");
});

test("LocalAgentClient startupFailure preserves sanitized spawnError detail", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "devspace-agent-client-test-"));

  t.after(async () => {
    await rm(stateDir, { recursive: true, force: true });
  });

  const spawnCause = new Error(`spawn /missing/node ENOENT\nline two\t${"x".repeat(300)}`);

  const client = new LocalAgentClient({
    stateDir,
    configRevision: "rev_test",
    endpoint: join(stateDir, "missing.sock"),
    startupTimeoutMs: 500,
    spawnDaemon: (onSpawnError) => {
      onSpawnError(spawnCause);
    },
  });

  const result = await client.list({ workspaceId: "ws_test", workspaceRoot: stateDir });

  assert.equal(result.isErr(), true);

  if (result.isErr()) {
    assert.equal(result.error.code, "DAEMON_STARTUP_FAILURE");
    assert.equal(result.error.cause, spawnCause);
    assert.ok(result.error.message.startsWith(`Unable to start the local agent daemon in ${stateDir}: spawn /missing/node ENOENT line two `));
    assert.equal(/[\r\n\t]/.test(result.error.message), false);

    const detail = result.error.message.slice(`Unable to start the local agent daemon in ${stateDir}: `.length);

    assert.ok(detail.length <= 240);
    assert.equal(detail.endsWith("..."), true);
  }
});

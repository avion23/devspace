// Fork deltas on process sessions (see PATCHES.md "Processes"), checked against dist/.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_MAX_OUTPUT_TOKENS, ProcessOwner, ProcessSessionManager } from "../dist/process-sessions.js";

async function manager(t) {
  const dir = await mkdtemp(join(tmpdir(), "devspace-processes-"));
  const sessions = new ProcessSessionManager({ logDir: join(dir, "logs") });
  t.after(async () => {
    await sessions.shutdown();
    await rm(dir, { recursive: true, force: true });
  });

  return { sessions, dir };
}

async function pollToExit(sessions, snapshot) {
  let output = snapshot.output;

  while (snapshot.running) {
    snapshot = await sessions.write({ workspaceId: "ws", sessionId: snapshot.sessionId, yieldTimeMs: 2_000 });
    output += snapshot.output;
  }

  return { snapshot, output };
}

test("the execution deadline holds across polls and is reported", async (t) => {
  const { sessions } = await manager(t);
  const started = Date.now();
  const first = await sessions.start({ workspaceId: "ws", command: "sleep 30", cwd: tmpdir(), yieldTimeMs: 100, timeoutSeconds: 1 });
  assert.equal(first.running, true);
  const { snapshot } = await pollToExit(sessions, first);
  assert.equal(snapshot.timedOut, true);
  assert.equal(snapshot.timeoutSeconds, 1);
  assert.ok(Date.now() - started < 5_000);
});

test("truncated output names the log that keeps all of it; default budget is 3000 tokens", async (t) => {
  const { sessions } = await manager(t);
  assert.equal(DEFAULT_MAX_OUTPUT_TOKENS, 3_000);
  const first = await sessions.start({ workspaceId: "ws", command: "seq 1 200000", cwd: tmpdir(), yieldTimeMs: 5_000 });
  const { snapshot, output } = await pollToExit(sessions, first);
  assert.equal(snapshot.exitCode, 0);
  const logPath = output.match(/logged at (\S+?);/)?.[1];
  assert.ok(logPath && existsSync(logPath), output.slice(-300));
  assert.equal(readFileSync(logPath, "utf8").trim().split("\n").length, 200_000);
  assert.ok(first.output.length < 3_000 * 4 + 400, `first response ${first.output.length} chars`);
});

test("Ctrl-C escalates to SIGKILL for a process that ignores SIGINT", async (t) => {
  const { sessions } = await manager(t);
  const command = `${JSON.stringify(process.execPath)} -e "process.on('SIGINT', () => {}); console.log('ready'); setInterval(() => {}, 1000)"`;
  const first = await sessions.start({ workspaceId: "ws", command, cwd: tmpdir(), yieldTimeMs: 1_000 });
  assert.equal(first.running, true);
  const started = Date.now();
  let snapshot = await sessions.write({ workspaceId: "ws", sessionId: first.sessionId, chars: "\u0003", yieldTimeMs: 5_000 });

  while (snapshot.running) snapshot = await sessions.write({ workspaceId: "ws", sessionId: first.sessionId, yieldTimeMs: 2_000 });
  assert.ok(Date.now() - started < 5_000);
  assert.equal(snapshot.running, false);
});

test("write() polls wait across buffered output unless yieldTimeMs is 0, and ProcessOwner runs synchronously", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "devspace-processes-wait-"));

  const sessions = new ProcessSessionManager({
    logDir: join(dir, "logs"),
    defaultExecYieldMs: 40,
    defaultPollYieldMs: 300,
    maxYieldMs: 1_000,
  });

  t.after(async () => {
    await sessions.shutdown();
    await rm(dir, { recursive: true, force: true });
  });

  const cmd = `${JSON.stringify(process.execPath)} -e "let i=0; const t=setInterval(()=>{ console.log('tick'+ (++i)); if(i>=10) clearInterval(t); }, 25)"`;
  const first = await sessions.start({ workspaceId: "ws", command: cmd, cwd: tmpdir(), yieldTimeMs: 40 });
  assert.equal(first.running, true);

  await new Promise((r) => setTimeout(r, 60));
  const zeroYield = await sessions.write({ workspaceId: "ws", sessionId: first.sessionId, yieldTimeMs: 0 });
  assert.equal(zeroYield.running, true);

  const waited = await sessions.write({ workspaceId: "ws", sessionId: first.sessionId, yieldTimeMs: 600 });
  assert.equal(waited.running, false);
  assert.equal(waited.exitCode, 0);

  const owner = new ProcessOwner("client-sync");

  const syncResult = await sessions.runOwned(owner, () => sessions.start({
    workspaceId: "ws",
    cwd: tmpdir(),
    command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => console.log('owned-sync'), 160)"`,
  }));

  assert.equal(syncResult.running, false);
  assert.equal(syncResult.exitCode, 0);
  assert.match(syncResult.output, /owned-sync/);
});

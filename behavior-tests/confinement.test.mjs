// Confinement regressions exercised against the built HTTP/MCP server.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig } from "../dist/config.js";
import { defaultDevspaceConfig } from "../dist/config-schema.js";
import { readFileTool } from "../dist/pi-tools.js";
import { createServer } from "../dist/server.js";
import { writeDevspaceConfig } from "../dist/user-config.js";
import { WorkspaceRegistry } from "../dist/workspaces.js";

const OWNER_TOKEN = "confinement-behavior-owner-token-long-enough";

test("owner token stays out of child environments and a leading-dash base ref is data", async (t) => {
  const fixture = await startServer(t);
  const token = await issueAccessToken(fixture, "ChatGPT");
  const opened = await callTool(fixture, token, "open_workspace", { path: fixture.project });
  const workspaceId = opened.structuredContent.workspace_id;
  const command = `${JSON.stringify(process.execPath)} -e "console.log(process.env.DEVSPACE_OAUTH_OWNER_TOKEN === undefined ? 'absent' : 'present')"`;

  const child = await callTool(fixture, token, "exec_command", {
    workspace_id: workspaceId,
    cmd: command,
    yield_time_ms: 2_000,
  });

  assert.match(child.content[0].text, /absent/);

  const gitRoot = join(fixture.root, "git-project");
  await mkdir(gitRoot);
  await writeFile(join(gitRoot, "README.md"), "initial\n");
  execFileSync("git", ["init", "-q"], { cwd: gitRoot });
  execFileSync("git", ["config", "user.email", "devspace@example.com"], { cwd: gitRoot });
  execFileSync("git", ["config", "user.name", "DevSpace Test"], { cwd: gitRoot });
  execFileSync("git", ["add", "."], { cwd: gitRoot });
  execFileSync("git", ["commit", "-qm", "initial"], { cwd: gitRoot });

  const invalidRef = await callTool(fixture, token, "open_workspace", {
    path: gitRoot,
    mode: "worktree",
    base_ref: "--help",
  });

  assert.equal(invalidRef.isError, true);
  assert.doesNotMatch(invalidRef.content.map((item) => item.text ?? "").join("\n"), /usage: git rev-parse/i);
});

test("a second OAuth client cannot write, poll, or cancel another client's process or Code Mode execution", async (t) => {
  const fixture = await startServer(t);
  const owner = await issueAccessToken(fixture, "ChatGPT");
  const other = await issueAccessToken(fixture, "ChatGPT");
  const opened = await callTool(fixture, owner, "open_workspace", { path: fixture.project });
  const workspaceId = opened.structuredContent.workspace_id;
  const command = `${JSON.stringify(process.execPath)} -e "process.stdin.once('data', d => { console.log('input:' + d.toString().trim()); process.exit(0) })"`;

  const processStarted = await callTool(fixture, owner, "exec_command", {
    workspace_id: workspaceId,
    cmd: command,
    yield_time_ms: 5,
  });

  const sessionId = processStarted.structuredContent.session_id;
  assert.equal(processStarted.structuredContent.running, true);
  assert.ok(sessionId);

  const deniedWrite = await callTool(fixture, other, "write_stdin", {
    workspace_id: workspaceId,
    session_id: sessionId,
    chars: "not-owner\n",
    yield_time_ms: 5,
  });

  const deniedPoll = await callTool(fixture, other, "write_stdin", {
    workspace_id: workspaceId,
    session_id: sessionId,
    yield_time_ms: 5,
  });

  const deniedCancel = await callTool(fixture, other, "write_stdin", {
    workspace_id: workspaceId,
    session_id: sessionId,
    chars: "\u0003",
    yield_time_ms: 5,
  });

  for (const result of [deniedWrite, deniedPoll, deniedCancel]) {
    assert.equal(result.isError, true);
    assert.match(result.content.map((item) => item.text ?? "").join("\n"), /does not exist for this caller/);
  }

  const ownerPoll = await callTool(fixture, owner, "write_stdin", {
    workspace_id: workspaceId,
    session_id: sessionId,
    yield_time_ms: 5,
  });

  assert.notEqual(ownerPoll.isError, true);

  const ownerWrite = await callTool(fixture, owner, "write_stdin", {
    workspace_id: workspaceId,
    session_id: sessionId,
    chars: "approved\n",
    yield_time_ms: 2_000,
  });

  assert.notEqual(ownerWrite.isError, true);
  assert.match(ownerWrite.content.map((item) => item.text ?? "").join("\n"), /input:approved/);

  const codeModeFixture = await startServer(t, { codeMode: true });
  const codeOwner = await issueAccessToken(codeModeFixture, "ChatGPT");
  const codeOther = await issueAccessToken(codeModeFixture, "ChatGPT");
  const codeWorkspace = await callTool(codeModeFixture, codeOwner, "open_workspace", { path: codeModeFixture.project });
  const codeWorkspaceId = codeWorkspace.structuredContent.workspace_id;

  const execution = await callTool(codeModeFixture, codeOwner, "execute", {
    workspace_id: codeWorkspaceId,
    code: "while (true) {}",
    yield_time_ms: 0,
  });

  const executionId = execution.structuredContent.execution_id;
  assert.ok(executionId);

  const deniedExecutionWait = await callTool(codeModeFixture, codeOther, "wait", {
    workspace_id: codeWorkspaceId,
    ids: [executionId],
    yield_time_ms: 0,
  });

  const deniedExecutionQueryStatus = await callTool(codeModeFixture, codeOther, "query", {
    workspace_id: codeWorkspaceId,
    code: `return await tools.job_status({ id: ${JSON.stringify(executionId)} });`,
  });

  const deniedExecutionCancel = await callTool(codeModeFixture, codeOther, "cancel", {
    workspace_id: codeWorkspaceId,
    ids: [executionId],
  });

  assert.equal(deniedExecutionWait.isError, true);
  assert.equal(deniedExecutionQueryStatus.structuredContent?.status, "failed");
  assert.equal(deniedExecutionCancel.isError, true);

  const ownerExecutionWait = await callTool(codeModeFixture, codeOwner, "wait", {
    workspace_id: codeWorkspaceId,
    ids: [executionId],
    yield_time_ms: 0,
  });

  assert.notEqual(ownerExecutionWait.isError, true);
  assert.equal(ownerExecutionWait.structuredContent.done, false);

  const ownerExecutionQueryStatus = await callTool(codeModeFixture, codeOwner, "query", {
    workspace_id: codeWorkspaceId,
    code: `return await tools.job_status({ id: ${JSON.stringify(executionId)} });`,
  });

  assert.equal(ownerExecutionQueryStatus.structuredContent?.status, "completed");

  const ownerExecutionCancel = await callTool(codeModeFixture, codeOwner, "cancel", {
    workspace_id: codeWorkspaceId,
    ids: [executionId],
  });

  assert.notEqual(ownerExecutionCancel.isError, true);
  assert.equal(ownerExecutionCancel.structuredContent.jobs[0].status, "cancelled");
});

test("a checked read path and apply_patch do not follow a later outside symlink", async (t) => {
  const fixture = await startServer(t);
  const outside = join(fixture.root, "outside");
  await mkdir(outside);
  const workspaceFile = join(fixture.project, "read.txt");
  const outsideFile = join(outside, "secret.txt");
  await writeFile(workspaceFile, "inside\n");
  await writeFile(outsideFile, "outside secret\n");

  const config = fixture.config;
  const registry = new WorkspaceRegistry(config);
  const { workspace } = await registry.openWorkspace({ path: fixture.project });
  const checkedReadPath = await registry.resolveReadPath(workspace, "read.txt");
  await rm(workspaceFile);
  await symlink(outsideFile, workspaceFile);

  const read = await readFileTool(
    { path: checkedReadPath.absolutePath },
    { cwd: workspace.root },
    checkedReadPath.ancestorRoot,
  );

  assert.equal(read.isError, true);

  assert.doesNotMatch(read.content.map((item) => item.text ?? "").join("\n"), /outside secret/);

  const outsideRootLink = join(fixture.root, "outside-workspace");
  await symlink(outside, outsideRootLink, "dir");
  const description = await registry.describeWorkspace({ root: outsideRootLink, mode: "checkout" });
  assert.equal(description.available, false);

  if (!description.available) assert.match(description.reason, /outside allowed roots/);

  const patchFile = join(fixture.project, "patch.txt");
  await writeFile(patchFile, "before\n");
  await registry.resolvePath(workspace, "patch.txt");
  await rm(patchFile);
  await symlink(outsideFile, patchFile);
  const token = await issueAccessToken(fixture, "ChatGPT");
  const opened = await callTool(fixture, token, "open_workspace", { path: fixture.project });

  const patched = await callTool(fixture, token, "apply_patch", {
    workspace_id: opened.structuredContent.workspace_id,
    patch: "*** Begin Patch\n*** Update File: patch.txt\n@@\n-before\n+after\n*** End Patch",
  });

  assert.equal(patched.isError, true);
  assert.equal(await readFile(outsideFile, "utf8"), "outside secret\n");
});

async function startServer(t, { codeMode = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "devspace-confinement-"));
  const home = join(root, "home");
  const project = join(root, "project");
  const configDir = join(home, ".devspace");
  await mkdir(project, { recursive: true });
  await mkdir(home, { recursive: true });

  const previous = {
    HOME: process.env.HOME,
    DEVSPACE_CONFIG_DIR: process.env.DEVSPACE_CONFIG_DIR,
    DEVSPACE_OAUTH_OWNER_TOKEN: process.env.DEVSPACE_OAUTH_OWNER_TOKEN,
    DEVSPACE_EXPERIMENTAL_CODE_MODE: process.env.DEVSPACE_EXPERIMENTAL_CODE_MODE,
  };

  process.env.HOME = home;
  process.env.DEVSPACE_CONFIG_DIR = configDir;
  process.env.DEVSPACE_OAUTH_OWNER_TOKEN = OWNER_TOKEN;

  if (codeMode) process.env.DEVSPACE_EXPERIMENTAL_CODE_MODE = "1";
  else delete process.env.DEVSPACE_EXPERIMENTAL_CODE_MODE;

  const defaults = defaultDevspaceConfig();
  writeDevspaceConfig({
    ...defaults,
    server: { ...defaults.server, host: "127.0.0.1", port: 1 },
    workspaces: { ...defaults.workspaces, allowedRoots: [project], worktreeRoot: join(root, "worktrees") },
    storage: { ...defaults.storage, stateDir: join(root, "state") },
    tools: { ...defaults.tools, codeMode },
    logging: { ...defaults.logging, level: "silent" },
  }, { DEVSPACE_CONFIG_DIR: configDir });
  const config = loadConfig();
  assert.equal(config.oauth.ownerToken, OWNER_TOKEN);
  const running = createServer(config, { incomingArtifactAdapters: [] });
  const listener = running.app.listen(0, "127.0.0.1");

  t.after(async () => {
    listener.closeAllConnections();
    await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
    await running.close();

    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }

    await rm(root, { recursive: true, force: true });
  });
  await once(listener, "listening");
  const port = listener.address().port;

  return { root, home, project, config, baseUrl: `http://127.0.0.1:${port}` };
}

async function issueAccessToken(fixture, clientName) {
  const redirectUri = "http://127.0.0.1/callback";
  const resource = new URL("/mcp", fixture.config.publicBaseUrl).href;
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");

  const registration = await fetch(`${fixture.baseUrl}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });

  assert.equal(registration.status, 201, await registration.clone().text());
  const client = await registration.json();

  const params = {
    client_id: client.client_id,
    redirect_uri: redirectUri,
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope: "devspace",
    resource,
    state: "confinement-test",
  };

  const consentPage = await fetch(`${fixture.baseUrl}/authorize?${new URLSearchParams(params)}`);
  assert.equal(consentPage.status, 200, await consentPage.clone().text());
  const consentHtml = await consentPage.text();
  const consentNonce = consentHtml.match(/name="consent_nonce"\s+value="([^"]+)"/)?.[1];
  assert.ok(consentNonce, "GET /authorize did not render consent_nonce");

  const approval = await fetch(`${fixture.baseUrl}/authorize`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: fixture.baseUrl,
      "sec-fetch-site": "same-origin",
    },
    body: new URLSearchParams({ ...params, consent_nonce: consentNonce, owner_token: OWNER_TOKEN }),
    redirect: "manual",
  });

  assert.equal(approval.status, 302, await approval.clone().text());
  const code = new URL(approval.headers.get("location")).searchParams.get("code");
  assert.ok(code);

  const exchange = await fetch(`${fixture.baseUrl}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: client.client_id,
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
      resource,
    }),
  });

  assert.equal(exchange.status, 200, await exchange.clone().text());

  return (await exchange.json()).access_token;
}

async function callTool(fixture, token, name, args) {
  const response = await fetch(`${fixture.baseUrl}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "mcp-method": "tools/call",
      "mcp-protocol-version": "2026-07-28",
      "mcp-name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: `call-${name}-${randomBytes(4).toString("hex")}`,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "ChatGPT", version: "1.0.0" },
        },
      },
    }),
  });

  assert.equal(response.status, 200, await response.clone().text());
  const body = await response.json();
  assert.equal(body.error, undefined, JSON.stringify(body));

  return body.result;
}

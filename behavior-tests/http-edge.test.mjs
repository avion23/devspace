// HTTP edge hardening, exercised against the built server.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { request } from "node:http";
import { createServer as createNetServer } from "node:net";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const OWNER_TOKEN = "http-edge-test-owner-token";
const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("HTTP edge limits, errors, headers, UI routing and request logs are hardened", async (t) => {
  const server = await startServer(t);

  assert.doesNotMatch(server.output, /workspace pages:/);

  const errorOffset = server.output.length;

  const malformed = await fetch(`${server.url}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{",
  });

  const malformedBody = await malformed.text();
  assert.equal(malformed.status, 400);
  assert.match(malformed.headers.get("content-type") ?? "", /application\/json/);
  assert.doesNotMatch(malformedBody, /\/Users\/|node_modules|at [^\n]+/);
  assertSecurityHeaders(malformed);
  assert.equal(malformed.headers.get("x-powered-by"), null);
  await waitForOutput(server, errorOffset, '"event":"http_request_error"');
  const errorLogLine = server.output.slice(errorOffset).split("\n").find((line) => line.includes('"event":"http_request_error"'));
  assert.ok(errorLogLine);
  const errorLog = JSON.parse(errorLogLine);
  assert.ok(errorLog.requestId);
  assert.ok(errorLog.error);

  const healthOffset = server.output.length;

  const health = await fetch(`${server.url}/healthz`, {
    headers: { Referer: "https://a.example/x?code=secret" },
  });

  assert.equal(health.status, 200);
  assertSecurityHeaders(health);
  await health.json();
  await waitForOutput(server, healthOffset, '"event":"http_request"');
  const healthLogLine = server.output.split("\n").find((line) => line.includes('"event":"http_request"') && line.includes('"referer":"https://a.example"'));
  assert.ok(healthLogLine);
  const healthLog = JSON.parse(healthLogLine);
  assert.equal(healthLog.referer, "https://a.example");
  assert.doesNotMatch(JSON.stringify(healthLog), /\/x|secret/);

  const rejectedHost = await new Promise((resolve, reject) => {
    const req = request(`${server.url}/not-found`, { headers: { Host: "attacker.example" } }, (response) => {
      response.resume();
      resolve(response);
    });

    req.once("error", reject);
    req.end();
  });

  assert.equal(rejectedHost.statusCode, 403);
  assert.equal(rejectedHost.headers["x-content-type-options"], "nosniff");

  const consentEndpoint = await fetch(`${server.url}/authorize`, { redirect: "manual" });
  assertSecurityHeaders(consentEndpoint);

  const unauthenticatedGet = await fetch(`${server.url}/mcp`);
  assert.equal(unauthenticatedGet.status, 401);
  assert.match(unauthenticatedGet.headers.get("www-authenticate") ?? "", /resource_metadata=/);
  assertSecurityHeaders(unauthenticatedGet);

  const oversizedUnauthenticated = await fetch(`${server.url}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", payload: "x".repeat(1024 * 1024) }),
  });

  assert.equal(oversizedUnauthenticated.status, 413);
  assert.match(oversizedUnauthenticated.headers.get("content-type") ?? "", /application\/json/);
  assertSecurityHeaders(oversizedUnauthenticated);

  const oversizedInvalidBearer = await fetch(`${server.url}/mcp`, {
    method: "POST",
    headers: { Authorization: "Bearer invalid", "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping", payload: "x".repeat(1024 * 1024) }),
  });

  assert.equal(oversizedInvalidBearer.status, 413);
  assertSecurityHeaders(oversizedInvalidBearer);

  const asset = await fetch(`${server.url}/mcp-app-assets/workspace-app.html`);
  assert.equal(asset.status, 200);
  assertSecurityHeaders(asset);

  const internalError = await fetch(`${server.url}/mcp-app-assets/%E0%A4%A`);
  const internalErrorBody = await internalError.text();
  // Express reports an undecodable path as its own 400, without the error text.
  assert.equal(internalError.status, 400);
  assert.equal(internalErrorBody, '{"error":"Bad request"}');
  assert.match(internalError.headers.get("content-type") ?? "", /application\/json/);

  assertSecurityHeaders(internalError);

  const missingAsset = await fetch(`${server.url}/mcp-app-assets/missing-asset.js`);

  assert.equal(missingAsset.status, 404);
  assert.equal((await missingAsset.json()).error, "Not found");

  for (const path of ["/web", "/web/login", "/web/logout", "/web/anything"]) {
    const response = await fetch(`${server.url}${path}`);
    assert.equal(response.status, 404, path);
    assertSecurityHeaders(response);
  }

  const webLoginPost = await fetch(`${server.url}/web/login`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "owner_token=unused",
  });

  assert.equal(webLoginPost.status, 404);
  const webLogoutPost = await fetch(`${server.url}/web/logout`, { method: "POST" });
  assert.equal(webLogoutPost.status, 404);

  const { token, clientId } = await getAccessToken(server);

  // The SDK's own parameter errors used to redirect to any callback host.
  for (const [callback, expected] of [["https://unlisted.example/cb", 400], ["http://127.0.0.1:9/cb", 302]]) {
    const sdkError = await fetch(`${server.url}/authorize?${new URLSearchParams({
      client_id: clientId,
      redirect_uri: callback,
      response_type: "token",
      resource: `${server.url}/mcp`,
    })}`, { redirect: "manual" });

    assert.equal(sdkError.status, expected, await sdkError.clone().text());

    if (expected === 302) {
      const location = new URL(sdkError.headers.get("location"));

      assert.equal(location.origin + location.pathname, callback);
      assert.ok(location.searchParams.get("error"));
      assert.equal(location.searchParams.get("iss"), `${server.url}/`);
    } else {
      assert.equal(sdkError.headers.get("location"), null);
    }
  }

  const authenticatedGet = await fetch(`${server.url}/mcp`, {
    headers: { Authorization: `Bearer ${token}` },
  });

  assert.equal(authenticatedGet.status, 405);
  assertSecurityHeaders(authenticatedGet);

  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const client = new Client({ name: "http-edge-test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }));

  try {
    const opened = await client.callTool({ name: "open_workspace", arguments: { path: server.workspace } });
    const workspaceId = opened.structuredContent?.workspace_id;
    assert.ok(workspaceId);

    const content = "x".repeat(1024 * 1024);

    const written = await client.callTool({
      name: "write",
      arguments: { workspace_id: workspaceId, path: "one-megabyte.txt", content },
    });

    assert.equal(written.isError, undefined);
    assert.equal((await stat(join(server.workspace, "one-megabyte.txt"))).size, 1024 * 1024);
  } finally {
    await client.close();
  }

  const trailingSlashOffset = server.output.length;

  // Express routes "/mcp/" to the same handler, so it must get the verified
  // body limit as well. The later assertions read the request log from a fixed
  // offset, so wait for this request's own log line first.
  const trailingSlash = await fetch(`${server.url}/mcp/`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "http-edge-test", version: "1" },
        _padding: "x".repeat(1024 * 1024),
      },
    }),
  });

  assert.equal(trailingSlash.status, 200, await trailingSlash.clone().text());

  await waitForOutput(server, trailingSlashOffset, '"event":"http_request"');

  const longId = "i".repeat(200);
  const longMethod = "unknown.".repeat(30);
  const boundedOffset = server.output.length;

  const boundedResponse = await fetch(`${server.url}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: longId, method: longMethod }),
  });

  await boundedResponse.text();
  await waitForOutput(server, boundedOffset, '"event":"http_request"');
  const boundedLog = server.output.slice(boundedOffset).split("\n").find((line) => line.includes('"event":"http_request"') && line.includes('"rpcId"'));
  assert.ok(boundedLog);
  const boundedEvent = JSON.parse(boundedLog);
  assert.equal(boundedEvent.rpcId.length, 128);
  assert.equal(boundedEvent.rpcMethod.length, 128);

  const omittedOffset = server.output.length;

  const omittedResponse = await fetch(`${server.url}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: { secret: "not-loggable" }, method: 42 }),
  });

  await omittedResponse.text();
  await waitForOutput(server, omittedOffset, '"event":"http_request"');
  const omittedLine = server.output.slice(omittedOffset).split("\n").find((line) => line.includes('"event":"http_request"') && line.includes('"path":"/mcp"'));
  assert.ok(omittedLine);
  assert.doesNotMatch(omittedLine, /rpcId|rpcMethod|not-loggable/);
});

async function startServer(t) {
  const root = await mkdtemp(join(tmpdir(), "devspace-http-edge-"));
  const home = join(root, "home");
  const configDir = join(root, "config");
  const workspace = join(root, "workspace");
  await Promise.all([mkdir(home), mkdir(configDir), mkdir(workspace)]);
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  await writeFile(join(configDir, "config.jsonc"), JSON.stringify({
    configVersion: 1,
    server: { host: "127.0.0.1", port, publicBaseUrl: url },
    storage: { stateDir: join(root, "state") },
    workspaces: { allowedRoots: [workspace], worktreeRoot: join(root, "worktrees") },
    ui: { enabled: false },
    logging: { level: "info", format: "json", requests: true },
  }));

  const child = spawn(process.execPath, [join(REPO, "dist/cli.js"), "serve"], {
    env: {
      ...process.env,
      HOME: home,
      DEVSPACE_CONFIG_DIR: configDir,
      DEVSPACE_OAUTH_OWNER_TOKEN: OWNER_TOKEN,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const server = { child, url, root, workspace, output: "" };
  child.stdout.setEncoding("utf8").on("data", (data) => { server.output += data; });
  child.stderr.setEncoding("utf8").on("data", (data) => { server.output += data; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await Promise.race([exited, sleep(2_000)]);

      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await exited;
      }
    }

    await rm(root, { recursive: true, force: true });
  });

  const deadline = Date.now() + 60_000;

  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}:\n${server.output}`);

    try {
      const response = await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(1_000) });

      if (response.status === 200) return server;
    } catch {
      await sleep(100);
    }
  }

  throw new Error(`server did not start:\n${server.output}`);
}

async function getAccessToken(server) {
  const redirect = "http://127.0.0.1:9/cb";

  const registration = await fetch(`${server.url}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "http-edge-test",
      redirect_uris: [redirect],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"],
      response_types: ["code"],
    }),
  });

  assert.equal(registration.status, 201);
  const client = await registration.json();
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const resource = `${server.url}/mcp`;

  const authorizationPageUrl = new URL(`${server.url}/authorize`);
  authorizationPageUrl.search = new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: redirect,
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource,
    scope: "devspace",
    state: "http-edge-test",
  });
  const authorizationPage = await fetch(authorizationPageUrl);
  assert.equal(authorizationPage.status, 200);
  // Browsers drop the Origin header under `no-referrer`, and they apply
  // `form-action` to the redirect after the POST, so the consent page carries
  // its own two headers; the other security headers are the same everywhere.
  assert.equal(authorizationPage.headers.get("x-content-type-options"), "nosniff");
  assert.equal(authorizationPage.headers.get("referrer-policy"), "same-origin");
  assert.equal(
    authorizationPage.headers.get("content-security-policy"),
    `frame-ancestors 'none'; base-uri 'none'; form-action 'self' ${new URL(redirect).origin}`,
  );  const nonce = (await authorizationPage.text()).match(/name="consent_nonce" value="([^"]+)"/)?.[1];

  assert.match(authorizationPage.headers.get("content-type") ?? "", /text\/html/);
  assert.ok(nonce);

  const authorization = await fetch(`${server.url}/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { origin: server.url, "sec-fetch-site": "same-origin" },
    body: new URLSearchParams({
      consent_nonce: nonce,
      client_id: client.client_id,
      redirect_uri: redirect,
      response_type: "code",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource,
      state: "http-edge-test",
      scope: "devspace",
      owner_token: OWNER_TOKEN,
    }),
  });

  assert.equal(authorization.status, 302, await authorization.clone().text());
  const location = new URL(authorization.headers.get("location"));

  const tokenResponse = await fetch(`${server.url}/token`, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: location.searchParams.get("code"),
      code_verifier: verifier,
      client_id: client.client_id,
      redirect_uri: redirect,
      resource,
    }),
  });

  assert.equal(tokenResponse.status, 200);

  const body = await tokenResponse.json();

  return { token: body.access_token, clientId: client.client_id };
}

async function freePort() {
  const server = createNetServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));

  return port;
}

async function waitForOutput(server, offset, needle) {
  const deadline = Date.now() + 5_000;

  while (Date.now() < deadline) {
    if (server.output.slice(offset).includes(needle)) return;
    await sleep(20);
  }

  assert.fail(`server log did not include ${needle}`);
}

function assertSecurityHeaders(response) {
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.equal(response.headers.get("x-frame-options"), "DENY");
  assert.equal(response.headers.get("content-security-policy"), "frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
}

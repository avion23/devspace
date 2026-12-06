// OAuth registration and consent hardening against the built CLI server.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { createServer as createNetServer } from "node:net";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const packageRoot = resolve(new URL("..", import.meta.url).pathname);

test("built server completes OAuth consent and enforces the client registration cap", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "devspace-oauth-behavior-"));
  const configDir = join(root, "config");
  const home = join(root, "home");
  const ownerToken = "oauth-behavior-owner-token-0123456789";
  await Promise.all([mkdir(configDir), mkdir(home)]);
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  await writeFile(join(configDir, "config.jsonc"), JSON.stringify({
    configVersion: 1,
    server: { port, publicBaseUrl: url },
    storage: { stateDir: join(root, "state") },
    workspaces: { allowedRoots: [root] },
    logging: { level: "silent" },
    oauth: { maxRegisteredClients: 1 },
  }));

  const child = spawn(process.execPath, [join(packageRoot, "dist/cli.js"), "serve"], {
    env: {
      ...process.env,
      HOME: home,
      DEVSPACE_CONFIG_DIR: configDir,
      DEVSPACE_OAUTH_OWNER_TOKEN: ownerToken,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let log = "";
  let exited = false;
  child.stdout.on("data", (chunk) => { log += chunk; });
  child.stderr.on("data", (chunk) => { log += chunk; });
  child.once("exit", () => { exited = true; });
  t.after(async () => {
    if (!exited) {
      child.kill("SIGTERM");
      await once(child, "exit");
    }

    await rm(root, { recursive: true, force: true });
  });

  const deadline = Date.now() + 60_000;

  while (!log.includes("listening") && !exited && Date.now() < deadline) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }

  assert.match(log, /listening/, `server did not start: ${log}`);

  const redirectUri = "http://127.0.0.1:9/callback";

  const registration = await fetch(`${url}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Behavior OAuth client",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });

  assert.equal(registration.status, 201, await registration.clone().text());
  const client = await registration.json();

  const verifier = randomBytes(32).toString("base64url");
  const resource = `${url}/mcp`;

  const params = new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: redirectUri,
    response_type: "code",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    scope: "devspace",
    state: "behavior-state",
    resource,
  });

  const consent = await fetch(`${url}/authorize?${params}`);
  const consentHtml = await consent.text();
  assert.equal(consent.status, 200, consentHtml);
  assert.match(consentHtml, new RegExp(client.client_id));
  assert.ok(consentHtml.includes(redirectUri));
  const nonce = consentHtml.match(/name="consent_nonce" value="([^"]+)"/)?.[1];
  assert.ok(nonce);

  const approval = await fetch(`${url}/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: url,
      "sec-fetch-site": "same-origin",
    },
    body: new URLSearchParams({
      ...Object.fromEntries(params),
      consent_nonce: nonce,
      owner_token: ownerToken,
    }),
  });

  assert.equal(approval.status, 302, await approval.clone().text());
  const callback = new URL(approval.headers.get("location"));
  const code = callback.searchParams.get("code");
  assert.ok(code);
  assert.equal(callback.searchParams.get("state"), "behavior-state");

  const tokenResponse = await fetch(`${url}/token`, {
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

  assert.equal(tokenResponse.status, 200, await tokenResponse.clone().text());
  const tokens = await tokenResponse.json();

  const mcp = await fetch(`${url}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${tokens.access_token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "oauth-behavior", version: "1" } },
    }),
  });

  assert.equal(mcp.status, 200, await mcp.text());

  const overQuota = await fetch(`${url}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ redirect_uris: [redirectUri], token_endpoint_auth_method: "none" }),
  });

  assert.equal(overQuota.status, 429, await overQuota.clone().text());
  assert.equal((await overQuota.json()).error, "too_many_requests");
});

function freePort() {
  return new Promise((resolvePort, reject) => {
    const probe = createNetServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      assert.ok(address && address instanceof Object && "port" in address);
      probe.close((error) => error ? reject(error) : resolvePort(address.port));
    });
  });
}

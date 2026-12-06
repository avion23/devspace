import { isJsonString, type WireInput } from "./json-value.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { loadConfig } from "./config.js";
import type { DevspaceConfig } from "./config-schema.js";
import { openDatabase } from "./db/client.js";
import { migrateDatabase } from "./db/migrations.js";
import { openSqlite } from "./db/sqlite.js";
import { hashClientSecret } from "./oauth-store.js";
import { SqliteOAuthStore } from "./oauth-store.js";
import { createServer } from "./server.js";
import { writeTestDevspaceConfig } from "./test-support/config.js";
import { OAuthClientInformationFullSchema } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { OAuthClientMetadata } from "@modelcontextprotocol/sdk/shared/auth.js";
import * as z from "zod/v4";

const ownerToken = "test-owner-token-that-is-long-enough";
const resourceUrl = "https://agent.example.com/mcp";
const callbackUrl = "http://127.0.0.1/callback";
const clientIdResponseSchema = z.object({ client_id: z.string() });
const confidentialClientResponseSchema = z.object({ client_id: z.string(), client_secret: z.string() });
const accessTokenResponseSchema = z.object({ access_token: z.string() });
const tokenPairResponseSchema = z.object({ access_token: z.string(), refresh_token: z.string() });
const oauthErrorResponseSchema = z.object({ error: z.string() });

test("HTTP MCP enforces canonical and exact alias bearer resources", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "devspace-http-oauth-"));
  const canonical = "https://agent.example.com/mcp";
  const alias = "https://tunnel.example.com/v1/mcp/tunnel_123";

  const config = loadConfig(writeTestDevspaceConfig(join(root, "config"), {
    server: { publicBaseUrl: "https://agent.example.com" },
    storage: { stateDir: join(root, "state") },
    workspaces: { allowedRoots: [root] },
    oauth: { allowedResourceUrls: [alias] },
    logging: { level: "silent" },
  }));

  const store = new SqliteOAuthStore(config.stateDir);

  const client = store.registerClient({
    redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
  }, config.oauth.allowedRedirectHosts);

  const cases = [
    { resource: canonical, accepted: true },
    { resource: alias, accepted: true },
    { resource: `${alias}/child`, accepted: false },
    { resource: `${alias}?other=1`, accepted: false },
    { resource: "https://tunnel.example.com/v1/mcp/other", accepted: false },
  ];

  for (const { resource } of cases) {
    store.saveAccessToken(createHash("sha256").update(resource).digest("base64url"), {
      clientId: client.client_id, scopes: ["devspace"],
      expiresAt: Math.floor(Date.now() / 1000) + 3600, resource,
    });
  }

  store.close();
  const running = createServer(config);
  const listener = running.app.listen(0, "127.0.0.1");
  t.after(async () => {
    await running.close();
    listener.closeAllConnections();
    await new Promise<void>((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
    await rm(root, { recursive: true, force: true });
  });
  await once(listener, "listening");
  const address = listener.address();
  assert.ok(address && !isJsonString(address));

  for (const { resource, accepted } of cases) {
    const response: Response = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${resource}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "resource-test", version: "1.0.0" } },
      }),
      signal: AbortSignal.timeout(5000),
    });

    const body = await response.text();
    assert.equal(response.status, accepted ? 200 : 401, `${resource}: ${body}`);

    if (accepted) assert.match(body, /"serverInfo"/);
  }
});

test("redirect URIs are restricted at registration and authorization", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "devspace-oauth-redirects-"));
  const config = oauthConfig(root, { allowedRedirectHosts: ["chatgpt.com", "claude.ai"] });
  const server = await startOAuthServer(t, root, config);

  for (const uri of [
    "https://chatgpt.com:8443/cb?x=1",
    "https://claude.ai/callback",
    "http://localhost:43210/cb",
    "http://127.0.0.1:9/cb",
    "http://[::1]:7777/cb",
  ]) {
    const response = await registerClient(server.url, { redirect_uris: [uri] });
    assert.equal(response.status, 201, `${uri}: ${await response.text()}`);
  }

  for (const uri of [
    "http://claude.ai/cb",
    "http://chatgpt.com/cb",
    "https://localhost/cb",
    "https://127.0.0.1/cb",
    "https://[::1]/cb",
    "https://user@chatgpt.com/cb",
    "https://chatgpt.com/cb#fragment",
    "https://evil.example/cb",
  ]) {
    const response = await registerClient(server.url, { redirect_uris: [uri] });
    assert.equal(response.status, 400, `${uri}: ${await response.text()}`);
  }

  const legacy = openDatabase(config.stateDir);
  legacy.sqlite.prepare("insert into oauth_clients (client_id, client_json, issued_at) values (?, ?, ?)")
    .run("legacy-insecure-client", JSON.stringify({
      client_id: "legacy-insecure-client",
      redirect_uris: ["http://claude.ai/cb"],
      token_endpoint_auth_method: "none",
    }), Math.floor(Date.now() / 1000));
  legacy.close();

  const rejected = await fetch(`${server.url}/authorize?${new URLSearchParams({
    client_id: "legacy-insecure-client",
    redirect_uri: "http://claude.ai/cb",
    response_type: "code",
    code_challenge: "challenge",
    code_challenge_method: "S256",
    scope: "devspace",
    resource: resourceUrl,
  })}`);

  assert.equal(rejected.status, 400, "a stored callback is revalidated before the provider can redirect to it");
});

test("consent shows the exact client and callbacks and binds approval to a single-use nonce", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "devspace-oauth-consent-"));
  const config = oauthConfig(root);
  const server = await startOAuthServer(t, root, config);

  const registered = await registerClient(server.url, {
    client_name: "Familiar Client",
    redirect_uris: [callbackUrl, "http://localhost:4321/second"],
    token_endpoint_auth_method: "none",
  });

  assert.equal(registered.status, 201);
  const client = await parseResponse(registered, clientIdResponseSchema);
  const params = authorizationParams(client.client_id, callbackUrl);
  const verifier = "consent-flow-verifier-01234567890123456789";
  params.code_challenge = createHash("sha256").update(verifier).digest("base64url");
  const consent = await getConsent(server.url, params);

  assert.match(consent.html, /Familiar Client/);
  assert.match(consent.html, new RegExp(client.client_id));
  assert.match(consent.html, /http:\/\/127\.0\.0\.1\/callback/);
  assert.match(consent.html, /http:\/\/localhost:4321\/second/);
  assert.match(consent.html, /devspace/);
  assert.match(consent.html, new RegExp(resourceUrl.replaceAll("/", "\\/")));

  const missingNonce = await postConsent(server.url, params, "", ownerToken);
  assert.equal(missingNonce.status, 400);

  const differentRequest = { ...params, code_challenge: "different-challenge" };
  const mismatch = await postConsent(server.url, differentRequest, consent.nonce, ownerToken);
  assert.equal(mismatch.status, 400);

  const crossSiteConsent = await getConsent(server.url, params);

  const crossSite = await postConsent(server.url, params, crossSiteConsent.nonce, ownerToken, {
    origin: "https://attacker.example",
    fetchSite: "cross-site",
  });

  assert.equal(crossSite.status, 403);

  const approval = await postConsent(server.url, params, crossSiteConsent.nonce, ownerToken);
  assert.equal(approval.status, 302);
  const locationHeader = approval.headers.get("location");
  assert.ok(locationHeader);
  const location = new URL(locationHeader);
  const code = location.searchParams.get("code");
  assert.ok(code);
  assert.equal(location.searchParams.get("state"), "oauth-test-state");
  assert.equal(location.searchParams.get("iss"), new URL(config.publicBaseUrl).href);

  const replay = await postConsent(server.url, params, crossSiteConsent.nonce, ownerToken);
  assert.equal(replay.status, 400);

  const exchange = await postForm(server.url, "/token", {
    grant_type: "authorization_code",
    client_id: client.client_id,
    code,
    code_verifier: verifier,
    redirect_uri: callbackUrl,
    resource: resourceUrl,
  });

  assert.equal(exchange.status, 200, await exchange.clone().text());
  const tokens = await parseResponse(exchange, accessTokenResponseSchema);

  const otherRegistration = await registerClient(server.url, {
    redirect_uris: [callbackUrl],
    token_endpoint_auth_method: "none",
  });

  const otherClient = await parseResponse(otherRegistration, clientIdResponseSchema);

  const revocation = await postForm(server.url, "/revoke", {
    client_id: otherClient.client_id,
    token: tokens.access_token,
  });

  assert.equal(revocation.status, 200, await revocation.clone().text());

  const stillAuthorized = await fetch(`${server.url}/mcp`, {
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
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "oauth-revoke-test", version: "1" } },
    }),
  });

  assert.equal(stillAuthorized.status, 200, "a different client cannot revoke the token");

  const nonBrowserConsent = await getConsent(server.url, params);

  const nonBrowserApproval = await postConsent(server.url, params, nonBrowserConsent.nonce, ownerToken, {
    omitOrigin: true,
    omitFetchSite: true,
  });

  assert.equal(nonBrowserApproval.status, 302, "a non-browser POST without Origin still needs a valid nonce");

  const expiredConsent = await getConsent(server.url, params);
  const realDateNow = Date.now;
  Date.now = () => realDateNow() + 11 * 60 * 1000;

  try {
    const expired = await postConsent(server.url, params, expiredConsent.nonce, ownerToken);
    assert.equal(expired.status, 400);
  } finally {
    Date.now = realDateNow;
  }
});

test("migration 18 recreates missing OAuth tables before hardening them", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "devspace-oauth-missing-tables-"));
  const config = oauthConfig(root);

  await (await startOAuthServer(t, root, config)).close();

  const legacy = openDatabase(config.stateDir);

  legacy.sqlite.prepare("delete from devspace_schema_migrations where version = 18").run();
  legacy.sqlite.exec("drop table oauth_refresh_tokens; drop table oauth_clients;");
  legacy.close();

  const upgraded = await startOAuthServer(t, root, config);
  const migrated = openDatabase(config.stateDir);

  try {
    const tables = migrated.sqlite
      .prepare("select name from sqlite_master where type = 'table' and name like 'oauth_%' order by name")
      .all();

    assert.deepEqual(tables.map((row) => String(row.name)), [
      "oauth_access_tokens",
      "oauth_clients",
      "oauth_refresh_tokens",
      "oauth_settings",
    ]);
  } finally {
    migrated.close();
  }

  assert.equal((await registerClient(upgraded.url, { redirect_uris: [callbackUrl] })).status, 201);
});

test("failed consent passwords are throttled per IP and client registration has a quota", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "devspace-oauth-throttle-"));
  const config = oauthConfig(root, { maxRegisteredClients: 1 });
  const server = await startOAuthServer(t, root, config);
  const junkRegistration = await registerClient(server.url, { redirect_uris: [callbackUrl] });
  assert.equal(junkRegistration.status, 201);

  // Unverified tokenless clients are evicted LRU so registration floods cannot cause DoS.
  const registration = await registerClient(server.url, {
    redirect_uris: [callbackUrl],
    token_endpoint_auth_method: "none",
  });

  assert.equal(registration.status, 201);
  const client = await parseResponse(registration, clientIdResponseSchema);

  // Once a registered client holds an active grant, quota blocks further registrations.
  const verifier = "quota-verifier-012345678901234567890123456789";

  const authParams = {
    ...authorizationParams(client.client_id, callbackUrl, "quota-state"),
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  };

  const consentPage = await getConsent(server.url, authParams);
  const approval = await postConsent(server.url, authParams, consentPage.nonce, ownerToken);
  assert.equal(approval.status, 302);
  const code = new URL(approval.headers.get("location")!).searchParams.get("code")!;

  const issued = await postForm(server.url, "/token", {
    grant_type: "authorization_code",
    client_id: client.client_id,
    code,
    code_verifier: verifier,
    redirect_uri: callbackUrl,
    resource: resourceUrl,
  });

  assert.equal(issued.status, 200);

  const overQuota = await registerClient(server.url, { redirect_uris: [callbackUrl] });
  assert.equal(overQuota.status, 429);
  assert.equal((await parseResponse(overQuota, oauthErrorResponseSchema)).error, "too_many_requests");

  for (let attempt = 0; attempt < 10; attempt += 1) {
    const params = authorizationParams(client.client_id, callbackUrl, `bad-${attempt}`);
    const consent = await getConsent(server.url, params, "198.51.100.10");

    const denied = await postConsent(server.url, params, consent.nonce, "wrong-owner-password", {
      ip: "198.51.100.10",
    });

    assert.equal(denied.status, 401, `failed password attempt ${attempt + 1}`);
  }

  const blockedParams = authorizationParams(client.client_id, callbackUrl, "blocked");
  const blockedConsent = await getConsent(server.url, blockedParams, "198.51.100.10");

  const blocked = await postConsent(server.url, blockedParams, blockedConsent.nonce, ownerToken, {
    ip: "198.51.100.10",
  });

  assert.equal(blocked.status, 429);

  const otherIpParams = authorizationParams(client.client_id, callbackUrl, "other-ip");
  const otherIpConsent = await getConsent(server.url, otherIpParams, "198.51.100.11");

  const otherIpApproval = await postConsent(server.url, otherIpParams, otherIpConsent.nonce, ownerToken, {
    ip: "198.51.100.11",
  });

  assert.equal(otherIpApproval.status, 302);
});

test("legacy confidential clients keep their secret and can exchange and refresh after migration", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "devspace-oauth-secret-"));
  const config = oauthConfig(root);
  const initial = await startOAuthServer(t, root, config);

  const registration = await registerClient(initial.url, {
    client_name: "Legacy confidential client",
    redirect_uris: [callbackUrl],
    token_endpoint_auth_method: "client_secret_post",
  });

  assert.equal(registration.status, 201);
  const client = await parseResponse(registration, confidentialClientResponseSchema);
  const liveRefreshToken = "legacy-live-refresh-token-before-upgrade";
  const seedStore = new SqliteOAuthStore(config.stateDir);
  seedStore.saveRefreshToken(createHash("sha256").update(liveRefreshToken).digest("base64url"), {
    clientId: client.client_id,
    scopes: ["devspace"],
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    resource: resourceUrl,
  });
  seedStore.close();
  await initial.close();

  const legacy = openDatabase(config.stateDir);

  const row = legacy.sqlite.prepare("select client_json from oauth_clients where client_id = ?")
    .get(client.client_id);

  assert.ok(row);

  const clientJson = OAuthClientInformationFullSchema.parse(JSON.parse(String(row.client_json)));
  legacy.sqlite.prepare("update oauth_clients set client_json = ? where client_id = ?")
    .run(JSON.stringify({ ...clientJson, client_secret: client.client_secret }), client.client_id);
  legacy.sqlite.prepare("delete from devspace_schema_migrations where version = 18").run();
  legacy.sqlite.exec(`
    alter table oauth_refresh_tokens drop column first_issued_at;
    alter table oauth_refresh_tokens drop column issued_at;
    drop table oauth_settings;
  `);
  legacy.close();

  const upgraded = await startOAuthServer(t, root, config);
  const migrated = openDatabase(config.stateDir);

  try {
    const migratedRow = migrated.sqlite.prepare("select client_json from oauth_clients where client_id = ?")
      .get(client.client_id);

    assert.ok(migratedRow);

    const migratedClient = OAuthClientInformationFullSchema.parse(JSON.parse(String(migratedRow.client_json)));
    assert.equal(migratedClient.client_id, client.client_id);
    assert.equal(migratedClient.client_secret, hashClientSecret(client.client_secret));
    assert.notEqual(migratedClient.client_secret, client.client_secret);
  } finally {
    migrated.close();
  }

  const legacyRefresh = await postForm(upgraded.url, "/token", {
    grant_type: "refresh_token",
    client_id: client.client_id,
    client_secret: client.client_secret,
    refresh_token: liveRefreshToken,
    resource: resourceUrl,
  });

  assert.equal(legacyRefresh.status, 200, await legacyRefresh.clone().text());

  const verifier = "confidential-client-pkce-verifier-0123456789";
  const params = authorizationParams(client.client_id, callbackUrl);
  params.code_challenge = createHash("sha256").update(verifier).digest("base64url");
  const consent = await getConsent(upgraded.url, params);
  const approval = await postConsent(upgraded.url, params, consent.nonce, ownerToken);
  assert.equal(approval.status, 302);
  const locationHeader = approval.headers.get("location");
  assert.ok(locationHeader);
  const code = new URL(locationHeader).searchParams.get("code");
  assert.ok(code);

  const exchange = await postForm(upgraded.url, "/token", {
    grant_type: "authorization_code",
    client_id: client.client_id,
    client_secret: client.client_secret,
    code,
    code_verifier: verifier,
    redirect_uri: callbackUrl,
    resource: resourceUrl,
  });

  assert.equal(exchange.status, 200, await exchange.clone().text());
  const tokens = await parseResponse(exchange, tokenPairResponseSchema);

  const refreshedResponse = await postForm(upgraded.url, "/token", {
    grant_type: "refresh_token",
    client_id: client.client_id,
    client_secret: client.client_secret,
    refresh_token: tokens.refresh_token,
    resource: resourceUrl,
  });

  assert.equal(refreshedResponse.status, 200, await refreshedResponse.clone().text());
  const refreshed = await parseResponse(refreshedResponse, tokenPairResponseSchema);
  assert.notEqual(refreshed.access_token, tokens.access_token);

  const mcp = await fetch(`${upgraded.url}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${refreshed.access_token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "oauth-test", version: "1" } },
    }),
  });

  assert.equal(mcp.status, 200, await mcp.text());
});

test("HTTP grants survive a same-credential restart and are revoked by a changed owner credential", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "devspace-oauth-owner-restart-"));
  const config = oauthConfig(root);
  const first = await startOAuthServer(t, root, config);

  const registration = await registerClient(first.url, {
    redirect_uris: [callbackUrl],
    token_endpoint_auth_method: "none",
  });

  const client = await parseResponse(registration, clientIdResponseSchema);
  const verifier = "owner-restart-pkce-verifier-01234567890123456789";
  const params = authorizationParams(client.client_id, callbackUrl);
  params.code_challenge = createHash("sha256").update(verifier).digest("base64url");
  const consent = await getConsent(first.url, params);
  const approval = await postConsent(first.url, params, consent.nonce, ownerToken);
  const locationHeader = approval.headers.get("location");
  assert.ok(locationHeader);
  const code = new URL(locationHeader).searchParams.get("code");
  assert.ok(code);

  const exchange = await postForm(first.url, "/token", {
    grant_type: "authorization_code",
    client_id: client.client_id,
    code,
    code_verifier: verifier,
    redirect_uri: callbackUrl,
    resource: resourceUrl,
  });

  assert.equal(exchange.status, 200);
  const original = await parseResponse(exchange, tokenPairResponseSchema);
  await first.close();

  const sameCredential = await startOAuthServer(t, root, config);
  assert.equal((await mcpInitialize(sameCredential.url, original.access_token)).status, 200);

  const sameRefresh = await postForm(sameCredential.url, "/token", {
    grant_type: "refresh_token",
    client_id: client.client_id,
    refresh_token: original.refresh_token,
    resource: resourceUrl,
  });

  assert.equal(sameRefresh.status, 200, await sameRefresh.clone().text());
  const sameCredentialTokens = await parseResponse(sameRefresh, tokenPairResponseSchema);
  await sameCredential.close();

  const changedConfig = {
    ...config,
    oauth: { ...config.oauth, ownerToken: "a-new-owner-password-that-is-long-enough" },
  };

  const changedCredential = await startOAuthServer(t, root, changedConfig);
  assert.equal((await mcpInitialize(changedCredential.url, original.access_token)).status, 401);

  const revokedRefresh = await postForm(changedCredential.url, "/token", {
    grant_type: "refresh_token",
    client_id: client.client_id,
    refresh_token: sameCredentialTokens.refresh_token,
    resource: resourceUrl,
  });

  assert.equal(revokedRefresh.status, 400);
  assert.equal((await parseResponse(revokedRefresh, oauthErrorResponseSchema)).error, "invalid_grant");
});

test("consent POST enforces consent_nonce, Origin, Referer, and Sec-Fetch-Site validation", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "devspace-oauth-csrf-"));
  const config = oauthConfig(root);
  const server = await startOAuthServer(t, root, config);

  const registration = await registerClient(server.url, {
    redirect_uris: [callbackUrl],
    token_endpoint_auth_method: "none",
  });

  assert.equal(registration.status, 201);
  const client = await parseResponse(registration, clientIdResponseSchema);
  const params = authorizationParams(client.client_id, callbackUrl, "csrf-state");
  const consent = await getConsent(server.url, params);

  const originMismatch = await postConsent(server.url, params, consent.nonce, ownerToken, {
    origin: "https://evil.example",
    fetchSite: "same-origin",
  });

  assert.equal(originMismatch.status, 403);

  const crossSiteNoOrigin = await postConsent(server.url, params, consent.nonce, ownerToken, {
    omitOrigin: true,
    fetchSite: "cross-site",
  });

  assert.equal(crossSiteNoOrigin.status, 403);

  const sameSiteNoOrigin = await postConsent(server.url, params, consent.nonce, ownerToken, {
    omitOrigin: true,
    fetchSite: "same-site",
  });

  assert.equal(sameSiteNoOrigin.status, 403);

  const sameOriginHeaderWithoutOriginOrReferer = await postConsent(server.url, params, consent.nonce, ownerToken, {
    omitOrigin: true,
    fetchSite: "same-origin",
  });

  assert.equal(sameOriginHeaderWithoutOriginOrReferer.status, 403);

  const badReferer = await fetch(`${server.url}/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      referer: "https://evil.example/form",
    },
    body: new URLSearchParams({ ...params, consent_nonce: consent.nonce, owner_token: ownerToken }),
  });

  assert.equal(badReferer.status, 403);

  const unknownNonce = await postConsent(server.url, params, "unknown-consent-nonce", ownerToken);
  assert.equal(unknownNonce.status, 400);

  // Failed CSRF checks and unknown nonces must not consume the valid nonce.
  const approved = await postConsent(server.url, params, consent.nonce, ownerToken);
  assert.equal(approved.status, 302);
});

test("HTTP /token enforces refreshTokenGraceSeconds replay window", async (t) => {
  const realDateNow = Date.now;
  let nowMs = 2_000_000_000_000;
  Date.now = () => nowMs;

  t.after(() => {
    Date.now = realDateNow;
  });

  const root = await mkdtemp(join(tmpdir(), "devspace-oauth-http-grace-"));
  const config = oauthConfig(root, { refreshTokenGraceSeconds: 30 });
  const server = await startOAuthServer(t, root, config);

  const registration = await registerClient(server.url, {
    redirect_uris: [callbackUrl],
    token_endpoint_auth_method: "none",
  });

  assert.equal(registration.status, 201);
  const client = await parseResponse(registration, clientIdResponseSchema);
  const verifier = "http-grace-verifier-012345678901234567890123";
  const params = authorizationParams(client.client_id, callbackUrl, "grace-state");
  params.code_challenge = createHash("sha256").update(verifier).digest("base64url");
  const consent = await getConsent(server.url, params);
  const approval = await postConsent(server.url, params, consent.nonce, ownerToken);
  assert.equal(approval.status, 302);
  const code = new URL(approval.headers.get("location")!).searchParams.get("code")!;

  const initialExchange = await postForm(server.url, "/token", {
    grant_type: "authorization_code",
    client_id: client.client_id,
    code,
    code_verifier: verifier,
    redirect_uri: callbackUrl,
    resource: resourceUrl,
  });

  assert.equal(initialExchange.status, 200);
  const initialTokens = await parseResponse(initialExchange, tokenPairResponseSchema);

  const firstRefresh = await postForm(server.url, "/token", {
    grant_type: "refresh_token",
    client_id: client.client_id,
    refresh_token: initialTokens.refresh_token,
    resource: resourceUrl,
  });

  assert.equal(firstRefresh.status, 200);
  const rotatedTokens = await parseResponse(firstRefresh, tokenPairResponseSchema);
  assert.notEqual(rotatedTokens.refresh_token, initialTokens.refresh_token);

  nowMs += 15_000;

  const replayWithinGrace = await postForm(server.url, "/token", {
    grant_type: "refresh_token",
    client_id: client.client_id,
    refresh_token: initialTokens.refresh_token,
    resource: resourceUrl,
  });

  assert.equal(replayWithinGrace.status, 200);
  const replayedTokens = await parseResponse(replayWithinGrace, tokenPairResponseSchema);
  assert.equal(replayedTokens.access_token, rotatedTokens.access_token);
  assert.equal(replayedTokens.refresh_token, rotatedTokens.refresh_token);

  nowMs += 16_000;

  const replayAfterGrace = await postForm(server.url, "/token", {
    grant_type: "refresh_token",
    client_id: client.client_id,
    refresh_token: initialTokens.refresh_token,
    resource: resourceUrl,
  });

  assert.equal(replayAfterGrace.status, 400);
  assert.equal((await parseResponse(replayAfterGrace, oauthErrorResponseSchema)).error, "invalid_grant");

  const nextRefresh = await postForm(server.url, "/token", {
    grant_type: "refresh_token",
    client_id: client.client_id,
    refresh_token: rotatedTokens.refresh_token,
    resource: resourceUrl,
  });

  assert.equal(nextRefresh.status, 200);
});

test("Migration 18 (oauth-hardening) hashes plaintext client secrets idempotently via migrateDatabase", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "devspace-oauth-migration18-"));

  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const sqlite = openSqlite(join(root, "migration18.sqlite"));

  t.after(() => {
    sqlite.close();
  });

  migrateDatabase(sqlite);

  const plainSecret = "plaintext-legacy-secret-123";
  const preHashedSecret = hashClientSecret("already-hashed-secret-456");

  sqlite.prepare("delete from devspace_schema_migrations where version = 18").run();
  sqlite.exec(`
    alter table oauth_refresh_tokens drop column first_issued_at;
    alter table oauth_refresh_tokens drop column issued_at;
    drop table oauth_settings;
  `);

  const insertClient = sqlite.prepare("insert into oauth_clients (client_id, client_json, issued_at) values (?, ?, ?)");
  const now = Math.floor(Date.now() / 1000);

  insertClient.run("plain-client", JSON.stringify({
    client_id: "plain-client",
    client_secret: plainSecret,
    redirect_uris: [callbackUrl],
    token_endpoint_auth_method: "client_secret_post",
  }), now);

  insertClient.run("hashed-client", JSON.stringify({
    client_id: "hashed-client",
    client_secret: preHashedSecret,
    redirect_uris: [callbackUrl],
    token_endpoint_auth_method: "client_secret_post",
  }), now);

  insertClient.run("public-client", JSON.stringify({
    client_id: "public-client",
    redirect_uris: [callbackUrl],
    token_endpoint_auth_method: "none",
  }), now);

  migrateDatabase(sqlite);
  migrateDatabase(sqlite);

  // Re-running migration 18 even when columns already exist must not double-hash secrets.
  sqlite.prepare("delete from devspace_schema_migrations where version = 18").run();
  migrateDatabase(sqlite);

  const readSecret = (clientId: string): string | undefined => {
    const row = sqlite.prepare("select client_json from oauth_clients where client_id = ?").get(clientId);
    assert.ok(row);

    return OAuthClientInformationFullSchema.parse(JSON.parse(String(row.client_json))).client_secret;
  };

  assert.equal(readSecret("plain-client"), hashClientSecret(plainSecret));
  assert.equal(readSecret("hashed-client"), preHashedSecret);
  assert.equal(readSecret("public-client"), undefined);

  const versionRows = sqlite
    .prepare("select version, name from devspace_schema_migrations where version = 18")
    .all();

  assert.equal(versionRows.length, 1);
  assert.equal(versionRows[0]?.name, "oauth-hardening");
});

test("Migration 19 (oauth-client-secret-prefix) upgrades r23 unprefixed SHA-256 client secrets losslessly and restores POST /token refresh", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "devspace-oauth-migration19-"));
  const config = oauthConfig(root);
  const initial = await startOAuthServer(t, root, config);

  const registration = await registerClient(initial.url, {
    client_name: "r23 Confidential Client",
    redirect_uris: [callbackUrl],
    token_endpoint_auth_method: "client_secret_post",
  });

  assert.equal(registration.status, 201);
  const client = await parseResponse(registration, confidentialClientResponseSchema);
  const liveRefreshToken = "r23-live-refresh-token-before-upgrade";
  const seedStore = new SqliteOAuthStore(config.stateDir);
  seedStore.saveRefreshToken(createHash("sha256").update(liveRefreshToken).digest("base64url"), {
    clientId: client.client_id,
    scopes: ["devspace"],
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    resource: resourceUrl,
  });
  seedStore.close();
  await initial.close();

  const r23Digest = createHash("sha256").update(client.client_secret, "utf8").digest("base64url");
  assert.equal(r23Digest.length, 43);

  const r24SecretHash = hashClientSecret("r24-client-secret");
  const legacy = openDatabase(config.stateDir);
  const row = legacy.sqlite.prepare("select client_json from oauth_clients where client_id = ?").get(client.client_id);
  assert.ok(row);
  const clientJson = OAuthClientInformationFullSchema.parse(JSON.parse(String(row.client_json)));

  legacy.sqlite
    .prepare("update oauth_clients set client_json = ? where client_id = ?")
    .run(JSON.stringify({ ...clientJson, client_secret: r23Digest }), client.client_id);

  const insertClient = legacy.sqlite.prepare("insert into oauth_clients (client_id, client_json, issued_at) values (?, ?, ?)");
  const now = Math.floor(Date.now() / 1000);

  insertClient.run("already-prefixed", JSON.stringify({
    client_id: "already-prefixed",
    client_secret: r24SecretHash,
    redirect_uris: [callbackUrl],
    token_endpoint_auth_method: "client_secret_post",
  }), now);

  insertClient.run("public-client", JSON.stringify({
    client_id: "public-client",
    redirect_uris: [callbackUrl],
    token_endpoint_auth_method: "none",
  }), now);

  insertClient.run("non-digest-secret", JSON.stringify({
    client_id: "non-digest-secret",
    client_secret: "short-non-43-char",
    redirect_uris: [callbackUrl],
    token_endpoint_auth_method: "client_secret_post",
  }), now);

  const migration18 = legacy.sqlite
    .prepare("select version, name from devspace_schema_migrations where version = 18")
    .get();

  assert.equal(migration18?.name, "oauth-hardening");
  legacy.sqlite.prepare("delete from devspace_schema_migrations where version = 19").run();
  legacy.close();

  const upgraded = await startOAuthServer(t, root, config);
  const migrated = openDatabase(config.stateDir);

  try {
    const readSecret = (clientId: string): string | undefined => {
      const clientRow = migrated.sqlite.prepare("select client_json from oauth_clients where client_id = ?").get(clientId);
      assert.ok(clientRow);

      return OAuthClientInformationFullSchema.parse(JSON.parse(String(clientRow.client_json))).client_secret;
    };

    const upgradedSecret = readSecret(client.client_id);
    assert.equal(upgradedSecret, hashClientSecret(client.client_secret));
    assert.ok(upgradedSecret?.startsWith("sha256:"));
    assert.equal(upgradedSecret?.length, 50);
    assert.equal(readSecret("already-prefixed"), r24SecretHash);
    assert.equal(readSecret("public-client"), undefined);
    assert.equal(readSecret("non-digest-secret"), "short-non-43-char");

    const migration19 = migrated.sqlite
      .prepare("select version, name from devspace_schema_migrations where version = 19")
      .all();

    assert.equal(migration19.length, 1);
    assert.equal(migration19[0]?.name, "oauth-client-secret-prefix");

    migrateDatabase(migrated.sqlite);
    migrated.sqlite.prepare("delete from devspace_schema_migrations where version = 19").run();
    migrateDatabase(migrated.sqlite);

    assert.equal(readSecret(client.client_id), hashClientSecret(client.client_secret));
    assert.equal(readSecret("already-prefixed"), r24SecretHash);
    assert.equal(readSecret("public-client"), undefined);
    assert.equal(readSecret("non-digest-secret"), "short-non-43-char");
  } finally {
    migrated.close();
  }

  const refreshResponse = await postForm(upgraded.url, "/token", {
    grant_type: "refresh_token",
    client_id: client.client_id,
    client_secret: client.client_secret,
    refresh_token: liveRefreshToken,
    resource: resourceUrl,
  });

  assert.equal(refreshResponse.status, 200, await refreshResponse.clone().text());
  const refreshedTokens = await parseResponse(refreshResponse, tokenPairResponseSchema);

  const mcpResponse = await mcpInitialize(upgraded.url, refreshedTokens.access_token);
  assert.equal(mcpResponse.status, 200, await mcpResponse.clone().text());

  const wrongSecretResponse = await postForm(upgraded.url, "/token", {
    grant_type: "refresh_token",
    client_id: client.client_id,
    client_secret: "wrong-client-secret",
    refresh_token: refreshedTokens.refresh_token,
    resource: resourceUrl,
  });

  assert.equal(wrongSecretResponse.status, 400);
  assert.equal((await parseResponse(wrongSecretResponse, oauthErrorResponseSchema)).error, "invalid_client");
});

test("OAuth and debug HTTP logs do not leak plaintext secrets or tokens", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "devspace-oauth-log-leak-"));

  const config = loadConfig(writeTestDevspaceConfig(join(root, "config"), {
    server: { port: 1, publicBaseUrl: "https://agent.example.com" },
    storage: { stateDir: join(root, "state") },
    workspaces: { allowedRoots: [root] },
    logging: { level: "debug", format: "json", requests: true, toolCalls: true, shellCommands: true },
  }));

  const capturedLogs: string[] = [];
  const originalLog = console.log;
  const originalWarn = console.warn;
  const originalError = console.error;

  const capture = (...args: WireInput[]) => {
    capturedLogs.push(args.map((arg) => String(arg)).join(" "));
  };

  console.log = capture;
  console.warn = capture;
  console.error = capture;

  t.after(() => {
    console.log = originalLog;
    console.warn = originalWarn;
    console.error = originalError;
  });

  const server = await startOAuthServer(t, root, config);

  const registration = await registerClient(server.url, {
    client_name: "Logged Confidential Client",
    redirect_uris: [callbackUrl],
    token_endpoint_auth_method: "client_secret_post",
  });

  assert.equal(registration.status, 201);
  const client = await parseResponse(registration, confidentialClientResponseSchema);
  const verifier = "log-redaction-verifier-01234567890123456789";
  const params = authorizationParams(client.client_id, callbackUrl, "log-state");
  params.code_challenge = createHash("sha256").update(verifier).digest("base64url");
  const consent = await getConsent(server.url, params);

  const failedConsent = await postConsent(server.url, params, consent.nonce, "wrong-owner-secret-value");
  assert.equal(failedConsent.status, 401);

  const secondConsent = await getConsent(server.url, params);
  const approved = await postConsent(server.url, params, secondConsent.nonce, ownerToken);
  assert.equal(approved.status, 302);
  const code = new URL(approved.headers.get("location")!).searchParams.get("code")!;

  const badSecretToken = await postForm(server.url, "/token", {
    grant_type: "authorization_code",
    client_id: client.client_id,
    client_secret: "wrong-client-secret-value",
    code,
    code_verifier: verifier,
    redirect_uri: callbackUrl,
    resource: resourceUrl,
  });

  assert.equal(badSecretToken.status, 400);
  assert.equal((await parseResponse(badSecretToken, oauthErrorResponseSchema)).error, "invalid_client");

  const freshConsent = await getConsent(server.url, params);
  const freshApproval = await postConsent(server.url, params, freshConsent.nonce, ownerToken);
  const freshCode = new URL(freshApproval.headers.get("location")!).searchParams.get("code")!;

  const exchange = await postForm(server.url, "/token", {
    grant_type: "authorization_code",
    client_id: client.client_id,
    client_secret: client.client_secret,
    code: freshCode,
    code_verifier: verifier,
    redirect_uri: callbackUrl,
    resource: resourceUrl,
  });

  assert.equal(exchange.status, 200);
  const tokens = await parseResponse(exchange, tokenPairResponseSchema);

  const mcpResponse = await mcpInitialize(server.url, tokens.access_token);
  assert.equal(mcpResponse.status, 200);

  const revokeResponse = await postForm(server.url, "/revoke", {
    client_id: client.client_id,
    client_secret: client.client_secret,
    token: tokens.refresh_token,
  });

  assert.equal(revokeResponse.status, 200);

  const combinedLogs = capturedLogs.join("\n");
  assert.ok(capturedLogs.length > 0, "debug request logging emitted log lines");
  assert.equal(combinedLogs.includes(ownerToken), false, "logs must not contain ownerToken");
  assert.equal(combinedLogs.includes("wrong-owner-secret-value"), false, "logs must not contain attempted owner passwords");
  assert.equal(combinedLogs.includes(client.client_secret), false, "logs must not contain client_secret");
  assert.equal(combinedLogs.includes("wrong-client-secret-value"), false, "logs must not contain attempted client_secret");
  assert.equal(combinedLogs.includes(tokens.access_token), false, "logs must not contain access_token");
  assert.equal(combinedLogs.includes(tokens.refresh_token), false, "logs must not contain refresh_token");
});

function oauthConfig(root: string, oauth: Partial<DevspaceConfig["oauth"]> = {}) {
  return loadConfig(writeTestDevspaceConfig(join(root, "config"), {
    server: { port: 1, publicBaseUrl: "https://agent.example.com" },
    storage: { stateDir: join(root, "state") },
    workspaces: { allowedRoots: [root] },
    oauth,
    logging: { level: "silent" },
  }));
}

async function startOAuthServer(t: TestContext, root: string, config: ReturnType<typeof oauthConfig>) {
  const running = createServer(config, { incomingArtifactAdapters: [] });
  const listener = running.app.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  assert.ok(address && !isJsonString(address));
  let closed = false;

  const close = async () => {
    if (closed) return;
    closed = true;
    await running.close();
    listener.closeAllConnections();

    if (listener.listening) {
      await new Promise<void>((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
    }
  };

  t.after(async () => {
    await close();
    await rm(root, { recursive: true, force: true });
  });

  return { url: `http://127.0.0.1:${address.port}`, close };
}

async function registerClient(url: string, metadata: OAuthClientMetadata): Promise<Response> {
  return fetch(`${url}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(metadata),
  });
}

async function parseResponse<T extends z.ZodType>(response: Response, schema: T): Promise<z.output<T>> {
  return schema.parse(await response.json());
}

function authorizationParams(clientId: string, redirectUri: string, state = "oauth-test-state") {
  return {
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    code_challenge: "initial-code-challenge",
    code_challenge_method: "S256",
    scope: "devspace",
    state,
    resource: resourceUrl,
  };
}

async function getConsent(
  url: string,
  params: ReturnType<typeof authorizationParams>,
  ip?: string,
): Promise<{ html: string; nonce: string }> {
  const response = await fetch(`${url}/authorize?${new URLSearchParams(params)}`, {
    headers: ip ? { "x-forwarded-for": ip } : undefined,
  });

  const html = await response.text();
  assert.equal(response.status, 200, html);
  const nonce = html.match(/name="consent_nonce" value="([^"]+)"/)?.[1];
  assert.ok(nonce, "consent includes a server-issued nonce");

  return { html, nonce };
}

async function postConsent(
  url: string,
  params: ReturnType<typeof authorizationParams>,
  nonce: string,
  password: string,
  options: {
    origin?: string;
    fetchSite?: string;
    ip?: string;
    omitOrigin?: boolean;
    omitFetchSite?: boolean;
  } = {},
): Promise<Response> {
  const headers = new Headers({ "content-type": "application/x-www-form-urlencoded" });

  if (!options.omitOrigin) headers.set("origin", options.origin ?? url);

  if (!options.omitFetchSite) headers.set("sec-fetch-site", options.fetchSite ?? "same-origin");

  if (options.ip) headers.set("x-forwarded-for", options.ip);

  return fetch(`${url}/authorize`, {
    method: "POST",
    redirect: "manual",
    headers,
    body: new URLSearchParams({ ...params, consent_nonce: nonce, owner_token: password }),
  });
}

async function postForm(url: string, path: string, body: Record<string, string>): Promise<Response> {
  return fetch(`${url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body),
  });
}

function mcpInitialize(url: string, accessToken: string): Promise<Response> {
  return fetch(`${url}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "oauth-restart-test", version: "1" } },
    }),
  });
}

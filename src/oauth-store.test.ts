import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { InvalidGrantError, InvalidRequestError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { databasePath, openDatabase } from "./db/client.js";
import { SingleUserOAuthProvider } from "./oauth-provider.js";
import { ClientRegistrationLimitError, SqliteOAuthClientsStore, SqliteOAuthStore, hashClientSecret } from "./oauth-store.js";

const oauthConfig = {
  ownerToken: "test-owner-token-that-is-long-enough",
  accessTokenTtlSeconds: 3600,
  refreshTokenTtlSeconds: 2592000,
  scopes: ["devspace"],
  allowedResourceUrls: ["https://tunnel.example.com/v1/mcp/tunnel_123"],
  allowedRedirectHosts: ["chatgpt.com"],
};

const mcpUrl = new URL("https://agent.example.com/mcp");
const tunnelUrl = new URL(oauthConfig.allowedResourceUrls[0]!);
const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";

test("the database opens in WAL mode with every migration applied and private permissions", async (t) => {
  await testDatabaseConfiguration(await stateDirFixture(t, "database-configuration"));
});

test("clients and tokens persist across restarts with only token hashes stored", async (t) => {
  testPersistenceAndTokenHashing(await stateDirFixture(t, "persistence"));
});

test("expired tokens are not returned after reopening the store", async (t) => {
  testExpiredTokenCleanup(await stateDirFixture(t, "expiration"));
});

test("refresh token rotation succeeds once and a losing rotation stores nothing", async (t) => {
  testTransactionalTokenRotation(await stateDirFixture(t, "rotation"));
});

test("provider tokens survive restarts, honor the resource policy, rotate, and revoke", async (t) => {
  await testProviderRestartRotationAndRevocation(await stateDirFixture(t, "provider"));
});

test("refresh tokens without a resource are rejected when no alias is configured", async (t) => {
  await testRefreshResourcePolicy(await stateDirFixture(t, "refresh-policy"));
});

test("redirect registration accepts only secure callbacks and HTTP loopback callbacks", async (t) => {
  await testRedirectValidation(await stateDirFixture(t, "redirect-validation"));
});

test("client registration stops at its configured quota", async (t) => {
  await testClientQuota(await stateDirFixture(t, "client-quota"));
});

test("migration hashes a legacy client secret without changing its client or live grants", async (t) => {
  await testLegacyClientSecretMigration(await stateDirFixture(t, "secret-migration"));
});

test("a different client cannot revoke another client's tokens", async (t) => {
  await testRevocationOwnership(await stateDirFixture(t, "revocation-ownership"));
});

async function stateDirFixture(t: TestContext, name: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "devspace-oauth-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  return join(root, name);
}

async function testDatabaseConfiguration(stateDir: string): Promise<void> {
  const database = openDatabase(stateDir);

  try {
    assert.equal(database.sqlite.prepare("pragma journal_mode").get()?.journal_mode, "wal");
    assert.equal(database.sqlite.prepare("pragma synchronous").get()?.synchronous, 1);
    assert.equal(database.sqlite.prepare("pragma busy_timeout").get()?.timeout, 5000);
    assert.equal(database.sqlite.prepare("pragma foreign_keys").get()?.foreign_keys, 1);

    const migrations = database.sqlite
      .prepare("select version, name from devspace_schema_migrations order by version")
      .all();

    // Every migration applies once, in order, with no gaps.
    assert.deepEqual(
      // SAFETY: The surrounding checks or construction already match this type.
      migrations.map((migration) => (migration as { version: number }).version),
      migrations.map((_, index) => index + 1),
    );
    assert.ok(migrations.length > 0);
  } finally {
    database.close();
  }

  if (process.platform !== "win32") {
    assert.equal((await stat(stateDir)).mode & 0o777, 0o700);
    assert.equal((await stat(databasePath(stateDir))).mode & 0o777, 0o600);
  }
}

function testRedirectValidation(stateDir: string): void {
  const store = new SqliteOAuthStore(stateDir);
  const allowed = ["chatgpt.com", "claude.ai"];

  const accepted = [
    "https://chatgpt.com/callback",
    "https://claude.ai:8443/path?continue=1",
    "http://localhost:39281/callback?state=a",
    "http://127.0.0.1:9/callback",
    "http://[::1]:32100/callback",
  ];

  const rejected = [
    "http://claude.ai/callback",
    "http://chatgpt.com/callback",
    "https://localhost/callback",
    "https://127.0.0.1/callback",
    "https://[::1]/callback",
    "https://user@chatgpt.com/callback",
    "https://@chatgpt.com/callback",
    "https://chatgpt.com/callback#fragment",
    "https://chatgpt.com/callback#",
    "https://evil.example/callback",
  ];

  try {
    for (const uri of accepted) {
      assert.equal(store.registerClient({ redirect_uris: [uri] }, allowed).redirect_uris[0], uri);
    }

    for (const uri of rejected) {
      assert.throws(
        () => store.registerClient({ redirect_uris: [uri] }, allowed),
        InvalidRequestError,
        uri,
      );
    }
  } finally {
    store.close();
  }
}

function testClientQuota(stateDir: string): void {
  const store = new SqliteOAuthStore(stateDir, 0, 1);

  try {
    const first = store.registerClient({ redirect_uris: [redirectUri] }, oauthConfig.allowedRedirectHosts);
    assert.equal(store.getRegisteredClientCount(), 1);

    // Tokenless unverified registrations are evicted LRU so anonymous floods cannot lock out DCR.
    const second = store.registerClient({ redirect_uris: [redirectUri] }, oauthConfig.allowedRedirectHosts);
    assert.equal(store.getRegisteredClientCount(), 1);
    assert.equal(store.getClient(first.client_id), undefined);

    store.saveAccessToken(hashToken("active-client-token"), {
      clientId: second.client_id,
      scopes: ["devspace"],
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });

    assert.throws(
      () => store.registerClient({ redirect_uris: [redirectUri] }, oauthConfig.allowedRedirectHosts),
      ClientRegistrationLimitError,
    );
    assert.equal(store.getRegisteredClientCount(), 1);
  } finally {
    store.close();
  }
}

async function testLegacyClientSecretMigration(stateDir: string): Promise<void> {
  const secret = "legacy-confidential-client-secret";
  const accessToken = "live-access-token-before-upgrade";
  const refreshToken = "live-refresh-token-before-upgrade";
  const before = new SqliteOAuthStore(stateDir);

  const client = before.registerClient({
    redirect_uris: [redirectUri],
    token_endpoint_auth_method: "client_secret_post",
    client_secret: secret,
  }, oauthConfig.allowedRedirectHosts);

  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  before.saveAccessToken(hashToken(accessToken), {
    clientId: client.client_id,
    scopes: ["devspace"],
    expiresAt,
    resource: mcpUrl.href,
  });
  before.saveRefreshToken(hashToken(refreshToken), {
    clientId: client.client_id,
    scopes: ["devspace"],
    expiresAt: expiresAt + 3600,
    resource: mcpUrl.href,
  });
  before.close();

  const legacy = openDatabase(stateDir);
  legacy.sqlite.prepare("update oauth_clients set client_json = ? where client_id = ?")
    .run(JSON.stringify(client), client.client_id);
  legacy.sqlite.prepare("delete from devspace_schema_migrations where version = 18").run();
  legacy.close();

  const upgraded = openDatabase(stateDir);

  try {
    // SAFETY: The client was inserted above and client_json is non-null.
    const stored = upgraded.sqlite.prepare("select client_json from oauth_clients where client_id = ?")
      .get(client.client_id) as { client_json: string };

    // SAFETY: The test seeded this row with the registration document shape.
    const persisted = JSON.parse(stored.client_json) as { client_id: string; client_secret: string };
    assert.equal(persisted.client_id, client.client_id);
    assert.equal(persisted.client_secret, hashClientSecret(secret));
    assert.notEqual(persisted.client_secret, secret);
    assert.equal(upgraded.sqlite.prepare("select count(*) as count from oauth_access_tokens where token_hash = ?")
      .get(hashToken(accessToken))?.count, 1);
    assert.equal(upgraded.sqlite.prepare("select count(*) as count from oauth_refresh_tokens where token_hash = ?")
      .get(hashToken(refreshToken))?.count, 1);
  } finally {
    upgraded.close();
  }

  const provider = new SingleUserOAuthProvider(oauthConfig, mcpUrl, stateDir);

  try {
    assert.equal((await provider.verifyAccessToken(accessToken)).clientId, client.client_id);
    assert.equal((await provider.clientsStore.getClient(client.client_id))?.client_secret, hashClientSecret(secret));
    assert.ok(hashClientSecret(secret).startsWith("sha256:"));
    const refreshed = await provider.exchangeRefreshToken(client, refreshToken);
    assert.ok(refreshed.refresh_token);
  } finally {
    provider.close();
  }

  // Reopening the database is idempotent and does not double-hash migrated secrets.
  const reopened = new SingleUserOAuthProvider(oauthConfig, mcpUrl, stateDir);

  try {
    assert.equal((await reopened.clientsStore.getClient(client.client_id))?.client_secret, hashClientSecret(secret));
  } finally {
    reopened.close();
  }
}

async function testRevocationOwnership(stateDir: string): Promise<void> {
  const provider = new SingleUserOAuthProvider(oauthConfig, mcpUrl, stateDir);

  try {
    const { client, tokens } = await issueProviderTokens(provider);
    const refreshToken = tokens.refresh_token;
    assert.ok(refreshToken);
    const other = await provider.clientsStore.registerClient?.({ redirect_uris: [redirectUri] });
    assert.ok(other);

    await provider.revokeToken(other, { token: tokens.access_token });
    await provider.revokeToken(other, { token: refreshToken });
    assert.equal((await provider.verifyAccessToken(tokens.access_token)).clientId, client.client_id);
    assert.ok((await provider.exchangeRefreshToken(client, refreshToken)).refresh_token);
  } finally {
    provider.close();
  }
}

async function issueProviderTokens(provider: SingleUserOAuthProvider) {
  const client = await provider.clientsStore.registerClient?.({ redirect_uris: [redirectUri] });
  assert.ok(client);
  const code = `owned-code-${randomUUID()}`;
  provider["codes"].set(code, {
    clientId: client.client_id,
    params: { redirectUri, codeChallenge: "challenge", scopes: ["devspace"], resource: mcpUrl },
    expiresAtMs: Date.now() + 60_000,
  });

  const tokens = await provider.exchangeAuthorizationCode(client, code, undefined, redirectUri, mcpUrl);

  return { client, tokens };
}

function testPersistenceAndTokenHashing(stateDir: string): void {
  const accessToken = "access-token-example";
  const refreshToken = "refresh-token-example";
  const firstStore = new SqliteOAuthStore(stateDir);
  const firstClients = new SqliteOAuthClientsStore(firstStore, oauthConfig.allowedRedirectHosts);

  const client = firstClients.registerClient({
    redirect_uris: [redirectUri],
    client_name: "ChatGPT",
  });

  firstStore.saveTokenPair({
    accessTokenHash: hashToken(accessToken),
    accessToken: {
      clientId: client.client_id,
      scopes: ["devspace"],
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      resource: mcpUrl.href,
    },
    refreshTokenHash: hashToken(refreshToken),
    refreshToken: {
      clientId: client.client_id,
      scopes: ["devspace"],
      expiresAt: Math.floor(Date.now() / 1000) + 2592000,
      resource: mcpUrl.href,
    },
  });
  firstStore.close();

  const database = openDatabase(stateDir);

  try {
    const accessHashes = database.sqlite
      .prepare("select token_hash from oauth_access_tokens")
      .all()
      .map((row) => row.token_hash);

    const refreshHashes = database.sqlite
      .prepare("select token_hash from oauth_refresh_tokens")
      .all()
      .map((row) => row.token_hash);

    assert.deepEqual(accessHashes, [hashToken(accessToken)]);
    assert.deepEqual(refreshHashes, [hashToken(refreshToken)]);
    assert.equal(accessHashes.includes(accessToken), false);
    assert.equal(refreshHashes.includes(refreshToken), false);
  } finally {
    database.close();
  }

  const restoredStore = new SqliteOAuthStore(stateDir);

  try {
    const restoredClient = restoredStore.getClient(client.client_id);
    assert.equal(restoredClient?.client_id, client.client_id);
    assert.equal(restoredStore.getAccessToken(hashToken(accessToken))?.resource, mcpUrl.href);
    assert.equal(restoredStore.getRefreshToken(hashToken(refreshToken))?.clientId, client.client_id);
  } finally {
    restoredStore.close();
  }
}

function testExpiredTokenCleanup(stateDir: string): void {
  const store = new SqliteOAuthStore(stateDir);

  const client = new SqliteOAuthClientsStore(store, oauthConfig.allowedRedirectHosts).registerClient({
    redirect_uris: [redirectUri],
  });

  const expiredAt = Math.floor(Date.now() / 1000) - 1;
  store.saveTokenPair({
    accessTokenHash: "expired-access-hash",
    accessToken: { clientId: client.client_id, scopes: ["devspace"], expiresAt: expiredAt },
    refreshTokenHash: "expired-refresh-hash",
    refreshToken: { clientId: client.client_id, scopes: ["devspace"], expiresAt: expiredAt },
  });
  store.close();

  const reopened = new SqliteOAuthStore(stateDir);

  try {
    assert.equal(reopened.getAccessToken("expired-access-hash"), undefined);
    assert.equal(reopened.getRefreshToken("expired-refresh-hash"), undefined);
  } finally {
    reopened.close();
  }
}

function testTransactionalTokenRotation(stateDir: string): void {
  const store = new SqliteOAuthStore(stateDir);

  try {
    const client = new SqliteOAuthClientsStore(store, oauthConfig.allowedRedirectHosts).registerClient({
      redirect_uris: [redirectUri],
    });

    const expiresAt = Math.floor(Date.now() / 1000) + 3600;
    store.saveRefreshToken("old-refresh-hash", {
      clientId: client.client_id,
      scopes: ["devspace"],
      expiresAt,
    });

    assert.equal(
      store.saveTokenPair(
        {
          accessTokenHash: "new-access-hash",
          accessToken: { clientId: client.client_id, scopes: ["devspace"], expiresAt },
          refreshTokenHash: "new-refresh-hash",
          refreshToken: { clientId: client.client_id, scopes: ["devspace"], expiresAt },
        },
        "old-refresh-hash",
      ),
      true,
    );
    assert.equal(store.getRefreshToken("old-refresh-hash"), undefined);
    assert.ok(store.getAccessToken("new-access-hash"));
    assert.ok(store.getRefreshToken("new-refresh-hash"));

    assert.equal(
      store.saveTokenPair(
        {
          accessTokenHash: "losing-access-hash",
          accessToken: { clientId: client.client_id, scopes: ["devspace"], expiresAt },
          refreshTokenHash: "losing-refresh-hash",
          refreshToken: { clientId: client.client_id, scopes: ["devspace"], expiresAt },
        },
        "old-refresh-hash",
      ),
      false,
    );
    assert.equal(store.getAccessToken("losing-access-hash"), undefined);
    assert.equal(store.getRefreshToken("losing-refresh-hash"), undefined);
  } finally {
    store.close();
  }
}

async function testProviderRestartRotationAndRevocation(stateDir: string): Promise<void> {
  const firstProvider = new SingleUserOAuthProvider(oauthConfig, mcpUrl, stateDir);
  assert.equal(firstProvider.isResourceAllowed(mcpUrl), true);
  assert.equal(firstProvider.isResourceAllowed(new URL(`${mcpUrl.href}/session`)), true);
  assert.equal(firstProvider.isResourceAllowed(tunnelUrl), true);
  assert.equal(firstProvider.isResourceAllowed(new URL(`${tunnelUrl.href}/session`)), false);
  assert.equal(firstProvider.isResourceAllowed(new URL(`${tunnelUrl.href}?other=1`)), false);

  const client = await firstProvider.clientsStore.registerClient?.({
    redirect_uris: [redirectUri],
    client_name: "ChatGPT",
  });

  assert.ok(client);

  const mismatchCode = "code-test-mismatch";
  firstProvider["codes"].set(mismatchCode, {
    clientId: client.client_id,
    params: {
      redirectUri,
      codeChallenge: "challenge",
      scopes: ["devspace"],
      resource: tunnelUrl,
    },
    expiresAtMs: Date.now() + 60_000,
  });
  await assert.rejects(
    firstProvider.exchangeAuthorizationCode(client, mismatchCode, undefined, redirectUri, mcpUrl),
    InvalidGrantError,
  );
  // RFC 6749 §4.1.2: a failed authorization-code exchange still consumes the code.
  await assert.rejects(
    firstProvider.exchangeAuthorizationCode(client, mismatchCode, undefined, redirectUri, tunnelUrl),
    InvalidGrantError,
  );

  const code = "code-test-123";
  firstProvider["codes"].set(code, {
    clientId: client.client_id,
    params: {
      redirectUri,
      codeChallenge: "challenge",
      scopes: ["devspace"],
      resource: tunnelUrl,
    },
    expiresAtMs: Date.now() + 60_000,
  });

  const issued = await firstProvider.exchangeAuthorizationCode(
    client,
    code,
    undefined,
    redirectUri,
    tunnelUrl,
  );

  assert.ok(issued.refresh_token);
  firstProvider.close();

  const removedAliasProvider = new SingleUserOAuthProvider(
    { ...oauthConfig, allowedResourceUrls: [] }, mcpUrl, stateDir,
  );

  try {
    for (const resource of [undefined, tunnelUrl, mcpUrl]) {
      await assert.rejects(
        removedAliasProvider.exchangeRefreshToken(client, issued.refresh_token, undefined, resource),
        InvalidGrantError,
      );
    }
  } finally {
    removedAliasProvider.close();
  }

  const secondProvider = new SingleUserOAuthProvider(oauthConfig, mcpUrl, stateDir);

  try {
    const verified = await secondProvider.verifyAccessToken(issued.access_token);
    assert.equal(verified.clientId, client.client_id);
    assert.equal(verified.resource?.href, tunnelUrl.href);

    await assert.rejects(
      secondProvider.exchangeRefreshToken(client, issued.refresh_token, ["devspace"], mcpUrl),
      InvalidGrantError,
    );

    const refreshed = await secondProvider.exchangeRefreshToken(
      client,
      issued.refresh_token,
      ["devspace"],
      tunnelUrl,
    );

    assert.ok(refreshed.refresh_token);
    assert.notEqual(refreshed.access_token, issued.access_token);

    const inherited = await secondProvider.exchangeRefreshToken(client, refreshed.refresh_token);
    assert.ok(inherited.refresh_token);
    assert.equal((await secondProvider.verifyAccessToken(inherited.access_token)).resource?.href, tunnelUrl.href);

    await assert.rejects(
      secondProvider.exchangeRefreshToken(client, issued.refresh_token, ["devspace"], tunnelUrl),
      InvalidGrantError,
    );

    await secondProvider.revokeToken(client, { token: inherited.access_token });
    await assert.rejects(secondProvider.verifyAccessToken(inherited.access_token), InvalidTokenError);

    await secondProvider.revokeToken(client, { token: inherited.refresh_token });
    await assert.rejects(
      secondProvider.exchangeRefreshToken(client, inherited.refresh_token, ["devspace"], tunnelUrl),
      InvalidGrantError,
    );
  } finally {
    secondProvider.close();
  }
}

async function testRefreshResourcePolicy(stateDir: string): Promise<void> {
  const store = new SqliteOAuthStore(stateDir);
  const client = store.registerClient({ redirect_uris: [redirectUri] }, oauthConfig.allowedRedirectHosts);

  for (const [token, resource] of [["canonical", mcpUrl.href], ["missing", undefined]] as const) {
    store.saveRefreshToken(hashToken(token), {
      clientId: client.client_id, scopes: ["devspace"],
      expiresAt: Math.floor(Date.now() / 1000) + 3600, resource,
    });
  }

  store.close();
  const provider = new SingleUserOAuthProvider({ ...oauthConfig, allowedResourceUrls: [] }, mcpUrl, stateDir);

  try {
    await assert.rejects(provider.exchangeRefreshToken(client, "missing"), InvalidGrantError);
    const tokens = await provider.exchangeRefreshToken(client, "canonical");
    assert.equal((await provider.verifyAccessToken(tokens.access_token)).resource?.href, mcpUrl.href);
  } finally {
    provider.close();
  }
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("base64url");
}

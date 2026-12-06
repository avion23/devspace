import { randomUUID } from "node:crypto";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import { InvalidRequestError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import { openDatabase, transaction, type DatabaseHandle } from "./db/client.js";
import { hashClientSecret } from "./security.js";

export { hashClientSecret };

const MAX_CLIENT_REDIRECT_URIS = 10;
const MAX_CLIENT_JSON_BYTES = 8 * 1024;
const ALLOWED_TOKEN_AUTH_METHODS = new Set(["none", "client_secret_post", "client_secret_basic"]);
const ALLOWED_GRANT_TYPES = new Set(["authorization_code", "refresh_token"]);
const ALLOWED_RESPONSE_TYPES = new Set(["code"]);

export interface PersistedAccessTokenRecord {
  clientId: string;
  scopes: string[];
  expiresAt: number;
  resource?: string;
}

export interface PersistedRefreshTokenRecord {
  clientId: string;
  scopes: string[];
  expiresAt: number;
  resource?: string;
  issuedAt?: number;
  firstIssuedAt?: number;
}

export interface PersistedTokenPair {
  accessTokenHash: string;
  accessToken: PersistedAccessTokenRecord;
  refreshTokenHash: string;
  refreshToken: PersistedRefreshTokenRecord;
}

export function redirectUriAllowed(redirectUri: string, allowedHosts: string[]): boolean {
  let parsed: URL;

  try {
    parsed = new URL(redirectUri);
  } catch {
    return false;
  }

  const authority = redirectUri.slice(redirectUri.indexOf("://") + 3).split(/[/?#]/, 1)[0] ?? "";

  if (parsed.username || parsed.password || authority.includes("@") || redirectUri.includes("#")) return false;

  if (["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)) {
    return parsed.protocol === "http:";
  }

  return parsed.protocol === "https:" && allowedHosts.includes(parsed.hostname);
}

export class SqliteOAuthStore {
  private readonly database: DatabaseHandle;

  constructor(
    stateDir: string,
    _refreshTokenGraceSeconds = 0,
    private readonly maxRegisteredClients = 100,
  ) {
    this.database = openDatabase(stateDir);
    this.deleteExpiredTokens(Math.floor(Date.now() / 1000));
  }

  getClient(clientId: string): OAuthClientInformationFull | undefined {
    // SAFETY: The surrounding checks or construction already match this type.
    const row = this.database.sqlite
      .prepare("select client_json from oauth_clients where client_id = ?")
      .get(clientId) as { client_json: string } | undefined;

    // SAFETY: The surrounding checks or construction already match this type.
    return row ? (JSON.parse(row.client_json) as OAuthClientInformationFull) : undefined;
  }

  getRegisteredClientCount(): number {
    // SAFETY: SQLite returns the selected count as a number.
    return (this.database.sqlite.prepare("select count(*) as count from oauth_clients").get() as { count: number }).count;
  }

  getAuthorizedClientCount(): number {
    // SAFETY: SQLite returns the selected count as a number.
    const row = this.database.sqlite
      .prepare(
        `select count(*) as count from oauth_clients c
         where exists (select 1 from oauth_access_tokens a where a.client_id = c.client_id)
            or exists (select 1 from oauth_refresh_tokens r where r.client_id = c.client_id)`,
      )
      .get() as { count: number };

    return row.count;
  }

  registerClient(
    client: Omit<OAuthClientInformationFull, "client_id" | "client_id_issued_at">,
    allowedRedirectHosts: string[],
  ): OAuthClientInformationFull {
    validateClientRegistrationMetadata(client, allowedRedirectHosts);

    const now = Math.floor(Date.now() / 1000);
    const grantTypes = client.grant_types ?? ["authorization_code", "refresh_token"];
    const responseTypes = client.response_types ?? ["code"];
    const authMethod = client.token_endpoint_auth_method ?? (client.client_secret ? "client_secret_post" : "none");

    const registered: OAuthClientInformationFull = {
      ...client,
      client_id: `devspace-${randomUUID()}`,
      client_id_issued_at: now,
      token_endpoint_auth_method: authMethod,
      grant_types: grantTypes,
      response_types: responseTypes,
    };

    const persisted = {
      ...registered,
      client_secret: registered.client_secret ? hashClientSecret(registered.client_secret) : undefined,
    };

    const persistedJson = JSON.stringify(persisted);

    if (Buffer.byteLength(persistedJson, "utf8") > MAX_CLIENT_JSON_BYTES) {
      throw new InvalidRequestError("OAuth client metadata exceeds maximum allowed size");
    }

    transaction(this.database.sqlite, () => {
      const currentCount = this.getRegisteredClientCount();

      if (currentCount >= this.maxRegisteredClients) {
        const overflow = currentCount - this.maxRegisteredClients + 1;
        this.evictOldestTokenlessClients(overflow);
      }

      if (this.getRegisteredClientCount() >= this.maxRegisteredClients) {
        throw new ClientRegistrationLimitError();
      }

      this.database.sqlite
        .prepare("insert into oauth_clients (client_id, client_json, issued_at) values (?, ?, ?)")
        .run(registered.client_id, persistedJson, now);
    }, "immediate");

    return registered;
  }

  bindOwnerCredential(fingerprint: string): void {
    transaction(this.database.sqlite, () => {
      // SAFETY: This fixed-key query selects the non-null value column from oauth_settings.
      const current = this.database.sqlite
        .prepare("select value from oauth_settings where key = 'owner_fingerprint'")
        .get() as { value: string } | undefined;

      if (!current) {
        this.database.sqlite
          .prepare("insert into oauth_settings (key, value) values ('owner_fingerprint', ?)")
          .run(fingerprint);

        return;
      }

      if (current.value === fingerprint) return;

      this.database.sqlite.exec("delete from oauth_access_tokens; delete from oauth_refresh_tokens;");
      this.database.sqlite
        .prepare("update oauth_settings set value = ? where key = 'owner_fingerprint'")
        .run(fingerprint);
    }, "immediate");
  }

  initializeRefreshTokenIssueTimes(ttlSeconds: number): void {
    this.database.sqlite
      .prepare("update oauth_refresh_tokens set issued_at = expires_at - ? where issued_at is null")
      .run(ttlSeconds);
  }

  saveAccessToken(tokenHash: string, record: PersistedAccessTokenRecord): void {
    this.database.sqlite
      .prepare(
        `insert into oauth_access_tokens (token_hash, client_id, scopes_json, expires_at, resource)
         values (?, ?, ?, ?, ?)
         on conflict(token_hash) do update set
           client_id = excluded.client_id,
           scopes_json = excluded.scopes_json,
           expires_at = excluded.expires_at,
           resource = excluded.resource`,
      )
      .run(
        tokenHash,
        record.clientId,
        JSON.stringify(record.scopes),
        record.expiresAt,
        record.resource ?? null,
      );
  }

  getAccessToken(tokenHash: string): PersistedAccessTokenRecord | undefined {
    // SAFETY: The surrounding checks or construction already match this type.
    const row = this.database.sqlite
      .prepare(
        "select client_id, scopes_json, expires_at, resource from oauth_access_tokens where token_hash = ?",
      )
      .get(tokenHash) as
      | {
          client_id: string;
          scopes_json: string;
          expires_at: number;
          resource: string | null;
        }
      | undefined;

    return row ? rowToAccessTokenRecord(row) : undefined;
  }

  deleteAccessToken(tokenHash: string): void {
    this.database.sqlite.prepare("delete from oauth_access_tokens where token_hash = ?").run(tokenHash);
  }

  saveRefreshToken(tokenHash: string, record: PersistedRefreshTokenRecord): void {
    const now = Math.floor(Date.now() / 1000);

    this.database.sqlite
      .prepare(
        `insert into oauth_refresh_tokens (token_hash, client_id, scopes_json, expires_at, resource, issued_at, first_issued_at)
         values (?, ?, ?, ?, ?, ?, ?)
         on conflict(token_hash) do update set
           client_id = excluded.client_id,
           scopes_json = excluded.scopes_json,
           expires_at = excluded.expires_at,
           resource = excluded.resource,
           issued_at = excluded.issued_at,
           first_issued_at = excluded.first_issued_at`,
      )
      .run(
        tokenHash,
        record.clientId,
        JSON.stringify(record.scopes),
        record.expiresAt,
        record.resource ?? null,
        record.issuedAt ?? now,
        record.firstIssuedAt ?? record.issuedAt ?? now,
      );
  }

  saveTokenPair(pair: PersistedTokenPair, consumedRefreshTokenHash?: string): boolean {
    return transaction(this.database.sqlite, () => {
      if (consumedRefreshTokenHash) {
        const result = this.database.sqlite
          .prepare("delete from oauth_refresh_tokens where token_hash = ?")
          .run(consumedRefreshTokenHash);

        if (result.changes !== 1) return false;
      }

      this.saveAccessToken(pair.accessTokenHash, pair.accessToken);
      this.saveRefreshToken(pair.refreshTokenHash, pair.refreshToken);

      return true;
    }, "immediate");
  }

  getRefreshToken(tokenHash: string): PersistedRefreshTokenRecord | undefined {
    // SAFETY: The surrounding checks or construction already match this type.
    const row = this.database.sqlite
      .prepare(
        "select client_id, scopes_json, expires_at, resource, issued_at, first_issued_at from oauth_refresh_tokens where token_hash = ?",
      )
      .get(tokenHash) as
      | {
          client_id: string;
          scopes_json: string;
          expires_at: number;
          resource: string | null;
          issued_at: number | null;
          first_issued_at: number | null;
        }
      | undefined;

    return row ? rowToRefreshTokenRecord(row) : undefined;
  }

  deleteRefreshToken(tokenHash: string): void {
    this.database.sqlite.prepare("delete from oauth_refresh_tokens where token_hash = ?").run(tokenHash);
  }

  close(): void {
    this.database.close();
  }

  private evictOldestTokenlessClients(limit: number): void {
    if (limit <= 0) return;

    this.database.sqlite
      .prepare(
        `delete from oauth_clients
         where client_id in (
           select c.client_id from oauth_clients c
           where not exists (select 1 from oauth_access_tokens a where a.client_id = c.client_id)
             and not exists (select 1 from oauth_refresh_tokens r where r.client_id = c.client_id)
           order by c.issued_at asc, c.rowid asc
           limit ?
         )`,
      )
      .run(limit);
  }

  private deleteExpiredTokens(nowSeconds: number): void {
    this.database.sqlite.prepare("delete from oauth_access_tokens where expires_at < ?").run(nowSeconds);
    this.database.sqlite.prepare("delete from oauth_refresh_tokens where expires_at < ?").run(nowSeconds);
  }
}

export class SqliteOAuthClientsStore implements OAuthRegisteredClientsStore {
  constructor(
    private readonly store: SqliteOAuthStore,
    private readonly allowedRedirectHosts: string[],
  ) {}

  getClient(clientId: string): OAuthClientInformationFull | undefined {
    const client = this.store.getClient(clientId);

    if (!client) return undefined;

    return {
      ...client,
      redirect_uris: client.redirect_uris.filter((uri) =>
        redirectUriAllowed(String(uri), this.allowedRedirectHosts),
      ),
    };
  }

  getRegisteredClientCount(): number {
    return this.store.getRegisteredClientCount();
  }

  getAuthorizedClientCount(): number {
    return this.store.getAuthorizedClientCount();
  }

  registerClient(
    client: Omit<OAuthClientInformationFull, "client_id" | "client_id_issued_at">,
  ): OAuthClientInformationFull {
    return this.store.registerClient(client, this.allowedRedirectHosts);
  }
}

function validateClientRegistrationMetadata(
  client: Omit<OAuthClientInformationFull, "client_id" | "client_id_issued_at">,
  allowedRedirectHosts: string[],
): void {
  if (
    !Array.isArray(client.redirect_uris)
    || client.redirect_uris.length === 0
    || client.redirect_uris.length > MAX_CLIENT_REDIRECT_URIS
  ) {
    throw new InvalidRequestError(
      `Client must specify between 1 and ${MAX_CLIENT_REDIRECT_URIS} redirect_uris`,
    );
  }

  if (!client.redirect_uris.every((uri) => redirectUriAllowed(String(uri), allowedRedirectHosts))) {
    throw new InvalidRequestError("Client redirect_uri is not allowed for this DevSpace server");
  }

  const authMethod = client.token_endpoint_auth_method;

  if (authMethod !== undefined && !ALLOWED_TOKEN_AUTH_METHODS.has(authMethod)) {
    throw new InvalidRequestError("Unsupported token_endpoint_auth_method");
  }

  if (client.grant_types !== undefined) {
    if (
      !Array.isArray(client.grant_types)
      || client.grant_types.length === 0
      || !client.grant_types.every((grant) => ALLOWED_GRANT_TYPES.has(grant))
      || !client.grant_types.includes("authorization_code")
    ) {
      throw new InvalidRequestError("Unsupported grant_types");
    }
  }

  if (client.response_types !== undefined) {
    if (
      !Array.isArray(client.response_types)
      || client.response_types.length !== 1
      || !client.response_types.every((responseType) => ALLOWED_RESPONSE_TYPES.has(responseType))
    ) {
      throw new InvalidRequestError("Unsupported response_types");
    }
  }
}

function rowToAccessTokenRecord(row: {
  client_id: string;
  scopes_json: string;
  expires_at: number;
  resource: string | null;
}): PersistedAccessTokenRecord {
  return {
    clientId: row.client_id,
    // SAFETY: The surrounding checks or construction already match this type.
    scopes: JSON.parse(row.scopes_json) as string[],
    expiresAt: row.expires_at,
    resource: row.resource ?? undefined,
  };
}

function rowToRefreshTokenRecord(row: {
  client_id: string;
  scopes_json: string;
  expires_at: number;
  resource: string | null;
  issued_at: number | null;
  first_issued_at: number | null;
}): PersistedRefreshTokenRecord {
  return {
    clientId: row.client_id,
    // SAFETY: The surrounding checks or construction already match this type.
    scopes: JSON.parse(row.scopes_json) as string[],
    expiresAt: row.expires_at,
    resource: row.resource ?? undefined,
    issuedAt: row.issued_at ?? undefined,
    firstIssuedAt: row.first_issued_at ?? undefined,
  };
}

export class ClientRegistrationLimitError extends Error {
  constructor() {
    super("Registered OAuth client limit reached");
    this.name = "ClientRegistrationLimitError";
  }
}

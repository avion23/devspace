import { createHash, randomUUID } from "node:crypto";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import { InvalidRequestError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import { openDatabase, transaction, type DatabaseHandle } from "./db/client.js";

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
    private readonly refreshTokenGraceSeconds = 0,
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

  registerClient(
    client: Omit<OAuthClientInformationFull, "client_id" | "client_id_issued_at">,
    allowedRedirectHosts: string[],
  ): OAuthClientInformationFull {
    if (!client.redirect_uris.every((uri) => redirectUriAllowed(String(uri), allowedRedirectHosts))) {
      throw new InvalidRequestError("Client redirect_uri is not allowed for this DevSpace server");
    }

    const now = Math.floor(Date.now() / 1000);

    const registered: OAuthClientInformationFull = {
      ...client,
      client_id: `devspace-${randomUUID()}`,
      client_id_issued_at: now,
      token_endpoint_auth_method: client.token_endpoint_auth_method ?? "none",
      grant_types: client.grant_types ?? ["authorization_code", "refresh_token"],
      response_types: client.response_types ?? ["code"],
    };

    const persisted = {
      ...registered,
      client_secret: registered.client_secret ? hashClientSecret(registered.client_secret) : undefined,
    };

    transaction(this.database.sqlite, () => {
      if (this.getRegisteredClientCount() >= this.maxRegisteredClients) {
        throw new ClientRegistrationLimitError();
      }

      this.database.sqlite
        .prepare("insert into oauth_clients (client_id, client_json, issued_at) values (?, ?, ?)")
        .run(registered.client_id, JSON.stringify(persisted), now);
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
        record.issuedAt ?? Math.floor(Date.now() / 1000),
        record.firstIssuedAt ?? record.issuedAt ?? Math.floor(Date.now() / 1000),
      );
  }

  saveTokenPair(pair: PersistedTokenPair, consumedRefreshTokenHash?: string): boolean {
    return transaction(this.database.sqlite, () => {
      if (consumedRefreshTokenHash) {
        const now = Math.floor(Date.now() / 1000);

        // Retried rotations must not extend the original grace deadline or TTL.
        const result = this.refreshTokenGraceSeconds > 0
          ? this.database.sqlite
              .prepare("update oauth_refresh_tokens set expires_at = min(expires_at, ?) where token_hash = ? and expires_at >= ?")
              .run(now + this.refreshTokenGraceSeconds, consumedRefreshTokenHash, now)
          : this.database.sqlite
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
    return this.store.getClient(clientId);
  }

  getRegisteredClientCount(): number {
    return this.store.getRegisteredClientCount();
  }

  registerClient(
    client: Omit<OAuthClientInformationFull, "client_id" | "client_id_issued_at">,
  ): OAuthClientInformationFull {
    return this.store.registerClient(client, this.allowedRedirectHosts);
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

export function hashClientSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("base64url");
}

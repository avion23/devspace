import { randomBytes, randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type { OAuthServerProvider, AuthorizationParams } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import { AccessDeniedError, InvalidGrantError, InvalidRequestError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import * as z from "zod/v4";
import { checkResourceAllowed, resourceUrlFromServerUrl } from "@modelcontextprotocol/sdk/shared/auth-utils.js";
import { SqliteOAuthClientsStore, SqliteOAuthStore, redirectUriAllowed } from "./oauth-store.js";
import { htmlEscape, isSameOriginPost, safeStringEqual, sha256Base64Url } from "./security.js";

export interface OAuthConfig {
  ownerToken: string;
  publicBaseUrl?: string;
  accessTokenTtlSeconds: number;
  refreshTokenTtlSeconds: number;
  refreshTokenAbsoluteTtlSeconds?: number | null;
  refreshTokenGraceSeconds?: number;
  maxRegisteredClients?: number;
  scopes: string[];
  allowedResourceUrls: string[];
  allowedRedirectHosts: string[];
}

interface AuthorizationCodeRecord {
  clientId: string;
  params: AuthorizationParams;
  expiresAtMs: number;
}

interface RefreshGraceEntry {
  clientId: string;
  grantedScopes: string[];
  resourceHref: string;
  accessTokenHash: string;
  refreshTokenHash: string;
  tokens: OAuthTokens;
  expiresAtMs: number;
}

const CODE_TTL_MS = 5 * 60 * 1000;
const CONSENT_NONCE_TTL_MS = 10 * 60 * 1000;
const FAILED_CONSENT_WINDOW_MS = 15 * 60 * 1000;
const FAILED_CONSENT_LIMIT = 10;
const GLOBAL_FAILED_CONSENT_LIMIT = 40;
const FAILED_PASSWORD_DELAY_MS = 100;

const MAX_AUTHORIZATION_NONCES = 512;
const MAX_AUTHORIZATION_CODES = 512;
const MAX_FAILED_CONSENT_IPS = 1024;
const MAX_REFRESH_GRACE_ENTRIES = 256;

// Every HTML page: no framing and no <base> hijack. Forms may only post back
// to this origin; the consent page adds the one validated callback origin.
export const PAGE_SECURITY_POLICY = "frame-ancestors 'none'; base-uri 'none'";

function setConsentPageHeaders(res: Response, redirectUri: string): void {
  // A browser applies form-action to the redirect that follows the POST, so the
  // callback origin must be listed; `redirectUri` is allow-listed by the caller.
  // Browsers omit the Origin header when the referrer policy is no-referrer,
  // which would fail the same-origin check below.
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader(
    "Content-Security-Policy",
    `${PAGE_SECURITY_POLICY}; form-action 'self' ${new URL(redirectUri).origin}`,
  );
}

const authorizationConsentBodySchema = z.object({
  consent_nonce: z.string().optional(),
  owner_token: z.string().optional(),
}).passthrough();

function randomToken(): string {
  return randomBytes(32).toString("base64url");
}

function formHtml(params: {
  error?: string;
  clientName: string;
  clientId: string;
  redirectUris: string[];
  scopes: string[];
  resource?: URL;
  fields: Record<string, string | undefined>;
}): string {
  const scopeText = params.scopes.length > 0 ? params.scopes.join(" ") : "None requested";
  const resourceText = params.resource?.href ?? "DevSpace MCP endpoint";

  const redirectUris = params.redirectUris
    .map((uri) => `<li>${htmlEscape(uri)}</li>`)
    .join("");

  const error = params.error
    ? `<p class="error">${htmlEscape(params.error)}</p>`
    : "";

  const hiddenFields = Object.entries(params.fields)
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .map(([name, value]) => `        <input type="hidden" name="${htmlEscape(name)}" value="${htmlEscape(value)}" />`)
    .join("\n");

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Connect DevSpace</title>
    <style>
      body { font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 0; background: #0f172a; color: #e2e8f0; }
      main { max-width: 440px; margin: 12vh auto; padding: 32px; background: #111827; border: 1px solid #334155; border-radius: 18px; box-shadow: 0 24px 80px rgba(0,0,0,.35); }
      h1 { margin: 0 0 12px; font-size: 28px; }
      p { line-height: 1.5; color: #cbd5e1; }
      dl { padding: 16px; background: #020617; border-radius: 12px; }
      dt { color: #94a3b8; font-size: 12px; text-transform: uppercase; letter-spacing: .06em; }
      dd { margin: 4px 0 12px; word-break: break-word; }
      label { display: block; margin: 18px 0 8px; font-weight: 600; }
      input { box-sizing: border-box; width: 100%; padding: 12px 14px; border-radius: 10px; border: 1px solid #475569; background: #020617; color: #e2e8f0; font-size: 16px; }
      button { margin-top: 18px; width: 100%; border: 0; border-radius: 10px; padding: 12px 14px; font-weight: 700; color: #020617; background: #38bdf8; cursor: pointer; }
      .error { color: #fecaca; background: #7f1d1d; border-radius: 10px; padding: 10px 12px; }
      .warning { color: #fde68a; }
    </style>
  </head>
  <body>
    <main>
      <h1>Connect DevSpace</h1>
      <p class="warning">Only approve this if you are intentionally connecting your own ChatGPT or MCP client to this local machine.</p>
      ${error}
      <dl>
        <dt>Client</dt><dd>${htmlEscape(params.clientName)}</dd>
        <dt>Client ID</dt><dd>${htmlEscape(params.clientId)}</dd>
        <dt>Authorization code callback(s)</dt><dd><ul>${redirectUris}</ul></dd>
        <dt>Scopes</dt><dd>${htmlEscape(scopeText)}</dd>
        <dt>Resource</dt><dd>${htmlEscape(resourceText)}</dd>
      </dl>
      <form method="post">
${hiddenFields}
        <label for="owner_token">Owner password</label>
        <input id="owner_token" name="owner_token" type="password" autocomplete="current-password" autofocus required />
        <button type="submit">Authorize DevSpace</button>
      </form>
    </main>
  </body>
</html>`;
}

function requestedScopesAllowed(requested: string[], supported: string[]): boolean {
  return requested.every((scope) => supported.includes(scope));
}

function setAuthorizeSecurityHeaders(res: Response): void {
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Cache-Control", "no-store");
  // Omit form-action 'self' so POST /authorize -> 302 external redirect_uri succeeds in Chrome/Safari.
  res.setHeader("Content-Security-Policy", "frame-ancestors 'none'; base-uri 'none'");
}

export class SingleUserOAuthProvider implements OAuthServerProvider {
  readonly clientsStore: OAuthRegisteredClientsStore;
  private readonly codes = new Map<string, AuthorizationCodeRecord>();
  private readonly authorizationNonces = new Map<string, AuthorizationCodeRecord>();
  private readonly failedConsentAttempts = new Map<string, { startedAtMs: number; count: number }>();
  private readonly refreshGraceCache = new Map<string, RefreshGraceEntry>();
  private globalFailedConsentWindow = { startedAtMs: 0, count: 0 };
  private readonly oauthStore: SqliteOAuthStore;
  private readonly resourceServerUrl: URL;
  private readonly allowedResourceUrls: Set<string>;
  private readonly maxRegisteredClients: number;
  private readonly refreshTokenGraceSeconds: number;
  private pendingClientRegistrations = 0;

  constructor(
    private readonly config: OAuthConfig,
    resourceServerUrl: URL,
    stateDir: string,
  ) {
    this.maxRegisteredClients = config.maxRegisteredClients ?? 100;
    this.refreshTokenGraceSeconds = config.refreshTokenGraceSeconds ?? 0;
    this.resourceServerUrl = resourceUrlFromServerUrl(resourceServerUrl);
    this.allowedResourceUrls = new Set(
      config.allowedResourceUrls.map((url) => resourceUrlFromServerUrl(url).href),
    );
    this.oauthStore = new SqliteOAuthStore(
      stateDir,
      this.refreshTokenGraceSeconds,
      this.maxRegisteredClients,
    );
    this.oauthStore.initializeRefreshTokenIssueTimes(config.refreshTokenTtlSeconds);
    this.oauthStore.bindOwnerCredential(sha256Base64Url(config.ownerToken));
    this.clientsStore = new SqliteOAuthClientsStore(this.oauthStore, config.allowedRedirectHosts);
  }

  async authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: Response,
  ): Promise<void> {
    setAuthorizeSecurityHeaders(res);

    if (!redirectUriAllowed(params.redirectUri, this.config.allowedRedirectHosts)) {
      res.status(400).send("Invalid redirect URI");

      return;
    }

    if (!params.resource || !this.isResourceAllowed(params.resource)) {
      throw new InvalidRequestError("Invalid or missing OAuth resource");
    }

    if (!requestedScopesAllowed(params.scopes ?? [], this.config.scopes)) {
      throw new InvalidRequestError("Requested scope is not supported");
    }

    if (res.req.method !== "POST") {
      const now = Date.now();
      const nonce = randomToken();

      this.storeBoundedRecord(
        this.authorizationNonces,
        nonce,
        { clientId: client.client_id, params, expiresAtMs: now + CONSENT_NONCE_TTL_MS },
        MAX_AUTHORIZATION_NONCES,
        now,
      );

      setConsentPageHeaders(res, params.redirectUri);
      res.status(200).setHeader("Content-Type", "text/html; charset=utf-8");
      res.send(
        formHtml({
          clientName: client.client_name ?? client.client_id,
          clientId: client.client_id,
          redirectUris: client.redirect_uris,
          scopes: params.scopes ?? [],
          resource: params.resource,
          fields: authorizationFormFields(client, params, nonce),
        }),
      );

      return;
    }

    if (!isConsentPostAllowed(res.req, this.config.publicBaseUrl)) {
      res.status(403).send("Cross-site authorization requests are not allowed");

      return;
    }

    const consentBody = authorizationConsentBodySchema.safeParse(res.req.body);

    if (!consentBody.success) {
      res.status(400).send("Invalid authorization form");

      return;
    }

    const nonce = consentBody.data.consent_nonce ?? "";
    const nonceRecord = this.authorizationNonces.get(nonce);
    const now = Date.now();

    if (!nonceRecord || nonceRecord.expiresAtMs < now || !sameAuthorizationRequest(nonceRecord, client, params)) {
      res.status(400).send("Authorization request expired or invalid; start authorization again");

      return;
    }

    const ip = res.req.ip ?? res.req.socket.remoteAddress ?? "unknown";

    if (this.isConsentBlocked(ip, now)) {
      res.status(429).send("Too many failed authorization attempts; try again later");

      return;
    }

    this.authorizationNonces.delete(nonce);
    const providedToken = consentBody.data.owner_token ?? "";

    if (!safeStringEqual(providedToken, this.config.ownerToken)) {
      this.recordFailedConsentAttempt(ip, now);
      await new Promise<void>((resolve) => setTimeout(resolve, FAILED_PASSWORD_DELAY_MS));
      const retryNow = Date.now();
      const nextNonce = randomToken();
      this.storeBoundedRecord(
        this.authorizationNonces,
        nextNonce,
        { clientId: client.client_id, params, expiresAtMs: retryNow + CONSENT_NONCE_TTL_MS },
        MAX_AUTHORIZATION_NONCES,
        retryNow,
      );
      setConsentPageHeaders(res, params.redirectUri);
      res.status(401).setHeader("Content-Type", "text/html; charset=utf-8");
      res.send(
        formHtml({
          error: "The Owner password was not accepted.",
          clientName: client.client_name ?? client.client_id,
          clientId: client.client_id,
          redirectUris: client.redirect_uris,
          scopes: params.scopes ?? [],
          resource: params.resource,
          fields: authorizationFormFields(client, params, nextNonce),
        }),
      );

      return;
    }

    this.failedConsentAttempts.delete(ip);

    const code = `code-${randomUUID()}`;
    const issuedNow = Date.now();

    this.storeBoundedRecord(
      this.codes,
      code,
      { clientId: client.client_id, params, expiresAtMs: issuedNow + CODE_TTL_MS },
      MAX_AUTHORIZATION_CODES,
      issuedNow,
    );

    const redirectUrl = new URL(params.redirectUri);
    redirectUrl.searchParams.set("code", code);

    if (params.state !== undefined) redirectUrl.searchParams.set("state", params.state);
    res.redirect(302, redirectUrl.href);
  }

  async challengeForAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
  ): Promise<string> {
    const record = this.validCodeRecord(client, authorizationCode);

    return record.params.codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    // RFC 6749 §4.1.2/§4.1.3: consume authorization codes immediately on first exchange attempt.
    const record = this.codes.get(authorizationCode);
    this.codes.delete(authorizationCode);

    if (!record || record.clientId !== client.client_id || record.expiresAtMs < Date.now()) {
      throw new InvalidGrantError("Invalid authorization code");
    }

    if (!redirectUri || redirectUri !== record.params.redirectUri) {
      throw new InvalidGrantError("redirect_uri does not match the authorization request");
    }

    if (resource && (!record.params.resource || !sameResource(resource, record.params.resource))) {
      throw new InvalidGrantError("Invalid resource");
    }

    return this.issueTokens(client.client_id, record.params.scopes ?? this.config.scopes, record.params.resource);
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    const refreshTokenHash = sha256Base64Url(refreshToken);
    const nowMs = Date.now();
    const now = Math.floor(nowMs / 1000);
    const record = this.oauthStore.getRefreshToken(refreshTokenHash);

    if (!record) {
      return this.replayGraceRefresh(refreshTokenHash, client.client_id, scopes, resource, nowMs);
    }

    if (record.clientId !== client.client_id) {
      throw new InvalidGrantError("Invalid refresh token");
    }

    const firstIssuedAt = record.firstIssuedAt ?? record.issuedAt ?? now;

    const absoluteExpiresAt = this.config.refreshTokenAbsoluteTtlSeconds != null
      ? firstIssuedAt + this.config.refreshTokenAbsoluteTtlSeconds
      : undefined;

    if (
      record.expiresAt < now
      || (absoluteExpiresAt !== undefined && absoluteExpiresAt < now)
    ) {
      this.oauthStore.deleteRefreshToken(refreshTokenHash);
      throw new InvalidGrantError("Invalid refresh token");
    }

    const recordedResource = record.resource ? new URL(record.resource) : undefined;

    if (!recordedResource || !this.isResourceAllowed(recordedResource)) {
      throw new InvalidGrantError("Invalid resource");
    }

    if (resource && !sameResource(resource, recordedResource)) {
      throw new InvalidGrantError("Invalid resource");
    }

    const requestedScopes = scopes ?? record.scopes;

    if (!requestedScopes.every((scope) => record.scopes.includes(scope))) {
      throw new AccessDeniedError("Refresh token cannot grant requested scopes");
    }

    const tokens = this.issueTokens(
      client.client_id,
      requestedScopes,
      resource ?? recordedResource,
      refreshTokenHash,
      firstIssuedAt,
    );

    if (this.refreshTokenGraceSeconds > 0 && tokens.refresh_token) {
      const graceExpiresAtMs = Math.min(
        nowMs + this.refreshTokenGraceSeconds * 1000,
        record.expiresAt * 1000,
        absoluteExpiresAt !== undefined ? absoluteExpiresAt * 1000 : Number.POSITIVE_INFINITY,
      );

      if (graceExpiresAtMs >= nowMs) {
        this.storeBoundedRecord(
          this.refreshGraceCache,
          refreshTokenHash,
          {
            clientId: client.client_id,
            grantedScopes: record.scopes,
            resourceHref: recordedResource.href,
            accessTokenHash: sha256Base64Url(tokens.access_token),
            refreshTokenHash: sha256Base64Url(tokens.refresh_token),
            tokens,
            expiresAtMs: graceExpiresAtMs,
          },
          MAX_REFRESH_GRACE_ENTRIES,
          nowMs,
        );
      }
    }

    return tokens;
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const record = this.oauthStore.getAccessToken(sha256Base64Url(token));

    if (!record || record.expiresAt < Math.floor(Date.now() / 1000)) {
      throw new InvalidTokenError("Invalid or expired access token");
    }

    return {
      token,
      clientId: record.clientId,
      scopes: record.scopes,
      expiresAt: record.expiresAt,
      resource: record.resource ? new URL(record.resource) : undefined,
    };
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const hashed = sha256Base64Url(request.token);

    if (this.oauthStore.getAccessToken(hashed)?.clientId === client.client_id) {
      this.oauthStore.deleteAccessToken(hashed);
    }

    if (this.oauthStore.getRefreshToken(hashed)?.clientId === client.client_id) {
      this.oauthStore.deleteRefreshToken(hashed);
    }

    for (const [graceKey, entry] of this.refreshGraceCache) {
      if (
        entry.clientId === client.client_id
        && (graceKey === hashed || entry.accessTokenHash === hashed || entry.refreshTokenHash === hashed)
      ) {
        this.refreshGraceCache.delete(graceKey);
      }
    }
  }

  registeredClientCount(): number {
    return this.oauthStore.getRegisteredClientCount();
  }

  authorizedClientCount(): number {
    return this.oauthStore.getAuthorizedClientCount();
  }

  reserveClientRegistration(): (() => void) | undefined {
    // Only clients holding active access or refresh tokens count permanently toward quota;
    // unverified tokenless registrations are evicted LRU in registerClient().
    if (this.authorizedClientCount() + this.pendingClientRegistrations >= this.maxRegisteredClients) {
      return undefined;
    }

    this.pendingClientRegistrations += 1;
    let released = false;

    return () => {
      if (released) return;
      released = true;
      this.pendingClientRegistrations -= 1;
    };
  }

  close(): void {
    this.refreshGraceCache.clear();
    this.authorizationNonces.clear();
    this.codes.clear();
    this.oauthStore.close();
  }

  isResourceAllowed(resource: URL): boolean {
    return checkResourceAllowed({
      requestedResource: resource,
      configuredResource: this.resourceServerUrl,
    }) || this.allowedResourceUrls.has(resourceUrlFromServerUrl(resource).href);
  }

  private replayGraceRefresh(
    refreshTokenHash: string,
    clientId: string,
    scopes: string[] | undefined,
    resource: URL | undefined,
    nowMs: number,
  ): OAuthTokens {
    const entry = this.refreshGraceCache.get(refreshTokenHash);

    if (!entry || entry.expiresAtMs < nowMs) {
      this.refreshGraceCache.delete(refreshTokenHash);
      throw new InvalidGrantError("Invalid refresh token");
    }

    if (entry.clientId !== clientId) {
      throw new InvalidGrantError("Invalid refresh token");
    }

    const recordedResource = new URL(entry.resourceHref);

    if (!this.isResourceAllowed(recordedResource)) {
      throw new InvalidGrantError("Invalid resource");
    }

    if (resource && !sameResource(resource, recordedResource)) {
      throw new InvalidGrantError("Invalid resource");
    }

    if (scopes && !scopes.every((scope) => entry.grantedScopes.includes(scope))) {
      throw new AccessDeniedError("Refresh token cannot grant requested scopes");
    }

    return entry.tokens;
  }

  private isConsentBlocked(ip: string, now: number): boolean {
    if (
      this.globalFailedConsentWindow.startedAtMs + FAILED_CONSENT_WINDOW_MS > now
      && this.globalFailedConsentWindow.count >= GLOBAL_FAILED_CONSENT_LIMIT
    ) {
      return true;
    }

    const attempt = this.failedConsentAttempts.get(ip);

    if (!attempt || attempt.startedAtMs + FAILED_CONSENT_WINDOW_MS <= now) {
      this.failedConsentAttempts.delete(ip);

      return false;
    }

    return attempt.count >= FAILED_CONSENT_LIMIT;
  }

  private recordFailedConsentAttempt(ip: string, now: number): void {
    if (this.globalFailedConsentWindow.startedAtMs + FAILED_CONSENT_WINDOW_MS <= now) {
      this.globalFailedConsentWindow = { startedAtMs: now, count: 1 };
    } else {
      this.globalFailedConsentWindow.count += 1;
    }

    for (const [entryIp, entry] of this.failedConsentAttempts) {
      if (entry.startedAtMs + FAILED_CONSENT_WINDOW_MS <= now) {
        this.failedConsentAttempts.delete(entryIp);
      }
    }

    const current = this.failedConsentAttempts.get(ip);

    if (!current || current.startedAtMs + FAILED_CONSENT_WINDOW_MS <= now) {
      if (this.failedConsentAttempts.size >= MAX_FAILED_CONSENT_IPS) {
        const oldestKey = this.failedConsentAttempts.keys().next().value;

        if (oldestKey !== undefined) this.failedConsentAttempts.delete(oldestKey);
      }

      this.failedConsentAttempts.set(ip, { startedAtMs: now, count: 1 });

      return;
    }

    current.count += 1;
  }

  private storeBoundedRecord<T extends { expiresAtMs: number }>(
    map: Map<string, T>,
    key: string,
    value: T,
    maxEntries: number,
    nowMs: number,
  ): void {
    for (const [entryKey, entry] of map) {
      if (entry.expiresAtMs < nowMs) map.delete(entryKey);
    }

    while (map.size >= maxEntries) {
      const oldestKey = map.keys().next().value;

      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }

    map.set(key, value);
  }

  private validCodeRecord(
    client: OAuthClientInformationFull,
    authorizationCode: string,
  ): AuthorizationCodeRecord {
    const record = this.codes.get(authorizationCode);

    if (!record || record.clientId !== client.client_id || record.expiresAtMs < Date.now()) {
      throw new InvalidGrantError("Invalid authorization code");
    }

    return record;
  }

  private issueTokens(
    clientId: string,
    scopes: string[],
    resource?: URL,
    consumedRefreshTokenHash?: string,
    firstIssuedAt?: number,
  ): OAuthTokens {
    const now = Math.floor(Date.now() / 1000);
    const accessToken = randomToken();
    const refreshToken = randomToken();
    const accessExpiresAt = now + this.config.accessTokenTtlSeconds;
    const refreshExpiresAt = now + this.config.refreshTokenTtlSeconds;

    const saved = this.oauthStore.saveTokenPair(
      {
        accessTokenHash: sha256Base64Url(accessToken),
        accessToken: {
          clientId,
          scopes,
          expiresAt: accessExpiresAt,
          resource: resource?.href,
        },
        refreshTokenHash: sha256Base64Url(refreshToken),
        refreshToken: {
          clientId,
          scopes,
          expiresAt: refreshExpiresAt,
          resource: resource?.href,
          issuedAt: now,
          firstIssuedAt: firstIssuedAt ?? now,
        },
      },
      consumedRefreshTokenHash,
    );

    if (!saved) {
      throw new InvalidGrantError("Invalid refresh token");
    }

    return {
      access_token: accessToken,
      token_type: "bearer",
      expires_in: this.config.accessTokenTtlSeconds,
      refresh_token: refreshToken,
      scope: scopes.join(" "),
    };
  }
}

function authorizationFormFields(
  client: OAuthClientInformationFull,
  params: AuthorizationParams,
  nonce: string,
) {
  return {
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: params.redirectUri,
    code_challenge: params.codeChallenge,
    code_challenge_method: "S256",
    scope: params.scopes?.length ? params.scopes.join(" ") : undefined,
    state: params.state,
    resource: params.resource?.href,
    consent_nonce: nonce,
  };
}

function sameAuthorizationRequest(
  record: AuthorizationCodeRecord,
  client: OAuthClientInformationFull,
  params: AuthorizationParams,
): boolean {
  return record.clientId === client.client_id
    && record.params.redirectUri === params.redirectUri
    && record.params.state === params.state
    && record.params.codeChallenge === params.codeChallenge
    && record.params.resource?.href === params.resource?.href
    && sameStrings(record.params.scopes ?? [], params.scopes ?? []);
}

function sameStrings(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function isConsentPostAllowed(req: Request, publicBaseUrl?: string): boolean {
  const fetchSite = req.get("sec-fetch-site");

  if (fetchSite && fetchSite !== "same-origin") return false;

  if (req.get("origin") === undefined && req.get("referer") === undefined) {
    return fetchSite === undefined;
  }

  return isSameOriginPost(req, publicBaseUrl);
}

function sameResource(left: URL, right: URL): boolean {
  return resourceUrlFromServerUrl(left).href === resourceUrlFromServerUrl(right).href;
}

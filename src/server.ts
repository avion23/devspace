import { isObjectValue, isJsonString, isJsonNumber, optionalFields } from "./json-value.js";
import type { WireInput, JsonObject } from "./json-value.js";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import type { Server as HttpServer } from "node:http";
import { fileURLToPath } from "node:url";
import { createOAuthMetadata, mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { resourceUrlFromServerUrl } from "@modelcontextprotocol/sdk/shared/auth-utils.js";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import express from "express";
import type { NextFunction, Request, Response } from "express";
import * as z from "zod/v4";
import { CodeModeRegistry } from "./runtime/code-registry.js";
import { CodeModeExecutions } from "./code-mode-executions.js";
import { JobCoordinator } from "./runtime/job-coordinator.js";
import { QueryRunner } from "./runtime/query-runner.js";
import { AgentBridge } from "./write-plane/agent-bridge.js";
import { FORK_REVISION } from "./fork-revision.js";
import { loadConfig, type ServerConfig } from "./config.js";
import {
  createOpenAIIncomingArtifactAdapter,
  type IncomingArtifactAdapter,
} from "./incoming-artifacts.js";
import {
  getLogContext,
  logEvent,
  requestIp,
  requestPath,
  runWithLogContext,
  updateLogContext,
} from "./logger.js";
import { PAGE_SECURITY_POLICY, SingleUserOAuthProvider } from "./oauth-provider.js";
import { redirectUriAllowed } from "./oauth-store.js";
import {
  compileMcpRegistrationSurface,
  createModernMcpServerAdapter,
  modernMcpAdapterErrorLogFields,
} from "./mcp-modern-server.js";
import {
  createMcpServer,
  mcpServerInfo,
  registerMcpSurface,
  serverInstructions,
  setAssetHeaders,
  ToolActivityTracker,
  uiBuildDirectory,
} from "./mcp-surface.js";
import { ProcessSessionManager } from "./process-sessions.js";
import { createReviewCheckpointManager } from "./review-checkpoints.js";
import { hashClientSecret } from "./security.js";
import { shutdownHttpServer } from "./server-shutdown.js";
import { DEVSPACE_VERSION } from "./version.js";
import { createWorkspaceStore } from "./workspace-store.js";
import { WorkspaceActivityJournal } from "./workspace-activity-journal.js";
import { WorkspaceActivityStore } from "./workspace-activity-store.js";
import { createWorkspaceWebRouter, WORKSPACE_WEB_PATH, workspaceWebUrl } from "./workspace-web.js";
import { WorkspaceRegistry } from "./workspaces.js";
import {
  getLocalAgentProviderAvailabilitySnapshot,
} from "./local-agent-availability.js";
import {
  buildLocalAgentProviderStatuses,
  formatLocalAgentProviderStatusSummary,
  type LocalAgentProviderStatus,
} from "./local-agent-catalog.js";
import {
  detectToolSurface,
  getToolSurface,
  type ToolSurfaceName,
} from "./tool-surfaces/index.js";

export { createMcpServer };

const MCP_JSON_BODY_LIMIT = "16mb";
const OAUTH_BODY_LIMIT = "16kb";

// Keep the local origin alive longer than the reverse proxy's pooled connection (5m),
// while preserving Node's invariant: requestTimeout > headersTimeout > keepAliveTimeout.
export const DEVSPACE_HTTP_KEEP_ALIVE_TIMEOUT_MS = 5 * 60 * 1_000;
export const DEVSPACE_HTTP_HEADERS_TIMEOUT_MS = 301_000;
export const DEVSPACE_HTTP_REQUEST_TIMEOUT_MS = 315_000;

const oauthClientCredentialBodySchema = z.object({
  client_id: z.string(),
  client_secret: z.string().optional(),
}).passthrough();

const httpStatusErrorSchema = z.object({
  statusCode: z.number().int().optional(),
  status: z.number().int().optional(),
  type: z.string().optional(),
}).passthrough();

const oauthJsonErrorBodySchema = z.object({
  error: z.string(),
  error_description: z.string().optional(),
}).passthrough();

export interface RunningServer {
  app: express.Express;
  config: ServerConfig;
  localAgentProviders: LocalAgentProviderStatus[];
  close(): Promise<void>;
}

export interface CreateServerOptions {
  incomingArtifactAdapters?: readonly IncomingArtifactAdapter[];
}

export function configureHttpServer(httpServer: HttpServer): void {
  httpServer.keepAliveTimeout = DEVSPACE_HTTP_KEEP_ALIVE_TIMEOUT_MS;
  httpServer.headersTimeout = DEVSPACE_HTTP_HEADERS_TIMEOUT_MS;
  httpServer.requestTimeout = DEVSPACE_HTTP_REQUEST_TIMEOUT_MS;
}

export function createServer(
  config = loadConfig(),
  options: CreateServerOptions = {},
): RunningServer {
  const incomingArtifactAdapters = options.incomingArtifactAdapters
    ?? [createOpenAIIncomingArtifactAdapter()];

  const allowedHosts = config.allowedHosts.includes("*")
    ? undefined
    : Array.from(new Set([config.host, ...config.allowedHosts]));

  const issuerUrl = new URL(config.publicBaseUrl);
  const mcpUrl = new URL("/mcp", config.publicBaseUrl);
  const resourceServerUrl = resourceUrlFromServerUrl(mcpUrl);
  const oauthProvider = new SingleUserOAuthProvider(config.oauth, mcpUrl, config.stateDir);

  // RFC 9207: advertise that authorization responses carry `iss`.
  const oauthMetadata = {
    ...createOAuthMetadata({
      provider: oauthProvider,
      issuerUrl,
      baseUrl: issuerUrl,
      scopesSupported: config.oauth.scopes,
    }),
    authorization_response_iss_parameter_supported: true,
  };

  const protectedResourceMetadataPath = new URL(getOAuthProtectedResourceMetadataUrl(resourceServerUrl)).pathname;

  const bearerAuth = requireBearerAuth({
    verifier: oauthProvider,
    requiredScopes: [config.oauth.scopes[0] ?? "devspace"],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resourceServerUrl),
  });

  const workspaceStore = createWorkspaceStore(config.stateDir);
  const workspaces = new WorkspaceRegistry(config, workspaceStore);
  const reviewCheckpoints = createReviewCheckpointManager();

  const processSessions = new ProcessSessionManager({
    logDir: join(config.stateDir, "process-logs"),
    defaultExecYieldMs: config.processes.defaultExecYieldMs,
    defaultPollYieldMs: config.processes.defaultPollYieldMs,
    maxYieldMs: config.processes.maxYieldMs,
    codeModeMaxYieldMs: config.processes.maxScriptMs,
    completedSessionTtlMs: config.processes.completedSessionTtlMs,
  });

  const codeModeExecutions = config.experimentalCodeMode
    ? new CodeModeExecutions(processSessions, {
        defaultExecYieldMs: config.processes.defaultExecYieldMs,
        defaultPollYieldMs: config.processes.defaultPollYieldMs,
        maxYieldMs: config.processes.maxYieldMs,
        maxScriptMs: config.processes.maxScriptMs,
        completedTtlMs: config.processes.completedSessionTtlMs,
      })
    : undefined;

  const queryRunner = config.experimentalCodeMode
    ? new QueryRunner({
        defaultYieldMs: config.processes.maxYieldMs,
        maxYieldMs: config.processes.maxYieldMs,
      })
    : undefined;

  const toolActivities = new ToolActivityTracker();

  const workspaceActivity = config.uiEnabled || config.activity.enabled
    ? new WorkspaceActivityStore(config.stateDir, config.activity.maxTurns)
    : undefined;

  const workspaceActivityJournal = workspaceActivity && config.activity.enabled
    ? new WorkspaceActivityJournal(workspaceActivity, (error) => {
      logEvent(config.logging, "warn", "workspace_activity_journal_error", {
        error: error instanceof Error ? error.message : String(error),
      });
    })
    : undefined;

  const localAgentProviders = buildLocalAgentProviderStatuses(
    config.subagents,
    getLocalAgentProviderAvailabilitySnapshot(process.env, config.subagents),
  );

  const resolveLocalAgentProviders = () => buildLocalAgentProviderStatuses(
    config.subagents,
    getLocalAgentProviderAvailabilitySnapshot(process.env, config.subagents),
  );

  const agentBridge = new AgentBridge({
    config,
    resolveProviders: resolveLocalAgentProviders,
  });

  const jobCoordinator = codeModeExecutions
    ? new JobCoordinator({
        executions: codeModeExecutions,
        processes: processSessions,
        agents: agentBridge,
        defaultWaitYieldMs: config.processes.defaultPollYieldMs,
        maxWaitYieldMs: config.processes.maxYieldMs,
      })
    : undefined;

  const compileModernSurface = (name: ToolSurfaceName) => {
    const toolSurface = getToolSurface(name);
    const codeModeRegistry = config.experimentalCodeMode ? new CodeModeRegistry() : undefined;

    const bind = compileMcpRegistrationSurface((target) => {
      registerMcpSurface(
        target,
        config,
        toolSurface,
        workspaces,
        reviewCheckpoints,
        processSessions,
        resolveLocalAgentProviders,
        incomingArtifactAdapters,
        toolActivities.track,
        codeModeRegistry,
        codeModeExecutions,
        workspaceActivityJournal,
        queryRunner && jobCoordinator
          ? { queries: queryRunner, jobs: jobCoordinator, agents: agentBridge }
          : undefined,
      );
    });

    return { toolSurface, bind };
  };

  const modernSurfaces = {
    codex: compileModernSurface("codex"),
    claude: compileModernSurface("claude"),
  } satisfies Record<ToolSurfaceName, ReturnType<typeof compileModernSurface>>;

  const logMcpHandlerError = (error: Error) => logEvent(
    config.logging,
    "error",
    "mcp_handler_error",
    modernMcpAdapterErrorLogFields(error),
  );

  const mcpHandler = createMcpHandler(async ({ authInfo, requestInfo }) => {
    const client = authInfo
      ? await oauthProvider.clientsStore.getClient(authInfo.clientId)
      : undefined;

    const { toolSurface, bind } = modernSurfaces[config.toolSurfaceOverride ?? detectToolSurface({
      clientName: client?.client_name,
      redirectUris: client?.redirect_uris.map(String),
      userAgent: requestInfo?.headers.get("user-agent") ?? undefined,
    })];

    const adapter = createModernMcpServerAdapter(
      mcpServerInfo(),
      { instructions: serverInstructions(config, toolSurface) },
    );

    bind(adapter.registrationTarget);

    return adapter.server;
  }, {
    legacy: "stateless",
    onerror: logMcpHandlerError,
  });

  const mcpNodeHandler = toNodeHandler({
    fetch: async (request, options) => nodeMcpResponse(await mcpHandler.fetch(request, options)),
  }, {
    onerror: logMcpHandlerError,
  });

  const app = express();
  app.disable("x-powered-by");

  if (config.logging.trustProxy) {
    app.set("trust proxy", config.logging.trustProxy);
  }

  // Baseline headers on every response (even early 403/413/400/404); /authorize overrides for callback redirect.
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Content-Security-Policy", `${PAGE_SECURITY_POLICY}; form-action 'self'`);
    next();
  });

  // Request context + correlated logging runs BEFORE Host validation and body parsers so
  // 403, 413, 400, 415, 405, and 5xx responses are always correlated and observed.
  app.use(requestLoggingMiddleware(config));

  if (allowedHosts) {
    app.use(hostHeaderValidationMiddleware(allowedHosts));
  }

  // ChatGPT's strict discovery probes the bare protected-resource path and /mcp-suffixed AS path.
  app.use((req, _res, next) => {
    if (req.method !== "GET") return next();
    const query = req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : "";

    if (req.path === "/.well-known/oauth-protected-resource" && protectedResourceMetadataPath !== req.path) {
      req.url = protectedResourceMetadataPath + query;
    } else if (req.path === "/.well-known/oauth-authorization-server/mcp") {
      req.url = `/.well-known/oauth-authorization-server${query}`;
    }

    next();
  });

  app.get("/.well-known/oauth-authorization-server", (_req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.json(oauthMetadata);
  });

  // RFC 9207 requires `iss` on every authorization response redirect.
  app.use("/authorize", (_req: Request, res: Response, next: NextFunction) => {
    const redirect = res.redirect.bind(res);

    // SAFETY: Express overloads redirect(url) and redirect(status, url); both pass through.
    res.redirect = ((...args: [string] | [number, string]) => {
      const status = args.length === 2 ? args[0] : undefined;
      // Express's redirect overloads end with the URL in either supported argument tuple.
      let url = args.length === 2 ? args[1] : args[0];

      try {
        const target = new URL(url, issuerUrl);

        // The SDK's own parameter errors redirect before the provider has
        // allow-listed the callback; never send a browser to an unlisted one.
        if (target.origin !== issuerUrl.origin && !redirectUriAllowed(target.href, config.oauth.allowedRedirectHosts)) {
          res.status(400).send("Invalid redirect URI");

          return res;
        }

        if (!target.searchParams.has("iss")) {
          target.searchParams.set("iss", issuerUrl.href);
          url = target.href;
        }
      } catch {
        // Leave non-URL targets unchanged.
      }

      return status === undefined ? redirect(url) : redirect(status, url);
    }) as Response["redirect"];

    next();
  });

  app.use(["/token", "/revoke"], express.urlencoded({
    extended: false,
    limit: OAUTH_BODY_LIMIT,
    inflate: false,
  }));
  app.use(["/token", "/revoke"], (req, _res, next) => {
    if (req.method === "POST" && isObjectValue(req.body)) {
      const credentials = oauthClientCredentialBodySchema.safeParse(req.body);

      if (credentials.success && credentials.data.client_secret) {
        // SAFETY: Express urlencoded parsed a mutable plain object above.
        (req.body as { client_secret?: string }).client_secret = hashClientSecret(credentials.data.client_secret);
      }
    }

    next();
  });

  app.use("/register", express.json({ limit: OAUTH_BODY_LIMIT, inflate: false }));
  app.use("/register", (req, res, next) => {
    if (req.method !== "POST") return next();

    const release = oauthProvider.reserveClientRegistration();

    if (release) {
      res.once("finish", release);
      res.once("close", release);

      return next();
    }

    res.setHeader("Access-Control-Allow-Origin", "*");
    logEvent(config.logging, "warn", "oauth_client_registration_limit", {
      clientCount: oauthProvider.authorizedClientCount(),
      limit: config.oauth.maxRegisteredClients ?? 100,
      ip: requestIp(req, config.logging.trustProxy),
    });
    res.status(429).json({
      error: "too_many_requests",
      error_description: "The OAuth client registration limit has been reached",
    });
  });

  app.use(
    mcpAuthRouter({
      provider: oauthProvider,
      issuerUrl,
      baseUrl: issuerUrl,
      resourceServerUrl,
      scopesSupported: config.oauth.scopes,
      resourceName: "DevSpace",
      clientRegistrationOptions: {
        clientSecretExpirySeconds: 0,
      },
    }),
  );

  app.get("/healthz", (_req, res) => {
    res.json({
      ok: true,
      name: "devspace",
      version: DEVSPACE_VERSION,
      revision: FORK_REVISION,
    });
  });

  if (config.uiEnabled) {
    app.options("/mcp-app-assets/{*asset}", (_req, res) => {
      setAssetHeaders(res);
      res.sendStatus(204);
    });

    const serveAsset = express.static(uiBuildDirectory(), {
      immutable: true,
      maxAge: "1y",
      fallthrough: false,
      setHeaders: setAssetHeaders,
    });

    // send reports a missing asset as a bare ENOENT; answer it as the 404 it is.
    app.use("/mcp-app-assets", (req, res, next) => {
      serveAsset(req, res, (error) => next(
        z.object({ code: z.literal("ENOENT") }).safeParse(error).success ? { status: 404 } : error,
      ));
    });

    if (workspaceActivity) {
      app.use(WORKSPACE_WEB_PATH, createWorkspaceWebRouter({
        config,
        activity: workspaceActivity,
        workspaces,
      }));
    }
  }

  const mcpJsonParser = express.json({ limit: MCP_JSON_BODY_LIMIT, inflate: false });

  app.all(["/mcp", "/mcp/"], async (req, res, next) => {
    const requestId = getLogContext()?.requestId;

    await new Promise<void>((resolve, reject) => {
      res.once("finish", resolve);
      res.once("close", resolve);
      bearerAuth(req, res, (error?: WireInput) => {
        if (error) reject(error);
        else resolve();
      });
    }).catch(next);

    if (res.headersSent || res.destroyed) return;

    if (!req.auth?.resource || !oauthProvider.isResourceAllowed(req.auth.resource)) {
      logEvent(config.logging, "warn", "auth_denied", {
        method: req.method,
        path: requestPath(req),
        reason: "invalid_oauth_resource",
        ...requestLogFields(req, config),
      });
      sendJsonRpcError(res, 401, -32001, "Unauthorized");

      return;
    }

    updateLogContext({ clientId: req.auth.clientId });

    if (req.method !== "POST") {
      res.setHeader("Allow", "POST");
      sendJsonRpcError(res, 405, -32000, "Method not allowed.");

      return;
    }

    if (!req.is("application/json")) {
      sendJsonRpcError(res, 415, -32000, "Unsupported Media Type: expected application/json.");

      return;
    }

    try {
      await runMiddleware(mcpJsonParser, req, res);
    } catch (error) {
      next(error);

      return;
    }

    logEvent(config.logging, "debug", "mcp_request", {
      requestId,
      method: req.method,
      protocolVersion: req.header("mcp-protocol-version"),
      mcpMethod: req.header("mcp-method"),
      mcpName: req.header("mcp-name"),
      ...rpcRequestLogFields(req.body),
    });

    if (!normalizeCachedWorkspaceArgument(req.body)) {
      // SAFETY: normalizeCachedWorkspaceArgument only fails on object JSON-RPC tool requests.
      const body = req.body as JsonObject;

      if (!Object.hasOwn(body, "id")) {
        res.status(202).end();

        return;
      }

      const id = isJsonString(body.id) || isJsonNumber(body.id) ? body.id : null;
      sendJsonRpcError(res, 400, -32602, "Conflicting workspaceId and workspace_id arguments", id);

      return;
    }

    try {
      await mcpNodeHandler(req, res, req.body);
    } catch (error) {
      logEvent(config.logging, "error", "mcp_request_error", {
        error: error instanceof Error ? error.message : String(error),
      });

      if (!res.headersSent) {
        sendJsonRpcError(res, 500, -32603, "Internal server error");
      }
    }
  });

  app.use((_req, res) => {
    res.status(404).json({ error: "Not found" });
  });

  app.use((error: Error, req: Request, res: Response, next: NextFunction) => {
    const status = httpErrorStatus(error);
    const level = status >= 500 ? "error" : status === 404 && !isKnownHttpPrefix(requestPath(req)) ? "debug" : "warn";

    logEvent(config.logging, level, "http_request_error", {
      method: req.method,
      path: requestPath(req),
      status,
      error: status >= 500
        ? (error instanceof Error ? error.stack ?? error.message : String(error))
        : (error instanceof Error ? error.message : String(error)),
    });

    if (res.headersSent) return next(error);

    if (status === 413) {
      res.setHeader("Connection", "close");
    }

    res.status(status).json({
      error: statusMessage(status),
    });
  });

  let closePromise: Promise<void> | undefined;

  return {
    app,
    config,
    localAgentProviders,
    close: () => {
      closePromise ??= (async () => {
        try {
          await mcpHandler.close();
        } catch (error) {
          logEvent(config.logging, "warn", "mcp_handler_close_failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        }

        await toolActivities.waitForIdle();
        await codeModeExecutions?.shutdown();
        await processSessions.shutdown();
        workspaceActivity?.close();
        oauthProvider.close();
        workspaceStore.close?.();
      })();

      return closePromise;
    },
  };
}

export function formatStartupBanner(
  config: ServerConfig,
  localAgentProviders: LocalAgentProviderStatus[],
  extra?: { bashDefaultTimeoutSeconds?: number; bashMaxTimeoutSeconds?: number },
): string {
  const listenUrl = `http://${config.host}:${config.port}/mcp`;

  if (config.logging.format === "json") {
    return JSON.stringify({
      ts: new Date().toISOString(),
      level: "info",
      event: "server_started",
      version: DEVSPACE_VERSION,
      revision: FORK_REVISION,
      listening: listenUrl,
      port: config.port,
      host: config.host,
      publicBaseUrl: config.publicBaseUrl,
      allowedRootsCount: config.allowedRoots.length,
      allowedHostsCount: config.allowedHosts.length,
      wildcardHostAllowed: config.allowedHosts.includes("*"),
      refreshTokenGraceSeconds: config.oauth.refreshTokenGraceSeconds ?? 0,
      uiEnabled: config.uiEnabled,
      codeMode: config.experimentalCodeMode,
      processes: config.processes,
      trustProxy: config.logging.trustProxy,
    });
  }

  const lines = [
    `devspace v${DEVSPACE_VERSION}-${FORK_REVISION} listening on ${listenUrl}`,
    `public base url: ${config.publicBaseUrl}`,
    `allowed roots: ${config.allowedRoots.join(", ")}`,
    `allowed hosts: ${config.allowedHosts.join(", ")}`,
    "auth: Owner password approval required",
  ];

  if (config.uiEnabled) {
    lines.push(`workspace pages: ${workspaceWebUrl(config)} (sign in with the owner password)`);
  }

  lines.push(`logging: ${config.logging.level} ${config.logging.format}`);
  lines.push(`code mode: ${config.experimentalCodeMode ? "enabled" : "disabled"}`);
  lines.push(`yield window: exec ${Math.round(config.processes.defaultExecYieldMs / 1_000)}s, poll ${Math.round(config.processes.defaultPollYieldMs / 1_000)}s, max ${Math.round(config.processes.maxYieldMs / 1_000)}s`);
  lines.push(`script timeout: ${Math.round(config.processes.maxScriptMs / 1_000)}s`);
  lines.push(`subagent providers: ${formatLocalAgentProviderStatusSummary(localAgentProviders)}`);

  const bashDefault = extra?.bashDefaultTimeoutSeconds ?? config.processes.defaultCommandTimeoutSeconds;
  const bashMax = extra?.bashMaxTimeoutSeconds ?? config.processes.maxCommandTimeoutSeconds;
  lines.push(`bash timeout: default ${bashDefault}s, max ${bashMax}s`);

  return lines.join("\n");
}

export async function startDevspaceServer(
  config = loadConfig(),
  extra?: { bashDefaultTimeoutSeconds?: number; bashMaxTimeoutSeconds?: number },
): Promise<void> {
  const { app, close, localAgentProviders } = createServer(config);

  const httpServer = app.listen(config.port, config.host, (error?: Error) => {
    if (error) {
      console.error(`devspace could not listen on ${config.host}:${config.port}: ${error.message}`);
      void close().finally(() => process.exit(1));

      return;
    }

    if (config.allowedHosts.includes("*")) {
      console.warn("warning: Host header allowlist is disabled because server.allowedHosts contains '*'");
    }

    console.log(formatStartupBanner(config, localAgentProviders, extra));
  });

  configureHttpServer(httpServer);

  let shuttingDown = false;

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await shutdownHttpServer(httpServer, close);
    process.exit(0);
  };

  const handleShutdown = () => {
    void shutdown().catch((error) => {
      console.error("devspace shutdown failed", error);
      process.exit(1);
    });
  };

  process.once("SIGINT", handleShutdown);
  process.once("SIGTERM", handleShutdown);
}

function requestLoggingMiddleware(config: ServerConfig) {
  return (req: Request, res: Response, next: NextFunction) => {
    const requestId = randomUUID();
    res.locals.requestId = requestId;
    const startedAt = performance.now();
    const path = requestPath(req);

    const shouldLogRequest = config.logging.requests
      && (config.logging.assets || !path.startsWith("/mcp-app-assets"));

    runWithLogContext({ requestId }, () => {
      const requestLogContext = getLogContext() ?? { requestId };
      let finished = false;
      let oauthError: string | undefined;
      let oauthErrorDescription: string | undefined;

      if (shouldLogRequest && isOAuthPath(path)) {
        const originalJson = res.json.bind(res);

        // SAFETY: Intercepts JSON responses only to capture non-secret error codes for logging.
        res.json = ((body: WireInput) => {
          if (res.statusCode >= 400) {
            const parsed = oauthJsonErrorBodySchema.safeParse(body);

            if (parsed.success) {
              oauthError = parsed.data.error.slice(0, 64);

              if (parsed.data.error_description) {
                oauthErrorDescription = parsed.data.error_description.slice(0, 160);
              }
            }
          }

          return originalJson(body);
        }) as Response["json"];
      }

      if (shouldLogRequest) {
        logEvent(config.logging, "debug", "http_request_start", {
          method: req.method,
          path,
          ...requestLogFields(req, config),
        });
      }

      res.on("finish", () => {
        finished = true;

        if (!shouldLogRequest) return;

        runWithLogContext(requestLogContext, () => {
          const level = httpRequestLogLevel(req.method, path, res.statusCode);

          logEvent(config.logging, level, "http_request", {
            method: req.method,
            path,
            status: res.statusCode,
            durationMs: Math.round(performance.now() - startedAt),
            ...requestLogFields(req, config),
            ...optionalFields(oauthError ? { oauthError } : undefined),
            ...optionalFields(oauthErrorDescription ? { oauthErrorDescription } : undefined),
            ...optionalFields(path === "/mcp" ? rpcRequestLogFields(req.body) : undefined),
          });
        });
      });

      res.on("close", () => {
        if (finished || !shouldLogRequest) return;

        runWithLogContext(requestLogContext, () => {
          logEvent(config.logging, "warn", "http_request_aborted", {
            method: req.method,
            path,
            headersSent: res.headersSent,
            ...optionalFields(res.headersSent ? { status: res.statusCode } : undefined),
            durationMs: Math.round(performance.now() - startedAt),
            ...requestLogFields(req, config),
            ...optionalFields(path === "/mcp" ? rpcRequestLogFields(req.body) : undefined),
          });
        });
      });

      next();
    });
  };
}

function hostHeaderValidationMiddleware(allowedHosts: readonly string[]) {
  const normalizedAllowed = new Set(
    allowedHosts.flatMap((entry) => {
      const normalized = normalizeHostCandidate(entry);

      return normalized ? [normalized] : [];
    }),
  );

  return (req: Request, res: Response, next: NextFunction) => {
    const rawHost = req.headers.host;

    if (!isJsonString(rawHost)) {
      res.status(403).json({ error: "Invalid Host header" });

      return;
    }

    const hostname = parseIncomingHostHeader(rawHost);

    if (!hostname || !normalizedAllowed.has(hostname)) {
      res.status(403).json({ error: "Invalid Host header" });

      return;
    }

    next();
  };
}

function normalizeHostCandidate(entry: string): string {
  const trimmed = entry.trim().toLowerCase();

  if (!trimmed) return "";

  if (trimmed === "::1" || trimmed === "[::1]") return "[::1]";

  if (trimmed.startsWith("[")) {
    const match = trimmed.match(/^(\[[^\]]+\])(?::\d+)?$/);

    return match ? match[1]! : trimmed;
  }

  // Raw IPv6 without brackets (more than one colon) gets bracketed to match Host headers.
  if (trimmed.indexOf(":") !== trimmed.lastIndexOf(":")) {
    return `[${trimmed}]`;
  }

  return trimmed.replace(/:\d+$/, "");
}

function parseIncomingHostHeader(header: string): string | undefined {
  const trimmed = header.trim().toLowerCase();

  if (!trimmed || /[\s,]/.test(trimmed)) return undefined;

  if (trimmed.startsWith("[")) {
    const match = trimmed.match(/^(\[[^\]]+\])(?::\d+)?$/);

    return match ? match[1] : undefined;
  }

  const match = trimmed.match(/^([^:\s/]+)(?::\d+)?$/);

  return match ? match[1] : undefined;
}

function runMiddleware(
  middleware: (req: Request, res: Response, next: NextFunction) => void,
  req: Request,
  res: Response,
): Promise<void> {
  return new Promise((resolve, reject) => {
    middleware(req, res, (error?: WireInput) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function isOAuthPath(path: string): boolean {
  return path === "/authorize" || path === "/token" || path === "/register" || path === "/revoke";
}

function isKnownHttpPrefix(path: string): boolean {
  return path === "/mcp"
    || path === "/healthz"
    || isOAuthPath(path)
    || path.startsWith("/.well-known/")
    || path.startsWith("/mcp-app-assets")
    || path.startsWith(WORKSPACE_WEB_PATH);
}

function httpRequestLogLevel(method: string, path: string, status: number): "error" | "warn" | "info" | "debug" {
  if (status >= 500) return "error";

  if (path === "/healthz" && status < 400) return "debug";

  if (method === "HEAD" && path === "/mcp" && (status === 401 || status === 405)) return "debug";

  if (method === "GET" && path === "/mcp" && status === 405) return "debug";

  if (status === 404 && !isKnownHttpPrefix(path)) return "debug";

  if (status === 401 || status === 403 || status === 429 || (status === 400 && (isOAuthPath(path) || path === "/mcp"))) {
    return "warn";
  }

  return "info";
}

function httpErrorStatus(error: Error): number {
  const parserStatus = bodyParserErrorStatus(error);

  if (parserStatus !== undefined) return parserStatus;

  const parsed = httpStatusErrorSchema.safeParse(error);

  if (parsed.success) {
    const code = parsed.data.statusCode ?? parsed.data.status;

    if (code !== undefined && code >= 400 && code < 500) return code;
  }

  return 500;
}

function statusMessage(status: number): string {
  switch (status) {
    case 400:
      return "Bad request";
    case 404:
      return "Not found";
    case 413:
      return "Payload too large";
    case 415:
      return "Unsupported Media Type";
    default:
      return status >= 400 && status < 500 ? "Client error" : "Internal server error";
  }
}

function sendJsonRpcError(
  res: Response,
  status: number,
  code: number,
  message: string,
  id: string | number | null = null,
): void {
  res.status(status).json({
    jsonrpc: "2.0",
    error: { code, message },
    id,
  });
}

// ChatGPT may retain the pre-snake_case workspace argument in cached tool calls.
function normalizeCachedWorkspaceArgument(body: WireInput): boolean {
  if (!body || !isObjectValue(body) || Array.isArray(body)) return true;
  // SAFETY: The surrounding checks or construction already match this type.
  const request = body as JsonObject;

  if (request.method !== "tools/call") return true;
  const params = request.params;

  if (!params || !isObjectValue(params) || Array.isArray(params)) return true;
  // SAFETY: The surrounding checks or construction already match this type.
  const args = (params as JsonObject).arguments;

  if (!args || !isObjectValue(args) || Array.isArray(args)) return true;
  // SAFETY: The surrounding checks or construction already match this type.
  const values = args as JsonObject;

  if (!Object.hasOwn(values, "workspaceId")) return true;

  if (Object.hasOwn(values, "workspace_id") && values.workspace_id !== values.workspaceId) {
    return false;
  }

  if (!Object.hasOwn(values, "workspace_id")) values.workspace_id = values.workspaceId;
  delete values.workspaceId;

  return true;
}

function requestLogFields(req: Request, config: ServerConfig): JsonObject {
  return {
    ip: requestIp(req, config.logging.trustProxy),
    host: req.header("host"),
    userAgent: req.header("user-agent"),
    origin: req.header("origin"),
    referer: refererOrigin(req.header("referer")),
    contentLength: req.header("content-length"),
  };
}

function refererOrigin(referer: string | undefined): string | undefined {
  if (!referer) return undefined;

  try {
    return new URL(referer).origin;
  } catch {
    return undefined;
  }
}

function rpcRequestLogFields(body: WireInput): JsonObject {
  if (!body || !isObjectValue(body) || Array.isArray(body)) return {};
  // SAFETY: The surrounding checks or construction already match this type.
  const request = body as { id?: unknown; method?: unknown };

  return {
    rpcId: isJsonString(request.id) ? request.id.slice(0, 128) : isJsonNumber(request.id) ? request.id : undefined,
    rpcMethod: isJsonString(request.method) ? request.method.slice(0, 128) : undefined,
  };
}

function bodyParserErrorStatus(error: Error): 400 | 413 | undefined {
  const parserError = httpStatusErrorSchema.safeParse(error);

  if (!parserError.success || !parserError.data.type) return undefined;

  if (parserError.data.type === "entity.too.large") return 413;

  if (/^(entity|request|encoding|charset)\./.test(parserError.data.type)) return 400;

  return undefined;
}

function nodeMcpResponse(response: globalThis.Response): globalThis.Response {
  const headers = new Headers(response.headers);

  // Connection is hop-by-hop state owned by Node's HTTP server.
  headers.delete("connection");
  headers.delete("keep-alive");
  headers.delete("transfer-encoding");

  return new globalThis.Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function isMainModule(): Promise<boolean> {
  if (!process.argv[1]) return false;

  const modulePath = await realpath(fileURLToPath(import.meta.url));
  const entrypointPath = await realpath(process.argv[1]);

  return modulePath === entrypointPath;
}

if (await isMainModule()) {
  await startDevspaceServer(loadConfig());
}

import { optionalFields } from "./json-value.js";
import type { JsonObject, WireInput } from "./json-value.js";
import { createHash } from "node:crypto";
import { Result, type Result as BetterResult } from "better-result";
import {
  AgentProviderUnavailableError,
  type AgentProviderError,
} from "./local-agent-errors.js";
import type {
  LocalAgentDriver,
  LocalAgentRunCallbacks,
  LocalAgentRunInput,
  LocalAgentRunResult,
  LocalAgentRuntime,
  LocalAgentRuntimeContext,
} from "./local-agent-runtime.js";
import type { LocalAgentDriverKind } from "./local-agent-provider.js";
import { canTransition, transition, type TransitionTable } from "./fsm.js";

const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 60_000;

export type PoolState = "open" | "closing" | "closed";

export type PoolEvent = "close" | "closed";

export const POOL_TRANSITIONS: TransitionTable<PoolState, PoolEvent> = {
  open: { close: "closing" },
  closing: { closed: "closed" },
  closed: {},
};

export type RuntimeEntryState = "creating" | "ready" | "draining" | "force_closing" | "closed";

export type RuntimeEntryEvent = "created" | "create_failed" | "drain" | "force_close" | "closed";

export const RUNTIME_ENTRY_TRANSITIONS: TransitionTable<RuntimeEntryState, RuntimeEntryEvent> = {
  creating: { created: "ready", create_failed: "closed", drain: "draining", force_close: "force_closing" },
  ready: { drain: "draining", force_close: "force_closing" },
  draining: { force_close: "force_closing", closed: "closed" },
  force_closing: { closed: "closed" },
  closed: {},
};

export type SessionEntryState = "active" | "idle" | "releasing";

export type SessionEntryEvent = "acquire" | "idle" | "release" | "release_failed";

export const SESSION_ENTRY_TRANSITIONS: TransitionTable<SessionEntryState, SessionEntryEvent> = {
  active: { idle: "idle", release: "releasing" },
  idle: { acquire: "active", release: "releasing" },
  releasing: { release_failed: "idle" },
};

function isEntryClosing(state: RuntimeEntryState): boolean {
  return state === "draining" || state === "force_closing" || state === "closed";
}

export interface LocalAgentRuntimePoolLogger {
  (level: "info" | "warn" | "error", event: string, fields: JsonObject): void;
}

interface RuntimeEntry {
  readonly key: string;
  readonly driver: LocalAgentDriver;
  readonly idleTimeoutMs: number;
  readonly sessionIdleTimeoutMs: number;
  readonly createPromise: Promise<BetterResult<LocalAgentRuntime, AgentProviderError>>;
  runtime?: LocalAgentRuntime;
  state: RuntimeEntryState;
  activeRuns: number;
  lastUsedAt: number;
  closePromise?: Promise<void>;
  shutdownRequested: boolean;
  idleTimer?: NodeJS.Timeout;
  readonly sessions: Map<string, SessionEntry>;
  readonly activeRunWaiters: Set<() => void>;
}

interface SessionEntry {
  state: SessionEntryState;
  activeRuns: number;
  lastUsedAt: number;
  releasePromise?: Promise<void>;
}

export interface LocalAgentRuntimePoolOptions {
  now?: () => number;
  logger?: LocalAgentRuntimePoolLogger;
  sessionIdleTimeoutMs?: number;
}

/**
 * Owns live provider resources, not logical agent identity. Acquisition is
 * single-flight per runtime key and an entry is removed before its close
 * begins, so a new caller can never race with a closing runtime.
 */
export class LocalAgentRuntimePool {
  private readonly entries = new Map<string, RuntimeEntry>();
  private readonly now: () => number;
  private readonly logger?: LocalAgentRuntimePoolLogger;
  private readonly sessionIdleTimeoutMs: number;
  private state: PoolState = "open";
  private closePromise?: Promise<void>;

  constructor(options: LocalAgentRuntimePoolOptions = {}) {
    this.now = options.now ?? Date.now;
    this.logger = options.logger;
    this.sessionIdleTimeoutMs = options.sessionIdleTimeoutMs ?? DEFAULT_SESSION_IDLE_TIMEOUT_MS;

    if (!Number.isFinite(this.sessionIdleTimeoutMs) || this.sessionIdleTimeoutMs < 0) {
      throw new Error("Local agent session idle timeout must be a non-negative finite duration.");
    }
  }

  async run(
    driver: LocalAgentDriver,
    context: LocalAgentRuntimeContext,
    input: LocalAgentRunInput,
    inputCallbacks?: LocalAgentRunCallbacks,
  ): Promise<BetterResult<LocalAgentRunResult, AgentProviderError>> {
    if (this.state !== "open") return Result.err(poolClosedError(driver, context));

    let acquired = await this.acquire(driver, context);

    if (acquired.isErr()) return acquired;
    let entry = acquired.value;
    let runtime = entry.runtime;

    if (!runtime) throw new Error("Local agent runtime was created without a runtime.");

    if (!runtime.isAlive()) {
      await this.discardRuntime(entry, driver.provider, "runtime_not_alive");
      acquired = await this.acquire(driver, context);

      if (acquired.isErr()) return acquired;
      entry = acquired.value;
      runtime = entry.runtime;

      if (!runtime || !runtime.isAlive()) {
        await this.discardRuntime(entry, driver.provider, "runtime_not_alive");

        return Result.err(new AgentProviderUnavailableError({
          code: "PROVIDER_UNAVAILABLE",
          provider: driver.provider,
          agentId: context.agentId,
          operation: "acquire_runtime",
          retryable: true,
          message: "Local agent runtime exited during startup.",
        }));
      }
    }

    this.clearIdleTimer(entry);
    entry.activeRuns += 1;
    const sessionIds = new Set<string>();

    const reserveSession = async (providerSessionId: string): Promise<AgentProviderError | undefined> => {
      if (!providerSessionId || sessionIds.has(providerSessionId)) return undefined;

      while (true) {
        const existing = entry.sessions.get(providerSessionId);

        if (existing?.state === "releasing" && existing.releasePromise) {
          await existing.releasePromise;
          continue;
        }

        if (isEntryClosing(entry.state)) return poolClosedError(driver, context);
        const session: SessionEntry = existing ?? { state: "idle", activeRuns: 0, lastUsedAt: this.now() };

        if (session.state === "idle") {
          session.state = transition(SESSION_ENTRY_TRANSITIONS, session.state, "acquire", "SessionEntry");
        }

        sessionIds.add(providerSessionId);
        session.activeRuns += 1;
        session.lastUsedAt = this.now();
        entry.sessions.set(providerSessionId, session);

        return undefined;
      }
    };

    const callbacks: LocalAgentRunCallbacks = {
      onSessionId: async (providerSessionId) => {
        const reservationError = await reserveSession(providerSessionId);

        if (reservationError) throw reservationError;
        await inputCallbacks?.onSessionId?.(providerSessionId);
      },
      ...optionalFields(inputCallbacks?.onEvent ? { onEvent: inputCallbacks.onEvent } : undefined),
      ...optionalFields(inputCallbacks?.onSandboxFallback ? { onSandboxFallback: inputCallbacks.onSandboxFallback } : undefined),
    };

    const startedAt = this.now();

    try {
      const inputReservationError = await reserveSession(input.providerSessionId ?? "");

      if (inputReservationError) return Result.err(inputReservationError);
      const result = await runtime.run(input, callbacks);

      if (result.isErr()) {
        if (!runtime.isAlive()) {
          try {
            await this.removeAndClose(entry, "runtime_crashed");
          } catch (cleanupError) {
            this.log("warn", "harness_runtime_close_failed", {
              provider: driver.provider,
              runtimeKeyHash: hashRuntimeKey(entry.key),
              reason: "runtime_crashed",
              error: errorMessage(cleanupError),
            });
          }

          this.log("warn", "harness_runtime_crashed", {
            provider: driver.provider,
            runtimeKeyHash: hashRuntimeKey(entry.key),
            agentId: context.agentId,
            providerSessionIdPrefix: input.providerSessionId?.slice(0, 8),
            durationMs: Math.max(0, Math.round(this.now() - startedAt)),
            error: result.error.message,
          });
        }

        return result;
      }

      const outputReservationError = await reserveSession(result.value.providerSessionId ?? "");

      if (outputReservationError) {
        this.log("warn", "harness_session_reservation_failed", {
          provider: driver.provider,
          runtimeKeyHash: hashRuntimeKey(entry.key),
          agentId: context.agentId,
          error: outputReservationError.message,
        });
      }

      return result;
    } catch (error) {
      if (!runtime.isAlive()) {
        try {
          await this.removeAndClose(entry, "runtime_crashed");
        } catch (cleanupError) {
          this.log("warn", "harness_runtime_close_failed", {
            provider: driver.provider,
            runtimeKeyHash: hashRuntimeKey(entry.key),
            reason: "runtime_crashed",
            error: errorMessage(cleanupError),
          });
        }

        this.log("warn", "harness_runtime_crashed", {
          provider: driver.provider,
          runtimeKeyHash: hashRuntimeKey(entry.key),
          agentId: context.agentId,
          providerSessionIdPrefix: input.providerSessionId?.slice(0, 8),
          durationMs: Math.max(0, Math.round(this.now() - startedAt)),
          error: errorMessage(error),
        });
      }

      throw error;
    } finally {
      for (const providerSessionId of sessionIds) {
        const session = entry.sessions.get(providerSessionId);

        if (!session) continue;
        session.activeRuns = Math.max(0, session.activeRuns - 1);

        if (session.activeRuns === 0 && canTransition(SESSION_ENTRY_TRANSITIONS, session.state, "idle")) {
          session.state = transition(SESSION_ENTRY_TRANSITIONS, session.state, "idle", "SessionEntry");
        }

        session.lastUsedAt = this.now();
      }

      entry.activeRuns -= 1;

      if (entry.activeRuns === 0) {
        for (const resolve of entry.activeRunWaiters) resolve();
        entry.activeRunWaiters.clear();
      }

      entry.lastUsedAt = this.now();

      if (entry.activeRuns === 0 && entry.state === "ready") this.scheduleIdleClose(entry);
    }
  }

  private async discardRuntime(
    entry: RuntimeEntry,
    provider: LocalAgentDriverKind,
    reason: string,
  ): Promise<void> {
    try {
      await this.removeAndClose(entry, reason);
    } catch (error) {
      this.log("warn", "harness_runtime_close_failed", {
        provider,
        runtimeKeyHash: hashRuntimeKey(entry.key),
        reason,
        error: errorMessage(error),
      });
    }
  }

  /** Evict entries whose runtime has been idle beyond their driver's TTL. */
  async evictIdle(now = this.now()): Promise<void> {
    const evictions: Promise<void>[] = [];

    for (const entry of this.entries.values()) {
      if (entry.state !== "ready" || !entry.runtime) continue;
      await this.releaseIdleSessions(entry, now);

      if (entry.activeRuns === 0 && now - entry.lastUsedAt >= entry.idleTimeoutMs) {
        evictions.push(this.removeAndClose(entry, "idle_timeout"));
      }
    }

    await Promise.all(evictions);
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;

    if (canTransition(POOL_TRANSITIONS, this.state, "close")) {
      this.state = transition(POOL_TRANSITIONS, this.state, "close", "LocalAgentRuntimePool");
    }

    const entries = Array.from(this.entries.values());
    this.entries.clear();
    this.closePromise = Promise.allSettled(entries.map((entry) => this.closeEntry(entry, "server_shutdown")))
      .then(() => {
        if (canTransition(POOL_TRANSITIONS, this.state, "closed")) {
          this.state = transition(POOL_TRANSITIONS, this.state, "closed", "LocalAgentRuntimePool");
        }
      });

    return this.closePromise;
  }

  get size(): number {
    return this.entries.size;
  }

  private async acquire(
    driver: LocalAgentDriver,
    context: LocalAgentRuntimeContext,
  ): Promise<BetterResult<RuntimeEntry, AgentProviderError>> {
    const key = runtimePoolKey(driver, context);

    while (true) {
      const existing = this.entries.get(key);

      if (existing && !isEntryClosing(existing.state)) {
        if (!existing.runtime || existing.runtime.isAlive()) {
          this.clearIdleTimer(existing);

          if (existing.runtime) {
            this.log("info", "harness_runtime_reused", {
              provider: driver.provider,
              runtimeKeyHash: hashRuntimeKey(key),
              agentId: context.agentId,
            });
          }

          const created = await existing.createPromise;

          if (created.isErr()) return created;

          if (
            this.state === "open" &&
            existing.state === "ready" &&
            this.entries.get(key) === existing &&
            existing.runtime?.isAlive()
          ) {
            return Result.ok(existing);
          }
        }

        await this.removeAndClose(existing, "runtime_not_alive");
        continue;
      }

      if (this.state !== "open") return Result.err(poolClosedError(driver, context));

      let entry!: RuntimeEntry;

      const createPromise = Promise.resolve()
        .then(() => driver.createRuntime(context))
        .then((result) => {
          if (result.isErr()) {
            if (canTransition(RUNTIME_ENTRY_TRANSITIONS, entry.state, "create_failed")) {
              entry.state = transition(RUNTIME_ENTRY_TRANSITIONS, entry.state, "create_failed", "RuntimeEntry");
            }

            if (this.entries.get(key) === entry) this.entries.delete(key);

            return result;
          }

          const runtime = result.value;
          entry.runtime = runtime;
          entry.lastUsedAt = this.now();

          if (canTransition(RUNTIME_ENTRY_TRANSITIONS, entry.state, "created")) {
            entry.state = transition(RUNTIME_ENTRY_TRANSITIONS, entry.state, "created", "RuntimeEntry");
          }

          this.log("info", "harness_runtime_started", {
            provider: driver.provider,
            runtimeKeyHash: hashRuntimeKey(key),
            agentId: context.agentId,
          });

          return result;
        })
        .catch((error) => {
          if (canTransition(RUNTIME_ENTRY_TRANSITIONS, entry.state, "create_failed")) {
            entry.state = transition(RUNTIME_ENTRY_TRANSITIONS, entry.state, "create_failed", "RuntimeEntry");
          }

          if (this.entries.get(key) === entry) this.entries.delete(key);
          throw error;
        });

      entry = {
        key,
        driver,
        idleTimeoutMs: driver.runtimePolicy.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
        sessionIdleTimeoutMs: driver.runtimePolicy.sessionIdleTimeoutMs ?? this.sessionIdleTimeoutMs,
        createPromise,
        state: "creating",
        activeRuns: 0,
        lastUsedAt: this.now(),
        shutdownRequested: false,
        sessions: new Map(),
        activeRunWaiters: new Set(),
      };
      this.entries.set(key, entry);
      const created = await createPromise;

      if (created.isErr()) return created;

      if (this.state !== "open" || entry.state !== "ready" || this.entries.get(key) !== entry) {
        await this.closeEntry(entry, "pool_shutdown_during_creation");

        return Result.err(poolClosedError(driver, context));
      }

      return Result.ok(entry);
    }
  }

  private scheduleIdleClose(entry: RuntimeEntry): void {
    this.clearIdleTimer(entry);

    if (!Number.isFinite(entry.idleTimeoutMs) || entry.idleTimeoutMs <= 0) return;
    entry.idleTimer = setTimeout(() => {
      void this.evictIdle().catch((error) => {
        this.log("warn", "harness_runtime_close_failed", {
          provider: entry.driver.provider,
          runtimeKeyHash: hashRuntimeKey(entry.key),
          reason: "idle_timeout",
          error: errorMessage(error),
        });
      });
    }, entry.idleTimeoutMs);
    entry.idleTimer.unref();
  }

  private clearIdleTimer(entry: RuntimeEntry): void {
    if (!entry.idleTimer) return;
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
  }

  private async removeAndClose(entry: RuntimeEntry, reason: string): Promise<void> {
    if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
    await this.closeEntry(entry, reason);
  }

  private async closeEntry(entry: RuntimeEntry, reason: string): Promise<void> {
    const force = reason === "server_shutdown" || reason === "runtime_crashed" || reason === "runtime_not_alive";

    if (reason === "server_shutdown") entry.shutdownRequested = true;

    if (entry.closePromise) {
      if (force && canTransition(RUNTIME_ENTRY_TRANSITIONS, entry.state, "force_close")) {
        entry.state = transition(RUNTIME_ENTRY_TRANSITIONS, entry.state, "force_close", "RuntimeEntry");

        for (const resolve of entry.activeRunWaiters) resolve();
        entry.activeRunWaiters.clear();
      }

      return entry.closePromise;
    }

    const event: RuntimeEntryEvent = force ? "force_close" : "drain";

    if (canTransition(RUNTIME_ENTRY_TRANSITIONS, entry.state, event)) {
      entry.state = transition(RUNTIME_ENTRY_TRANSITIONS, entry.state, event, "RuntimeEntry");
    }

    this.clearIdleTimer(entry);
    entry.closePromise = (async () => {
      try {
        let runtime: LocalAgentRuntime | undefined;

        try {
          const created = await entry.createPromise;

          if (created.isErr()) return;
          runtime = created.value;
        } catch {
          return;
        }

        if (!runtime) return;

        if (entry.state === "draining") {
          await this.waitForNoActiveRuns(entry);
        }

        if (entry.shutdownRequested) {
          // Shutdown is terminal for the provider runtime. Closing it first
          // aborts stuck turns and avoids waiting forever before process cleanup.
          // Do not start new individual releases here: that would race an active
          // turn, and the provider runtime owns their final cleanup. Existing
          // idle-release work is awaited so provider cleanup never overlaps it.
          await this.waitForSessionReleases(entry);

          try {
            await runtime.close();
            this.log("info", "harness_runtime_closed", {
              provider: entry.driver.provider,
              runtimeKeyHash: hashRuntimeKey(entry.key),
              reason: "server_shutdown",
            });
          } catch (error) {
            this.log("warn", "harness_runtime_close_failed", {
              provider: entry.driver.provider,
              runtimeKeyHash: hashRuntimeKey(entry.key),
              reason: "server_shutdown",
              error: errorMessage(error),
            });
          }

          entry.sessions.clear();

          return;
        }

        await this.releaseSessions(entry, runtime, reason);

        try {
          await runtime.close();
          this.log("info", "harness_runtime_closed", {
            provider: entry.driver.provider,
            runtimeKeyHash: hashRuntimeKey(entry.key),
            reason,
          });
        } catch (error) {
          this.log("warn", "harness_runtime_close_failed", {
            provider: entry.driver.provider,
            runtimeKeyHash: hashRuntimeKey(entry.key),
            reason,
            error: errorMessage(error),
          });
          throw error;
        }
      } finally {
        if (canTransition(RUNTIME_ENTRY_TRANSITIONS, entry.state, "closed")) {
          entry.state = transition(RUNTIME_ENTRY_TRANSITIONS, entry.state, "closed", "RuntimeEntry");
        }
      }
    })();

    return entry.closePromise;
  }

  private async releaseIdleSessions(entry: RuntimeEntry, now: number): Promise<void> {
    const releases: Promise<void>[] = [];

    for (const [providerSessionId, session] of entry.sessions) {
      if (session.state !== "idle" || now - session.lastUsedAt < entry.sessionIdleTimeoutMs) continue;
      releases.push(this.releaseSession(entry, providerSessionId));
    }

    await Promise.all(releases);
  }

  private async releaseSessions(
    entry: RuntimeEntry,
    runtime: LocalAgentRuntime,
    reason: string,
  ): Promise<void> {
    const releases = Array.from(entry.sessions.keys()).map((providerSessionId) =>
      this.releaseSession(entry, providerSessionId, runtime, reason));

    await Promise.all(releases);
    entry.sessions.clear();
  }

  private async releaseSession(
    entry: RuntimeEntry,
    providerSessionId: string,
    runtime = entry.runtime,
    reason = "idle_timeout",
  ): Promise<void> {
    const session = entry.sessions.get(providerSessionId);

    if (!runtime || !session) return;

    if (isEntryClosing(entry.state) && reason === "idle_timeout") return;

    if (session.state === "releasing" && session.releasePromise) return session.releasePromise;

    if (!canTransition(SESSION_ENTRY_TRANSITIONS, session.state, "release")) return;
    session.state = transition(SESSION_ENTRY_TRANSITIONS, session.state, "release", "SessionEntry");

    const releasePromise = (async () => {
      try {
        await runtime.releaseSession(providerSessionId);

        if (entry.sessions.get(providerSessionId) === session && session.activeRuns === 0) {
          entry.sessions.delete(providerSessionId);
        }
      } catch (error) {
        this.log("warn", "harness_session_release_failed", {
          provider: entry.driver.provider,
          runtimeKeyHash: hashRuntimeKey(entry.key),
          providerSessionIdPrefix: providerSessionId.slice(0, 8),
          reason,
          error: errorMessage(error),
        });
      }
    })();

    session.releasePromise = releasePromise;

    try {
      await releasePromise;
    } finally {
      if (entry.sessions.get(providerSessionId) === session) {
        session.releasePromise = undefined;

        if (session.activeRuns === 0 && canTransition(SESSION_ENTRY_TRANSITIONS, session.state, "release_failed")) {
          session.state = transition(SESSION_ENTRY_TRANSITIONS, session.state, "release_failed", "SessionEntry");
        }
      }
    }
  }

  private async waitForNoActiveRuns(entry: RuntimeEntry): Promise<void> {
    if (entry.activeRuns === 0) return;
    await new Promise<void>((resolve) => entry.activeRunWaiters.add(resolve));
  }

  private async waitForSessionReleases(entry: RuntimeEntry): Promise<void> {
    const releases = Array.from(entry.sessions.values())
      .map((session) => session.releasePromise)
      .filter((release): release is Promise<void> => Boolean(release));

    await Promise.all(releases);
  }

  private log(
    level: "info" | "warn" | "error",
    event: string,
    fields: JsonObject,
  ): void {
    this.logger?.(level, event, fields);
  }
}

function runtimePoolKey(driver: LocalAgentDriver, context: LocalAgentRuntimeContext): string {
  const policy = driver.runtimePolicy;

  const parts: Array<string | undefined> = [
    context.providerInstanceId,
    policy.scope,
  ];

  switch (policy.scope) {
    case "instance":
      break;
    case "workspace":
      parts.push(context.workspaceRoot);
      break;
    case "agent":
      parts.push(context.agentId);
      break;
  }

  switch (policy.authority ?? "none") {
    case "none":
      break;
    case "write_mode":
      parts.push(context.writeMode ?? "allowed");
      break;
    case "full_access_boundary":
      parts.push(context.writeMode === "full_access" ? "full_access" : "restricted");
      break;
  }

  return JSON.stringify(parts);
}

function poolClosedError(
  driver: LocalAgentDriver,
  context: LocalAgentRuntimeContext,
): AgentProviderUnavailableError {
  return new AgentProviderUnavailableError({
    code: "PROVIDER_UNAVAILABLE",
    provider: driver.provider,
    agentId: context.agentId,
    operation: "acquire_runtime",
    retryable: true,
    message: "Local agent runtime pool is closed.",
  });
}

function hashRuntimeKey(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 12);
}

function errorMessage(error: WireInput): string {
  return error instanceof Error ? error.message : String(error);
}

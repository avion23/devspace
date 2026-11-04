import { isObjectValue, type WireInput } from "./json-value.js";
import { openSqlite, type SqliteDatabase } from "./db/sqlite.js";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join, resolve } from "node:path";

export const LOCAL_AGENT_DAEMON_PROTOCOL_VERSION = 9;
export const LOCAL_AGENT_DAEMON_SOCKET_NAME = "agentd.sock";
export const LOCAL_AGENT_DAEMON_PID_NAME = "agentd.pid";
export const LOCAL_AGENT_DAEMON_LOCK_NAME = "agentd.lock";
export const LOCAL_AGENT_DAEMON_SECRET_NAME = "agentd.secret";
export const LOCAL_AGENT_DAEMON_LOG_NAME = "agentd.log";

export interface LocalAgentDaemonPaths {
  stateDir: string;
  socketPath: string;
  pidPath: string;
  lockPath: string;
  secretPath: string;
  logPath: string;
  endpoint: string;
}

export function localAgentDaemonPaths(
  stateDir: string,
  platform: NodeJS.Platform = process.platform,
): LocalAgentDaemonPaths {
  const resolvedStateDir = resolve(stateDir);
  const socketPath = join(resolvedStateDir, LOCAL_AGENT_DAEMON_SOCKET_NAME);

  return {
    stateDir: resolvedStateDir,
    socketPath,
    pidPath: join(resolvedStateDir, LOCAL_AGENT_DAEMON_PID_NAME),
    lockPath: join(resolvedStateDir, LOCAL_AGENT_DAEMON_LOCK_NAME),
    secretPath: join(resolvedStateDir, LOCAL_AGENT_DAEMON_SECRET_NAME),
    logPath: join(resolvedStateDir, LOCAL_AGENT_DAEMON_LOG_NAME),
    endpoint: platform === "win32"
      ? `\\\\.\\pipe\\devspace-agentd-${hashStateDir(resolvedStateDir)}`
      : socketPath,
  };
}

export function ensureLocalAgentDaemonStateDir(stateDir: string): void {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  chmodSync(stateDir, 0o700);
}

export class LocalAgentDaemonAlreadyRunningError extends Error {
  readonly code = "DAEMON_ALREADY_RUNNING" as const;

  constructor(readonly pid?: number) {
    super(pid ? `Local agent daemon is already running (pid ${pid}).` : "Local agent daemon is already running.");
    this.name = "LocalAgentDaemonAlreadyRunningError";
  }
}

export class LocalAgentDaemonLock {
  private ownership?: SqliteDatabase;

  constructor(readonly paths: LocalAgentDaemonPaths) {}

  /**
   * Ownership is an exclusive transaction on a database at a stable path:
   * SQLite's OS lock serializes contenders and is released by the kernel if
   * the owner crashes, so recovery never depends on PID liveness checks.
   * The PID files stay as diagnostics and for older clients.
   */
  acquire(): void {
    if (this.ownership) throw new LocalAgentDaemonAlreadyRunningError(process.pid);
    ensureLocalAgentDaemonStateDir(this.paths.stateDir);
    const ownershipPath = `${this.paths.lockPath}.sqlite`;
    const ownership = openSqlite(ownershipPath, { timeout: 0 });

    try {
      chmodSync(ownershipPath, 0o600);
      ownership.exec("begin exclusive");
      this.publish();
      this.ownership = ownership;
    } catch (error) {
      if (isSqliteBusy(error)) throw new LocalAgentDaemonAlreadyRunningError(readDaemonPid(this.paths.lockPath));

      throw error;
    } finally {
      if (this.ownership !== ownership) ownership.close();
    }
  }

  private publish(): void {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const temporaryPath = `${this.paths.lockPath}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
      let published = false;

      try {
        writeFileSecure(temporaryPath, `${process.pid}\n`);
        // Publish the owner record atomically. An empty lock must never be
        // visible to stale-lock recovery between create and write.
        linkSync(temporaryPath, this.paths.lockPath);
        published = true;
        rmSync(temporaryPath, { force: true });
        chmodSync(this.paths.lockPath, 0o600);
        writeFileSecure(this.paths.pidPath, `${process.pid}\n`);

        return;
      } catch (error) {
        rmSync(temporaryPath, { force: true });

        if (published && readDaemonPid(this.paths.lockPath) === process.pid) {
          rmSync(this.paths.lockPath, { force: true });
        }

        if (!isFileExistsError(error)) throw error;
        const pid = readDaemonPid(this.paths.lockPath);

        if (pid !== undefined && isProcessAlive(pid)) {
          throw new LocalAgentDaemonAlreadyRunningError(pid);
        }

        if (pid === undefined) {
          // An undecodable lock may belong to a process that has not finished
          // publishing its owner record. Refuse to delete it automatically.
          throw new LocalAgentDaemonAlreadyRunningError();
        }

        // The exclusive transaction is held, so no contender can replace the
        // dead owner's record between the read above and this removal.
        rmSync(this.paths.lockPath, { force: true });
      }
    }

    throw new LocalAgentDaemonAlreadyRunningError(readDaemonPid(this.paths.lockPath));
  }

  release(): void {
    const ownership = this.ownership;

    if (!ownership) return;
    this.ownership = undefined;

    try {
      if (readDaemonPid(this.paths.pidPath) === process.pid) {
        rmSync(this.paths.pidPath, { force: true });
      }

      if (readDaemonPid(this.paths.lockPath) === process.pid) {
        rmSync(this.paths.lockPath, { force: true });
      }
    } finally {
      ownership.close();
    }
  }
}

function isSqliteBusy(error: WireInput): boolean {
  // SAFETY: node:sqlite errors carry SQLite's numeric result code as errcode.
  return isObjectValue(error) && (error as { errcode?: unknown }).errcode === SQLITE_BUSY;
}

const SQLITE_BUSY = 5;

export function ensureLocalAgentDaemonSecret(paths: LocalAgentDaemonPaths): string {
  ensureLocalAgentDaemonStateDir(paths.stateDir);

  try {
    const secret = readFileSync(paths.secretPath, "utf8").trim();

    if (isDaemonSecret(secret)) return secret;
  } catch {
    // Create the secret below.
  }

  const secret = randomBytes(32).toString("hex");

  try {
    const fileDescriptor = openSync(paths.secretPath, "wx", 0o600);

    try {
      writeSync(fileDescriptor, `${secret}\n`);
      chmodSync(paths.secretPath, 0o600);

      return secret;
    } finally {
      closeSync(fileDescriptor);
    }
  } catch (error) {
    if (!isFileExistsError(error)) throw error;
    const existing = readFileSync(paths.secretPath, "utf8").trim();

    if (!isDaemonSecret(existing)) throw new Error("Local agent daemon secret is invalid.");

    return existing;
  }
}

export function readLocalAgentDaemonSecret(paths: LocalAgentDaemonPaths): string | undefined {
  try {
    const secret = readFileSync(paths.secretPath, "utf8").trim();

    return isDaemonSecret(secret) ? secret : undefined;
  } catch {
    return undefined;
  }
}

export function removeLocalAgentDaemonFiles(paths: LocalAgentDaemonPaths): void {
  rmSync(paths.pidPath, { force: true });

  if (process.platform !== "win32") rmSync(paths.socketPath, { force: true });
}

export function readDaemonPid(pidPath: string): number | undefined {
  try {
    const value = readFileSync(pidPath, "utf8").trim();

    if (!/^\d+$/.test(value)) return undefined;
    const pid = Number(value);

    return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    // SAFETY: The surrounding checks or construction already match this type.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function writeFileSecure(path: string, content: string): void {
  const fileDescriptor = openSync(path, "w", 0o600);

  try {
    writeSync(fileDescriptor, content);
    chmodSync(path, 0o600);
  } finally {
    closeSync(fileDescriptor);
  }
}

function isFileExistsError(error: WireInput): boolean {
  // SAFETY: The surrounding checks or construction already match this type.
  return (error as NodeJS.ErrnoException).code === "EEXIST";
}

function isDaemonSecret(secret: string): boolean {
  return /^[0-9a-f]{64}$/i.test(secret);
}

function hashStateDir(stateDir: string): string {
  return createHash("sha256").update(stateDir).digest("hex").slice(0, 24);
}

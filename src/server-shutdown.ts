export interface ClosableHttpServer {
  close(callback: (error?: Error) => void): void;
  closeIdleConnections?(): void;
  closeAllConnections?(): void;
}

const DEFAULT_SHUTDOWN_DEADLINE_MS = 15_000;

export async function shutdownHttpServer(
  httpServer: ClosableHttpServer,
  closeApplication: () => Promise<void>,
  deadlineMs = DEFAULT_SHUTDOWN_DEADLINE_MS,
): Promise<void> {
  const httpClosed = new Promise<void>((resolve, reject) => {
    httpServer.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });

  httpServer.closeIdleConnections?.();

  let deadlineTimer: NodeJS.Timeout | undefined;
  let timedOut = false;

  const deadline = new Promise<"timeout">((resolve) => {
    deadlineTimer = setTimeout(() => {
      timedOut = true;
      resolve("timeout");
    }, deadlineMs);
    deadlineTimer.unref();
  });

  try {
    await Promise.race([closeApplication(), deadline]);
    httpServer.closeIdleConnections?.();
    httpServer.closeAllConnections?.();

    if (timedOut) return;

    await Promise.race([httpClosed, deadline]);
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
  }
}

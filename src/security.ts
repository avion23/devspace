import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Request } from "express";

export const CLIENT_SECRET_HASH_PREFIX = "sha256:";
const UNPREFIXED_SHA256_BASE64URL_RE = /^[A-Za-z0-9_-]{43}$/;

export function sha256Base64Url(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("base64url");
}

export function hashClientSecret(secret: string): string {
  return `${CLIENT_SECRET_HASH_PREFIX}${sha256Base64Url(secret)}`;
}

export function isHashedClientSecret(value: string): boolean {
  return value.startsWith(CLIENT_SECRET_HASH_PREFIX);
}

export function isUnprefixedSha256Base64Url(value: string): boolean {
  return UNPREFIXED_SHA256_BASE64URL_RE.test(value);
}

/**
 * Compares two secrets in constant time by hashing both inputs to fixed-width
 * SHA-256 digests so string length never leaks via timing.
 */
export function safeStringEqual(left: string, right: string): boolean {
  const leftDigest = createHash("sha256").update(left, "utf8").digest();
  const rightDigest = createHash("sha256").update(right, "utf8").digest();

  return timingSafeEqual(leftDigest, rightDigest);
}

export function htmlEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function parseOriginHeader(value: string | undefined): string | undefined {
  if (!value || value === "null") return undefined;

  try {
    const parsed = new URL(value);

    return parsed.origin === "null" ? undefined : parsed.origin;
  } catch {
    return undefined;
  }
}

export function isSameOriginPost(req: Request, publicBaseUrl?: string): boolean {
  const originHeader = req.get("origin");
  const refererHeader = req.get("referer");

  const sourceOrigin = originHeader !== undefined
    ? parseOriginHeader(originHeader)
    : parseOriginHeader(refererHeader);

  if (!sourceOrigin) return false;

  const allowedOrigins = new Set<string>();
  const host = req.get("host");

  if (host) {
    const scheme = req.secure ? "https" : "http";

    try {
      allowedOrigins.add(new URL(`${scheme}://${host}`).origin);
    } catch {
      // Ignore malformed Host headers when collecting local origin candidates.
    }
  }

  if (publicBaseUrl) {
    try {
      allowedOrigins.add(new URL(publicBaseUrl).origin);
    } catch {
      // Ignore invalid configured publicBaseUrl; validated elsewhere.
    }
  }

  return allowedOrigins.has(sourceOrigin);
}

export function writePrivateFileAtomic(
  filePath: string,
  source: string,
  options: { dirMode?: number; fileMode?: number; tightenDir?: boolean } = {},
): void {
  const dirMode = options.dirMode ?? 0o700;
  const fileMode = options.fileMode ?? 0o600;
  const directory = dirname(filePath);

  mkdirSync(directory, { recursive: true, mode: dirMode });

  if (options.tightenDir) {
    chmodSync(directory, dirMode);
  }

  const temporaryPath = join(
    directory,
    `.${basename(filePath)}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
  );

  try {
    writeFileSync(temporaryPath, source, { mode: fileMode, flag: "wx" });
    chmodSync(temporaryPath, fileMode);
    renameSync(temporaryPath, filePath);
    chmodSync(filePath, fileMode);
  } catch (error) {
    rmSync(temporaryPath, { force: true });
    throw error;
  }
}

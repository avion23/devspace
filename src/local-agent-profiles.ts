import { isObjectValue, isJsonString } from "./json-value.js";
import type { JsonObject, WireInput } from "./json-value.js";
import { existsSync, realpathSync } from "node:fs";
import { constants } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import type { AgentConfig } from "./config.js";
import type { LocalAgentProviderInstanceId } from "./local-agent-provider.js";
import { isPathInsideRoot } from "./roots.js";

export interface LocalAgentProfile {
  name: string;
  description: string;
  provider: LocalAgentProviderInstanceId;
  model?: string;
  effort?: string;
  filePath: string;
  body: string;
  disabled: boolean;
}

export interface LocalAgentProfileSummary {
  name: string;
  description: string;
  provider: LocalAgentProviderInstanceId;
  model?: string;
  effort?: string;
}

interface ParsedFrontmatter {
  frontmatter: JsonObject;
  body: string;
}

const FRONTMATTER_DELIMITER = "---";
const MAX_PROFILE_BYTES = 1024 * 1024;

class ProfileTooLargeError extends Error {}

export async function loadLocalAgentProfiles(
  config: Pick<AgentConfig, "devspaceAgentsDir" | "subagents">,
  workspaceRoot: string,
  options: { includeDisabled?: boolean } = {},
): Promise<LocalAgentProfile[]> {
  if (!config.subagents.enabled) return [];

  const workspaceBoundary = safeRealpath(workspaceRoot);

  const profileDirs: Array<{ directory: string; canonicalBoundary?: string }> = [
    { directory: config.devspaceAgentsDir, canonicalBoundary: safeRealpath(config.devspaceAgentsDir) },
    { directory: join(workspaceRoot, ".devspace", "agents"), canonicalBoundary: workspaceBoundary },
  ];

  const profilesByName = new Map<string, LocalAgentProfile>();

  for (const { directory, canonicalBoundary } of profileDirs) {
    for (const profile of await loadProfilesFromDirectory(directory, canonicalBoundary)) {
      profilesByName.set(profile.name, profile);
    }
  }

  return Array.from(profilesByName.values())
    .filter((profile) => options.includeDisabled || !profile.disabled)
    .sort((a, b) => a.name.localeCompare(b.name));
}

function safeRealpath(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

async function loadProfilesFromDirectory(
  directory: string,
  canonicalBoundary: string | undefined,
): Promise<LocalAgentProfile[]> {
  const resolvedDirectory = resolve(directory);

  if (!existsSync(resolvedDirectory)) return [];

  const canonicalDirectory = safeRealpath(resolvedDirectory);

  if (!canonicalDirectory) return [];

  if (canonicalBoundary && !isPathInsideRoot(canonicalDirectory, canonicalBoundary)) {
    return [];
  }

  const entries = await readdir(canonicalDirectory, { withFileTypes: true });
  const profiles: LocalAgentProfile[] = [];

  for (const entry of entries) {
    if (!entry.isFile()) continue;

    if (!entry.name.endsWith(".md")) continue;

    const filePath = join(resolvedDirectory, entry.name);

    try {
      profiles.push(await loadProfileFile(filePath));
    } catch (error) {
      if (error instanceof ProfileTooLargeError) throw error;
      console.warn(`Skipping invalid subagent profile ${filePath}: ${errorMessage(error)}`);
    }
  }

  return profiles;
}

async function loadProfileFile(filePath: string): Promise<LocalAgentProfile> {
  const fileHandle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));

  try {
    const metadata = await fileHandle.stat();

    if (metadata.size > MAX_PROFILE_BYTES) {
      throw new ProfileTooLargeError(`Subagent profile exceeds 1 MiB: ${filePath}`);
    }

    const content = await fileHandle.readFile("utf8");
    const parsed = parseFrontmatter(content, filePath);

    return profileFromFrontmatter(parsed.frontmatter, parsed.body, filePath);
  } finally {
    await fileHandle.close();
  }
}

function parseFrontmatter(content: string, filePath: string): ParsedFrontmatter {
  const normalized = content.replace(/^\uFEFF/, "");
  const lines = normalized.split(/\r?\n/);

  if (lines[0]?.trim() !== FRONTMATTER_DELIMITER) {
    throw new Error(`Subagent profile is missing frontmatter: ${filePath}`);
  }

  const endIndex = lines.findIndex(
    (line, index) => index > 0 && line.trim() === FRONTMATTER_DELIMITER,
  );

  if (endIndex === -1) {
    throw new Error(`Subagent profile frontmatter is not closed: ${filePath}`);
  }

  return {
    frontmatter: parseProfileYaml(lines.slice(1, endIndex).join("\n"), filePath),
    body: lines.slice(endIndex + 1).join("\n").trim(),
  };
}

function parseProfileYaml(source: string, filePath: string): JsonObject {
  let parsed: unknown;

  try {
    parsed = parseYaml(source) ?? {};
  } catch (error) {
    throw new Error(`Unable to parse subagent profile frontmatter: ${filePath}: ${errorMessage(error)}`);
  }

  if (!parsed || !isObjectValue(parsed) || Array.isArray(parsed)) {
    throw new Error(`Subagent profile frontmatter must be a mapping: ${filePath}`);
  }

  // SAFETY: The surrounding checks or construction already match this type.
  return parsed as JsonObject;
}

function profileFromFrontmatter(
  frontmatter: JsonObject,
  body: string,
  filePath: string,
): LocalAgentProfile {
  const name = readString(frontmatter, "name") ?? basename(filePath, ".md");
  const description = readString(frontmatter, "description");
  const provider = readProvider(frontmatter, filePath);

  if (!description) {
    throw new Error(`Subagent profile is missing description: ${filePath}`);
  }

  return {
    name,
    description,
    provider,
    model: readString(frontmatter, "model"),
    effort: readString(frontmatter, "effort"),
    filePath,
    body,
    disabled: frontmatter.disabled === true,
  };
}

function readProvider(frontmatter: JsonObject, filePath: string): LocalAgentProviderInstanceId {
  const provider = readString(frontmatter, "provider");

  if (!provider) {
    throw new Error(`Subagent profile is missing provider: ${filePath}`);
  }

  return provider;
}

function readString(frontmatter: JsonObject, key: string): string | undefined {
  const value = frontmatter[key];

  if (!isJsonString(value)) return undefined;
  const trimmed = value.trim();

  return trimmed || undefined;
}

function errorMessage(error: WireInput): string {
  return error instanceof Error ? error.message : String(error);
}

import { isJsonString, isObjectValue, optionalFields } from "./json-value.js";
import type { WireInput } from "./json-value.js";
import { randomBytes } from "node:crypto";
import { constants as fsConstants, type Stats } from "node:fs";
import { Result, type Result as BetterResult } from "better-result";
import type {
  WorkspaceConversationBinding,
  WorkspaceMode,
  WorkspaceSession,
  WorkspaceStore,
} from "./workspace-store.js";
import { lstat, mkdir, open, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { loadProjectContextFiles } from "@earendil-works/pi-coding-agent";
import type { ServerConfig } from "./config.js";
import { git } from "./git.js";
import {
  createManagedWorktree,
  discardRestoredManagedWorktree,
  ManagedWorktreeError,
  restoreManagedWorktree,
  type ManagedWorktreeFeatureError,
} from "./git-worktrees.js";
import {
  AccessDeniedError,
  assertNoSymlinkPathAncestors,
  assertAllowedPath,
  expandHomePath,
  isPathInsideRoot,
  resolveCanonicalAllowedPath,
  resolvePathInsideCanonicalRoot,
} from "./roots.js";
import {
  loadWorkspaceSkills,
  resolveSkillReadPath,
  type LoadedSkills,
  type SkillReadResolution,
} from "./skills.js";
import {
  loadLocalAgentProfiles,
  type LocalAgentProfile,
} from "./local-agent-profiles.js";

export interface LoadedAgentsFile {
  path: string;
  content: string;
}

export interface AvailableAgentsFile {
  path: string;
}

export interface WorkspaceWorktree {
  path: string;
  baseRef: string;
  baseSha: string;
  dirtySource: boolean;
  detached: boolean;
  managed: boolean;
}

export interface Workspace {
  id: string;
  root: string;
  canonicalRoot: string;
  mode: WorkspaceMode;
  sourceRoot?: string;
  worktree?: WorkspaceWorktree;
  skills: LoadedSkills["skills"];
  skillDiagnostics: LoadedSkills["diagnostics"];
  agentProfiles: LocalAgentProfile[];
}

export type WorkspaceDescription =
  | {
      available: true;
      agentsFiles: string[];
      availableAgentsFiles: string[];
      skills: Array<{ name: string; description: string }>;
    }
  | { available: false; reason: string };

export interface WorkspaceContext {
  workspace: Workspace;
  agentsFiles: LoadedAgentsFile[];
  availableAgentsFiles: AvailableAgentsFile[];
  workspaceReused: boolean;
  includeBootstrapContext: boolean;
}

export interface WorkspaceReadPath {
  absolutePath: string;
  /** Canonical directory `absolutePath` was confined to; reads recheck the directories below it. */
  ancestorRoot: string;
  skillRead?: SkillReadResolution;
}

type InitialAgentsFileSource = "global" | "workspace";

export interface OpenWorkspaceInput {
  path: string;
  mode?: WorkspaceMode;
  baseRef?: string;
}

export interface OpenWorkspaceOptions {
  conversationScopeId?: string;
}

type PathStats = Stats;

type DirectoryOps = {
  stat: (path: string) => Promise<PathStats>;
  mkdir: (path: string, options: { recursive: true }) => Promise<WireInput>;
};

const MAX_CACHED_WORKSPACES = 32;

export class WorkspaceRegistry {
  private readonly workspaces = new Map<string, Workspace>();
  private readonly pendingCheckoutOpens = new Map<string, Promise<WorkspaceContext>>();
  private readonly pendingRestores = new Map<
    string,
    Promise<BetterResult<void, ManagedWorktreeFeatureError>>
  >();

  constructor(
    private readonly config: ServerConfig,
    private readonly store?: WorkspaceStore,
  ) {}

  async openWorkspace(
    input: string | OpenWorkspaceInput,
    openOptions: OpenWorkspaceOptions = {},
  ): Promise<WorkspaceContext> {
    const workspaceInput = isJsonString(input) ? { path: input } : input;
    const conversationScopeId = openOptions.conversationScopeId;

    if (!conversationScopeId || !this.store) {
      return this.openNewWorkspace(workspaceInput);
    }

    const projectKey = await this.conversationProjectKey(workspaceInput);
    const mode = workspaceInput.mode ?? "checkout";

    if (mode === "worktree") {
      const context = await this.openWorktreeWorkspace(workspaceInput.path, workspaceInput.baseRef);

      return {
        ...context,
        // A new worktree always has its own workspace-specific context.
        includeBootstrapContext: true,
      };
    }

    const targetKey = this.conversationCheckoutTargetKey(projectKey);
    const operationKey = JSON.stringify([conversationScopeId, targetKey]);
    const pending = this.pendingCheckoutOpens.get(operationKey);

    if (pending) {
      const context = await pending;

      return {
        ...context,
        workspaceReused: true,
        includeBootstrapContext: false,
      };
    }

    const open = this.openConversationCheckout(
      workspaceInput,
      conversationScopeId,
      targetKey,
    );

    this.pendingCheckoutOpens.set(operationKey, open);

    try {
      return await open;
    } finally {
      if (this.pendingCheckoutOpens.get(operationKey) === open) {
        this.pendingCheckoutOpens.delete(operationKey);
      }
    }
  }

  private async openNewWorkspace(options: OpenWorkspaceInput): Promise<WorkspaceContext> {
    const mode = options.mode ?? "checkout";

    if (mode === "worktree") {
      return this.openWorktreeWorkspace(options.path, options.baseRef);
    }

    return this.openCheckoutWorkspace(options.path);
  }

  private async openConversationCheckout(
    input: OpenWorkspaceInput,
    conversationScopeId: string,
    targetKey: string,
  ): Promise<WorkspaceContext> {
    const binding = this.store?.getConversationBinding(conversationScopeId, targetKey);

    if (binding) {
      const reusableWorkspace = await this.findReusableCheckoutWorkspace(binding);

      if (reusableWorkspace) {
        const context = await this.reusedWorkspaceContext(reusableWorkspace);
        this.store?.touchConversationBinding(conversationScopeId, targetKey);

        return {
          ...context,
          includeBootstrapContext: false,
        };
      }

      this.workspaces.delete(binding.workspaceSessionId);
      this.store?.deleteConversationBinding(conversationScopeId, targetKey);
    }

    const context = await this.openCheckoutWorkspace(input.path);
    this.store?.setConversationBinding({
      conversationScopeId,
      targetKey,
      workspaceSessionId: context.workspace.id,
    });

    return {
      ...context,
      includeBootstrapContext: true,
    };
  }

  private async findReusableCheckoutWorkspace(
    binding: WorkspaceConversationBinding,
  ): Promise<Workspace | undefined> {
    const session = this.store?.getSession(binding.workspaceSessionId);

    if (!session || session.status !== "active" || session.mode !== "checkout") {
      return undefined;
    }

    let root: string;

    try {
      root = this.assertWorkspaceRootAllowed(session.root, session.mode, session.sourceRoot);
      await this.resolveCanonicalWorkspaceRoot(root, session.mode, session.sourceRoot);
      const rootStats = await stat(root);

      if (!rootStats.isDirectory()) return undefined;
    } catch (error) {
      if (
        error instanceof AccessDeniedError ||
        (isErrnoException(error) && (error.code === "ENOENT" || error.code === "ENOTDIR"))
      ) {
        return undefined;
      }

      throw error;
    }

    const workspace = await this.getWorkspace(binding.workspaceSessionId);

    if (workspace.mode !== "checkout" || workspace.root !== root) return undefined;

    return workspace;
  }

  private async conversationProjectKey(input: OpenWorkspaceInput): Promise<string> {
    return resolveCanonicalAllowedPath(input.path, process.cwd(), this.config.allowedRoots);
  }

  private conversationCheckoutTargetKey(projectKey: string): string {
    return JSON.stringify(["checkout", projectKey, null]);
  }

  private async reusedWorkspaceContext(workspace: Workspace): Promise<WorkspaceContext> {
    const [agentProfiles, { agentsFiles, availableAgentsFiles }] = await Promise.all([
      loadLocalAgentProfiles(this.config, workspace.canonicalRoot),
      this.loadAgentsContext(workspace.root),
    ]);

    workspace.agentProfiles = agentProfiles;

    return {
      workspace,
      agentsFiles,
      availableAgentsFiles,
      workspaceReused: true,
      includeBootstrapContext: true,
    };
  }

  /**
   * Returns a cached or active stored workspace without touching disk or restoring pruned worktrees.
   * Used only to inspect or cancel already-running in-memory jobs after a workspace directory vanishes.
   */
  getKnownWorkspace(workspaceId: string): Workspace | undefined {
    const cached = this.workspaces.get(workspaceId);

    if (cached) return cached;

    const session = this.store?.getSession(workspaceId);

    if (!session || session.status !== "active") return undefined;

    return {
      id: session.id,
      root: session.root,
      canonicalRoot: session.root,
      mode: session.mode,
      ...optionalFields(session.sourceRoot !== undefined ? { sourceRoot: session.sourceRoot } : undefined),
      skills: [],
      skillDiagnostics: [],
      agentProfiles: [],
    };
  }

  async getWorkspace(workspaceId: string): Promise<Workspace> {
    const workspace = this.workspaces.get(workspaceId);

    if (workspace) {
      if (!this.store) {
        await this.assertWorkspaceRootUnchanged(workspace);
        this.workspaces.delete(workspaceId);
        this.workspaces.set(workspaceId, workspace);

        return workspace;
      }

      const cachedSession = this.store.getSessionResult(workspaceId);

      if (cachedSession.isErr()) throw cachedSession.error;

      if (cachedSession.value?.status === "active") {
        await this.assertWorkspaceRootUnchanged(workspace);
        const touched = this.store.touchSession(workspaceId);

        if (touched.isErr()) throw touched.error;

        if (!touched.value) throw unavailableWorkspaceError(workspaceId);
        this.workspaces.delete(workspaceId);
        this.workspaces.set(workspaceId, workspace);

        return workspace;
      }

      this.workspaces.delete(workspaceId);
    }

    let session: WorkspaceSession | undefined;

    if (this.store) {
      const sessionLookup = this.store.getSessionResult(workspaceId);

      if (sessionLookup.isErr()) throw sessionLookup.error;
      session = sessionLookup.value;
    }

    if (session?.status === "pruned") {
      const restored = await this.ensurePrunedWorkspaceRestored(session);

      if (restored.isErr()) throw restored.error;

      if (this.store) {
        const restoredLookup = this.store.getSessionResult(workspaceId);

        if (restoredLookup.isErr()) throw restoredLookup.error;
        session = restoredLookup.value;
      }
    }

    if (!session || session.status !== "active") {
      throw unavailableWorkspaceError(workspaceId);
    }

    const root = this.assertWorkspaceRootAllowed(session.root, session.mode, session.sourceRoot);

    const canonicalRoot = await this.resolveCanonicalWorkspaceRoot(
      root,
      session.mode,
      session.sourceRoot,
    );

    if (this.store) {
      const touched = this.store.touchSession(workspaceId);

      if (touched.isErr()) throw touched.error;

      if (!touched.value) throw unavailableWorkspaceError(workspaceId);
    }

    const restoredWorkspace: Workspace = {
      id: session.id,
      root,
      canonicalRoot,
      mode: session.mode,
      sourceRoot: session.sourceRoot,
      worktree:
        session.mode === "worktree"
          ? {
              path: root,
              baseRef: session.baseRef ?? "HEAD",
              baseSha: session.baseSha ?? "",
              dirtySource: false,
              detached: true,
              managed: session.managed,
            }
          : undefined,
      ...this.loadSkillsForWorkspace(root),
      agentProfiles: await loadLocalAgentProfiles(this.config, canonicalRoot),
    };

    this.rememberWorkspace(restoredWorkspace);

    return restoredWorkspace;
  }

  private async ensurePrunedWorkspaceRestored(
    session: WorkspaceSession,
  ): Promise<BetterResult<void, ManagedWorktreeFeatureError>> {
    const pending = this.pendingRestores.get(session.id);

    if (pending) return pending;

    const restore = this.restorePrunedWorkspace(session);
    this.pendingRestores.set(session.id, restore);

    try {
      return await restore;
    } finally {
      if (this.pendingRestores.get(session.id) === restore) {
        this.pendingRestores.delete(session.id);
      }
    }
  }

  private async restorePrunedWorkspace(
    session: WorkspaceSession,
  ): Promise<BetterResult<void, ManagedWorktreeFeatureError>> {
    if (!this.store || session.mode !== "worktree" || !session.managed) {
      return Result.err(new ManagedWorktreeError({
        code: "WORKTREE_INVALID_STATE",
        workspaceId: session.id,
        operation: "reactivate",
        message: unavailableWorkspaceError(session.id).message,
      }));
    }

    const restored = await restoreManagedWorktree({
      session,
      worktreeRoot: this.config.worktreeRoot,
      allowedRoots: this.config.allowedRoots,
    });

    if (restored.isErr()) return restored;

    const reactivated = this.store.reactivateSession(session.id);

    if (reactivated.isErr() || !reactivated.value) {
      const discarded = await discardRestoredManagedWorktree({
        session,
        worktreeRoot: this.config.worktreeRoot,
        allowedRoots: this.config.allowedRoots,
      });

      if (discarded.isErr()) {
        return Result.err(new ManagedWorktreeError({
          code: "WORKTREE_RESTORE_FAILED",
          workspaceId: session.id,
          operation: "reactivate",
          message: `Restored workspace ${session.id}, but its persisted session could not be reactivated and the restored worktree could not be discarded.`,
          cause: {
            reactivate: reactivated.isErr() ? reactivated.error : undefined,
            discard: discarded.error,
          },
        }));
      }

      if (reactivated.isErr()) return reactivated;

      return Result.err(new ManagedWorktreeError({
        code: "WORKTREE_RESTORE_FAILED",
        workspaceId: session.id,
        operation: "reactivate",
        message: `Restored workspace ${session.id}, but its persisted session could not be reactivated.`,
      }));
    }

    return Result.ok(undefined);
  }

  async resolvePath(workspace: Workspace, inputPath: string): Promise<string> {
    return resolvePathInsideCanonicalRoot(
      inputPath,
      workspace.root,
      workspace.canonicalRoot,
    );
  }

  async resolveReadPath(workspace: Workspace, inputPath: string): Promise<WorkspaceReadPath> {
    const home = homedir();
    const canonicalHome = await realpath(home);
    const resolvedInput = resolve(workspace.root, expandHomePath(inputPath));
    const globalClaudeInstructions = join(home, ".claude", "CLAUDE.md");
    const canonicalGlobalClaudeInstructions = join(canonicalHome, ".claude", "CLAUDE.md");

    // The operator's global Claude instructions are readable from every
    // workspace: exactly this file, never its directory, siblings, or a
    // symlink that redirects it elsewhere.
    if (
      resolvedInput === globalClaudeInstructions
      || resolvedInput === canonicalGlobalClaudeInstructions
    ) {
      const resolvedGlobalClaudeInstructions = await realpath(globalClaudeInstructions);

      if (resolvedGlobalClaudeInstructions !== canonicalGlobalClaudeInstructions) {
        throw new AccessDeniedError(`Path resolves outside allowed roots: ${inputPath}`);
      }

      return {
        absolutePath: resolvedGlobalClaudeInstructions,
        ancestorRoot: dirname(resolvedGlobalClaudeInstructions),
      };
    }

    try {
      return {
        absolutePath: await this.resolvePath(workspace, inputPath),
        ancestorRoot: workspace.canonicalRoot,
      };
    } catch (workspaceError) {
      const skillRead = resolveSkillReadPath(
        workspace.skills,
        inputPath,
      );

      if (!skillRead) throw workspaceError;

      return {
        absolutePath: await resolveCanonicalAllowedPath(
          skillRead.absolutePath,
          workspace.root,
          [skillRead.skill.baseDir],
        ),
        ancestorRoot: await realpath(skillRead.skill.baseDir),
        skillRead,
      };
    }
  }

  async resolveWorkingDirectory(workspace: Workspace, workingDirectory: string | undefined): Promise<string> {
    return workingDirectory ? this.resolvePath(workspace, workingDirectory) : workspace.root;
  }

  private async openCheckoutWorkspace(path: string): Promise<WorkspaceContext> {
    const root = assertAllowedPath(path, this.config.allowedRoots);

    const canonicalRoot = await resolveCanonicalAllowedPath(
      root,
      process.cwd(),
      this.config.allowedRoots,
    );

    const rootStats = await ensureCheckoutWorkspaceRoot(root);

    if (!rootStats.isDirectory()) {
      throw new Error(`Workspace root must be a directory: ${path}`);
    }

    return this.createWorkspaceContext({ root, canonicalRoot, mode: "checkout" });
  }

  private async openWorktreeWorkspace(path: string, baseRef: string | undefined): Promise<WorkspaceContext> {
    const worktree = await createManagedWorktree({
      sourcePath: path,
      baseRef,
      config: this.config,
    });

    await resolveCanonicalAllowedPath(
      worktree.sourceRoot,
      process.cwd(),
      this.config.allowedRoots,
    );

    const canonicalRoot = await resolveCanonicalAllowedPath(
      worktree.path,
      process.cwd(),
      [this.config.worktreeRoot],
    );

    return this.createWorkspaceContext({
      root: worktree.path,
      canonicalRoot,
      mode: "worktree",
      sourceRoot: worktree.sourceRoot,
      worktree,
    });
  }

  private async createWorkspaceContext(input: {
    root: string;
    canonicalRoot: string;
    mode: WorkspaceMode;
    sourceRoot?: string;
    worktree?: WorkspaceWorktree;
  }): Promise<WorkspaceContext> {
    const [agentProfiles, { agentsFiles, availableAgentsFiles }] = await Promise.all([
      loadLocalAgentProfiles(this.config, input.canonicalRoot),
      this.loadAgentsContext(input.root),
    ]);

    const workspace: Workspace = {
      id: `ws_${randomBytes(5).toString("hex")}`,
      root: input.root,
      canonicalRoot: input.canonicalRoot,
      mode: input.mode,
      sourceRoot: input.sourceRoot,
      worktree: input.worktree,
      ...this.loadSkillsForWorkspace(input.root),
      agentProfiles,
    };

    this.store?.createSession({
      id: workspace.id,
      root: workspace.root,
      mode: workspace.mode,
      sourceRoot: workspace.sourceRoot,
      baseRef: workspace.worktree?.baseRef,
      baseSha: workspace.worktree?.baseSha,
      managed: workspace.worktree?.managed,
    });
    this.rememberWorkspace(workspace);

    return {
      workspace,
      agentsFiles,
      availableAgentsFiles,
      workspaceReused: false,
      includeBootstrapContext: true,
    };
  }

  /**
   * Describes a stored workspace's instruction files and skills, as the
   * open_workspace card shows them, without reactivating or touching it.
   */
  async describeWorkspace(
    session: Pick<WorkspaceSession, "root" | "mode" | "sourceRoot">,
  ): Promise<WorkspaceDescription> {
    try {
      const root = this.assertWorkspaceRootAllowed(session.root, session.mode, session.sourceRoot);
      const canonicalRoot = await this.resolveCanonicalWorkspaceRoot(root, session.mode, session.sourceRoot);
      const { agentsFiles, availableAgentsFiles } = await this.loadAgentsContext(canonicalRoot);

      return {
        available: true,
        agentsFiles: agentsFiles.map((file) => formatAgentsPath(file.path, canonicalRoot)),
        availableAgentsFiles: availableAgentsFiles.map((file) => formatAgentsPath(file.path, canonicalRoot)),
        skills: this.loadSkillsForWorkspace(canonicalRoot).skills
          .filter((skill) => !skill.disableModelInvocation)
          .map((skill) => ({ name: skill.name, description: skill.description })),
      };
    } catch (error) {
      return { available: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }

  private rememberWorkspace(workspace: Workspace): void {
    this.workspaces.delete(workspace.id);
    this.workspaces.set(workspace.id, workspace);

    if (!this.store) return;

    while (this.workspaces.size > MAX_CACHED_WORKSPACES) {
      // SAFETY: The surrounding checks or construction already match this type.
      const oldestWorkspaceId = this.workspaces.keys().next().value as string | undefined;

      if (!oldestWorkspaceId) break;
      this.workspaces.delete(oldestWorkspaceId);
    }
  }

  private loadSkillsForWorkspace(root: string): Pick<Workspace, "skills" | "skillDiagnostics"> {
    const result = loadWorkspaceSkills(this.config, root);

    return {
      skills: result.skills,
      skillDiagnostics: result.diagnostics,
    };
  }

  private assertWorkspaceRootAllowed(root: string, mode: WorkspaceMode, sourceRoot: string | undefined): string {
    if (mode === "worktree") {
      if (!sourceRoot) {
        throw new Error(`Stored worktree workspace is missing sourceRoot: ${root}`);
      }

      assertAllowedPath(sourceRoot, this.config.allowedRoots);

      return assertAllowedPath(root, [this.config.worktreeRoot]);
    }

    return assertAllowedPath(root, this.config.allowedRoots);
  }

  private async resolveCanonicalWorkspaceRoot(
    root: string,
    mode: WorkspaceMode,
    sourceRoot: string | undefined,
  ): Promise<string> {
    if (mode === "worktree") {
      if (!sourceRoot) {
        throw new Error(`Stored worktree workspace is missing sourceRoot: ${root}`);
      }

      await resolveCanonicalAllowedPath(sourceRoot, process.cwd(), this.config.allowedRoots);

      return resolveCanonicalAllowedPath(root, process.cwd(), [this.config.worktreeRoot]);
    }

    return resolveCanonicalAllowedPath(root, process.cwd(), this.config.allowedRoots);
  }

  private async assertWorkspaceRootUnchanged(workspace: Workspace): Promise<void> {
    let currentRoot: string;

    try {
      currentRoot = await realpath(workspace.root);
    } catch {
      throw new AccessDeniedError(`Workspace root is no longer accessible: ${workspace.root}`);
    }

    if (currentRoot !== workspace.canonicalRoot) {
      throw new AccessDeniedError(`Workspace root changed after it was opened: ${workspace.root}`);
    }
  }

  private async loadAgentsContext(root: string): Promise<{
    agentsFiles: LoadedAgentsFile[];
    availableAgentsFiles: AvailableAgentsFile[];
  }> {
    const agentsFiles = await this.loadInitialAgentsFiles(root);
    const availableAgentsFiles = await this.findAvailableAgentsFiles(root, agentsFiles);

    return { agentsFiles, availableAgentsFiles };
  }

  private async loadInitialAgentsFiles(root: string): Promise<LoadedAgentsFile[]> {
    const agentDir = resolve(this.config.agentDir);
    const resolvedRoot = (await tryRealpath(root)) ?? root;
    const resolvedAgentDir = (await tryRealpath(agentDir)) ?? agentDir;
    const loadedFiles: LoadedAgentsFile[] = [];

    for (const file of loadProjectContextFiles({ cwd: root, agentDir })) {
      const path = resolve(file.path);
      const source = initialAgentsFileSource(path, root, resolvedRoot, agentDir, resolvedAgentDir);

      if (!source) continue;

      const content = await readResolvedContextFile(path, source, resolvedRoot);

      if (content === undefined) continue;

      loadedFiles.push({
        path,
        content,
      });
    }

    return loadedFiles;
  }

  private async findAvailableAgentsFiles(
    root: string,
    loadedFiles: LoadedAgentsFile[],
  ): Promise<AvailableAgentsFile[]> {
    const loadedPaths = new Set(loadedFiles.map((file) => resolve(file.path)));

    const loadedRealPaths = new Set(
      (await Promise.all(loadedFiles.map((file) => tryRealpath(file.path))))
        .filter((realPath): realPath is string => realPath !== undefined),
    );

    const consider = async (path: string): Promise<{ path: string; realPath: string } | undefined> => {
      if (loadedPaths.has(path)) return undefined;
      const realPath = await tryRealpath(path);

      // Index entries that are not regular files on disk (deleted tracked
      // files, symlinks to directories) are not instructions.
      if (!realPath || loadedRealPaths.has(realPath)) return undefined;

      if (!(await stat(realPath)).isFile()) return undefined;

      return { path, realPath };
    };

    const candidatePaths = await this.collectCandidateContextPaths(root);

    const candidates = (await Promise.all(candidatePaths.map(consider)))
      .filter((candidate): candidate is { path: string; realPath: string } => candidate !== undefined)
      .sort((a, b) => a.path.localeCompare(b.path));

    const discoveredRealPaths = new Set<string>();
    const discovered: AvailableAgentsFile[] = [];

    for (const candidate of candidates) {
      if (discoveredRealPaths.has(candidate.realPath)) continue;
      discoveredRealPaths.add(candidate.realPath);
      discovered.push({ path: candidate.path });
    }

    return discovered;
  }

  private async collectCandidateContextPaths(root: string): Promise<string[]> {
    try {
      // git already honors .gitignore and treats nested repositories and
      // worktrees as opaque, so no directory walk runs here.
      const relativePaths = await listGitContextFiles(root);

      return relativePaths.map((relativePath) => resolve(root, relativePath));
    } catch (error) {
      if (!isNonWorkTreeGitError(error)) {
        throw error;
      }
    }

    const candidatePaths: string[] = [];

    await walkWorkspace(root, (path, entry) => {
      if (!entry.isFile()) return;

      if (!CONTEXT_FILE_NAMES.has(entry.name)) return;
      candidatePaths.push(path);
    });

    return candidatePaths;
  }
}

function unavailableWorkspaceError(workspaceId: string): Error {
  return new Error(
    `Unknown workspaceId: ${workspaceId}. Open the target project or worktree again and continue with the new workspaceId.`,
  );
}

export async function ensureCheckoutWorkspaceRoot(
  path: string,
  ops: DirectoryOps = { stat, mkdir },
): Promise<PathStats> {
  try {
    return await ops.stat(path);
  } catch (error) {
    if (!isErrnoException(error) || error.code !== "ENOENT") {
      throw error;
    }
  }

  await ops.mkdir(path, { recursive: true });

  return await ops.stat(path);
}

const CONTEXT_FILE_NAMES = new Set(["AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"]);

const SKIPPED_CONTEXT_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  ".devspace",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".turbo",
  ".cache",
]);

export function formatAgentsPath(path: string, workspaceRoot: string | undefined): string {
  if (!workspaceRoot) return path.split(sep).join("/");

  const relationship = relative(workspaceRoot, path);

  if (
    relationship === "" ||
    relationship.startsWith("..") ||
    relationship === ".." ||
    relationship.includes(`..${sep}`)
  ) {
    return path.split(sep).join("/");
  }

  return relationship.split(sep).join("/");
}

function initialAgentsFileSource(
  path: string,
  root: string,
  resolvedRoot: string,
  agentDir: string,
  resolvedAgentDir: string,
): InitialAgentsFileSource | undefined {
  if (isPathInsideRoot(path, agentDir) || isPathInsideRoot(path, resolvedAgentDir)) return "global";

  if ((isPathInsideRoot(path, root) && dirname(path) === root)
    || (isPathInsideRoot(path, resolvedRoot) && dirname(path) === resolvedRoot)) {
    return "workspace";
  }

  return undefined;
}

async function readResolvedContextFile(
  path: string,
  source: InitialAgentsFileSource,
  root: string,
): Promise<string | undefined> {
  try {
    const resolvedPath = await realpath(path);

    if (
      source === "workspace" &&
      (!isPathInsideRoot(resolvedPath, root) || dirname(resolvedPath) !== root)
    ) {
      return undefined;
    }

    await assertNoSymlinkPathAncestors(
      resolvedPath,
      source === "workspace" ? root : dirname(resolvedPath),
    );
    const checked = await lstat(resolvedPath);

    if (!checked.isFile()) return undefined;

    const fileHandle = await open(
      resolvedPath,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0),
    );

    try {
      const opened = await fileHandle.stat();

      if (!opened.isFile() || checked.dev !== opened.dev || checked.ino !== opened.ino) return undefined;

      return await fileHandle.readFile("utf8");
    } finally {
      await fileHandle.close();
    }
  } catch {
    return undefined;
  }
}

async function tryRealpath(path: string): Promise<string | undefined> {
  try {
    return await realpath(path);
  } catch {
    return undefined;
  }
}

function isNonWorkTreeGitError(error: WireInput): boolean {
  if (!isObjectValue(error) || !("stderr" in error) || !isJsonString(error.stderr)) {
    return false;
  }

  return error.stderr.includes("fatal: not a git repository")
    || error.stderr.includes("fatal: this operation must be run in a work tree");
}

async function listGitContextFiles(root: string): Promise<string[]> {
  const patterns = [...CONTEXT_FILE_NAMES].map((name) => `:(glob)**/${name}`);
  const { stdout } = await git(root, ["ls-files", "-co", "--exclude-standard", "-z", "--", ...patterns]);

  return stdout.split("\0").filter((path) => path.length > 0);
}

async function walkWorkspace(
  directory: string,
  visit: (path: string, entry: { name: string; isFile(): boolean; isDirectory(): boolean }) => Promise<void> | void,
): Promise<void> {
  // One batched readdir per directory: on trees with thousands of small
  // directories, opendir's per-entry iteration dominated the walk (a measured
  // 8.9s walk dropped under 3s with identical results).
  let entries;

  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    // A directory we may not read (e.g. another user's systemd-private-* in
    // /tmp) is skipped; any other failure is real and propagates.
    if (isErrnoException(error) && (error.code === "EACCES" || error.code === "EPERM")) return;

    throw error;
  }

  // A `.git` entry (directory for a repository, file for a worktree) marks
  // the root of another project; a walk of an unrelated root never enters it.
  if (entries.some((entry) => entry.name === ".git")) return;

  const subdirs: string[] = [];

  for (const entry of entries) {
    const path = join(directory, entry.name);

    if (entry.isDirectory()) {
      if (!SKIPPED_CONTEXT_DIRS.has(entry.name)) {
        subdirs.push(path);
      }

      continue;
    }

    await visit(path, entry);
  }

  if (subdirs.length > 0) {
    await Promise.all(subdirs.map((subdir) => walkWorkspace(subdir, visit)));
  }
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

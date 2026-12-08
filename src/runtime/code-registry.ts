import { renderDeclarations, type CodemodeTool } from "@earendil-works/pi-codemode";
import * as z from "zod/v4";
import { isObjectValue, optionalFields, type JsonObject, type WireInput } from "../json-value.js";
import type { McpRegistrationTarget } from "../mcp-modern-server.js";
import { contentText } from "../tool-surfaces/shared.js";
import type { ToolContent } from "../tool-surfaces/types.js";
import { unsafeNarrow } from "../unsafe-narrow.js";

type Handler = (
  input: JsonObject,
  extra: { signal: AbortSignal; authInfo?: { clientId?: string } },
) => Promise<{
  isError?: boolean;
  content?: ToolContent[];
  structuredContent?: JsonObject;
}>;

type ZodObjectSpec = NonNullable<Parameters<typeof z.object>[0]>;

const annotationsSchema = z.object({
  readOnlyHint: z.boolean().optional(),
}).passthrough();

interface Entry {
  name: string;
  description: string;
  readOnly: boolean;
  input: z.ZodObject<ZodObjectSpec>;
  output: z.ZodObject<ZodObjectSpec>;
  handler: Handler;
}

/**
 * Collects internal tool registrations and exposes separate capability planes
 * for strictly read-only `query` scripts and full `execute` scripts.
 */
export class CodeModeRegistry {
  private readonly entries = new Map<string, Entry>();

  readonly registrationTarget: McpRegistrationTarget = {
    // SAFETY: Internal surface registrations pass `(name, definition, handler)` matching the modern MCP shape.
    registerTool: unsafeNarrow<McpRegistrationTarget["registerTool"]>((name: string, definition: JsonObject, handler: Handler) => {
      // SAFETY: Tool schemas registered on internalTarget are Zod object field maps.
      const input = z.object(unsafeNarrow<Parameters<typeof z.object>[0]>(definition.inputSchema));
      // SAFETY: Tool output schemas registered on internalTarget are Zod object field maps.
      const output = z.object(unsafeNarrow<Parameters<typeof z.object>[0]>(definition.outputSchema));
      const parsedAnnotations = annotationsSchema.safeParse(definition.annotations);

      this.entries.set(name, {
        name,
        // SAFETY: Registered tool definitions always carry a string description.
        description: definition.description as string,
        readOnly: parsedAnnotations.success && parsedAnnotations.data.readOnlyHint === true,
        input,
        output,
        handler,
      });

      return undefined;
    }),
    registerResource: unsafeNarrow<McpRegistrationTarget["registerResource"]>((() => undefined)),
  };

  /** TypeScript declarations strictly for tools annotated with `readOnlyHint: true`. */
  querySignatures(): string {
    return this.renderForEntries(this.filterEntries(true));
  }

  /** TypeScript declarations for all registered workspace and agent tools. */
  executeSignatures(): string {
    return this.renderForEntries([...this.entries.values()]);
  }

  /** Alias preserved for callers inspecting the full `execute` tool surface. */
  signatures(): string {
    return this.executeSignatures();
  }

  /** Returns callable handles strictly for `readOnlyHint: true` tools. */
  queryTools(workspaceId: string, callerId?: string): CodemodeTool[] {
    return this.buildTools(this.filterEntries(true), workspaceId, callerId);
  }

  /** Returns callable handles for all tools available to `execute` scripts. */
  executeTools(workspaceId: string, callerId?: string): CodemodeTool[] {
    return this.buildTools([...this.entries.values()], workspaceId, callerId);
  }

  /** Alias preserved for legacy callers requesting full tool bindings. */
  tools(workspaceId: string, callerId?: string): CodemodeTool[] {
    return this.executeTools(workspaceId, callerId);
  }

  private filterEntries(readOnly: boolean): Entry[] {
    const matched: Entry[] = [];

    for (const entry of this.entries.values()) {
      if (entry.readOnly === readOnly) {
        matched.push(entry);
      }
    }

    return matched;
  }

  private renderForEntries(entries: readonly Entry[]): string {
    return renderDeclarations({
      tools: entries.map((entry) => ({
        name: entry.name,
        description: entry.description,
        inputSchema: z.toJSONSchema(entry.input.omit({ workspace_id: true })),
        outputSchema: z.toJSONSchema(entry.output),
        execute: () => undefined,
      })),
    });
  }

  private buildTools(entries: readonly Entry[], workspaceId: string, callerId?: string): CodemodeTool[] {
    const authInfo = callerId !== undefined ? { clientId: callerId } : undefined;

    return entries.map((entry) => ({
      name: entry.name,
      description: entry.description,
      inputSchema: z.toJSONSchema(entry.input.omit({ workspace_id: true })),
      outputSchema: z.toJSONSchema(entry.output),
      execute: async (value: WireInput, { signal }) => {
        if (signal.aborted) throw new Error("Code execution cancelled.");

        const parsed = entry.input.safeParse({
          ...optionalFields(isObjectValue(value) && value !== null ? value : undefined),
          workspace_id: workspaceId,
        });

        if (!parsed.success) {
          throw new Error(parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "));
        }

        const response = await entry.handler(parsed.data, {
          signal,
          ...optionalFields(authInfo ? { authInfo } : undefined),
        });

        if (response.isError) throw new Error(contentText(response.content ?? []) || `${entry.name} failed`);
        const result = response.structuredContent ?? { result: contentText(response.content ?? []) };
        const validated = entry.output.safeParse(result);

        if (!validated.success) throw new Error(`Invalid ${entry.name} response: ${validated.error.message}`);

        return result;
      },
    }));
  }
}

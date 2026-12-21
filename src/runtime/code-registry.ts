import { renderDeclarations, type CodemodeTool } from "@earendil-works/pi-codemode";
import * as z from "zod/v4";
import { isJsonBoolean, isJsonNumber, isJsonObject, isJsonString, isObjectValue, optionalFields, type JsonObject, type WireInput } from "../json-value.js";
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

const definitionSchema = z.object({
  description: z.string().min(1),
  annotations: z.object({ readOnlyHint: z.boolean().optional() }).passthrough().optional(),
}).passthrough();

/** Which plane may call a tool: `query` tools are also callable from `execute`; `execute` tools never from `query`. */
type ToolPlane = "query" | "execute";

interface Entry {
  name: string;
  description: string;
  plane: ToolPlane;
  input: z.ZodObject<ZodObjectSpec>;
  output: z.ZodObject<ZodObjectSpec>;
  /** JSON Schemas are derived once at registration; `workspace_id` is bound by the registry, not by scripts. */
  inputJsonSchema: JsonObject;
  outputJsonSchema: JsonObject;
  handler: Handler;
}

/**
 * Collects internal tool registrations and partitions them into two disjoint sets:
 * tools annotated `readOnlyHint: true` form the `query` plane, everything else is
 * `execute`-only. A tool without the annotation is treated as mutating.
 */
export class CodeModeRegistry {
  private readonly entries = new Map<string, Entry>();

  readonly registrationTarget: McpRegistrationTarget = {
    // SAFETY: Internal surface registrations pass `(name, definition, handler)` matching the modern MCP form.
    registerTool: unsafeNarrow<McpRegistrationTarget["registerTool"]>((name: string, definition: JsonObject, handler: Handler) => {
      if (this.entries.has(name)) {
        throw new Error(`Code Mode tool "${name}" is already registered.`);
      }

      const parsed = definitionSchema.safeParse(definition);

      if (!parsed.success) {
        throw new Error(`Code Mode tool "${name}" has an invalid definition: ${parsed.error.message}`);
      }

      // SAFETY: Tool schemas registered on the internal target are Zod object field maps.
      const input = z.object(unsafeNarrow<ZodObjectSpec>(definition.inputSchema));
      // SAFETY: Tool output schemas registered on the internal target are Zod object field maps.
      const output = z.object(unsafeNarrow<ZodObjectSpec>(definition.outputSchema));

      if (!("workspace_id" in input.shape)) {
        throw new Error(`Code Mode tool "${name}" must declare workspace_id: the registry binds it for every script call.`);
      }

      this.entries.set(name, {
        name,
        description: parsed.data.description,
        plane: parsed.data.annotations?.readOnlyHint === true ? "query" : "execute",
        input,
        output,
        // SAFETY: z.toJSONSchema returns a plain JSON Schema object.
        inputJsonSchema: unsafeNarrow<JsonObject>(z.toJSONSchema(input.omit({ workspace_id: true }))),
        // SAFETY: z.toJSONSchema returns a plain JSON Schema object.
        outputJsonSchema: unsafeNarrow<JsonObject>(z.toJSONSchema(output)),
        handler,
      });

      return undefined;
    }),
    registerResource: unsafeNarrow<McpRegistrationTarget["registerResource"]>((() => undefined)),
  };

  /** TypeScript declarations for the read-only tools callable from both `query` and `execute`. */
  querySignatures(): string {
    return this.render(this.entriesIn("query"));
  }

  /** TypeScript declarations for the mutating tools callable only from `execute`. */
  executeOnlySignatures(): string {
    return this.render(this.entriesIn("execute"));
  }

  /** Concise one-line signature summary for tools in the given plane. */
  compactSummary(plane: ToolPlane): string {
    return this.entriesIn(plane)
      .map((entry) => `${entry.name}(${compactInputSignature(entry.inputJsonSchema)})`)
      .join(", ");
  }

  /** Sandbox global that lets scripts search available tool signatures without touching the workspace or agentd. */
  searchToolsGlobal(scope: ToolPlane | "all"): CodemodeTool {
    return {
      name: "searchTools",
      description: "Search available tools in the current plane by name, description, or signature.",
      signature: "(query?: string): Promise<Array<{ name: string; signature: string; description: string }>>",
      execute: async (rawQuery: WireInput) => {
        const entries = scope === "all" ? [...this.entries.values()] : this.entriesIn(scope);

        const needle = isJsonString(rawQuery)
          ? rawQuery.trim().toLowerCase()
          : isJsonObject(rawQuery) && isJsonString(rawQuery.query)
            ? rawQuery.query.trim().toLowerCase()
            : "";

        return entries
          .map((entry) => ({
            name: entry.name,
            signature: `tools.${entry.name}(${compactInputSignature(entry.inputJsonSchema)})`,
            description: entry.description,
          }))
          .filter((item) => {
            if (!needle) return true;

            return item.name.toLowerCase().includes(needle)
              || item.description.toLowerCase().includes(needle)
              || item.signature.toLowerCase().includes(needle);
          });
      },
    };
  }

  /** Callable tools for a `query` script: strictly the read-only plane. */
  queryTools(workspaceId: string, callerId?: string): CodemodeTool[] {
    return this.bind(this.entriesIn("query"), workspaceId, callerId);
  }

  /** Callable tools for an `execute` script: both planes. */
  executeTools(workspaceId: string, callerId?: string): CodemodeTool[] {
    return this.bind([...this.entries.values()], workspaceId, callerId);
  }

  private entriesIn(plane: ToolPlane): Entry[] {
    const matched: Entry[] = [];

    for (const entry of this.entries.values()) {
      if (entry.plane === plane) matched.push(entry);
    }

    return matched;
  }

  private render(entries: readonly Entry[]): string {
    return renderDeclarations({
      tools: entries.map((entry) => ({
        name: entry.name,
        description: entry.description,
        inputSchema: entry.inputJsonSchema,
        outputSchema: entry.outputJsonSchema,
        execute: () => undefined,
      })),
    });
  }

  private bind(entries: readonly Entry[], workspaceId: string, callerId?: string): CodemodeTool[] {
    const authInfo = callerId !== undefined ? { clientId: callerId } : undefined;

    return entries.map((entry) => ({
      name: entry.name,
      description: entry.description,
      inputSchema: entry.inputJsonSchema,
      outputSchema: entry.outputJsonSchema,
      execute: async (value: WireInput, { signal }) => {
        if (signal.aborted) throw new Error("Code execution cancelled.");

        const isPlainObject = isObjectValue(value) && value !== null && !Array.isArray(value);

        if (value !== undefined && !isPlainObject) {
          throw new Error(formatInvalidToolArgumentsError(
            entry.name,
            entry.input.shape,
            entry.inputJsonSchema,
            value,
            [{ path: [], message: "Expected an arguments object" }],
          ));
        }

        const parsed = entry.input.safeParse({
          ...optionalFields(isPlainObject ? value : undefined),
          workspace_id: workspaceId,
        });

        if (!parsed.success) {
          throw new Error(formatInvalidToolArgumentsError(entry.name, entry.input.shape, entry.inputJsonSchema, value, parsed.error.issues));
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

function compactPropertyDetail(schema: WireInput, depth: number): string | undefined {
  if (!isJsonObject(schema) || depth >= 3) return undefined;

  if (Array.isArray(schema.enum) && schema.enum.length > 0 && schema.enum.length <= 8) {
    const literals = schema.enum.filter(
      (item): item is string | number | boolean =>
        isJsonString(item) || isJsonNumber(item) || isJsonBoolean(item),
    );

    if (literals.length === schema.enum.length) {
      return literals.map((item) => (isJsonString(item) ? `'${item}'` : String(item))).join("|");
    }
  }

  if (schema.type === "array" && isJsonObject(schema.items)) {
    if (isJsonObject(schema.items.properties)) {
      return `[${compactInputSignature(schema.items, depth + 1)}]`;
    }
  }

  if (schema.type === "object" && isJsonObject(schema.properties)) {
    return compactInputSignature(schema, depth + 1);
  }

  return undefined;
}

function compactInputSignature(schema: JsonObject, depth = 0): string {
  const properties = isJsonObject(schema.properties) ? schema.properties : undefined;

  if (!properties) return "{}";

  const required = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((item): item is string => isJsonString(item))
      : [],
  );

  const fields = Object.entries(properties)
    .filter(([key]) => key !== "workspace_id")
    .map(([key, propSchema]) => {
      const label = required.has(key) ? key : `${key}?`;
      const detail = compactPropertyDetail(propSchema, depth);

      return detail ? `${label}:${detail}` : label;
    });

  return `{${fields.join(",")}}`;
}

function formatInvalidToolArgumentsError(
  toolName: string,
  inputFields: ZodObjectSpec,
  inputJsonSchema: JsonObject,
  value: WireInput,
  issues: readonly Pick<z.core.$ZodIssue, "path" | "message">[],
): string {
  const issueText = issues
    .map((issue) => `${issue.path.length > 0 ? `${issue.path.join(".")}: ` : ""}${issue.message}`)
    .join("; ")
    .replace(/\.$/, "");

  const validKeys = Object.keys(inputFields).filter((key) => key !== "workspace_id");

  const validKeysFormatted = validKeys.length > 0
    ? validKeys.map((key) => {
      const fieldSchema = inputFields[key];
      const required = fieldSchema !== undefined && !z.safeParse(fieldSchema, undefined).success;

      return required ? `${key} (required)` : key;
    }).join(", ")
    : "(none)";

  const unexpected = isObjectValue(value) && value !== null && !Array.isArray(value)
    ? Object.keys(value).filter((key) => key !== "workspace_id" && !Object.hasOwn(inputFields, key))
    : [];

  return `tools.${toolName} invalid arguments: ${issueText}.${unexpected.length > 0 ? ` Unexpected argument(s): ${unexpected.join(", ")}.` : ""} Valid keys: ${validKeysFormatted}. Signature: tools.${toolName}(${compactInputSignature(inputJsonSchema)})`;
}

import * as z from "zod/v4";

const codedErrorSchema = z.object({ code: z.string() });

/** The string `code` of a Node system or API error (`"ENOENT"`, `"ERR_SCRIPT_EXECUTION_TIMEOUT"`, ...), when present. */
export function errorCode(cause: unknown): string | undefined {
  const parsed = codedErrorSchema.safeParse(cause);

  return parsed.success ? parsed.data.code : undefined;
}

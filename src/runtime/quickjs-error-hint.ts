const TEMPLATE_ESCAPE_HINT =
  " (Hint: inside JS backtick strings, escape \\${VAR}, \\\\n, and \\\\0, or use String.raw / tools.write for scripts.)";

const NUL_BYTE_HINT =
  ' (Hint: JS "\\0" embeds a NUL byte; use "\\\\0" or String.raw.)';

/**
 * Appends a concise escaping hint to QuickJS script errors that match common
 * template-literal or NUL-byte mistakes while preserving the original message verbatim.
 */
export function annotateScriptError(message: string): string {
  let annotated = message;

  if (/expected '\}' after template expression|Octal escape sequences are not allowed in template strings/.test(message)) {
    annotated += TEMPLATE_ESCAPE_HINT;
  }

  if (/Command must not contain NUL bytes\./.test(message)) {
    annotated += NUL_BYTE_HINT;
  }

  return annotated;
}

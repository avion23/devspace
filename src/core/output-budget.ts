/** Default maximum UTF-8 byte budget for returned job output text (16 KiB). */
export const DEFAULT_OUTPUT_MAX_BYTES = 16 * 1024;

/** Default maximum number of trailing lines preserved when truncating output. */
export const DEFAULT_OUTPUT_TAIL_LINES = 80;

/** Largest UTF-8 byte budget a caller may request for one job log read (256 KiB). */
export const MAX_OUTPUT_MAX_BYTES = 256 * 1024;

/** Largest trailing-line budget a caller may request for one job log read. */
export const MAX_OUTPUT_TAIL_LINES = 2_000;

/** Maximum number of deduplicated error/failure lines extracted across full output. */
export const MAX_EXTRACTED_ERROR_LINES = 20;

const MAX_ERROR_LINE_CHARS = 240;
const ERROR_LINE_PATTERN = /\b(?:error|fail(?:ed|ure)?|exception|panic|fatal|assertion)\b|err!|segmentation fault/i;
const UTF8_CONTINUATION_MASK = 0xc0;
const UTF8_CONTINUATION_TAG = 0x80;

/** Bounded output representation with byte accounting and extracted error diagnostics. */
export interface BudgetedOutput {
  text: string;
  totalBytes: number;
  truncated: boolean;
  errorLines: string[];
}

/** Options controlling byte and tail-line budgeting in `budgetTextOutput`. */
export interface OutputBudgetOptions {
  maxBytes?: number;
  tailLines?: number;
}

/**
 * Keeps at most the first `maxChars` UTF-16 code units of `text` without ending on half of a
 * surrogate pair, so the cut never produces an unpaired surrogate.
 */
export function truncateChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;

  const lastKept = text.charCodeAt(maxChars - 1);
  const endsOnHighSurrogate = lastKept >= 0xd800 && lastKept <= 0xdbff;

  return text.slice(0, endsOnHighSurrogate ? maxChars - 1 : maxChars);
}

function capErrorLine(line: string): string {
  if (line.length <= MAX_ERROR_LINE_CHARS) return line;

  return `${truncateChars(line, MAX_ERROR_LINE_CHARS - 3)}...`;
}

function extractErrorLines(text: string): string[] {
  const seen = new Set<string>();
  const extracted: string[] = [];

  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();

    if (trimmed.length === 0 || !ERROR_LINE_PATTERN.test(trimmed)) continue;

    const capped = capErrorLine(trimmed);

    if (seen.has(capped)) continue;

    seen.add(capped);
    extracted.push(capped);

    if (extracted.length >= MAX_EXTRACTED_ERROR_LINES) break;
  }

  return extracted;
}

function isUtf8ContinuationByte(byte: number): boolean {
  return (byte & UTF8_CONTINUATION_MASK) === UTF8_CONTINUATION_TAG;
}

function sliceBufferStartUtf8(buffer: Buffer, maxBytes: number): string {
  if (maxBytes <= 0) return "";

  if (buffer.length <= maxBytes) return buffer.toString("utf8");

  let end = maxBytes;

  while (end > 0 && isUtf8ContinuationByte(buffer[end]!)) {
    end--;
  }

  return buffer.subarray(0, end).toString("utf8");
}

function sliceBufferEndUtf8(buffer: Buffer, maxBytes: number): string {
  if (maxBytes <= 0) return "";

  if (buffer.length <= maxBytes) return buffer.toString("utf8");

  let start = buffer.length - maxBytes;

  while (start < buffer.length && isUtf8ContinuationByte(buffer[start]!)) {
    start++;
  }

  return buffer.subarray(start).toString("utf8");
}

/** Bytes a UTF-8 lead byte announces for its whole sequence (1 for ASCII and stray bytes). */
function utf8SequenceLength(leadByte: number): number {
  if (leadByte >= 0xf0) return 4;

  if (leadByte >= 0xe0) return 3;

  if (leadByte >= 0xc0) return 2;

  return 1;
}

/** Length of a trailing multi-byte sequence whose remaining bytes lie beyond the end of `buffer`. */
function incompleteUtf8TailBytes(buffer: Buffer): number {
  const maxLookback = Math.min(3, buffer.length);

  for (let back = 1; back <= maxLookback; back++) {
    const byte = buffer[buffer.length - back]!;

    if (isUtf8ContinuationByte(byte)) continue;

    return utf8SequenceLength(byte) > back ? back : 0;
  }

  return 0;
}

/**
 * Decodes a byte window read at file offset `offset` without corrupting characters cut by
 * the window: leading continuation bytes are skipped when `offset > 0`, and a trailing
 * sequence still being written (cut by end of file) is dropped.
 */
export function decodeUtf8FromOffset(buffer: Buffer, offset: number): string {
  let start = 0;

  if (offset > 0) {
    while (start < buffer.length && isUtf8ContinuationByte(buffer[start]!)) {
      start += 1;
    }
  }

  const window = buffer.subarray(start);

  return window.subarray(0, window.length - incompleteUtf8TailBytes(window)).toString("utf8");
}

function formatTruncationMarker(omittedBytes: number): string {
  return `\n... [truncated ${omittedBytes} bytes] ...\n`;
}

function collectTailLines(lines: string[], tailLineLimit: number, maxTailBytes: number): string[] {
  if (tailLineLimit <= 0 || maxTailBytes <= 0) return [];

  const collected: string[] = [];
  let usedBytes = 0;

  for (let index = lines.length - 1; index >= 0 && collected.length < tailLineLimit; index--) {
    const line = lines[index]!;
    const separatorBytes = collected.length > 0 ? 1 : 0;
    const lineBytes = Buffer.byteLength(line, "utf8");

    if (usedBytes + separatorBytes + lineBytes > maxTailBytes) break;

    collected.push(line);
    usedBytes += separatorBytes + lineBytes;
  }

  collected.reverse();

  return collected;
}

function collectHeadLines(lines: string[], maxLineCount: number, maxHeadBytes: number): string[] {
  if (maxLineCount <= 0 || maxHeadBytes <= 0) return [];

  const collected: string[] = [];
  let usedBytes = 0;

  for (let index = 0; index < maxLineCount; index++) {
    const line = lines[index]!;
    const separatorBytes = collected.length > 0 ? 1 : 0;
    const lineBytes = Buffer.byteLength(line, "utf8");

    if (usedBytes + separatorBytes + lineBytes > maxHeadBytes) break;

    collected.push(line);
    usedBytes += separatorBytes + lineBytes;
  }

  return collected;
}

function truncateLineAware(text: string, totalBytes: number, maxBytes: number, tailLines: number): string {
  if (maxBytes <= 0) return "";

  const fullBuffer = Buffer.from(text, "utf8");
  const lines = text.split("\n");
  const markerPreview = formatTruncationMarker(totalBytes);
  const markerPreviewBytes = Buffer.byteLength(markerPreview, "utf8");

  if (maxBytes <= markerPreviewBytes + 8) {
    return sliceBufferStartUtf8(fullBuffer, maxBytes);
  }

  const tailBudget = tailLines > 0 ? Math.floor((maxBytes - markerPreviewBytes) * 0.65) : 0;
  const tail = collectTailLines(lines, tailLines, tailBudget);
  const tailText = tail.join("\n");
  const tailBytes = Buffer.byteLength(tailText, "utf8");

  if (tail.length === 0 && lines.length === 1) {
    return tailLines === 0
      ? sliceBufferStartUtf8(fullBuffer, maxBytes)
      : truncateSingleLongLine(fullBuffer, totalBytes, maxBytes);
  }

  const headLineLimit = lines.length - tail.length;
  const remainingForHead = maxBytes - tailBytes - markerPreviewBytes;
  const head = collectHeadLines(lines, headLineLimit, remainingForHead);
  const headText = head.join("\n");
  const headBytes = Buffer.byteLength(headText, "utf8");

  if (head.length === 0 && tail.length === 0) {
    return tailLines === 0
      ? sliceBufferStartUtf8(fullBuffer, maxBytes)
      : truncateSingleLongLine(fullBuffer, totalBytes, maxBytes);
  }

  const omittedBytes = Math.max(0, totalBytes - headBytes - tailBytes);
  const marker = formatTruncationMarker(omittedBytes);

  if (headBytes + Buffer.byteLength(marker, "utf8") + tailBytes > maxBytes) {
    return sliceBufferStartUtf8(fullBuffer, maxBytes);
  }

  if (head.length === 0) return `${marker.trimStart()}${tailText}`;

  if (tail.length === 0) return `${headText}${marker.trimEnd()}`;

  return `${headText}${marker}${tailText}`;
}

function truncateSingleLongLine(fullBuffer: Buffer, totalBytes: number, maxBytes: number): string {
  const probeMarker = formatTruncationMarker(totalBytes);
  const probeMarkerBytes = Buffer.byteLength(probeMarker, "utf8");

  if (maxBytes <= probeMarkerBytes + 8) {
    return sliceBufferStartUtf8(fullBuffer, maxBytes);
  }

  const contentBudget = maxBytes - probeMarkerBytes;
  const headBudget = Math.floor(contentBudget * 0.35);
  const tailBudget = contentBudget - headBudget;
  const headText = sliceBufferStartUtf8(fullBuffer, headBudget);
  const tailText = sliceBufferEndUtf8(fullBuffer, tailBudget);
  const usedContentBytes = Buffer.byteLength(headText, "utf8") + Buffer.byteLength(tailText, "utf8");
  const omittedBytes = Math.max(0, totalBytes - usedContentBytes);
  const marker = formatTruncationMarker(omittedBytes);

  if (Buffer.byteLength(headText, "utf8") + Buffer.byteLength(marker, "utf8") + Buffer.byteLength(tailText, "utf8") > maxBytes) {
    return sliceBufferStartUtf8(fullBuffer, maxBytes);
  }

  return `${headText}${marker}${tailText}`;
}

/**
 * Truncate output text to a UTF-8 byte budget without splitting multi-byte sequences,
 * while extracting up to `MAX_EXTRACTED_ERROR_LINES` high-signal error lines from the full text.
 */
export function budgetTextOutput(text: string, options?: OutputBudgetOptions): BudgetedOutput {
  const maxBytes = options?.maxBytes ?? DEFAULT_OUTPUT_MAX_BYTES;
  const tailLines = options?.tailLines ?? DEFAULT_OUTPUT_TAIL_LINES;

  if (!Number.isFinite(maxBytes) || maxBytes < 0) {
    throw new RangeError(`maxBytes must be a non-negative finite number; received ${maxBytes}.`);
  }

  if (!Number.isFinite(tailLines) || tailLines < 0) {
    throw new RangeError(`tailLines must be a non-negative finite number; received ${tailLines}.`);
  }

  const totalBytes = Buffer.byteLength(text, "utf8");
  const errorLines = extractErrorLines(text);

  if (totalBytes <= maxBytes) {
    return {
      text,
      totalBytes,
      truncated: false,
      errorLines,
    };
  }

  return {
    text: truncateLineAware(text, totalBytes, Math.floor(maxBytes), Math.floor(tailLines)),
    totalBytes,
    truncated: true,
    errorLines,
  };
}

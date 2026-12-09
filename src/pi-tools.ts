import type { WireInput } from "./json-value.js";
import { constants } from "node:fs";
import { access, lstat, mkdir, open, realpath, type FileHandle } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { assertNoSymlinkPathAncestors } from "./roots.js";
import { finished } from "node:stream/promises";
import {
  createEditTool,
  createWriteTool,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  formatSize,
  truncateHead,
  type EditOperations,
  type EditToolInput,
  type EditToolDetails,
  type ReadToolInput,
  type TruncationResult,
  type WriteOperations,
  type WriteToolInput,
  type AgentToolResult,
} from "@earendil-works/pi-coding-agent";
import { isPathInsideRoot } from "./roots.js";

// `@earendil-works/pi-coding-agent` does not publicly export its image
// signature sniff (only "." and "./rpc-entry" are in its `exports` map), so
// it is reimplemented here against the formats its read tool supports:
// JPEG, PNG (rejecting APNG), GIF, WEBP, and BMP. Detection reads only the
// leading bytes needed for each signature, matching the upstream sniff window.
const IMAGE_TYPE_SNIFF_BYTES = 4100;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

// Images go to the model whole, so they keep a size cap. Text is streamed.
const MAX_READ_IMAGE_BYTES = 5 * 1024 * 1024;
const READ_NO_FOLLOW = (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

const PI_IMAGE_PROCESSOR_URL = new URL(
  "./utils/image-process.js",
  import.meta.resolve("@earendil-works/pi-coding-agent"),
).href;

type PiImageProcessResult =
  | { ok: true; data: string; mimeType: string; hints: string[] }
  | { ok: false; message: string };

function detectSupportedImageMimeType(buffer: Buffer): string | undefined {
  if (startsWithBytes(buffer, [0xff, 0xd8, 0xff])) {
    return buffer[3] === 0xf7 ? undefined : "image/jpeg";
  }

  if (startsWithBytes(buffer, PNG_SIGNATURE)) {
    return isPng(buffer) && !isAnimatedPng(buffer) ? "image/png" : undefined;
  }

  if (startsWithAscii(buffer, 0, "GIF")) return "image/gif";

  if (startsWithAscii(buffer, 0, "RIFF") && startsWithAscii(buffer, 8, "WEBP")) return "image/webp";

  if (startsWithAscii(buffer, 0, "BM") && isBmp(buffer)) return "image/bmp";

  return undefined;
}

async function detectSupportedImageMimeTypeFromFile(fileHandle: FileHandle): Promise<string | undefined> {
  const buffer = Buffer.alloc(IMAGE_TYPE_SNIFF_BYTES);
  const { bytesRead } = await fileHandle.read(buffer, 0, IMAGE_TYPE_SNIFF_BYTES, 0);

  return detectSupportedImageMimeType(buffer.subarray(0, bytesRead));
}

function isPng(buffer: Buffer): boolean {
  return buffer.length >= 16
    && readUint32BE(buffer, PNG_SIGNATURE.length) === 13
    && startsWithAscii(buffer, 12, "IHDR");
}

function isAnimatedPng(buffer: Buffer): boolean {
  let offset = PNG_SIGNATURE.length;

  while (offset + 8 <= buffer.length) {
    const chunkLength = readUint32BE(buffer, offset);
    const chunkTypeOffset = offset + 4;

    if (startsWithAscii(buffer, chunkTypeOffset, "acTL")) return true;

    if (startsWithAscii(buffer, chunkTypeOffset, "IDAT")) return false;
    const nextOffset = offset + 8 + chunkLength + 4;

    if (nextOffset <= offset || nextOffset > buffer.length) return false;
    offset = nextOffset;
  }

  return false;
}

function isBmp(buffer: Buffer): boolean {
  if (buffer.length < 26) return false;
  const declaredFileSize = readUint32LE(buffer, 2);
  const pixelDataOffset = readUint32LE(buffer, 10);
  const dibHeaderSize = readUint32LE(buffer, 14);

  if (declaredFileSize !== 0 && declaredFileSize < 26) return false;

  if (pixelDataOffset < 14 + dibHeaderSize) return false;

  if (declaredFileSize !== 0 && pixelDataOffset >= declaredFileSize) return false;

  let colorPlanes: number;
  let bitsPerPixel: number;

  if (dibHeaderSize === 12) {
    colorPlanes = readUint16LE(buffer, 22);
    bitsPerPixel = readUint16LE(buffer, 24);
  } else if (dibHeaderSize >= 40 && dibHeaderSize <= 124) {
    if (buffer.length < 30) return false;
    colorPlanes = readUint16LE(buffer, 26);
    bitsPerPixel = readUint16LE(buffer, 28);
  } else {
    return false;
  }

  return colorPlanes === 1 && [1, 4, 8, 16, 24, 32].includes(bitsPerPixel);
}

function readUint16LE(buffer: Buffer, offset: number): number {
  return (buffer[offset] ?? 0) + ((buffer[offset + 1] ?? 0) << 8);
}

function readUint32BE(buffer: Buffer, offset: number): number {
  return (buffer[offset] ?? 0) * 0x1000000
    + ((buffer[offset + 1] ?? 0) << 16)
    + ((buffer[offset + 2] ?? 0) << 8)
    + (buffer[offset + 3] ?? 0);
}

function readUint32LE(buffer: Buffer, offset: number): number {
  return (buffer[offset] ?? 0)
    + ((buffer[offset + 1] ?? 0) << 8)
    + ((buffer[offset + 2] ?? 0) << 16)
    + (buffer[offset + 3] ?? 0) * 0x1000000;
}

function startsWithBytes(buffer: Buffer, bytes: number[]): boolean {
  if (buffer.length < bytes.length) return false;

  return bytes.every((byte, index) => buffer[index] === byte);
}

function startsWithAscii(buffer: Buffer, offset: number, text: string): boolean {
  if (buffer.length < offset + text.length) return false;

  for (let index = 0; index < text.length; index++) {
    if (buffer[offset + index] !== text.charCodeAt(index)) return false;
  }

  return true;
}

function formatImageReadLimitError(path: string, sizeBytes: number): string {
  const groupedBytes = String(sizeBytes).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const sizeMb = (sizeBytes / (1024 * 1024)).toFixed(1);

  return `${path} (${groupedBytes} bytes, ${sizeMb} MB) exceeds the 5 MB image read limit for LLM ingestion.`;
}

type McpContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

export type ToolResponse<TDetails = unknown> = {
  content: McpContent[];
  details?: TDetails;
  isError?: boolean;
};

interface ToolContext {
  cwd: string;
}

function toMcpContent(result: AgentToolResult<WireInput>): McpContent[] {
  return result.content.map((content) => {
    if (content.type === "text") {
      return { type: "text", text: content.text };
    }

    return {
      type: "image",
      data: content.data,
      mimeType: content.mimeType,
    };
  });
}

function formatToolError(error: WireInput): McpContent[] {
  const message = error instanceof Error ? error.message : String(error);

  return [{ type: "text", text: message }];
}

async function runTool<TInput, TDetails = never>(
  execute: (input: TInput) => Promise<AgentToolResult<TDetails>>,
  input: TInput,
  _context: ToolContext,
): Promise<ToolResponse<TDetails>> {
  try {
    const result = await execute(input);

    return {
      content: toMcpContent(result),
      details: result.details,
    };
  } catch (error) {
    return { content: formatToolError(error), isError: true };
  }
}

// `totalLines`/`totalBytes` describe the full file; when the read stopped
// early (line/byte/limit bound hit before EOF) they are deleted below
// because they would otherwise describe only the inspected prefix.
type HeadTruncation = Omit<TruncationResult, "totalLines" | "totalBytes">
  & Partial<Pick<TruncationResult, "totalLines" | "totalBytes">>;

/**
 * Streams the requested line range instead of loading the whole file, so a
 * multi-gigabyte log costs at most the output cap in memory. Output matches
 * the dependency's read tool: the same line/byte caps and continuation hints.
 */
async function readTextFile(
  fileHandle: FileHandle,
  path: string,
  offset = 1,
  limit?: number,
): Promise<AgentToolResult<{ truncation: HeadTruncation } | undefined>> {
  const stream = fileHandle.createReadStream({ encoding: "utf8", highWaterMark: 64 * 1024, autoClose: false });
  let line = 1;
  let prefix = "";
  let bytes = 0;
  let stopped = false;
  let completed = false;
  let failure: WireInput;

  function append(text: string): void {
    prefix += text;
    bytes += Buffer.byteLength(text, "utf8");
  }

  try {
    reading: for await (const chunk of stream) {
      // SAFETY: createReadStream with an encoding yields strings.
      const text = chunk as string;
      let start = 0;

      do {
        const end = text.indexOf("\n", start);
        const segment = text.slice(start, end === -1 ? text.length : end);

        if (line >= offset) {
          // A terminal empty line doesn't count toward truncateHead's
          // line cap. Inspect only a bounded fragment beyond it.
          if (line - offset >= DEFAULT_MAX_LINES && (segment.length > 0 || end !== -1)) {
            append(segment.length > 0 ? segment.slice(0, 2) : "\n");
            stopped = true;
            break reading;
          }

          append(segment);

          if (bytes > DEFAULT_MAX_BYTES) {
            stopped = true;
            break reading;
          }

          if (end !== -1) {
            if (limit !== undefined && line - offset + 1 >= limit) {
              stopped = true;
              break reading;
            }

            append("\n");

            if (bytes > DEFAULT_MAX_BYTES) {
              stopped = true;
              break reading;
            }
          }
        }

        if (end === -1) break;
        line++;
        start = end + 1;
      } while (start <= text.length);
    }

    completed = true;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    stream.destroy();
    // Only suppress expected stream-teardown codes after early bounded stop or clean EOF,
    // never a real I/O error racing with stream closure.
    await finished(stream, { cleanup: true }).catch((error: NodeJS.ErrnoException) => {
      const expectedTeardown = (stopped && error.code === "ABORT_ERR")
        || (completed && error.code === "ERR_STREAM_PREMATURE_CLOSE");

      if (!failure && !expectedTeardown) throw error;
    });
  }

  if (offset > line) {
    return {
      content: [{ type: "text", text: `[End of file: offset ${offset} is past the ${line} lines in this file.]` }],
      details: undefined,
    };
  }

  const truncation: HeadTruncation = truncateHead(prefix);

  if (stopped) {
    delete truncation.totalLines;
    delete truncation.totalBytes;
  }

  let output = truncation.content;
  let details: { truncation: HeadTruncation } | undefined;

  if (truncation.firstLineExceedsLimit) {
    output = `[Line ${offset} exceeds ${formatSize(DEFAULT_MAX_BYTES)} limit. Use bash: sed -n '${offset}p' ${path} | head -c ${DEFAULT_MAX_BYTES}]`;
    details = { truncation };
  } else if (stopped || truncation.truncated) {
    const outputLines = truncation.truncated ? truncation.outputLines : line - offset + 1;
    const endLine = offset + outputLines - 1;
    const sizeNote = truncation.truncatedBy === "bytes" ? ` (${formatSize(DEFAULT_MAX_BYTES)} limit)` : "";
    output += `\n\n[Showing lines ${offset}-${endLine}${sizeNote}. Use offset=${endLine + 1} to continue.]`;

    if (truncation.truncated) details = { truncation };
  }

  return { content: [{ type: "text", text: output }], details };
}

/**
 * `input.path` is an absolute path the caller already confined to its read
 * roots; `ancestorRoot` is the canonical directory that confinement resolved to.
 */
export async function readFileTool(
  input: ReadToolInput,
  context: ToolContext,
  ancestorRoot: string,
): Promise<ToolResponse> {
  for (const name of ["offset", "limit"] as const) {
    const value = input[name];

    if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
      return { content: [{ type: "text", text: `${name} must be a positive safe integer` }], isError: true };
    }
  }

  return runTool(async (params) => {
    const checked = await lstat(params.path);

    if (!checked.isFile()) {
      throw new Error(`${params.path} is not a regular file (directories, FIFOs, sockets, and size-0 special files cannot be read with this tool).`);
    }

    await assertNoSymlinkPathAncestors(params.path, ancestorRoot);

    const fileHandle = await open(params.path, constants.O_RDONLY | READ_NO_FOLLOW);

    try {
      const stats = await fileHandle.stat();

      if (!stats.isFile() || checked.dev !== stats.dev || checked.ino !== stats.ino) {
        throw new Error(`${params.path} changed while it was being opened.`);
      }

      const mimeType = await detectSupportedImageMimeTypeFromFile(fileHandle);

      // Awaited here so the finally below closes the handle only after the stream is done.
      if (!mimeType) return await readTextFile(fileHandle, params.path, params.offset, params.limit);

      if (stats.size > MAX_READ_IMAGE_BYTES) {
        throw new Error(formatImageReadLimitError(params.path, stats.size));
      }

      // SAFETY: Pi's read tool imports this function from the same dependency's shipped image-process module.
      const { processImage } = await import(PI_IMAGE_PROCESSOR_URL) as {
        processImage: (bytes: Uint8Array, mimeType: string) => Promise<PiImageProcessResult>;
      };

      const processed = await processImage(await fileHandle.readFile(), mimeType);

      if (!processed.ok) {
        return { content: [{ type: "text", text: processed.message }], details: undefined };
      }

      return {
        content: [{ type: "image", data: processed.data, mimeType: processed.mimeType }],
        details: undefined,
      };
    } finally {
      await fileHandle.close();
    }
  }, {
    path: input.path,
    offset: input.offset,
    limit: input.limit,
  }, context);
}

async function assertCanonicalNoFollowTarget(
  actualPath: string,
  expectedPath: string,
  logicalCwd: string,
  canonicalCwd: string,
): Promise<void> {
  if (actualPath !== expectedPath) {
    throw new Error(`Refusing path modified by normalization: ${actualPath}`);
  }

  if (!isPathInsideRoot(actualPath, canonicalCwd) && !isPathInsideRoot(actualPath, logicalCwd)) {
    throw new Error(`Path resolves outside allowed roots: ${actualPath}`);
  }

  const parentCanonical = await realpath(dirname(actualPath)).catch(() => undefined);

  if (parentCanonical && !isPathInsideRoot(parentCanonical, canonicalCwd)) {
    throw new Error(`Path resolves outside allowed roots: ${actualPath}`);
  }

  try {
    const metadata = await lstat(actualPath);

    if (metadata.isSymbolicLink()) {
      throw new Error(`${actualPath} is a symbolic link and cannot be modified.`);
    }
  } catch (error) {
    // Missing target is expected when creating a new file in writeFileTool.
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
}

function confinedWriteOperations(
  expectedPath: string,
  logicalCwd: string,
  canonicalCwd: string,
): WriteOperations {
  return {
    mkdir: async (dir) => {
      if (
        dir !== dirname(expectedPath)
        || (!isPathInsideRoot(dir, canonicalCwd) && !isPathInsideRoot(dir, logicalCwd))
      ) {
        throw new Error(`Refusing unsafe directory creation: ${dir}`);
      }

      await mkdir(dir, { recursive: true });
    },
    writeFile: async (absolutePath, content) => {
      await assertCanonicalNoFollowTarget(absolutePath, expectedPath, logicalCwd, canonicalCwd);

      const handle = await open(
        absolutePath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0),
        0o666,
      );

      try {
        await handle.writeFile(content, "utf8");
      } finally {
        await handle.close();
      }
    },
  };
}

function confinedEditOperations(
  expectedPath: string,
  logicalCwd: string,
  canonicalCwd: string,
): EditOperations {
  return {
    access: async (absolutePath) => {
      await assertCanonicalNoFollowTarget(absolutePath, expectedPath, logicalCwd, canonicalCwd);
      await access(absolutePath, constants.R_OK | constants.W_OK);
    },
    readFile: async (absolutePath) => {
      await assertCanonicalNoFollowTarget(absolutePath, expectedPath, logicalCwd, canonicalCwd);
      const handle = await open(absolutePath, constants.O_RDONLY | READ_NO_FOLLOW);

      try {
        return await handle.readFile();
      } finally {
        await handle.close();
      }
    },
    writeFile: async (absolutePath, content) => {
      await assertCanonicalNoFollowTarget(absolutePath, expectedPath, logicalCwd, canonicalCwd);

      const handle = await open(
        absolutePath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0),
        0o666,
      );

      try {
        await handle.writeFile(content, "utf8");
      } finally {
        await handle.close();
      }
    },
  };
}

export async function writeFileTool(input: WriteToolInput, context: ToolContext): Promise<ToolResponse> {
  const logicalCwd = resolve(context.cwd);
  const expectedPath = resolve(logicalCwd, input.path);
  const canonicalCwd = await realpath(logicalCwd).catch(() => logicalCwd);

  const tool = createWriteTool(context.cwd, {
    operations: confinedWriteOperations(expectedPath, logicalCwd, canonicalCwd),
  });

  return runTool((params) => tool.execute("write_file", params), {
    path: expectedPath,
    content: input.content,
  }, context);
}

export async function editFileTool(input: EditToolInput, context: ToolContext): Promise<ToolResponse<EditToolDetails>> {
  const logicalCwd = resolve(context.cwd);
  const expectedPath = resolve(logicalCwd, input.path);
  const canonicalCwd = await realpath(logicalCwd).catch(() => logicalCwd);

  const tool = createEditTool(context.cwd, {
    operations: confinedEditOperations(expectedPath, logicalCwd, canonicalCwd),
  });

  return runTool((params) => tool.execute("edit_file", params), {
    path: expectedPath,
    edits: input.edits,
  }, context);
}

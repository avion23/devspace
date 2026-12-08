import assert from "node:assert/strict";
import test from "node:test";
import { AdmissionGate, AdmissionRejectedError, concurrencyLimiter } from "./concurrency.js";
import {
  canonicalHandleKey,
  formatAgentHandle,
  formatExecutionHandle,
  formatProcessHandle,
  parseJobHandle,
  validateCustomAgentRequestId,
} from "./handles.js";
import { isTerminalJobStatus, jobSnapshotSchema, waitResultSchema } from "./job-types.js";
import {
  budgetTextOutput,
  decodeUtf8FromOffset,
  DEFAULT_OUTPUT_MAX_BYTES,
  DEFAULT_OUTPUT_TAIL_LINES,
  MAX_EXTRACTED_ERROR_LINES,
} from "./output-budget.js";

test("formatExecutionHandle normalizes raw ids and preserves exec_ prefix", () => {
  assert.equal(formatExecutionHandle("123e4567"), "exec_123e4567");
  assert.equal(formatExecutionHandle("exec_123e4567"), "exec_123e4567");
  assert.throws(() => formatExecutionHandle(""), /non-empty/);
  assert.throws(() => formatExecutionHandle("exec_"), /non-empty/);
});

test("formatProcessHandle validates positive safe integers", () => {
  assert.equal(formatProcessHandle(1), "proc_1");
  assert.equal(formatProcessHandle(42), "proc_42");
  assert.throws(() => formatProcessHandle(0), /positive safe integer/);
  assert.throws(() => formatProcessHandle(-1), /positive safe integer/);
  assert.throws(() => formatProcessHandle(1.5), /positive safe integer/);
  assert.throws(() => formatProcessHandle(Number.NaN), /positive safe integer/);
  assert.throws(() => formatProcessHandle(Number.MAX_SAFE_INTEGER + 1), /positive safe integer/);
});

test("formatAgentHandle preserves agt_ handles and prefixes custom agent ids", () => {
  assert.equal(formatAgentHandle("agt_abc-123"), "agt_abc-123");
  assert.equal(formatAgentHandle("my-agent"), "agent:my-agent");
  assert.throws(() => formatAgentHandle("agt_"), /non-empty/);
  assert.throws(() => formatAgentHandle(""), /Subagent id/);
});

test("validateCustomAgentRequestId validates shape and rejects reserved prefixes", () => {
  assert.equal(validateCustomAgentRequestId("review-task_1:v2"), "review-task_1:v2");
  assert.throws(() => validateCustomAgentRequestId(""), /Request id/);
  assert.throws(() => validateCustomAgentRequestId("-bad"), /Request id/);

  for (const reserved of ["exec_1", "proc_1", "wf_1", "wfl_1", "agent:foo"]) {
    assert.throws(() => validateCustomAgentRequestId(reserved), /reserved prefix/);
  }
});

test("parseJobHandle parses valid handles across all four job kinds", () => {
  assert.deepEqual(parseJobHandle("exec_abc123"), {
    kind: "execution",
    id: "exec_abc123",
    rawId: "exec_abc123",
  });
  assert.deepEqual(parseJobHandle("proc_1"), {
    kind: "process",
    id: "proc_1",
    sessionId: 1,
  });
  assert.deepEqual(parseJobHandle("proc_42"), {
    kind: "process",
    id: "proc_42",
    sessionId: 42,
  });
  assert.deepEqual(parseJobHandle("wf_run_99"), {
    kind: "workflow",
    id: "wf_run_99",
    rawId: "wf_run_99",
  });
  assert.deepEqual(parseJobHandle("wfl_run_99"), {
    kind: "workflow",
    id: "wfl_run_99",
    rawId: "wfl_run_99",
  });
  assert.deepEqual(parseJobHandle("agt_uuid_1"), {
    kind: "agent",
    id: "agt_uuid_1",
    rawId: "agt_uuid_1",
  });
  assert.deepEqual(parseJobHandle("agent:my-id"), {
    kind: "agent",
    id: "agent:my-id",
    rawId: "my-id",
  });

  assert.equal(canonicalHandleKey(parseJobHandle("agt_1")), "agent:agt_1");
  assert.equal(canonicalHandleKey(parseJobHandle("proc_42")), "process:42");
});

test("parseJobHandle rejects malformed, empty, and non-canonical handles", () => {
  const invalidHandles = [
    "",
    "exec_",
    "proc_",
    "proc_0",
    "proc_-1",
    "proc_01",
    "proc_1a",
    "proc_1.5",
    "proc_9007199254740992",
    "wf_",
    "wfl_",
    "agt_",
    "agent:",
    "agent:agt_123",
    "agent:-invalid",
    "unknown_123",
    "123",
  ];

  for (const handle of invalidHandles) {
    assert.throws(() => parseJobHandle(handle), Error, `Expected handle "${handle}" to be rejected`);
  }
});

test("decodeUtf8FromOffset skips leading continuation bytes when offset > 0", () => {
  const raw = Buffer.from("éclair-end", "utf8");
  const sliceMidChar = raw.subarray(1);
  const decoded = decodeUtf8FromOffset(sliceMidChar, 1);

  assert.equal(decoded, "clair-end");
  assert.equal(decoded.includes("\ufffd"), false);
});

test("isTerminalJobStatus classifies running vs terminal statuses", () => {
  assert.equal(isTerminalJobStatus("running"), false);
  assert.equal(isTerminalJobStatus("completed"), true);
  assert.equal(isTerminalJobStatus("failed"), true);
  assert.equal(isTerminalJobStatus("cancelled"), true);
});

test("jobSnapshotSchema and waitResultSchema validate structured snapshots", () => {
  const snapshot = jobSnapshotSchema.parse({
    id: "exec_1",
    kind: "execution",
    status: "completed",
    running: false,
    result: { ok: true, count: 3 },
    output: ["done"],
    calls: [{ tool: "read", status: "ok", duration_ms: 12 }],
    exit_code: null,
    log_available: false,
  });

  const waitResult = waitResultSchema.parse({
    done: true,
    mode: "all",
    completed_ids: ["exec_1"],
    running_ids: [],
    jobs: [snapshot],
  });

  assert.equal(waitResult.done, true);
  assert.equal(waitResult.jobs.length, 1);
});

test("budgetTextOutput leaves small outputs untouched and extracts error lines", () => {
  assert.equal(DEFAULT_OUTPUT_MAX_BYTES, 16 * 1024);
  assert.equal(DEFAULT_OUTPUT_TAIL_LINES, 80);
  assert.equal(MAX_EXTRACTED_ERROR_LINES, 20);

  const input = [
    "starting build",
    "Error: failed to compile module",
    "ok",
  ].join("\n");

  const result = budgetTextOutput(input);

  assert.equal(result.truncated, false);
  assert.equal(result.text, input);
  assert.equal(result.totalBytes, Buffer.byteLength(input, "utf8"));
  assert.deepEqual(result.errorLines, ["Error: failed to compile module"]);
});

test("budgetTextOutput truncates within maxBytes and preserves UTF-8 multi-byte boundaries", () => {
  const emoji = "😀"; // 4 UTF-8 bytes
  const cjk = "日本語テスト"; // 18 UTF-8 bytes
  const singleLine = `${emoji.repeat(200)}${cjk.repeat(100)}`;

  for (const maxBytes of [3, 7, 45, 97, 250]) {
    const budgeted = budgetTextOutput(singleLine, { maxBytes });

    assert.equal(budgeted.truncated, true);
    assert.ok(Buffer.byteLength(budgeted.text, "utf8") <= maxBytes);
    assert.equal(budgeted.text.includes("\uFFFD"), false);
  }
});

test("budgetTextOutput keeps head and tail lines while extracting deduplicated capped error lines", () => {
  const lines: string[] = ["HEAD_LINE_1", "HEAD_LINE_2"];

  for (let index = 0; index < 30; index++) {
    lines.push(`Error #${index}: ${"x".repeat(300)}`);
    lines.push(`Error #${index}: ${"x".repeat(300)}`);
  }

  lines.push("npm ERR! code ELIFECYCLE");
  lines.push("Segmentation fault (core dumped)");
  lines.push("TAIL_LINE_PENULTIMATE");
  lines.push("TAIL_LINE_FINAL");

  const fullText = lines.join("\n");
  const budgeted = budgetTextOutput(fullText, { maxBytes: 1200, tailLines: 5 });

  assert.equal(budgeted.truncated, true);
  assert.equal(budgeted.totalBytes, Buffer.byteLength(fullText, "utf8"));
  assert.ok(Buffer.byteLength(budgeted.text, "utf8") <= 1200);
  assert.ok(budgeted.text.includes("HEAD_LINE_1"));
  assert.ok(budgeted.text.includes("TAIL_LINE_FINAL"));
  assert.ok(budgeted.text.includes("truncated"));
  assert.equal(budgeted.errorLines.length, MAX_EXTRACTED_ERROR_LINES);
  assert.equal(new Set(budgeted.errorLines).size, budgeted.errorLines.length);

  for (const errorLine of budgeted.errorLines) {
    assert.ok(errorLine.length <= 240);
  }
});

test("budgetTextOutput extracts diverse failure patterns from full input even when truncated", () => {
  const filler = "normal output line\n".repeat(400);

  const fullText = [
    "FATAL: out of memory",
    filler,
    "panic: index out of range",
    filler,
    "Assertion failed: x > 0",
    "Unhandled exception in worker",
    "npm ERR! network timeout",
    "Segmentation fault at 0x0",
    "tail ok",
  ].join("\n");

  const budgeted = budgetTextOutput(fullText, { maxBytes: 512, tailLines: 2 });

  assert.equal(budgeted.truncated, true);
  assert.deepEqual(budgeted.errorLines, [
    "FATAL: out of memory",
    "panic: index out of range",
    "Assertion failed: x > 0",
    "Unhandled exception in worker",
    "npm ERR! network timeout",
    "Segmentation fault at 0x0",
  ]);
});

test("budgetTextOutput supports tailLines: 0 and maxBytes: 0 edge cases", () => {
  const text = "alpha\nbeta\ngamma";
  const zeroBytes = budgetTextOutput(text, { maxBytes: 0 });

  assert.equal(zeroBytes.text, "");
  assert.equal(zeroBytes.truncated, true);
  assert.equal(zeroBytes.totalBytes, Buffer.byteLength(text, "utf8"));

  const zeroTail = budgetTextOutput("x".repeat(200), { maxBytes: 40, tailLines: 0 });

  assert.equal(zeroTail.truncated, true);
  assert.equal(zeroTail.text, "x".repeat(40));
});

const settle = () => new Promise((resolve) => setImmediate(resolve));

async function afterMicrotasks(count: number): Promise<void> {
  for (let index = 0; index < count; index += 1) await Promise.resolve();
}

test("concurrency limiter never runs more tasks than its limit", async () => {
  // A caller can arrive at any microtask boundary after a slot is released.
  for (let delay = 0; delay < 8; delay += 1) {
    const limit = concurrencyLimiter(4);
    let active = 0;
    let peak = 0;
    const releases: Array<() => void> = [];

    const task = () => limit(async () => {
      peak = Math.max(peak, ++active);
      await new Promise<void>((resolve) => releases.push(resolve));
      active--;
    });

    const started = Array.from({ length: 5 }, task);
    await settle();
    releases.shift()?.();
    await afterMicrotasks(delay);
    started.push(task());
    await settle();

    while (releases.length > 0) {
      releases.shift()?.();
      await settle();
    }

    await Promise.all(started);
    assert.equal(peak, 4, `peak exceeded the limit with a caller arriving after ${delay} microtasks`);
  }
});

test("AdmissionGate bounds holders and waiters, rejects a full queue, and hands a released slot to the next waiter", async () => {
  const gate = new AdmissionGate(2, 1);
  const never = new AbortController().signal;
  const releaseFirst = await gate.acquire(never);
  const releaseSecond = await gate.acquire(never);
  const queued = gate.acquire(never);

  assert.deepEqual(gate.snapshot(), { active: 2, queued: 1, rejected: 0 });

  await assert.rejects(gate.acquire(never), (error: Error) => error instanceof AdmissionRejectedError && error.reason === "queue_full");
  assert.deepEqual(gate.snapshot(), { active: 2, queued: 1, rejected: 1 });

  releaseFirst();
  // Releasing twice must not free a second slot.
  releaseFirst();

  const releaseQueued = await queued;

  assert.deepEqual(gate.snapshot(), { active: 2, queued: 0, rejected: 1 });

  releaseSecond();
  releaseQueued();
  assert.deepEqual(gate.snapshot(), { active: 0, queued: 0, rejected: 1 });

  assert.throws(() => new AdmissionGate(0, 1), RangeError);
  assert.throws(() => new AdmissionGate(1, -1), RangeError);
});

test("AdmissionGate drops an aborted waiter at once and never grants it a slot", async () => {
  const gate = new AdmissionGate(1, 4);
  const never = new AbortController().signal;
  const release = await gate.acquire(never);
  const abandoned = new AbortController();
  const waiting = gate.acquire(abandoned.signal);
  const patient = gate.acquire(never);

  assert.equal(gate.snapshot().queued, 2);

  abandoned.abort();
  await assert.rejects(waiting, (error: Error) => error instanceof AdmissionRejectedError && error.reason === "aborted");
  assert.deepEqual(gate.snapshot(), { active: 1, queued: 1, rejected: 0 });

  // The freed slot skips the abandoned caller and goes to the one still waiting.
  release();
  (await patient)();
  assert.deepEqual(gate.snapshot(), { active: 0, queued: 0, rejected: 0 });

  await assert.rejects(gate.acquire(abandoned.signal), AdmissionRejectedError);
  assert.equal(gate.snapshot().active, 0, "an already-aborted caller takes no slot");
});

test("AdmissionGate passes on a slot handed to a waiter that aborts in the same turn", async () => {
  const gate = new AdmissionGate(1, 4);
  const never = new AbortController().signal;
  const release = await gate.acquire(never);
  const leaving = new AbortController();
  const left = gate.acquire(leaving.signal);
  const patient = gate.acquire(never);

  // The hand-off happens first, so the abort finds no listener left on the waiter.
  release();
  leaving.abort();

  await assert.rejects(left, (error: Error) => error instanceof AdmissionRejectedError && error.reason === "aborted");

  const releasePatient = await patient;

  assert.deepEqual(gate.snapshot(), { active: 1, queued: 0, rejected: 0 }, "the slot went to the caller still waiting");
  releasePatient();
  assert.deepEqual(gate.snapshot(), { active: 0, queued: 0, rejected: 0 });

  // Control: with nobody behind it, the returned slot is simply freed.
  const held = await gate.acquire(never);
  const alone = new AbortController();
  const lone = gate.acquire(alone.signal);

  held();
  alone.abort();
  await assert.rejects(lone, AdmissionRejectedError);
  assert.equal(gate.snapshot().active, 0);
});

import { isJsonString, isObjectValue, optionalFields } from "./json-value.js";
import { unsafeNarrow } from "./unsafe-narrow.js";
import type { JsonObject, WireInput } from "./json-value.js";
import assert from "node:assert/strict";
import test from "node:test";
import { registerAppResource, registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { createMcpHandler } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import {
  compileMcpRegistrationSurface,
  createModernMcpServerAdapter,
} from "./mcp-modern-server.js";

test("modern registration adapter preserves tools and request metadata", async (t) => {
  const handler = createMcpHandler(() => {
    const adapter = createModernMcpServerAdapter({
      name: "devspace-modern-test",
      version: "1.0.0",
    });

    registerAppTool(
      adapter.registrationTarget,
      "echo_scope",
      {
        description: "Echo the modern request scope.",
        inputSchema: { value: z.string() },
        _meta: {},
      },
      async ({ value }, { _meta }) => ({
        content: [{
          type: "text",
          text: `${value}:${String(_meta?.["openai/session"] ?? "missing")}`,
        }],
      }),
    );

    return adapter.server;
  }, { legacy: "reject" });

  t.after(async () => handler.close());

  const listed = await handler.fetch(modernRequest("tools/list", {}));
  assert.equal(listed.status, 200);

  // SAFETY: The surrounding checks or construction already match this type.
  const listBody = await listed.json() as {
    result?: { tools?: Array<{ name?: string }> };
  };

  assert.ok(listBody.result?.tools?.some((tool) => tool.name === "echo_scope"));

  const called = await handler.fetch(modernRequest("tools/call", {
    name: "echo_scope",
    arguments: { value: "ok" },
    _meta: { "openai/session": "modern-chat" },
  }));

  assert.equal(called.status, 200, await called.clone().text());

  // SAFETY: The surrounding checks or construction already match this type.
  const callBody = await called.json() as {
    result?: { content?: Array<{ text?: string }> };
  };

  assert.equal(callBody.result?.content?.[0]?.text, "ok:modern-chat");
});

test("modern registration adapter reports calls the SDK rejects for invalid arguments, without argument values", async (t) => {
  const rejected: Array<{ toolName: string; detail: string }> = [];
  let handled = 0;

  const handlerFor = (observe: boolean) => createMcpHandler(() => {
    const adapter = createModernMcpServerAdapter(
      { name: "devspace-modern-test", version: "1.0.0" },
      undefined,
      observe ? (toolName, detail) => rejected.push({ toolName, detail }) : undefined,
    );

    adapter.registrationTarget.registerTool(
      "open_thing",
      {
        description: "Opens a thing.",
        inputSchema: { path: z.string(), mode: z.enum(["checkout", "worktree"]).optional() },
      },
      async ({ path }) => {
        handled += 1;

        return { content: [{ type: "text", text: path }] };
      },
    );

    return adapter.server;
  }, { legacy: "reject" });

  const observed = handlerFor(true);
  const plain = handlerFor(false);

  t.after(async () => {
    await observed.close();
    await plain.close();
  });

  const invalid = await observed.fetch(modernRequest("tools/call", {
    name: "open_thing",
    arguments: { path: 7, mode: "hunter2-secret" },
  }));

  // SAFETY: The surrounding checks or construction already match this type.
  const invalidBody = await invalid.json() as { result?: { isError?: boolean } };

  assert.equal(invalidBody.result?.isError, true, "the SDK still answers the rejected call itself");
  assert.equal(handled, 0);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0]!.toolName, "open_thing");
  assert.match(rejected[0]!.detail, /path: .*mode: /);
  assert.doesNotMatch(rejected[0]!.detail, /hunter2-secret/, "argument values never reach the log");

  const valid = await observed.fetch(modernRequest("tools/call", { name: "open_thing", arguments: { path: "/tmp/x" } }));

  assert.equal(valid.status, 200);
  assert.equal(handled, 1);
  assert.equal(rejected.length, 1, "a valid call is not reported");

  // Observing validation must not change the schema a host receives.
  const [observedList, plainList] = await Promise.all([
    observed.fetch(modernRequest("tools/list", {})).then((response) => response.text()),
    plain.fetch(modernRequest("tools/list", {})).then((response) => response.text()),
  ]);

  assert.equal(observedList, plainList);
});

test("modern registration adapter preserves progress notifications", async (t) => {
  const handler = createMcpHandler(() => {
    const adapter = createModernMcpServerAdapter({
      name: "devspace-modern-test",
      version: "1.0.0",
    });

    registerAppTool(
      adapter.registrationTarget,
      "progress_echo",
      {
        inputSchema: {},
        _meta: {},
      },
      async (_input, { sendNotification }) => {
        await sendNotification({
          method: "notifications/progress",
          params: {
            progressToken: "modern-progress",
            progress: 1,
            total: 1,
          },
        });

        return { content: [{ type: "text", text: "done" }] };
      },
    );

    return adapter.server;
  }, { legacy: "reject" });

  t.after(async () => handler.close());

  const response = await handler.fetch(modernRequest("tools/call", {
    name: "progress_echo",
    arguments: {},
    _meta: { progressToken: "modern-progress" },
  }));

  assert.equal(response.status, 200, await response.clone().text());
  assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);

  const messages = (await response.text())
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data: "))
    // SAFETY: The surrounding checks or construction already match this type.
    .map((line) => unsafeNarrow<JsonObject>(JSON.parse(line.slice(6))));

  assert.ok(messages.some((message) => message.method === "notifications/progress"));
  assert.match(JSON.stringify(messages.at(-1)), /done/);
});

test("modern registration adapter preserves resources", async (t) => {
  const handler = createMcpHandler(() => {
    const adapter = createModernMcpServerAdapter({
      name: "devspace-modern-test",
      version: "1.0.0",
    });

    registerAppResource(
      adapter.registrationTarget,
      "Test resource",
      "ui://devspace/test.html",
      {},
      async (_uri, { _meta }) => ({
        contents: [{
          uri: "ui://devspace/test.html",
          mimeType: "text/html",
          text: `resource-ok:${String(_meta?.["openai/session"] ?? "missing")}`,
        }],
      }),
    );

    return adapter.server;
  }, { legacy: "reject" });

  t.after(async () => handler.close());

  const response = await handler.fetch(modernRequest("resources/read", {
    uri: "ui://devspace/test.html",
    _meta: { "openai/session": "resource-chat" },
  }));

  assert.equal(response.status, 200, await response.clone().text());
  assert.match(await response.text(), /resource-ok:resource-chat/);
});

test("compiled registration surface reuses static tool and resource definitions", async (t) => {
  let registrationBuilds = 0;

  const bindRegistrationSurface = compileMcpRegistrationSurface((target) => {
    registrationBuilds += 1;
    registerAppTool(
      target,
      "cached_echo",
      {
        inputSchema: { value: z.string() },
        _meta: {},
      },
      async ({ value }) => ({
        content: [{ type: "text", text: value }],
      }),
    );
    registerAppResource(
      target,
      "Cached resource",
      "ui://devspace/cached.html",
      {},
      async () => ({
        contents: [{
          uri: "ui://devspace/cached.html",
          mimeType: "text/html",
          text: "cached-resource",
        }],
      }),
    );
  });

  assert.equal(registrationBuilds, 1);

  const handler = createMcpHandler(() => {
    const adapter = createModernMcpServerAdapter({
      name: "devspace-modern-test",
      version: "1.0.0",
    });

    bindRegistrationSurface(adapter.registrationTarget);

    return adapter.server;
  }, { legacy: "reject" });

  t.after(async () => handler.close());

  const firstList = await handler.fetch(modernRequest("tools/list", {}));
  const secondList = await handler.fetch(modernRequest("tools/list", {}));
  assert.equal(firstList.status, 200, await firstList.clone().text());
  assert.equal(secondList.status, 200, await secondList.clone().text());
  assert.equal(registrationBuilds, 1);

  const resource = await handler.fetch(modernRequest("resources/read", {
    uri: "ui://devspace/cached.html",
  }));

  assert.equal(resource.status, 200, await resource.clone().text());
  assert.match(await resource.text(), /cached-resource/);
  assert.equal(registrationBuilds, 1);
});

function modernRequest(method: string, params: JsonObject): Request {
  const mcpName = isJsonString(params.name)
    ? params.name
    : isJsonString(params.uri)
      ? params.uri
      : undefined;

  return new Request("https://example.test/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "mcp-method": method,
      "mcp-protocol-version": "2026-07-28",
      ...optionalFields(mcpName ? { "mcp-name": mcpName } : undefined),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: `modern-${method}`,
      method,
      params: {
        ...params,
        _meta: {
          ...objectValue(params._meta),
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
}

function objectValue(value: WireInput): JsonObject {
  return value && isObjectValue(value) && !Array.isArray(value)
    // SAFETY: The surrounding checks or construction already match this type.
    ? unsafeNarrow<JsonObject>(value)
    : {};
}

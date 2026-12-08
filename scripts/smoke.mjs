#!/usr/bin/env node
// End-to-end check of a devspace package directory (default: this checkout).
// Starts `devspace serve` on a free port with a temporary HOME and config dir,
// runs the OAuth flow and the MCP tools a host uses, then checks shutdown.
// Usage: node scripts/smoke.mjs [package-dir]
import { spawn, execSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import http from "node:http";

const PKG = resolve(process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), ".."));
const SDK = `${PKG}/node_modules/@modelcontextprotocol/sdk/dist/esm/client`;
const { Client } = await import(`${SDK}/index.js`);
const { StreamableHTTPClientTransport } = await import(`${SDK}/streamableHttp.js`);

const ok = (pass, message) => {
  console.log(`${pass ? "PASS" : "FAIL"} ${message}`);

  if (!pass) process.exitCode = 1;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const freePort = () => new Promise((resolvePort, reject) => {
  const probe = createServer();
  probe.once("error", reject);
  probe.listen(0, "127.0.0.1", () => {
    const { port } = probe.address();
    probe.close(() => resolvePort(port));
  });
});

function startServer(base, repo, port) {
  const url = `http://127.0.0.1:${port}`;
  const owner = "smoke-owner-token-0123456789";
  const configDir = join(base, "config");
  mkdirSync(configDir);
  writeFileSync(join(configDir, "config.jsonc"), JSON.stringify({
    configVersion: 1,
    server: { port, publicBaseUrl: url },
    storage: { stateDir: join(base, "state") },
    workspaces: { allowedRoots: [repo], worktreeRoot: join(base, "worktrees") },
  }));

  const env = {
    ...process.env,
    HOME: join(base, "home"),
    DEVSPACE_CONFIG_DIR: configDir,
    DEVSPACE_OAUTH_OWNER_TOKEN: owner,
  };

  const child = spawn(process.execPath, [`${PKG}/dist/cli.js`, "serve"], { env, stdio: ["ignore", "pipe", "pipe"] });
  const server = { child, url, owner, base, log: "", exit: null };
  child.stdout.on("data", (d) => server.log += d);
  child.stderr.on("data", (d) => server.log += d);
  child.on("exit", (code) => server.exit = { code, at: Date.now() });

  return server;
}

async function waitListening(server) {
  // A cold dist start can take well over 15s on a loaded box; poll wall-clock time.
  const deadline = Date.now() + 60_000;

  while (Date.now() < deadline && !server.log.includes("listening") && !server.exit) await sleep(100);

  return server.log.includes("listening");
}

async function checkOAuthDiscovery(server) {
  const healthResponse = await fetch(`${server.url}/healthz`);
  const health = await healthResponse.json();
  ok(healthResponse.status === 200 && health.ok === true && Boolean(health.version) && Boolean(health.revision), `GET /healthz 200 (${health.version}-${health.revision})`);

  for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-authorization-server/mcp"]) {
    ok((await fetch(`${server.url}${path}`)).status === 200, `GET ${path} 200`);
  }

  const metadata = await (await fetch(`${server.url}/.well-known/oauth-authorization-server`)).json();
  ok(metadata.authorization_response_iss_parameter_supported === true, "metadata advertises authorization_response_iss_parameter_supported");

  return metadata.issuer;
}

async function authorize(server, issuer) {
  const redirect = "http://127.0.0.1:9/cb";

  const reg = await (await fetch(`${server.url}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "smoke", redirect_uris: [redirect], token_endpoint_auth_method: "none", grant_types: ["authorization_code"], response_types: ["code"] }),
  })).json();

  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const resource = `${server.url}/mcp`;

  const authorization = new URLSearchParams({
    client_id: reg.client_id,
    redirect_uri: redirect,
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource,
    state: "s",
    scope: "devspace",
  });

  const consent = await fetch(`${server.url}/authorize?${authorization}`);
  const consentHtml = await consent.text();

  ok(consent.status === 200, "GET /authorize renders consent");
  const nonce = consentHtml.match(/name="consent_nonce" value="([^"]+)"/)?.[1];

  if (!nonce) throw new Error("OAuth consent page did not include its nonce");

  const az = await fetch(`${server.url}/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: server.url,
      "sec-fetch-site": "same-origin",
    },
    body: new URLSearchParams({ ...Object.fromEntries(authorization), consent_nonce: nonce, owner_token: server.owner }),
  });

  const location = new URL(az.headers.get("location"));
  ok(location.searchParams.get("iss") === issuer, `authorization response carries iss=${location.searchParams.get("iss")}`);

  const token = await (await fetch(`${server.url}/token`, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "authorization_code", code: location.searchParams.get("code"), code_verifier: verifier, client_id: reg.client_id, redirect_uri: redirect, resource }),
  })).json();

  return token.access_token;
}

async function waitExecutionToExit(client, workspaceId, first) {
  let job = { running: first.structuredContent?.running, status: first.structuredContent?.status };
  let polls = 0;
  const executionId = first.structuredContent?.execution_id;

  while (job?.running) {
    const polled = await client.callTool(
      { name: "wait", arguments: { workspace_id: workspaceId, ids: [executionId], mode: "all", yield_time_ms: 10_000 } },
      undefined,
      { timeout: 120_000 },
    );

    job = polled.structuredContent?.jobs?.[0];
    polls++;
  }

  return { state: job, polls };
}

async function checkTools(server, repo, issuer) {
  const processTitle = process.platform === "darwin"
    ? execSync(`ps -p ${server.child.pid} -o comm=`, { encoding: "utf8" }).trim()
    : readFileSync(`/proc/${server.child.pid}/comm`, "utf8").trim();

  ok(processTitle === "devspace-serve", "process title devspace-serve");
  ok((await fetch(`${server.url}/mcp`)).status === 401, "unauthenticated GET /mcp returns 401");
  const token = await authorize(server, issuer);
  ok(Boolean(token), "OAuth flow issues an access token");

  const connect = async () => {
    const client = new Client({ name: "smoke", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));

    return client;
  };

  const first = await connect();
  const second = await connect();

  try {
    const listedTools = (await first.listTools()).tools;
    const tools = listedTools.map((tool) => tool.name);
    ok(["open_workspace", "query", "execute", "wait", "cancel", "show_changes"].every((name) => tools.includes(name)), `tools: ${tools.join(",")}`);
    const queryDef = listedTools.find((tool) => tool.name === "query");
    const waitDef = listedTools.find((tool) => tool.name === "wait");
    ok(queryDef?.annotations?.readOnlyHint === true && waitDef?.annotations?.readOnlyHint === true, "query and wait expose readOnlyHint: true");
    const opened = await first.callTool({ name: "open_workspace", arguments: { path: repo } });
    const workspaceId = opened.structuredContent?.workspace_id;
    const querySignatures = opened.structuredContent?.code_mode?.query_signatures ?? "";
    const executeOnlySignatures = opened.structuredContent?.code_mode?.execute_only_signatures ?? "";
    ok(Boolean(workspaceId) && querySignatures.includes("list(") && querySignatures.includes("read(") && !querySignatures.includes("bash(") && executeOnlySignatures.includes("bash(") && !executeOnlySignatures.includes("git_read("), `open_workspace returns ${workspaceId} with disjoint dual-plane signatures`);

    // A call that never reaches its handler (rejected arguments) or fails inside it (path outside the
    // allowed roots) must still leave a tool_call event in the server log.
    const logOffset = server.log.length;
    const rejectedOpen = await first.callTool({ name: "open_workspace", arguments: { path: repo, mode: "sideways" } });
    const deniedOpen = await first.callTool({ name: "open_workspace", arguments: { path: join(repo, "..", "outside-allowed-roots") } });

    await sleep(200);

    const failedOpenEvents = server.log.slice(logOffset).split("\n")
      .filter((line) => line.includes("tool_call") && line.includes("open_workspace") && /success"?[=:]false/.test(line));

    ok(
      rejectedOpen.isError === true && deniedOpen.isError === true && failedOpenEvents.length === 2,
      `failed open_workspace calls are logged (${failedOpenEvents.length}/2 tool_call events)`,
    );

    const queried = await first.callTool({
      name: "query",
      arguments: {
        workspace_id: workspaceId,
        code: `const [files, status] = await Promise.all([tools.list({ max_depth: 2 }), tools.git_read({ op: "status" })]); return { entries: files.entries, git: status.op };`,
      },
    });

    ok(queried.structuredContent?.status === "completed" && queried.structuredContent?.value?.git === "status", "read-only query batches list and git_read cleanly");

    // 1 MB of JSON-escaped content: over body-parser's 100 KB default.
    const content = "hello \"world\"\n".repeat(75_000);

    const written = await second.callTool({
      name: "execute",
      arguments: {
        workspace_id: workspaceId,
        code: `await tools.write({ path: "a.txt", content: ${JSON.stringify(content)} }); return (await tools.read({ path: "a.txt", limit: 3 })).result;`,
      },
    });

    ok(
      written.structuredContent?.status === "completed"
      && readFileSync(join(repo, "a.txt"), "utf8") === content
      && String(written.structuredContent?.value ?? "").includes('hello "world"'),
      `second client writes ${content.length} chars and reads back via execute (stateless transport, 16 MB body limit)`,
    );

    const syncBash = await first.callTool({
      name: "execute",
      arguments: {
        workspace_id: workspaceId,
        code: `return await tools.bash({ command: "echo sync-ok && sleep 0.2" });`,
      },
    }, undefined, { timeout: 120_000 });

    ok(
      syncBash.structuredContent?.status === "completed"
      && String(syncBash.structuredContent?.value?.result ?? "").includes("sync-ok")
      && syncBash.structuredContent?.calls?.length === 1,
      "Code Mode bash runs synchronously in 1 call",
    );

    let started = Date.now();

    const long = await first.callTool({
      name: "execute",
      arguments: {
        workspace_id: workspaceId,
        yield_time_ms: 1500,
        code: `return await tools.exec_command({ cmd: "echo start; sleep 3; echo done" });`,
      },
    }, undefined, { timeout: 120_000 });

    const seconds = (Date.now() - started) / 1000;
    ok(seconds <= 5 && long.structuredContent?.running === true, `execute yields in ${seconds.toFixed(1)}s with running=true`);
    const polled = await waitExecutionToExit(first, workspaceId, long);
    ok(
      polled.state?.status === "completed"
      && String(polled.state?.result?.result ?? "").includes("done")
      && polled.state?.result?.exit_code === 0
      && polled.state?.calls?.map((c) => c.tool).join(",") === "exec_command",
      `wait completes synchronous inner command (${polled.polls} wait(s), 0 write_stdin polls)`,
    );

    const timedOut = await first.callTool({
      name: "execute",
      arguments: {
        workspace_id: workspaceId,
        code: `try { await tools.bash({ command: "sleep 60", timeout: 2 }); return "unexpected-ok"; } catch (e) { return String(e); }`,
      },
    }, undefined, { timeout: 120_000 });

    ok(
      timedOut.structuredContent?.status === "completed"
      && /timed out after 2 seconds/i.test(String(timedOut.structuredContent?.value ?? "")),
      "bash timeout is enforced inside Code Mode",
    );

    const big = await first.callTool({
      name: "execute",
      arguments: {
        workspace_id: workspaceId,
        code: `return await tools.exec_command({ cmd: "seq -f '%.0f' 1 1000000" });`,
      },
    }, undefined, { timeout: 120_000 });

    const bigResult = String(big.structuredContent?.value?.result ?? "");
    const logPath = bigResult.match(/logged at (\S+?);/)?.[1];
    ok(bigResult.length < 20_000, `large output bounded to ${bigResult.length} chars`);
    ok(Boolean(logPath) && existsSync(logPath) && readFileSync(logPath, "utf8").trim().split("\n").length === 1_000_000, `full output kept in ${logPath}`);
    ok(bigResult.includes("1000000"), "tail of large output present");

    return { token, workspaceId };
  } finally {
    await first.close();
    await second.close();
  }
}

// A keep-alive connection with one in-flight call; SIGTERM must let that call
// finish with 200, refuse new connections, and exit 0.
async function checkShutdown(server, token, workspaceId) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });

  const rpc = (id, name, args) => new Promise((resolveCall) => {
    const body = JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

    const request = http.request(`${server.url}/mcp`, { method: "POST", agent, headers: { Authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" } }, (response) => {
      response.resume();
      response.on("end", () => resolveCall({ status: response.statusCode }));
    });

    request.on("error", (error) => resolveCall({ status: error.code }));
    request.end(body);
  });

  const inFlight = rpc(1, "execute", {
    workspace_id: workspaceId,
    yield_time_ms: 5000,
    code: 'return await tools.exec_command({ cmd: "sleep 20" });',
  });

  await sleep(1500);
  const signalled = Date.now();
  server.child.kill("SIGTERM");
  await sleep(300);
  const fresh = await fetch(`${server.url}/healthz`).then((r) => r.status, (error) => error.cause?.code ?? "error");
  const drained = await inFlight;

  for (let i = 0; i < 200 && !server.exit; i++) await sleep(200);
  ok(drained.status === 200, `in-flight call during shutdown returns ${drained.status}`);
  ok(fresh === "ECONNREFUSED", `new connection during shutdown: ${fresh}`);
  ok(server.exit?.code === 0 && server.exit.at - signalled < 35_000, `exits ${server.exit?.code} after ${server.exit ? ((server.exit.at - signalled) / 1000).toFixed(1) : "-"}s`);
  agent.destroy();
}

const base = mkdtempSync(join(tmpdir(), "devspace-smoke-"));
const repo = join(base, "repo");

mkdirSync(join(base, "home"));

mkdirSync(repo);

execSync("git init -q && git -c user.email=smoke@localhost -c user.name=smoke commit -q --allow-empty -m init", { cwd: repo });

const server = startServer(base, repo, await freePort());

try {
  ok(await waitListening(server), `server starts from ${PKG}`);
  const issuer = await checkOAuthDiscovery(server);
  const { token, workspaceId } = await checkTools(server, repo, issuer);
  await checkShutdown(server, token, workspaceId);
  ok(!/Internal server error|ERR_ERL_|PayloadTooLarge/.test(server.log), "no server errors logged");
} catch (error) {
  ok(false, `exception: ${error?.stack ?? error}`);
} finally {
  if (!server.exit) server.child.kill("SIGKILL");

  if (process.exitCode) console.log(`server log:\n${server.log.split("\n").slice(-30).join("\n")}`);
  rmSync(base, { recursive: true, force: true });
}

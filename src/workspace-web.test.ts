import { isJsonString } from "./json-value.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import { request, type IncomingMessage } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { loadConfig } from "./config.js";
import { createServer } from "./server.js";
import { writeTestDevspaceConfig } from "./test-support/config.js";
import { SqliteWorkspaceStore } from "./workspace-store.js";

const OWNER_TOKEN = "test-owner-token-that-is-long-enough";

test("workspace pages require an owner session", async (t) => {
  const { baseUrl, root } = await startServer(t);
  const sameOrigin = { Origin: baseUrl, "Sec-Fetch-Site": "same-origin" };

  const api = await fetch(`${baseUrl}/web/api/workspaces`);
  assert.equal(api.status, 401);
  assert.equal(api.headers.get("referrer-policy"), "no-referrer");
  assert.equal(api.headers.get("access-control-allow-origin"), null);
  const page = await fetch(`${baseUrl}/web/w/ws_web`, { redirect: "manual" });
  assert.equal(page.status, 303);
  assert.equal(page.headers.get("location"), "/web/login?next=%2Fweb%2Fw%2Fws_web");

  const loginPage = await fetch(`${baseUrl}/web/login`);
  assert.equal(loginPage.status, 200);
  assert.equal(loginPage.headers.get("referrer-policy"), "no-referrer");
  assert.match(loginPage.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  assert.match(loginPage.headers.get("content-security-policy") ?? "", /base-uri 'none'/);
  assert.match(loginPage.headers.get("content-security-policy") ?? "", /form-action 'self'/);

  const wrong = await login(baseUrl, "not-the-owner-token", sameOrigin);
  assert.equal(wrong.status, 401);
  assert.equal(wrong.headers.get("set-cookie"), null);

  const crossSite = await login(baseUrl, OWNER_TOKEN, { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" });
  assert.equal(crossSite.status, 403);
  assert.equal(crossSite.headers.get("set-cookie"), null);

  const legacyCrossSite = await login(baseUrl, OWNER_TOKEN, { Origin: "https://evil.example" });
  assert.equal(legacyCrossSite.status, 403);

  const accepted = await login(baseUrl, OWNER_TOKEN, sameOrigin, "/web/w/ws_web");
  assert.equal(accepted.status, 303);
  assert.equal(accepted.headers.get("location"), "/web/w/ws_web");
  const cookie = accepted.headers.get("set-cookie") ?? "";
  assert.match(cookie, /^devspace_web_session=[\w-]+;/);
  assert.match(cookie, /Path=\/web/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  const session = cookie.split(";")[0]!;

  const listed = await fetch(`${baseUrl}/web/api/workspaces`, { headers: { Cookie: session } });
  assert.equal(listed.status, 200);
  assert.equal(listed.headers.get("cache-control"), "no-store");
  assert.equal(listed.headers.get("referrer-policy"), "no-referrer");

  const webPage = await fetch(`${baseUrl}/web/`, { headers: { Cookie: session } });
  assert.equal(webPage.status, 200);
  assert.equal(webPage.headers.get("referrer-policy"), "no-referrer");
  const scriptPath = (await webPage.text()).match(/src="([^"]+\.js)"/)?.[1];
  assert.ok(scriptPath);
  const webAsset = await fetch(`${baseUrl}${scriptPath}`);
  assert.equal(webAsset.status, 200);
  assert.equal(webAsset.headers.get("referrer-policy"), "no-referrer");
  assert.equal(webAsset.headers.get("x-content-type-options"), "nosniff");
  assert.equal(webAsset.headers.get("x-frame-options"), "DENY");
  assert.match(webAsset.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  assert.match(webAsset.headers.get("content-security-policy") ?? "", /base-uri 'none'/);
  assert.match(webAsset.headers.get("content-security-policy") ?? "", /form-action 'self'/);

  // SAFETY: The surrounding checks or construction already match this type.
  const body = await listed.json() as { workspaces: Array<{ workspaceId: string; root: string }> };
  assert.deepEqual(body.workspaces.map((workspace) => workspace.workspaceId), ["ws_web"]);
  assert.equal(body.workspaces[0]?.root, root);

  const forged = await fetch(`${baseUrl}/web/api/workspaces`, { headers: { Cookie: "devspace_web_session=forged" } });
  assert.equal(forged.status, 401);

  const logout = await fetch(`${baseUrl}/web/logout`, {
    method: "POST",
    headers: { ...sameOrigin, Cookie: session },
    redirect: "manual",
  });

  assert.equal(logout.status, 303);
  const afterLogout = await fetch(`${baseUrl}/web/api/workspaces`, { headers: { Cookie: session } });
  assert.equal(afterLogout.status, 401);
});

test("workspace pages reject hosts outside the allowed hosts", async (t) => {
  const { baseUrl } = await startServer(t);

  // fetch cannot override Host, so use a raw request like a DNS-rebinding page would send.
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    request(`${baseUrl}/web/login`, { headers: { Host: "attacker.example" } }, resolve).on("error", reject).end();
  });

  response.resume();
  assert.equal(response.statusCode, 403);
});

test("a malformed encoded session cookie is treated as absent", async (t) => {
  const { baseUrl } = await startServer(t);

  const response = await fetch(`${baseUrl}/web/login`, {
    headers: { Cookie: "devspace_web_session=%ZZ" },
  });

  assert.equal(response.status, 200);
  assert.match(await response.text(), /DevSpace/);
});

test("/web/login rejects CRLF, protocol-relative, and external next targets", async (t) => {
  const { baseUrl } = await startServer(t);
  const sameOrigin = { Origin: baseUrl, "Sec-Fetch-Site": "same-origin" };

  const unsafeNextTargets = [
    "/web/w/ws_web\r\nLocation: https://evil.example",
    "/web/w/ws_web\nSet-Cookie: a=b",
    "/web/w/ws_web\0",
    "//evil.example/phish",
    "/web/\\evil.example",
    "https://evil.example/steal",
    "/web/login?loop=1",
  ];

  for (const unsafeNext of unsafeNextTargets) {
    const getLogin = await fetch(`${baseUrl}/web/login?${new URLSearchParams({ next: unsafeNext })}`);
    assert.equal(getLogin.status, 200);
    const html = await getLogin.text();
    assert.match(html, /name="next" value="\/web\/"/);

    const postLogin = await login(baseUrl, OWNER_TOKEN, sameOrigin, unsafeNext);
    assert.equal(postLogin.status, 303);
    assert.equal(postLogin.headers.get("location"), "/web/");
  }
});

test("/web/login enforces per-IP failed login throttling with 429", async (t) => {
  const { baseUrl } = await startServer(t);
  const attackerIp = "198.51.100.42";
  const otherIp = "198.51.100.43";
  const sameOrigin = { Origin: baseUrl, "Sec-Fetch-Site": "same-origin" };

  for (let attempt = 0; attempt < 10; attempt += 1) {
    const denied = await login(baseUrl, "wrong-owner-token", {
      ...sameOrigin,
      "X-Forwarded-For": attackerIp,
    });

    assert.equal(denied.status, 401);
  }

  const throttled = await login(baseUrl, OWNER_TOKEN, {
    ...sameOrigin,
    "X-Forwarded-For": attackerIp,
  });

  assert.equal(throttled.status, 429);
  assert.equal(throttled.headers.get("set-cookie"), null);

  const otherAllowed = await login(baseUrl, OWNER_TOKEN, {
    ...sameOrigin,
    "X-Forwarded-For": otherIp,
  });

  assert.equal(otherAllowed.status, 303);
  assert.ok(otherAllowed.headers.get("set-cookie"));
});

test("/web/login bounds active sessions to 128 using LRU eviction", async (t) => {
  const { baseUrl } = await startServer(t);
  const sameOrigin = { Origin: baseUrl, "Sec-Fetch-Site": "same-origin" };
  const cookies: string[] = [];

  for (let index = 0; index < 128; index += 1) {
    const response = await login(baseUrl, OWNER_TOKEN, sameOrigin);
    assert.equal(response.status, 303);
    const cookie = response.headers.get("set-cookie")?.split(";")[0];
    assert.ok(cookie);
    cookies.push(cookie);
  }

  // Touch session 1 so session 0 remains the least recently used, then verify
  // session 1 moves behind session 2 after another access.
  const touchOne = await fetch(`${baseUrl}/web/api/workspaces`, { headers: { Cookie: cookies[1]! } });
  assert.equal(touchOne.status, 200);

  const overflow = await login(baseUrl, OWNER_TOKEN, sameOrigin);
  assert.equal(overflow.status, 303);
  const cookie129 = overflow.headers.get("set-cookie")?.split(";")[0];
  assert.ok(cookie129);

  const evictedZero = await fetch(`${baseUrl}/web/api/workspaces`, { headers: { Cookie: cookies[0]! } });
  assert.equal(evictedZero.status, 401);

  const keptOne = await fetch(`${baseUrl}/web/api/workspaces`, { headers: { Cookie: cookies[1]! } });
  assert.equal(keptOne.status, 200);

  const keptNewest = await fetch(`${baseUrl}/web/api/workspaces`, { headers: { Cookie: cookie129 } });
  assert.equal(keptNewest.status, 200);

  const secondOverflow = await login(baseUrl, OWNER_TOKEN, sameOrigin);
  assert.equal(secondOverflow.status, 303);

  const evictedTwo = await fetch(`${baseUrl}/web/api/workspaces`, { headers: { Cookie: cookies[2]! } });
  assert.equal(evictedTwo.status, 401);
});

async function startServer(t: TestContext): Promise<{ baseUrl: string; root: string }> {
  const root = await mkdtemp(join(tmpdir(), "devspace-web-test-"));
  const stateDir = join(root, "state");

  const config = loadConfig(writeTestDevspaceConfig(join(root, "config"), {
    storage: { stateDir },
    workspaces: { allowedRoots: [root] },
    ui: { enabled: true },
    logging: { level: "silent" },
  }));

  const workspaces = new SqliteWorkspaceStore(stateDir);
  workspaces.createSession({ id: "ws_web", root });
  workspaces.close();

  const running = createServer(config);
  const listener = running.app.listen(0, "127.0.0.1");
  t.after(async () => {
    await running.close();
    listener.closeAllConnections();
    await new Promise<void>((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
    await rm(root, { recursive: true, force: true });
  });
  await once(listener, "listening");
  const address = listener.address();
  assert.ok(address && !isJsonString(address));

  return { baseUrl: `http://127.0.0.1:${address.port}`, root };
}

function login(
  baseUrl: string,
  ownerToken: string,
  headers: Record<string, string>,
  next = "/web/",
): Promise<Response> {
  return fetch(`${baseUrl}/web/login`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ owner_token: ownerToken, next }),
    redirect: "manual",
  });
}

import type { WireInput } from "./json-value.js";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  AccessDeniedError,
  assertAllowedPath,
  canonicalizePath,
  expandHomePath,
  resolveAllowedPath,
  resolveCanonicalAllowedPath,
  resolvePathInsideCanonicalRoot,
} from "./roots.js";

const home = homedir();

test("home expansion rewrites only the current user's ~ prefix", () => {
  assert.equal(expandHomePath("~"), home);
  assert.equal(expandHomePath("~/personal/devspace"), resolve(home, "personal", "devspace"));
  assert.equal(expandHomePath("~user/project"), "~user/project");
  assert.equal(expandHomePath("$HOME/project"), "$HOME/project");
});

test("~ paths are allowed under absolute and ~ allowed roots", () => {
  assert.equal(
    assertAllowedPath("~/personal/devspace", [join(home, "personal")]),
    resolve(home, "personal", "devspace"),
  );

  assert.equal(
    assertAllowedPath("~/personal/devspace", ["~/personal"]),
    resolve(home, "personal", "devspace"),
  );
});

test("~ paths resolve against the home directory instead of the working directory", () => {
  // Home expansion applies before working-directory resolution, so a `~` path
  // resolves against the home directory rather than becoming a literal `~`
  // directory inside the workspace.
  assert.equal(
    resolveAllowedPath("~/personal/devspace", "/workspace", [join(home, "personal")]),
    resolve(home, "personal", "devspace"),
  );
});

test("~ paths outside allowed roots are denied", () => {
  // A `~` path outside the allowed roots is denied instead of being silently
  // mapped inside the workspace. Skill reads rely on this: the denial lets the
  // read fall through to the skill-path resolver.
  assert.throws(
    () => {
      const workspace = resolve(home, "workspace");

      return resolveAllowedPath("~/file.txt", workspace, [workspace]);
    },
    /Path is outside allowed roots/,
  );
});

test("Windows paths on another drive are outside allowed roots", { skip: process.platform !== "win32" }, () => {
  assert.throws(
    () => assertAllowedPath("C:\\Users\\Administrator", ["G:\\Projects\\Dev\\Github\\devspace"]),
    /Path is outside allowed roots/,
  );
});

test("~ traversal and relative parent escapes are confined against allowed roots", () => {
  const allowed = resolve(home, "personal", "devspace");

  assert.equal(expandHomePath("sub/~/file.txt"), "sub/~/file.txt");

  assert.throws(
    () => assertAllowedPath("~/personal/devspace/../../outside.txt", [allowed]),
    (error: WireInput) => error instanceof AccessDeniedError && /outside allowed roots/.test(error.message),
  );

  assert.throws(
    () => resolveAllowedPath("~/../outside.txt", allowed, [allowed]),
    (error: WireInput) => error instanceof AccessDeniedError && /outside allowed roots/.test(error.message),
  );

  assert.throws(
    () => resolveAllowedPath("../sibling/file.txt", allowed, [allowed]),
    (error: WireInput) => error instanceof AccessDeniedError && /outside allowed roots/.test(error.message),
  );

  assert.throws(
    () => assertAllowedPath(`${allowed}-sibling/file.txt`, [allowed]),
    (error: WireInput) => error instanceof AccessDeniedError && /outside allowed roots/.test(error.message),
  );
});

test("canonical resolution rejects symlink escapes and broken symlinks", { skip: process.platform === "win32" }, async (t) => {
  const base = await mkdtemp(join(tmpdir(), "devspace-roots-symlink-"));
  const root = join(base, "allowed");
  const outside = join(base, "outside");

  t.after(async () => {
    await rm(base, { recursive: true, force: true });
  });

  await mkdir(join(root, "nested"), { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(join(root, "nested", "inside.txt"), "ok\n");
  await writeFile(join(outside, "secret.txt"), "secret\n");

  const fileEscape = join(root, "secret-link.txt");
  const dirEscape = join(root, "escape-dir");
  const brokenLink = join(root, "broken-link.txt");
  const internalLink = join(root, "internal-link.txt");

  await symlink(join(outside, "secret.txt"), fileEscape);
  await symlink(outside, dirEscape, "dir");
  await symlink(join(outside, "missing.txt"), brokenLink);
  await symlink(join(root, "nested", "inside.txt"), internalLink);

  await assert.rejects(
    () => resolveCanonicalAllowedPath("secret-link.txt", root, [root]),
    AccessDeniedError,
  );

  await assert.rejects(
    () => resolveCanonicalAllowedPath("escape-dir/secret.txt", root, [root]),
    AccessDeniedError,
  );

  await assert.rejects(
    () => resolveCanonicalAllowedPath("broken-link.txt", root, [root]),
    AccessDeniedError,
  );

  const canonicalRoot = await canonicalizePath(root);

  await assert.rejects(
    () => resolvePathInsideCanonicalRoot(join(dirEscape, "secret.txt"), root, canonicalRoot),
    (error: WireInput) => error instanceof AccessDeniedError && /Path is outside the workspace root/.test(error.message),
  );

  const resolvedInternal = await resolveCanonicalAllowedPath("internal-link.txt", root, [root]);
  assert.equal(resolvedInternal, await canonicalizePath(join(root, "nested", "inside.txt")));
});

test("non-existent parent traversal is confined after resolving the nearest existing ancestor", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "devspace-roots-nonexistent-"));
  const root = join(base, "allowed");
  const outside = join(base, "outside");

  t.after(async () => {
    await rm(base, { recursive: true, force: true });
  });

  await mkdir(join(root, "existing"), { recursive: true });
  await mkdir(outside, { recursive: true });

  const resolvedMissing = await resolveCanonicalAllowedPath("missing-parent/missing-child/new.txt", root, [root]);
  const canonicalRoot = await canonicalizePath(root);
  assert.equal(resolvedMissing, resolve(canonicalRoot, "missing-parent", "missing-child", "new.txt"));

  await assert.rejects(
    () => resolveCanonicalAllowedPath("existing/../../outside/missing-parent/new.txt", root, [root]),
    AccessDeniedError,
  );

  if (process.platform !== "win32") {
    await symlink(outside, join(root, "escape-dir"), "dir");

    await assert.rejects(
      () => resolveCanonicalAllowedPath("escape-dir/missing-parent/missing-child/new.txt", root, [root]),
      AccessDeniedError,
    );
  }
});

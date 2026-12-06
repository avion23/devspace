export const GIT_AMBIENT_ENVIRONMENT_KEYS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
] as const;

/** Environment passed to child processes must never inherit the server owner credential. */
export function childProcessEnvironment(
  env: NodeJS.ProcessEnv,
  extraStrip: readonly string[] = [],
): NodeJS.ProcessEnv {
  const child = { ...env };
  delete child.DEVSPACE_OAUTH_OWNER_TOKEN;

  for (const key of extraStrip) {
    delete child[key];
  }

  return child;
}

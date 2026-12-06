/** Environment passed to child processes must never inherit the server owner credential. */
export function childProcessEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const child = { ...env };
  delete child.DEVSPACE_OAUTH_OWNER_TOKEN;

  return child;
}

import path from "node:path";

/**
 * Resolve an isolated userData/sessionData override directory from CLI flags
 * (`--user-data-dir <dir>` or `--user-data-dir=<dir>`) or `DAVECAL_USER_DATA_DIR`.
 * Must run synchronously before `app.requestSingleInstanceLock()`.
 *
 * @param {readonly string[]} argv
 * @param {Record<string, string | undefined>} env
 * @returns {string | null}
 */
export function resolveUserDataDirOverride(argv, env) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--user-data-dir") {
      const next = argv[i + 1];
      if (typeof next === "string") {
        const trimmed = next.trim();
        if (trimmed.length > 0 && !trimmed.startsWith("-")) {
          return path.resolve(trimmed);
        }
      }
    } else if (typeof arg === "string" && arg.startsWith("--user-data-dir=")) {
      const value = arg.slice("--user-data-dir=".length).trim();
      if (value.length > 0) {
        return path.resolve(value);
      }
    }
  }

  const fromEnv = env?.DAVECAL_USER_DATA_DIR?.trim();
  if (fromEnv && fromEnv.length > 0) {
    return path.resolve(fromEnv);
  }

  return null;
}

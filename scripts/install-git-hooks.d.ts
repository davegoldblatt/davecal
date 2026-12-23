export function installGitHooks(repoRoot: string):
  | { installed: true; hookPath: string }
  | { installed: false; reason: string };

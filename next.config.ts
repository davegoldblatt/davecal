import fs from "node:fs";
import path from "node:path";
import type { NextConfig } from "next";

function findCommonAncestorDir(dirA: string, dirB: string): string {
  const partsA = path.resolve(dirA).split(path.sep);
  const partsB = path.resolve(dirB).split(path.sep);
  const shared: string[] = [];
  const limit = Math.min(partsA.length, partsB.length);
  for (let i = 0; i < limit; i += 1) {
    if (partsA[i] !== partsB[i]) break;
    shared.push(partsA[i]);
  }
  if (shared.length === 0) return path.parse(dirA).root;
  const joined = shared.join(path.sep);
  return joined || path.parse(dirA).root;
}

function resolveWorktreeTracingRoot(): string | undefined {
  const cwd = path.resolve(process.cwd());
  const nodeModulesPath = path.join(cwd, "node_modules");
  try {
    const stat = fs.lstatSync(nodeModulesPath);
    if (!stat.isSymbolicLink()) return undefined;
    const realNodeModules = fs.realpathSync(nodeModulesPath);
    const rel = path.relative(cwd, realNodeModules);
    if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
      return undefined;
    }
    return findCommonAncestorDir(cwd, realNodeModules);
  } catch {
    return undefined;
  }
}

const worktreeTracingRoot = resolveWorktreeTracingRoot();
const resolvedBuildId =
  process.env.NODE_ENV === "production"
    ? (
        process.env.NEXT_PUBLIC_DAVECAL_BUILD_ID?.trim() ||
        process.env.VERCEL_DEPLOYMENT_ID?.trim() ||
        process.env.VERCEL_GIT_COMMIT_SHA?.trim() ||
        `build-${Date.now()}`
      )
    : "dev";

const nextConfig: NextConfig = {
  output: "standalone",
  serverExternalPackages: ["@electric-sql/pglite", "pg"],
  env: {
    NEXT_PUBLIC_DAVECAL_BUILD_ID: resolvedBuildId,
  },
  ...(worktreeTracingRoot ? { outputFileTracingRoot: worktreeTracingRoot } : {}),
};

export default nextConfig;

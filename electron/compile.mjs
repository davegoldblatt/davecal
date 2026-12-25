import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Discover all TypeScript source modules directly under `electron/`
 * (excluding `*.d.ts` declaration files), sorted in deterministic ASCII order.
 *
 * @param {string} electronDir
 * @returns {string[]}
 */
export function discoverElectronTsEntries(electronDir) {
  const entries = fs.readdirSync(electronDir, { withFileTypes: true });
  return entries
    .filter(
      (entry) =>
        entry.isFile() &&
        entry.name.endsWith(".ts") &&
        !entry.name.endsWith(".d.ts"),
    )
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Bundle TypeScript modules under `electron/` into standalone `.mjs` ESM files
 * in `outDir` (default `<projectRoot>/dist-electron`).
 *
 * Uses `esbuild` dynamically so packaged `.app` bundles never import it at runtime,
 * while inlining relative `../src/**` helpers so `dist-electron/*.mjs` executes in
 * plain Node inside `app.asar` when `src/` and `node_modules/` are excluded.
 *
 * @param {{ projectRoot: string; outDir?: string }} options
 * @returns {Promise<{ outDir: string; compiledFiles: string[] }>}
 */
export async function compileElectronTypeScript(options) {
  const projectRoot = path.resolve(options.projectRoot);
  const electronDir = path.join(projectRoot, "electron");
  const outDir = path.resolve(options.outDir ?? path.join(projectRoot, "dist-electron"));

  const esbuildMod = await import("esbuild");
  const build = esbuildMod.build ?? esbuildMod.default?.build;
  if (typeof build !== "function") {
    throw new Error("Failed loading esbuild.build in compileElectronTypeScript.");
  }

  fs.mkdirSync(outDir, { recursive: true });

  const tsEntries = discoverElectronTsEntries(electronDir);
  if (tsEntries.length === 0) {
    return { outDir, compiledFiles: [] };
  }

  const entryPoints = tsEntries.map((fileName) => path.join(electronDir, fileName));
  await build({
    entryPoints,
    outdir: outDir,
    outbase: electronDir,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    splitting: false,
    platform: "node",
    format: "esm",
    target: "es2022",
    packages: "external",
    sourcemap: false,
    logLevel: "silent",
  });

  const compiledFiles = tsEntries.map((fileName) =>
    path.join(outDir, fileName.replace(/\.ts$/, ".mjs")),
  );
  return { outDir, compiledFiles };
}

const isMainEntrypoint =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainEntrypoint) {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  compileElectronTypeScript({ projectRoot })
    .then(({ outDir, compiledFiles }) => {
      console.log(`Compiled ${compiledFiles.length} Electron entries into ${outDir}`);
    })
    .catch((err) => {
      console.error("Failed compiling Electron TypeScript:", err);
      process.exit(1);
    });
}

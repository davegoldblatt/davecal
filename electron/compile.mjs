import fs from "node:fs";
import path from "node:path";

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
 * Compile TypeScript modules under `electron/` into standalone `.mjs` ESM files
 * in `outDir` (default `<projectRoot>/dist-electron`).
 *
 * Uses `typescript` dynamically so packaged `.app` bundles never import it at runtime.
 * Modules compiled here must use only `import type` for TypeScript-only paths so
 * Node inside Electron 35 can execute the emitted `.mjs` files directly.
 *
 * @param {{ projectRoot: string; outDir?: string }} options
 * @returns {Promise<{ outDir: string; compiledFiles: string[] }>}
 */
export async function compileElectronTypeScript(options) {
  const projectRoot = path.resolve(options.projectRoot);
  const electronDir = path.join(projectRoot, "electron");
  const outDir = path.resolve(options.outDir ?? path.join(projectRoot, "dist-electron"));

  const tsModule = await import("typescript");
  const ts = tsModule.default ?? tsModule;

  fs.mkdirSync(outDir, { recursive: true });

  const tsEntries = discoverElectronTsEntries(electronDir);
  const compiledFiles = [];
  for (const fileName of tsEntries) {
    const srcPath = path.join(electronDir, fileName);
    const sourceText = fs.readFileSync(srcPath, "utf8");
    const result = ts.transpileModule(sourceText, {
      fileName: srcPath,
      reportDiagnostics: true,
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        esModuleInterop: true,
        isolatedModules: true,
        strict: true,
        sourceMap: false,
        inlineSourceMap: false,
      },
    });

    const errors = (result.diagnostics ?? []).filter(
      (d) => d.category === ts.DiagnosticCategory.Error,
    );
    if (errors.length > 0) {
      const formatted = errors
        .map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"))
        .join("; ");
      throw new Error(`Failed compiling ${fileName}: ${formatted}`);
    }

    const outPath = path.join(outDir, fileName.replace(/\.ts$/, ".mjs"));
    fs.writeFileSync(outPath, result.outputText, "utf8");
    compiledFiles.push(outPath);
  }

  return { outDir, compiledFiles };
}

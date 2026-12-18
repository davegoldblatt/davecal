export interface CompileElectronOptions {
  projectRoot: string;
  outDir?: string;
}

export interface CompileElectronResult {
  outDir: string;
  compiledFiles: string[];
}

export function discoverElectronTsEntries(electronDir: string): string[];

export function compileElectronTypeScript(
  options: CompileElectronOptions,
): Promise<CompileElectronResult>;

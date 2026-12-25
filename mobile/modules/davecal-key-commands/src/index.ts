import { NativeModule, requireOptionalNativeModule } from "expo-modules-core";

export interface NativeKeyCommandPayload {
  key: string;
  code: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  isTextInputFocused: boolean;
  hasMarkedText: boolean;
}

type DavecalKeyCommandsModuleEvents = {
  onKeyCommand(event: NativeKeyCommandPayload): void;
};

declare class DavecalKeyCommandsNativeModule extends NativeModule<DavecalKeyCommandsModuleEvents> {
  readonly isBootProbeRequested?: boolean;
  readonly bundleIdentifier?: string;
  setKeyboardOverlayContext(
    listNavigationActive: boolean,
    quickCreateActive: boolean,
  ): void;
}

let cachedModule: DavecalKeyCommandsNativeModule | null | undefined;

function getOptionalKeyCommandsModule(): DavecalKeyCommandsNativeModule | null {
  if (cachedModule !== undefined) {
    return cachedModule;
  }
  try {
    cachedModule =
      requireOptionalNativeModule<DavecalKeyCommandsNativeModule>(
        "DavecalKeyCommands",
      ) ?? null;
  } catch {
    cachedModule = null;
  }
  return cachedModule;
}

export function hasNativeKeyCommandsModule(): boolean {
  return getOptionalKeyCommandsModule() !== null;
}

export function isNativeBootProbeRequested(): boolean {
  return Boolean(getOptionalKeyCommandsModule()?.isBootProbeRequested);
}

export function getNativeRuntimeBundleIdentifier(): string | null {
  const raw = getOptionalKeyCommandsModule()?.bundleIdentifier;
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null;
}

export function setNativeKeyboardOverlayContext(params: {
  listNavigationActive: boolean;
  quickCreateActive: boolean;
}): void {
  const mod = getOptionalKeyCommandsModule();
  if (!mod) return;
  try {
    mod.setKeyboardOverlayContext(
      Boolean(params.listNavigationActive),
      Boolean(params.quickCreateActive),
    );
  } catch {
    // Non-fatal in headless test environments.
  }
}

export function addNativeKeyCommandListener(
  listener: (payload: NativeKeyCommandPayload) => void,
): { remove(): void } {
  const mod = getOptionalKeyCommandsModule();
  if (!mod) {
    return { remove() {} };
  }
  return mod.addListener("onKeyCommand", listener);
}

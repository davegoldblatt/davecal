import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  powerMonitor,
  safeStorage,
  screen,
  session,
  shell,
  Tray,
} from "electron";
import {
  createSolidDotPng,
  createThemedDotPng,
  createTrayCalendarTemplatePng,
} from "./png.mjs";
import { resolveUserDataDirOverride } from "./user-data-path.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, "..");

const PARTITION_NAME = "persist:davecal";
const GLOBAL_JOIN_SHORTCUT = "CommandOrControl+Shift+J";
const POLL_INTERVAL_MS = 60_000;
const OAUTH_RETURN_FOCUS_WINDOW_MS = 5 * 60_000;
const OAUTH_RETURN_POLL_DEBOUNCE_MS = 4_000;
const OAUTH_BURST_POLL_INTERVAL_MS = 2_000;
const OAUTH_BURST_POLL_MAX_MS = 90_000;

// Apply isolated userData/sessionData directory before acquiring the single-instance lock
// so hermetic test launches never collide with a live installed davecal.app profile.
const earlyUserDataDir = resolveUserDataDirOverride(process.argv.slice(1), process.env);
if (earlyUserDataDir) {
  fs.mkdirSync(earlyUserDataDir, { recursive: true });
  app.setPath("userData", earlyUserDataDir);
  app.setPath("sessionData", earlyUserDataDir);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

let isQuitting = false;
let mainWindow = null;
let hudWindow = null;
let tray = null;
let appSession = null;
let tickTimer = null;
let pollTimer = null;
let currentHudOccurrenceKey = null;
let latestHudCandidate = null;
let shortcutRegistered = false;
let lastSyncedAt = null;
let authMode = "unauthenticated";
let recoveryRequired = false;
let recoveryReason = null;
let pageLoadFailed = false;
let retryLoadTimer = null;
let authGeneration = 0;
let viewGeneration = 0;
let settingsOpGeneration = 0;
let cachedOpenAtLogin = false;
let lastTrayTitle = null;
let lastTrayTooltip = null;
let lastTrayMenuSignature = null;
let diskWriteChain = Promise.resolve();
let diskWritesInFlight = 0;
let pendingAuthLockDiskClear = false;
let diskWriteSeq = 0;
let shutdownPromise = null;
let shutdownCompleted = false;

let configuredMode = "unconfigured";
let screenMode = "app";
let embeddedSupervisor = null;
let localPreviewStartedForCloudSettings = false;
let lastOAuthLaunchAtMs = 0;
let lastOAuthFocusPollAtMs = 0;
let oauthBurstTimer = null;
let oauthBurstGen = 0;

function stopOAuthBurstPoll() {
  oauthBurstGen += 1;
  if (oauthBurstTimer) {
    clearTimeout(oauthBurstTimer);
    oauthBurstTimer = null;
  }
}

const dotIconCache = new Map();

function getDotIcon(coreHex, ringHex) {
  const safeCore = /^#[0-9A-Fa-f]{6}$/.test(coreHex ?? "") ? coreHex.toUpperCase() : "#2563EB";
  const safeRing =
    typeof ringHex === "string" && /^#[0-9A-Fa-f]{6}$/.test(ringHex)
      ? ringHex.toUpperCase()
      : safeCore;
  const cacheKey = `${safeCore}::${safeRing}`;
  let cached = dotIconCache.get(cacheKey);
  if (!cached) {
    const pngBuf =
      safeCore === safeRing
        ? createSolidDotPng(safeCore, 12)
        : createThemedDotPng(safeCore, safeRing, 12);
    cached = nativeImage.createFromBuffer(pngBuf);
    dotIconCache.set(cacheKey, cached);
  }
  return cached;
}

function showMainWindow(focusEventId) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
  mainWindow.focus();
  if (
    screenMode === "app" &&
    !mainWindow.webContents.isLoading()
  ) {
    if (focusEventId) {
      mainWindow.webContents.send("davecal:focus-event", focusEventId);
    } else {
      mainWindow.webContents.send("davecal:window-shown");
    }
  }
}

async function openValidatedExternalMeeting(url, validateConferenceUrl) {
  const validated = validateConferenceUrl(url);
  if (!validated) {
    return { ok: false, error: "Blocked invalid or unrecognized meeting URL." };
  }
  await shell.openExternal(validated);
  return { ok: true };
}

function getSafeStorageAdapter() {
  return {
    isEncryptionAvailable() {
      try {
        return Boolean(safeStorage.isEncryptionAvailable());
      } catch {
        return false;
      }
    },
    encryptString(plainText) {
      return safeStorage.encryptString(plainText);
    },
    decryptString(encrypted) {
      return safeStorage.decryptString(encrypted);
    },
  };
}

async function stopEmbeddedServerSupervisor() {
  const sup = embeddedSupervisor;
  if (!sup) return;
  try {
    await sup.stop();
  } catch {
    // Ignore shutdown errors during teardown.
  }
}

function registerQuitHandlers() {
  app.on("before-quit", (event) => {
    isQuitting = true;
    if (tickTimer) {
      clearTimeout(tickTimer);
      tickTimer = null;
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (retryLoadTimer) {
      clearTimeout(retryLoadTimer);
      retryLoadTimer = null;
    }
    stopOAuthBurstPoll();
    authGeneration += 1;
    viewGeneration += 1;
    settingsOpGeneration += 1;

    if (shutdownCompleted) {
      return;
    }

    const needsAsyncCleanup = diskWritesInFlight > 0 || embeddedSupervisor !== null;
    if (!needsAsyncCleanup) {
      shutdownCompleted = true;
      return;
    }

    event.preventDefault();
    if (!shutdownPromise) {
      const drainAllDiskWrites = async () => {
        while (diskWritesInFlight > 0) {
          const snapshotChain = diskWriteChain;
          await Promise.allSettled([snapshotChain]);
        }
        await Promise.allSettled([diskWriteChain]);
      };
      shutdownPromise = Promise.allSettled([
        drainAllDiskWrites(),
        stopEmbeddedServerSupervisor(),
      ]).finally(() => {
        shutdownCompleted = true;
        app.quit();
      });
    }
  });

  app.on("will-quit", () => {
    globalShortcut.unregisterAll();
  });
}

async function boot() {
  registerQuitHandlers();

  if (!app.isPackaged) {
    const { compileElectronTypeScript } = await import("./compile.mjs");
    await compileElectronTypeScript({ projectRoot });
  }

  const bundledOAuthMod = await import("../dist-electron/bundled-oauth.mjs");
  const credentials = await import("../dist-electron/credentials.mjs");
  const menubar = await import("../dist-electron/menubar.mjs");
  const embeddedServerMod = await import("../dist-electron/embedded-server.mjs");
  const standaloneConfigMod = await import("../dist-electron/standalone-config.mjs");
  const onboardingMod = await import("../dist-electron/onboarding.mjs");
  const themeCatalogMod = await import("../dist-electron/theme-catalog.mjs");

  const {
    resolveBundledGoogleOAuth,
    resolveEffectiveLocalOAuth,
  } = bundledOAuthMod;

  const {
    DEFAULT_APP_URL,
    fetchProtectedReadEndpoint,
    redactSecrets,
    resolveEffectiveDesktopEnv,
    resolveKeychainService,
    syncKeychainFromOnePassword,
    validateAppUrl,
  } = credentials;

  const {
    buildPreMeetingHudWindowOptions,
    createPreMeetingHudTracker,
    DesktopCalendarStore,
    dismissHudOccurrence,
    evaluateDesktopSetThemeRequest,
    evaluatePreMeetingHud,
    getOriginCacheFilename,
    getOriginThemeFilename,
    markHudOccurrenceJoined,
    parseOriginThemePreference,
    resolveJoinTarget,
    resolveMenuBarSnapshot,
    serializeOriginThemePreference,
    validateConferenceUrl,
  } = menubar;

  const {
    buildDesktopHudTheme,
    buildDesktopOnboardingThemeTokens,
    computeContrastRatio,
    getVariantSpec,
    isValidThemeId,
    resolveAccountIndicatorColors,
  } = themeCatalogMod;

  const {
    createEmbeddedServerSupervisor,
    DEFAULT_PREFERRED_PORT,
    findAvailableLoopbackPort,
    resolveDefaultStandaloneDir,
  } = embeddedServerMod;

  const {
    clearLocalCustomOAuthConfig,
    resolveStandaloneDesktopConfig,
    restoreUnconfiguredModeConfig,
    saveCloudModeConfig,
    saveLocalModeConfig,
  } = standaloneConfigMod;

  const {
    buildLocalRedirectUri,
    formatDisplayDataDir,
    probeCloudServer,
    resolveExternalOnboardingUrl,
    resolveGoogleOAuthLaunchUrl,
    strictExchangeOwnerSession,
    validateCloudConnectInput,
    validateLocalOAuthInput,
  } = onboardingMod;

  const devDotEnvPath = app.isPackaged ? null : path.join(projectRoot, ".env.local");
  const getDesktopEnv = () =>
    resolveEffectiveDesktopEnv({ baseEnv: process.env, dotEnvPath: devDotEnvPath });

  const isIsolatedKeychain = Boolean(process.env.DAVECAL_KEYCHAIN_SERVICE?.trim());

  function getStandaloneConfigOptions() {
    const effectiveEnv = getDesktopEnv();
    return {
      env: effectiveEnv,
      dotEnvPath: devDotEnvPath,
      userDataDir: app.getPath("userData"),
      service: resolveKeychainService({ env: effectiveEnv }),
      safeStorage: getSafeStorageAdapter(),
      allowOnePasswordFallback: false,
    };
  }

  const onboardingHtmlPath = path.join(__dirname, "onboarding.html");
  const onboardingFileUrl = pathToFileURL(onboardingHtmlPath).href;
  const hudHtmlPath = path.join(__dirname, "hud.html");
  const hudFileUrl = pathToFileURL(hudHtmlPath).href;

  await app.whenReady();

  let activeConfig = await resolveStandaloneDesktopConfig(getStandaloneConfigOptions());
  configuredMode = activeConfig.ok ? activeConfig.mode : activeConfig.mode || "unconfigured";

  const initialAppUrl = activeConfig.appUrl || DEFAULT_APP_URL;
  let validatedApp = validateAppUrl(initialAppUrl);
  const store = new DesktopCalendarStore(validatedApp.origin);
  const hudTracker = createPreMeetingHudTracker();
  let activeThemeId = "baseline";
  let hudRenderRevision = 0;

  function getThemePrefPathForOrigin(origin) {
    return path.join(app.getPath("userData"), getOriginThemeFilename(origin));
  }

  function syncWindowsBackgroundToActiveTheme() {
    const spec = getVariantSpec(activeThemeId);
    if (mainWindow && !mainWindow.isDestroyed()) {
      try {
        mainWindow.setBackgroundColor(spec.canvas.appBg);
      } catch {
        // Ignore platform window state errors during destruction.
      }
    }
    if (hudWindow && !hudWindow.isDestroyed()) {
      try {
        hudWindow.setBackgroundColor(spec.canvas.panelBg);
      } catch {
        // Ignore platform window state errors during destruction.
      }
    }
  }

  function loadOriginThemePreference(targetOrigin = validatedApp.origin) {
    let resolvedTheme = "baseline";
    try {
      const prefPath = getThemePrefPathForOrigin(targetOrigin);
      if (fs.existsSync(prefPath)) {
        const parsed = JSON.parse(fs.readFileSync(prefPath, "utf8"));
        const validated = parseOriginThemePreference(parsed, targetOrigin, isValidThemeId);
        if (validated) {
          resolvedTheme = validated;
        }
      }
    } catch {
      resolvedTheme = "baseline";
    }
    activeThemeId = resolvedTheme;
    lastTrayMenuSignature = null;
    syncWindowsBackgroundToActiveTheme();
    return activeThemeId;
  }

  function saveOriginThemePreference(acceptedOrigin, themeId) {
    if (isQuitting || !isValidThemeId(themeId) || !acceptedOrigin) {
      return diskWriteChain;
    }
    const prefPath = getThemePrefPathForOrigin(acceptedOrigin);
    const record = serializeOriginThemePreference(acceptedOrigin, themeId);
    const writeSeq = ++diskWriteSeq;

    diskWritesInFlight += 1;
    diskWriteChain = diskWriteChain
      .then(async () => {
        await fs.promises.mkdir(path.dirname(prefPath), { recursive: true });
        const tmpPath = `${prefPath}.tmp-${process.pid}-${writeSeq}`;
        let renamed = false;
        try {
          await fs.promises.writeFile(tmpPath, JSON.stringify(record), "utf8");
          await fs.promises.rename(tmpPath, prefPath);
          renamed = true;
        } finally {
          if (!renamed) {
            await fs.promises.unlink(tmpPath).catch(() => {});
          }
        }
      })
      .catch(() => {})
      .finally(() => {
        diskWritesInFlight = Math.max(0, diskWritesInFlight - 1);
      });

    return diskWriteChain;
  }

  function getThemedTrayDotIcon(primaryColorHex) {
    const spec = getVariantSpec(activeThemeId);
    if (spec.id === "baseline") {
      return getDotIcon(primaryColorHex, primaryColorHex);
    }
    const indicator = resolveAccountIndicatorColors(spec, primaryColorHex);
    let ring = indicator.ringColor;
    // Ensure tray menu dots remain visible on both dark (#1E1E1E) and light (#F2F2F7) macOS menus.
    if (
      computeContrastRatio(indicator.coreBg, "#1E1E1E") < 2.4 &&
      computeContrastRatio(ring, "#1E1E1E") < 2.4
    ) {
      ring = "#FAF7F0";
    } else if (
      computeContrastRatio(indicator.coreBg, "#F2F2F7") < 2.4 &&
      computeContrastRatio(ring, "#F2F2F7") < 2.4
    ) {
      ring = "#111111";
    }
    return getDotIcon(indicator.coreBg, ring);
  }

  loadOriginThemePreference(validatedApp.origin);

  let localServerUiStatus = "idle";
  let localServerUiError = null;
  let localServerUiPort = activeConfig.local?.preferredPort ?? DEFAULT_PREFERRED_PORT;
  let localServerUiOrigin = `http://localhost:${localServerUiPort}`;

  function getPgliteDir() {
    return path.join(app.getPath("userData"), "pglite");
  }

  function hasStoredLocalGoogleOAuth(cfg) {
    return Boolean(
      cfg?.local &&
        !cfg.local.skipOAuth &&
        cfg.local.googleClientId &&
        cfg.local.googleClientSecret,
    );
  }

  function getBundledOAuth() {
    return resolveBundledGoogleOAuth({
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      env: getDesktopEnv(),
    });
  }

  function getEffectiveLocalOAuth(cfg) {
    return resolveEffectiveLocalOAuth({
      customLocal: cfg?.local ?? null,
      bundledOAuth: getBundledOAuth(),
    });
  }

  function toServerOAuthArgs(effective) {
    return {
      googleClientId: effective?.available ? effective.googleClientId : null,
      googleClientSecret: effective?.available ? effective.googleClientSecret : null,
      googleOAuthClientType:
        effective?.source === "bundled"
          ? "desktop"
          : effective?.source === "custom"
            ? "web"
            : null,
    };
  }

  function buildLocalRestoreInput(prevCfg) {
    if (hasStoredLocalGoogleOAuth(prevCfg)) {
      return {
        googleClientId: prevCfg.local.googleClientId,
        googleClientSecret: prevCfg.local.googleClientSecret,
        skipOAuth: false,
        preferredPort: prevCfg.local.preferredPort,
      };
    }
    return prevCfg.local.skipOAuth
      ? { skipOAuth: true, preferredPort: prevCfg.local.preferredPort }
      : { useBundledOAuth: true, preferredPort: prevCfg.local.preferredPort };
  }

  function sendRefreshToMainWindow(options = {}) {
    if (
      screenMode === "app" &&
      mainWindow &&
      !mainWindow.isDestroyed() &&
      !mainWindow.webContents.isLoading()
    ) {
      mainWindow.webContents.send("davecal:refresh-requested", options);
    }
  }

  function buildOnboardingStatePayload() {
    const supStatus = embeddedSupervisor?.getStatus() ?? null;
    const bundled = getBundledOAuth();
    const hasCustomOAuth = hasStoredLocalGoogleOAuth(activeConfig);
    let status = localServerUiStatus;
    let port = localServerUiPort;
    let origin = localServerUiOrigin;
    let err = localServerUiError;

    if (supStatus) {
      if (supStatus.state === "running" && supStatus.port && supStatus.origin) {
        status = "running";
        port = supStatus.port;
        origin = supStatus.origin;
        err = null;
      } else if (supStatus.state === "starting") {
        status = "starting";
        err = null;
      } else if (supStatus.state === "crashed") {
        status = "error";
        err = supStatus.lastError ?? localServerUiError ?? "Local server exited unexpectedly.";
      }
    }

    return {
      configuredMode,
      canCancel: configuredMode !== "unconfigured" && Boolean(activeConfig?.ok) && !recoveryRequired,
      recoveryRequired,
      recoveryReason,
      storageBackend: activeConfig?.storageBackend ?? "keychain",
      safeStorageAvailable: getSafeStorageAdapter().isEncryptionAvailable(),
      pgliteDisplayPath: formatDisplayDataDir(getPgliteDir()),
      redirectUri: buildLocalRedirectUri(origin),
      localPort: port,
      localServerStatus: status,
      localServerError: err,
      hasBundledOAuth: bundled.available,
      hasCustomOAuth,
      usingCustomOAuth: hasCustomOAuth,
      hasGoogleOAuth: hasCustomOAuth || bundled.available,
      googleClientIdHint: activeConfig?.local?.googleClientId ?? "",
      cloudAppUrl: activeConfig?.cloud?.appUrl ?? "",
      themeTokens:
        configuredMode !== "unconfigured"
          ? buildDesktopOnboardingThemeTokens(activeThemeId)
          : null,
    };
  }

  function pushOnboardingState() {
    if (
      screenMode !== "onboarding" ||
      !mainWindow ||
      mainWindow.isDestroyed() ||
      mainWindow.webContents.isLoading()
    ) {
      return;
    }
    if (mainWindow.webContents.getURL() !== onboardingFileUrl) {
      return;
    }
    mainWindow.webContents.send("davecal:onboarding-state", buildOnboardingStatePayload());
  }

  function isSettingsOpActive(opGen) {
    return !isQuitting && screenMode === "onboarding" && opGen === settingsOpGeneration;
  }

  function getDiskCachePathForOrigin(origin) {
    return path.join(app.getPath("userData"), getOriginCacheFilename(origin));
  }

  function loadOriginDiskCache() {
    try {
      const cachePath = getDiskCachePathForOrigin(validatedApp.origin);
      if (!fs.existsSync(cachePath)) return;
      const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8"));
      store.importDiskSnapshot(parsed);
    } catch {
      // Ignore corrupt disk cache; server bootstrap will repopulate cleanly.
    }
  }

  function saveOriginDiskCache(expectedOrigin, expectedGeneration, options = {}) {
    if (
      expectedOrigin !== validatedApp.origin ||
      expectedGeneration !== store.getOriginGeneration()
    ) {
      return diskWriteChain;
    }
    const snapshot = store.exportDiskSnapshot();
    if (snapshot.origin !== expectedOrigin) {
      return diskWriteChain;
    }
    const cachePath = getDiskCachePathForOrigin(expectedOrigin);
    const writeSeq = ++diskWriteSeq;
    const isAuthLockClear = Boolean(options.isAuthLockClear);

    diskWritesInFlight += 1;
    diskWriteChain = diskWriteChain
      .then(async () => {
        if (
          expectedOrigin !== validatedApp.origin ||
          expectedGeneration !== store.getOriginGeneration()
        ) {
          return;
        }
        const cacheDir = path.dirname(cachePath);
        const cacheBase = path.basename(cachePath);
        await fs.promises.mkdir(cacheDir, { recursive: true });
        if (isAuthLockClear) {
          const entries = await fs.promises.readdir(cacheDir).catch(() => []);
          for (const entry of entries) {
            if (entry.startsWith(`${cacheBase}.tmp-`)) {
              await fs.promises.unlink(path.join(cacheDir, entry)).catch(() => {});
            }
          }
        }
        const tmpPath = `${cachePath}.tmp-${process.pid}-${writeSeq}`;
        let renamed = false;
        try {
          await fs.promises.writeFile(tmpPath, JSON.stringify(snapshot), "utf8");
          if (
            expectedOrigin !== validatedApp.origin ||
            expectedGeneration !== store.getOriginGeneration()
          ) {
            return;
          }
          await fs.promises.rename(tmpPath, cachePath);
          renamed = true;
          if (isAuthLockClear || pendingAuthLockDiskClear) {
            pendingAuthLockDiskClear = false;
          }
        } finally {
          if (!renamed) {
            await fs.promises.unlink(tmpPath).catch(() => {});
          }
        }
      })
      .catch(async () => {
        if (isAuthLockClear) {
          pendingAuthLockDiskClear = true;
          await fs.promises.unlink(cachePath).catch(() => {});
        }
      })
      .finally(() => {
        diskWritesInFlight = Math.max(0, diskWritesInFlight - 1);
      });

    return diskWriteChain;
  }

  async function purgeOriginDiskAndBrowserState(targetOrigin) {
    const cachePath = getDiskCachePathForOrigin(targetOrigin);
    await diskWriteChain.catch(() => {});
    await fs.promises.unlink(cachePath).catch(() => {});
    if (appSession) {
      await appSession
        .clearStorageData({
          origin: targetOrigin,
          storages: ["indexdb", "localstorage", "cookies"],
        })
        .catch(() => {});
    }
  }

  function applyDesktopAuthLock(reason, options = {}) {
    stopOAuthBurstPoll();
    authGeneration += 1;
    authMode = "unauthenticated";
    if (options.recoveryRequired !== undefined) {
      recoveryRequired = Boolean(options.recoveryRequired);
    }
    if (reason !== undefined) {
      recoveryReason = reason;
    }
    store.clearForAuthLock();
    if (
      typeof options.rendererDocumentId === "string" &&
      typeof options.rendererRevision === "number"
    ) {
      store.recordLockedRendererRevision(
        options.rendererDocumentId,
        options.rendererRevision,
      );
    }
    pendingAuthLockDiskClear = true;
    void saveOriginDiskCache(validatedApp.origin, store.getOriginGeneration(), {
      isAuthLockClear: true,
    });
    updateHud(null);
    refreshMenuBarAndHud();
  }

  function isAuthorizedMainIpc(event) {
    if (screenMode !== "app") return false;
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    if (event.sender !== mainWindow.webContents) return false;
    if (event.senderFrame !== mainWindow.webContents.mainFrame) return false;
    try {
      return new URL(event.senderFrame.url).origin === validatedApp.origin;
    } catch {
      return false;
    }
  }

  function isAuthorizedOnboardingIpc(event) {
    if (screenMode !== "onboarding") return false;
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    if (event.sender !== mainWindow.webContents) return false;
    if (event.senderFrame !== mainWindow.webContents.mainFrame) return false;
    return event.senderFrame.url === onboardingFileUrl;
  }

  function isAuthorizedHudIpc(event) {
    if (!hudWindow || hudWindow.isDestroyed()) return false;
    if (event.sender !== hudWindow.webContents) return false;
    if (event.senderFrame !== hudWindow.webContents.mainFrame) return false;
    return event.senderFrame.url === hudFileUrl;
  }

  async function ensureEmbeddedServer(runtimeOverride, options = {}) {
    const standaloneDir = resolveDefaultStandaloneDir({
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      projectRoot,
    });
    const fullConfig = {
      standaloneDir,
      userDataDir: app.getPath("userData"),
      ownerSecret: runtimeOverride.ownerSecret,
      envelopeKey: runtimeOverride.envelopeKey,
      cronSecret: runtimeOverride.cronSecret,
      preferredPort: runtimeOverride.preferredPort ?? DEFAULT_PREFERRED_PORT,
      googleClientId: runtimeOverride.googleClientId ?? null,
      googleClientSecret: runtimeOverride.googleClientSecret ?? null,
      googleOAuthClientType: runtimeOverride.googleOAuthClientType ?? null,
    };

    if (!embeddedSupervisor) {
      embeddedSupervisor = createEmbeddedServerSupervisor({
        ...fullConfig,
        onUnexpectedExit(status) {
          localServerUiStatus = "error";
          localServerUiError = status.lastError ?? "Embedded local server stopped unexpectedly.";
          pushOnboardingState();
          if (configuredMode === "local" && screenMode === "app" && !isQuitting) {
            pageLoadFailed = true;
            recoveryReason = localServerUiError;
            scheduleOfflineReconnect();
            refreshMenuBarAndHud();
          }
        },
      });
    }

    localServerUiStatus = "starting";
    localServerUiError = null;
    pushOnboardingState();

    try {
      const started = options.restart
        ? await embeddedSupervisor.restart(fullConfig)
        : await embeddedSupervisor.start(fullConfig);
      localServerUiStatus = "running";
      localServerUiError = null;
      localServerUiPort = started.port;
      localServerUiOrigin = started.origin;
      pushOnboardingState();
      return started;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to start local embedded server.";
      localServerUiStatus = "error";
      localServerUiError = msg;
      pushOnboardingState();
      throw err;
    }
  }

  async function restorePreviousLocalServerState(prevSupStatus, prevConfig, options = {}) {
    if (prevConfig?.mode === "local" && prevConfig.localSecrets && prevSupStatus?.state === "running") {
      const prevOAuth = toServerOAuthArgs(getEffectiveLocalOAuth(prevConfig));
      try {
        await ensureEmbeddedServer(
          {
            ownerSecret: prevConfig.localSecrets.ownerSecret,
            envelopeKey: prevConfig.localSecrets.envelopeKey,
            cronSecret: prevConfig.localSecrets.cronSecret,
            preferredPort: prevSupStatus.port ?? prevConfig.local?.preferredPort ?? DEFAULT_PREFERRED_PORT,
            ...prevOAuth,
          },
          { restart: true },
        );
      } catch {
        // Best-effort restore.
      }
      return;
    }

    if (prevConfig?.mode === "unconfigured") {
      if (prevConfig.localSecrets && prevSupStatus?.state === "running") {
        try {
          await ensureEmbeddedServer(
            {
              ownerSecret: prevConfig.localSecrets.ownerSecret,
              envelopeKey: prevConfig.localSecrets.envelopeKey,
              cronSecret: prevConfig.localSecrets.cronSecret,
              preferredPort:
                prevSupStatus.port ?? prevConfig.local?.preferredPort ?? DEFAULT_PREFERRED_PORT,
              googleClientId: null,
              googleClientSecret: null,
              googleOAuthClientType: null,
            },
            { restart: true },
          );
        } catch {
          await stopEmbeddedServerSupervisor();
          localServerUiStatus = "idle";
          localServerUiError = null;
          pushOnboardingState();
        }
      } else {
        await stopEmbeddedServerSupervisor();
        localServerUiStatus = "idle";
        localServerUiError = null;
        pushOnboardingState();
      }
      return;
    }

    if (prevConfig?.mode === "cloud" && !options.keepPreviewRunning) {
      localPreviewStartedForCloudSettings = false;
      await stopEmbeddedServerSupervisor();
      localServerUiStatus = "idle";
      localServerUiError = null;
      pushOnboardingState();
    }
  }

  async function rollbackPersistedCloudIfAllowed(prevConfig) {
    // Never write ephemeral env overrides into Keychain/disk during rollback.
    if (
      !prevConfig?.cloud ||
      prevConfig.source === "env" ||
      prevConfig.storageBackend === "env"
    ) {
      return;
    }
    await saveCloudModeConfig(
      {
        appUrl: prevConfig.cloud.appUrl,
        ownerSecret: prevConfig.cloud.ownerSecret,
      },
      getStandaloneConfigOptions(),
    ).catch(() => {});
  }

  async function rollbackPersistedConfigAfterFailedTransition(prevConfig) {
    if (!prevConfig) return;
    if (prevConfig.mode === "cloud") {
      await rollbackPersistedCloudIfAllowed(prevConfig);
      return;
    }
    if (prevConfig.mode === "local" && prevConfig.local) {
      await saveLocalModeConfig(
        buildLocalRestoreInput(prevConfig),
        getStandaloneConfigOptions(),
      ).catch(() => {});
      return;
    }
    if (prevConfig.mode === "unconfigured") {
      await restoreUnconfiguredModeConfig(getStandaloneConfigOptions()).catch(() => {});
    }
  }

  async function restoreOnboardingAfterFailedLocalCommit(prevSupStatus, prevConfig, prevOriginUrl) {
    await rollbackPersistedConfigAfterFailedTransition(prevConfig);
    await restorePreviousLocalServerState(prevSupStatus, prevConfig);
    if (prevConfig) {
      activeConfig = prevConfig;
      configuredMode = prevConfig.mode;
    }
    if (prevOriginUrl) {
      try {
        validatedApp = validateAppUrl(prevOriginUrl);
        store.setOrigin(validatedApp.origin);
        loadOriginThemePreference(validatedApp.origin);
      } catch {
        // Keep current validatedApp if prior URL was empty.
      }
    }
    recoveryRequired = false;
    recoveryReason = null;
    screenMode = "onboarding";
    pushOnboardingState();
    refreshMenuBarAndHud();
  }

  async function startLocalPreviewIfNeeded() {
    if (isQuitting) return null;
    const supStatus = embeddedSupervisor?.getStatus() ?? null;
    if (supStatus && (supStatus.state === "running" || supStatus.state === "starting")) {
      return supStatus;
    }

    if (activeConfig?.localSecrets) {
      const isCloudPreview = configuredMode === "cloud";
      if (isCloudPreview) {
        localPreviewStartedForCloudSettings = true;
      }
      // Never enable background Google Calendar sync during a preview while Cloud or Unconfigured mode is active.
      const passOAuthForPreview = !isCloudPreview && configuredMode === "local";
      const previewOAuth = passOAuthForPreview
        ? toServerOAuthArgs(getEffectiveLocalOAuth(activeConfig))
        : { googleClientId: null, googleClientSecret: null, googleOAuthClientType: null };
      try {
        return await ensureEmbeddedServer({
          ownerSecret: activeConfig.localSecrets.ownerSecret,
          envelopeKey: activeConfig.localSecrets.envelopeKey,
          cronSecret: activeConfig.localSecrets.cronSecret,
          preferredPort: activeConfig.local?.preferredPort ?? DEFAULT_PREFERRED_PORT,
          ...previewOAuth,
        });
      } catch {
        return null;
      }
    }

    // Legacy cloud users have no persisted localSecrets yet; probe available port without writing Keychain.
    try {
      const { port } = await findAvailableLoopbackPort(DEFAULT_PREFERRED_PORT);
      localServerUiPort = port;
      localServerUiOrigin = `http://localhost:${port}`;
      localServerUiStatus = "idle";
      localServerUiError = null;
      pushOnboardingState();
    } catch {
      // Keep default port hint.
    }
    return null;
  }

  async function authenticateSession() {
    if (!appSession) return { ok: false, reason: "Desktop session is not initialized." };
    const myAuthGen = ++authGeneration;
    const targetUrl = validatedApp.url;
    const targetOrigin = validatedApp.origin;
    const ownerSecret = activeConfig?.ownerSecret ?? null;

    if (!activeConfig?.ok || !ownerSecret) {
      if (myAuthGen !== authGeneration || targetOrigin !== validatedApp.origin) {
        return { ok: false, reason: "Authentication superseded." };
      }
      const reason = activeConfig?.reason ?? "Owner credentials are not configured.";
      applyDesktopAuthLock(reason, {
        recoveryRequired: Boolean(activeConfig?.recoveryRequired),
      });
      return { ok: false, reason };
    }

    const result = await strictExchangeOwnerSession({
      appUrl: targetUrl,
      ownerSecret,
      fetchImpl: (url, init) => appSession.fetch(url, init),
    });

    if (myAuthGen !== authGeneration || targetOrigin !== validatedApp.origin) {
      return { ok: false, reason: "Authentication superseded." };
    }

    if (result.ok && result.authenticated && result.mode === "cookie") {
      authMode = "cookie";
      recoveryRequired = false;
      recoveryReason = null;
      store.unlockAuth();
      return { ok: true, reason: null };
    }

    if (result.ok && result.mode === "bearer-fallback") {
      authMode = "bearer-fallback";
      recoveryRequired = false;
      recoveryReason = null;
      store.unlockAuth();
      return { ok: true, reason: null };
    }

    const reason = result.reason ?? "Authentication failed.";
    applyDesktopAuthLock(reason, { recoveryRequired: true });
    return { ok: false, reason };
  }

  async function pollCalendarFromServer(forceBootstrap = false) {
    const emptyResult = { ok: false, bootstrapped: false, changed: false, accountsChanged: false };
    if (!appSession) return emptyResult;
    if (configuredMode === "unconfigured") return emptyResult;
    if (authMode === "unauthenticated") return emptyResult;
    const pollAuthGen = authGeneration;
    const pollOrigin = validatedApp.origin;
    const pollUrl = validatedApp.url;
    const pollGeneration = store.getOriginGeneration();
    const pollSecret = activeConfig?.ownerSecret ?? null;
    const fetchImpl = (url, init) => appSession.fetch(url, init);
    const effectiveMode = authMode === "bearer-fallback" ? "bearer-fallback" : "cookie";

    const isStillCurrent = () =>
      pollAuthGen === authGeneration &&
      pollOrigin === validatedApp.origin &&
      pollGeneration === store.getOriginGeneration();

    try {
      const currentCursor = forceBootstrap ? null : store.getCursor();
      if (currentCursor === null) {
        const res = await fetchProtectedReadEndpoint({
          appUrl: pollUrl,
          endpointPath: "/api/bootstrap",
          ownerSecret: pollSecret,
          authMode: effectiveMode,
          fetchImpl,
        });
        if (!isStillCurrent()) return emptyResult;
        if (res.status === 401 || res.status === 403) {
          applyDesktopAuthLock("Server rejected session credentials (401/403).", {
            recoveryRequired: true,
          });
          return emptyResult;
        }
        if (!res.ok) return emptyResult;
        const data = await res.json();
        if (!isStillCurrent()) return emptyResult;
        const applied = store.applyPollBootstrap(data, {
          expectedGeneration: pollGeneration,
          forceReset: forceBootstrap,
        });
        if (!applied.applied) return emptyResult;
        lastSyncedAt = new Date().toISOString();
        void saveOriginDiskCache(pollOrigin, store.getOriginGeneration());
        refreshMenuBarAndHud();
        return { ok: true, bootstrapped: true, changed: true, accountsChanged: false };
      }

      const res = await fetchProtectedReadEndpoint({
        appUrl: pollUrl,
        endpointPath: "/api/deltas",
        queryString: `since=${encodeURIComponent(currentCursor)}`,
        ownerSecret: pollSecret,
        authMode: effectiveMode,
        fetchImpl,
      });
      if (!isStillCurrent()) return emptyResult;
      if (res.status === 401 || res.status === 403) {
        applyDesktopAuthLock("Server rejected session credentials (401/403).", {
          recoveryRequired: true,
        });
        return emptyResult;
      }
      if (!res.ok) return emptyResult;
      const deltas = await res.json();
      if (!isStillCurrent()) return emptyResult;
      const applied = store.applyPollDeltas(deltas, {
        expectedGeneration: pollGeneration,
        expectedSinceCursor: currentCursor,
      });
      if (!applied.applied) return emptyResult;
      if (applied.resetRequired) {
        void saveOriginDiskCache(pollOrigin, store.getOriginGeneration());
        refreshMenuBarAndHud();
        sendRefreshToMainWindow({ pullOnly: true });
        await pollCalendarFromServer(true);
        return { ok: true, bootstrapped: true, changed: true, accountsChanged: true };
      }
      lastSyncedAt = new Date().toISOString();
      if (applied.changed || pendingAuthLockDiskClear) {
        void saveOriginDiskCache(pollOrigin, store.getOriginGeneration());
        refreshMenuBarAndHud();
      }
      const accountsChanged = Array.isArray(deltas?.accounts) && deltas.accounts.length > 0;
      return {
        ok: true,
        bootstrapped: false,
        changed: Boolean(applied.changed),
        accountsChanged,
      };
    } catch (err) {
      if (!isStillCurrent()) return emptyResult;
      const msg = redactSecrets(err instanceof Error ? err.message : String(err), [
        pollSecret,
      ]);
      if (/redirect/i.test(msg)) {
        applyDesktopAuthLock(msg, { recoveryRequired: true });
      }
      return emptyResult;
    }
  }

  function startOAuthBurstPoll(expectedAuthGen, expectedOrigin) {
    stopOAuthBurstPoll();
    const myBurstGen = oauthBurstGen;
    const deadlineMs = Date.now() + OAUTH_BURST_POLL_MAX_MS;
    let baselineAccountIds =
      store.getCursor() !== null ? new Set(store.getAccounts().map((acc) => acc.id)) : null;
    const confirmedNewAccountIds = new Set();
    let broughtWindowForward = false;

    const isBurstStillActive = () =>
      !isQuitting &&
      myBurstGen === oauthBurstGen &&
      expectedAuthGen === authGeneration &&
      expectedOrigin === validatedApp.origin &&
      screenMode === "app" &&
      authMode !== "unauthenticated";

    const runTick = async () => {
      if (!isBurstStillActive() || Date.now() >= deadlineMs) {
        if (myBurstGen === oauthBurstGen) {
          stopOAuthBurstPoll();
        }
        return;
      }

      const pollRes = await pollCalendarFromServer(false);
      // Recheck both generation AND deadline after the async poll finishes so a slow
      // request returning past 90s never sends stale refreshes or steals window focus.
      if (!isBurstStillActive() || Date.now() >= deadlineMs) {
        if (myBurstGen === oauthBurstGen) {
          stopOAuthBurstPoll();
        }
        return;
      }

      if (baselineAccountIds === null) {
        if (store.getCursor() !== null) {
          // Establish baseline after initial bootstrap so pre-existing accounts never count as newly linked.
          baselineAccountIds = new Set(store.getAccounts().map((acc) => acc.id));
        }
      } else {
        const currentAccounts = store.getAccounts();
        const newlyAdded = currentAccounts.filter((acc) => !baselineAccountIds.has(acc.id));

        if (newlyAdded.length > 0) {
          let sawFirstConfirmation = false;
          for (const acc of newlyAdded) {
            if (!confirmedNewAccountIds.has(acc.id)) {
              confirmedNewAccountIds.add(acc.id);
              sawFirstConfirmation = true;
            }
          }

          if (sawFirstConfirmation || pollRes.changed) {
            sendRefreshToMainWindow({ pullOnly: true });
          }
          if (!broughtWindowForward) {
            broughtWindowForward = true;
            showMainWindow();
          }

          const allInitialSyncSettled = newlyAdded.every(
            (acc) => acc.lastSyncedAt !== null || acc.syncError !== null,
          );
          if (allInitialSyncSettled) {
            sendRefreshToMainWindow({ pullOnly: true });
            stopOAuthBurstPoll();
            return;
          }
        } else if (pollRes.accountsChanged) {
          // Reconnect or account metadata update: pull fresh deltas silently without stealing focus.
          sendRefreshToMainWindow({ pullOnly: true });
        }
      }

      if (!isBurstStillActive()) {
        return;
      }
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) {
        stopOAuthBurstPoll();
        return;
      }
      oauthBurstTimer = setTimeout(() => {
        oauthBurstTimer = null;
        void runTick();
      }, Math.min(OAUTH_BURST_POLL_INTERVAL_MS, Math.max(250, remainingMs)));
    };

    oauthBurstTimer = setTimeout(() => {
      oauthBurstTimer = null;
      void runTick();
    }, OAUTH_BURST_POLL_INTERVAL_MS);
  }

  async function launchGoogleOAuthInBrowser(startPath = "/api/accounts/oauth/start") {
    if (!appSession) {
      return { ok: false, error: "Desktop session is not ready." };
    }
    const launchAuthGen = authGeneration;
    const launchOrigin = validatedApp.origin;
    const ownerSecret = activeConfig?.ownerSecret ?? null;

    // Ensure baseline accounts are bootstrapped before opening the system browser so even
    // a fast sign-in cannot race into the initial baseline snapshot.
    if (store.getCursor() === null && authMode !== "unauthenticated") {
      await pollCalendarFromServer(false);
    }

    const resolved = await resolveGoogleOAuthLaunchUrl({
      origin: launchOrigin,
      startPath,
      ownerSecret,
      fetchImpl: (url, init) => appSession.fetch(url, init),
    });

    if (!resolved.ok || !resolved.url) {
      return { ok: false, error: resolved.error ?? "Failed to start Google OAuth." };
    }

    if (
      isQuitting ||
      launchAuthGen !== authGeneration ||
      launchOrigin !== validatedApp.origin ||
      screenMode !== "app"
    ) {
      return { ok: false, error: "Calendar mode changed while starting Google OAuth." };
    }

    try {
      await shell.openExternal(resolved.url);
    } catch (err) {
      return {
        ok: false,
        error:
          err instanceof Error
            ? err.message
            : "Failed to open system browser for Google Sign-In.",
      };
    }

    if (
      isQuitting ||
      launchAuthGen !== authGeneration ||
      launchOrigin !== validatedApp.origin ||
      screenMode !== "app"
    ) {
      return { ok: false, error: "Calendar mode changed while starting Google OAuth." };
    }

    lastOAuthLaunchAtMs = Date.now();
    startOAuthBurstPoll(launchAuthGen, launchOrigin);
    return { ok: true, usedHandoff: Boolean(resolved.usedHandoff) };
  }

  async function notifyOAuthLaunchFailure(errorDetail) {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const { response } = await dialog.showMessageBox(mainWindow, {
      type: "warning",
      title: "Google Sign-In Could Not Open",
      message: "Your local calendar is ready, but Google OAuth failed to launch.",
      detail: errorDetail || "Verify your Google OAuth credentials and retry.",
      buttons: ["Retry Google Sign-In", "Dismiss"],
      defaultId: 0,
      cancelId: 1,
    });
    if (response === 0) {
      const retryRes = await launchGoogleOAuthInBrowser("/api/accounts/oauth/start");
      if (!retryRes.ok) {
        void notifyOAuthLaunchFailure(retryRes.error);
      }
    }
  }

  async function joinMeetingByTarget(target) {
    if (!target || !target.conferenceUrl) {
      if (Notification.isSupported()) {
        new Notification({
          title: "davecal",
          body: "No active or upcoming video meeting link found.",
        }).show();
      }
      return { ok: false, error: "No meeting URL available." };
    }
    const openRes = await openValidatedExternalMeeting(
      target.conferenceUrl,
      validateConferenceUrl,
    );
    if (openRes.ok) {
      markHudOccurrenceJoined(hudTracker, target.occurrenceKey);
      if (currentHudOccurrenceKey === target.occurrenceKey) {
        clearAndHideHud();
      }
      refreshMenuBarAndHud();
    }
    return openRes;
  }

  async function handleGlobalJoinShortcut() {
    const ownEmails = store.getEffectiveVisibleAccounts().map((acc) => acc.email);
    const target = resolveJoinTarget(store.getInvitedMergedEvents(), Date.now(), null, {
      ownEmails,
    });
    await joinMeetingByTarget(target);
  }

  async function showOnboardingScreen(options = {}) {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    stopOAuthBurstPoll();
    if (retryLoadTimer) {
      clearTimeout(retryLoadTimer);
      retryLoadTimer = null;
    }
    screenMode = "onboarding";
    const myViewGen = ++viewGeneration;
    settingsOpGeneration += 1;
    refreshMenuBarAndHud();

    if (options.startLocalPreview) {
      void startLocalPreviewIfNeeded();
    }

    try {
      await mainWindow.loadFile(onboardingHtmlPath);
      if (myViewGen !== viewGeneration || screenMode !== "onboarding") return;
      pushOnboardingState();
      showMainWindow();
    } catch {
      // Ignore navigation cancellation if superseded by another screen switch.
    }
  }

  function showRecoveryPrompt() {
    showMainWindow();
    const allowOnePasswordSync = !isIsolatedKeychain && configuredMode === "cloud";
    const buttons = allowOnePasswordSync
      ? ["Open Settings…", "Retry Credentials", "Sync Keychain from 1Password", "Cancel"]
      : ["Open Settings…", "Retry Credentials", "Cancel"];
    const cancelId = buttons.length - 1;

    void dialog
      .showMessageBox(mainWindow, {
        type: "warning",
        title: "davecal Credential Recovery",
        message: "Calendar credentials need attention",
        detail:
          recoveryReason ??
          "Open Calendar Mode & OAuth Settings to verify your connection, or retry macOS Keychain access.",
        buttons,
        defaultId: 0,
        cancelId,
      })
      .then(async ({ response }) => {
        if (response === cancelId) return;
        if (response === 0) {
          await showOnboardingScreen({ startLocalPreview: configuredMode === "local" });
          return;
        }
        if (allowOnePasswordSync && response === 2) {
          const effectiveEnv = getDesktopEnv();
          const syncRes = await syncKeychainFromOnePassword({
            service: resolveKeychainService({ env: effectiveEnv }),
            env: effectiveEnv,
          });
          // Also update the active standalone config record when standalone storage is in use,
          // preserving local encryption keys.
          if (
            syncRes.ok &&
            syncRes.pair &&
            (activeConfig?.source === "standalone-keychain" ||
              activeConfig?.source === "standalone-file")
          ) {
            await saveCloudModeConfig(
              {
                appUrl: syncRes.pair.appUrl,
                ownerSecret: syncRes.pair.ownerSecret,
              },
              getStandaloneConfigOptions(),
            ).catch(() => {});
          }
        }
        await retryCredentialsAndReload();
      });
  }

  async function loadMainAppUrl() {
    if (!mainWindow || mainWindow.isDestroyed() || screenMode !== "app") return false;
    const myViewGen = viewGeneration;
    const myOrigin = validatedApp.origin;
    try {
      const safeTarget = validateAppUrl(validatedApp.url);
      await mainWindow.loadURL(safeTarget.url);
      if (myViewGen !== viewGeneration || screenMode !== "app" || myOrigin !== validatedApp.origin) {
        return false;
      }
      pageLoadFailed = false;
      if (retryLoadTimer) {
        clearTimeout(retryLoadTimer);
        retryLoadTimer = null;
      }
      return true;
    } catch (err) {
      if (myViewGen !== viewGeneration || screenMode !== "app" || myOrigin !== validatedApp.origin) {
        return false;
      }
      pageLoadFailed = true;
      recoveryReason = `Unable to reach ${validatedApp.origin} (${err instanceof Error ? err.message : "offline"}).`;
      scheduleOfflineReconnect();
      refreshMenuBarAndHud();
      return false;
    }
  }

  async function ensureLocalServerAndReconnect() {
    if (configuredMode !== "local" || !activeConfig?.localSecrets) {
      return false;
    }
    const effectiveOAuth = toServerOAuthArgs(getEffectiveLocalOAuth(activeConfig));
    const started = await ensureEmbeddedServer({
      ownerSecret: activeConfig.localSecrets.ownerSecret,
      envelopeKey: activeConfig.localSecrets.envelopeKey,
      cronSecret: activeConfig.localSecrets.cronSecret,
      preferredPort: activeConfig.local?.preferredPort ?? DEFAULT_PREFERRED_PORT,
      ...effectiveOAuth,
    });
    const commitRes = await commitActiveConfig(activeConfig, started.origin, {
      clearBrowserStorage: false,
    });
    return commitRes.ok;
  }

  function scheduleOfflineReconnect() {
    if (retryLoadTimer || isQuitting || screenMode !== "app" || configuredMode === "unconfigured") {
      return;
    }
    const scheduledViewGen = viewGeneration;
    const scheduledAuthGen = authGeneration;
    retryLoadTimer = setTimeout(async () => {
      retryLoadTimer = null;
      if (
        isQuitting ||
        !pageLoadFailed ||
        screenMode !== "app" ||
        scheduledViewGen !== viewGeneration
      ) {
        return;
      }
      if (configuredMode === "local") {
        // Always ensure & verify our embedded server before authenticating localhost so
        // localOwnerSecret is never sent to an unrelated process and store origin stays synced.
        try {
          const ok = await ensureLocalServerAndReconnect();
          if (!ok && screenMode === "app") {
            scheduleOfflineReconnect();
          }
        } catch {
          if (screenMode === "app") {
            scheduleOfflineReconnect();
          }
        }
        return;
      }
      if (scheduledViewGen !== viewGeneration || screenMode !== "app") return;
      if (authMode === "unauthenticated" && scheduledAuthGen === authGeneration) {
        await authenticateSession();
      }
      if (scheduledViewGen !== viewGeneration || screenMode !== "app") return;
      const loaded = await loadMainAppUrl();
      if (loaded && scheduledViewGen === viewGeneration && screenMode === "app") {
        void pollCalendarFromServer(false);
      }
    }, 15_000);
  }

  async function commitActiveConfig(nextConfig, targetAppUrl, options = {}) {
    stopOAuthBurstPoll();
    const prevOrigin = validatedApp.origin;
    const nextValidated = validateAppUrl(targetAppUrl);
    const originChanged = nextValidated.origin !== prevOrigin;
    const clearStorage = Boolean(options.clearBrowserStorage || !originChanged);

    authGeneration += 1;
    viewGeneration += 1;
    settingsOpGeneration += 1;
    const myViewGen = viewGeneration;

    if (retryLoadTimer) {
      clearTimeout(retryLoadTimer);
      retryLoadTimer = null;
    }

    pageLoadFailed = false;
    recoveryRequired = false;
    recoveryReason = null;
    lastSyncedAt = null;
    authMode = "unauthenticated";
    localPreviewStartedForCloudSettings = false;

    activeConfig = nextConfig;
    configuredMode = nextConfig.mode;
    validatedApp = nextValidated;
    lastTrayMenuSignature = null;

    if (originChanged) {
      store.setOrigin(nextValidated.origin);
      loadOriginThemePreference(nextValidated.origin);
    } else {
      store.clearForAuthLock();
      syncWindowsBackgroundToActiveTheme();
    }
    updateHud(null);

    if (clearStorage) {
      await purgeOriginDiskAndBrowserState(nextValidated.origin);
      if (originChanged) {
        await purgeOriginDiskAndBrowserState(prevOrigin);
      }
    }
    if (myViewGen !== viewGeneration) {
      return { ok: false, authOk: false, loaded: false, error: "Transition superseded." };
    }

    const authRes = await authenticateSession();
    if (myViewGen !== viewGeneration) {
      return { ok: false, authOk: false, loaded: false, error: "Transition superseded." };
    }
    if (!authRes.ok) {
      return {
        ok: false,
        authOk: false,
        loaded: false,
        error: authRes.reason ?? "Failed to authenticate persistent desktop session.",
      };
    }

    screenMode = "app";
    refreshMenuBarAndHud();
    const loaded = await loadMainAppUrl();
    if (myViewGen !== viewGeneration) {
      return { ok: false, authOk: true, loaded: false, error: "Transition superseded." };
    }
    if (!loaded) {
      return {
        ok: false,
        authOk: true,
        loaded: false,
        error: recoveryReason ?? `Unable to load ${validatedApp.origin}.`,
      };
    }

    void pollCalendarFromServer(true);
    return { ok: true, authOk: true, loaded: true, error: null };
  }

  async function retryCredentialsAndReload() {
    const resolved = await resolveStandaloneDesktopConfig(getStandaloneConfigOptions());
    activeConfig = resolved;
    if (!resolved.ok) {
      configuredMode = resolved.mode || configuredMode;
      applyDesktopAuthLock(resolved.reason ?? "Unable to load credentials.", {
        recoveryRequired: true,
      });
      pushOnboardingState();
      return { ok: false, error: resolved.reason ?? "Unable to load credentials." };
    }
    if (resolved.mode === "unconfigured") {
      configuredMode = "unconfigured";
      recoveryRequired = false;
      recoveryReason = null;
      await showOnboardingScreen({ startLocalPreview: true });
      return { ok: true };
    }
    if (resolved.mode === "local" && resolved.localSecrets) {
      const effectiveOAuth = toServerOAuthArgs(getEffectiveLocalOAuth(resolved));
      try {
        const started = await ensureEmbeddedServer({
          ownerSecret: resolved.localSecrets.ownerSecret,
          envelopeKey: resolved.localSecrets.envelopeKey,
          cronSecret: resolved.localSecrets.cronSecret,
          preferredPort: resolved.local?.preferredPort ?? DEFAULT_PREFERRED_PORT,
          ...effectiveOAuth,
        });
        const commitRes = await commitActiveConfig(resolved, started.origin, {
          clearBrowserStorage: false,
        });
        return { ok: commitRes.ok, error: commitRes.error ?? undefined };
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Failed to start local embedded server.";
        recoveryRequired = true;
        recoveryReason = msg;
        pushOnboardingState();
        refreshMenuBarAndHud();
        return { ok: false, error: msg };
      }
    }
    await stopEmbeddedServerSupervisor();
    const commitRes = await commitActiveConfig(resolved, resolved.appUrl || DEFAULT_APP_URL, {
      clearBrowserStorage: false,
    });
    return { ok: commitRes.ok, error: commitRes.error ?? undefined };
  }

  function ensureHudWindow() {
    if (hudWindow && !hudWindow.isDestroyed()) return hudWindow;
    const spec = getVariantSpec(activeThemeId);
    hudWindow = new BrowserWindow(
      buildPreMeetingHudWindowOptions({
        platform: process.platform,
        preloadPath: path.join(__dirname, "hud-preload.cjs"),
        backgroundColor: spec.canvas.panelBg,
      }),
    );
    hudWindow.setAlwaysOnTop(true, "floating");
    hudWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    if (process.platform === "darwin") {
      hudWindow.excludedFromShownWindowsMenu = true;
    }
    hudWindow.webContents.on("will-navigate", (e) => e.preventDefault());
    hudWindow.webContents.on("will-redirect", (e) => e.preventDefault());
    hudWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    hudWindow.webContents.on("did-finish-load", () => {
      if (hudWindow && !hudWindow.isDestroyed() && latestHudCandidate) {
        hudWindow.webContents.send("davecal:hud-update", latestHudCandidate);
      }
    });
    hudWindow.loadFile(hudHtmlPath);
    return hudWindow;
  }

  function clearAndHideHud() {
    hudRenderRevision += 1;
    latestHudCandidate = null;
    currentHudOccurrenceKey = null;
    if (hudWindow && !hudWindow.isDestroyed()) {
      if (!hudWindow.webContents.isLoading()) {
        hudWindow.webContents.send("davecal:hud-update", null);
      }
      if (hudWindow.isVisible()) {
        hudWindow.hide();
      }
    }
  }

  function updateHud(candidate) {
    if (!candidate) {
      clearAndHideHud();
      return;
    }

    const revision = ++hudRenderRevision;
    const hudTheme = buildDesktopHudTheme(activeThemeId, candidate.primaryColorHex);
    const enrichedCandidate = {
      ...candidate,
      revision,
      hudTheme,
    };
    latestHudCandidate = enrichedCandidate;

    const win = ensureHudWindow();
    try {
      win.setBackgroundColor(hudTheme.bg);
    } catch {
      // Ignore background color updates on destroyed windows.
    }
    const workArea = screen.getPrimaryDisplay().workArea;
    win.setPosition(
      Math.round(workArea.x + workArea.width - 376),
      Math.round(workArea.y + 12),
      false,
    );
    currentHudOccurrenceKey = candidate.occurrenceKey;
    if (!win.webContents.isLoading()) {
      win.webContents.send("davecal:hud-update", enrichedCandidate);
    }
  }

  function buildTrayContextMenu(snapshot) {
    const template = [];

    // Credential recovery always takes priority over fresh setup so Keychain denials are surfaced clearly.
    if (recoveryRequired) {
      template.push({
        label: "Credential Recovery Needed…",
        click: () => showRecoveryPrompt(),
      });
      template.push({ type: "separator" });
    } else if (configuredMode === "unconfigured") {
      template.push({
        label: "Complete davecal Setup…",
        click: () => {
          void showOnboardingScreen({ startLocalPreview: true });
        },
      });
      template.push({ type: "separator" });
    } else if (pageLoadFailed) {
      template.push({
        label: `Offline (${validatedApp.origin}) — Retry Connection`,
        click: () => {
          void (async () => {
            if (configuredMode === "local") {
              try {
                await ensureLocalServerAndReconnect();
              } catch (err) {
                recoveryReason =
                  err instanceof Error ? err.message : "Failed to start local embedded server.";
                refreshMenuBarAndHud();
              }
              return;
            }
            if (screenMode !== "app") {
              screenMode = "app";
              viewGeneration += 1;
            }
            if (authMode === "unauthenticated") {
              await authenticateSession();
            }
            await loadMainAppUrl();
            await pollCalendarFromServer(false);
          })();
        },
      });
      template.push({ type: "separator" });
    }

    const joinList =
      Array.isArray(snapshot.joinTargets) && snapshot.joinTargets.length > 0
        ? snapshot.joinTargets
        : snapshot.joinTarget
          ? [snapshot.joinTarget]
          : [];

    if (joinList.length > 0) {
      joinList.forEach((targetItem, idx) => {
        const isPrimaryJoin = idx === 0;
        const baseLabel = `Join: ${targetItem.title}`;
        const label =
          isPrimaryJoin && !shortcutRegistered
            ? `${baseLabel} (Shortcut in use)`
            : !isPrimaryJoin
              ? `${baseLabel} (${targetItem.timeLabel})`
              : baseLabel;
        template.push({
          label,
          icon: getThemedTrayDotIcon(targetItem.primaryColorHex),
          accelerator: isPrimaryJoin && shortcutRegistered ? GLOBAL_JOIN_SHORTCUT : undefined,
          click: () => {
            void joinMeetingByTarget(targetItem);
          },
        });
      });
    } else {
      template.push({
        label: shortcutRegistered
          ? "No joinable call right now"
          : "Cmd+Shift+J in use by another app",
        enabled: false,
      });
    }

    template.push({ type: "separator" });

    if (snapshot.agendaItems.length === 0) {
      template.push({ label: "No remaining meetings today", enabled: false });
    } else {
      for (const item of snapshot.agendaItems.slice(0, 10)) {
        const label = `${item.timeLabel} · ${item.title}`;
        template.push({
          label,
          icon: getThemedTrayDotIcon(item.primaryColorHex),
          click: () => {
            if (item.conferenceUrl) {
              void joinMeetingByTarget(item);
            } else {
              showMainWindow(item.primaryEventId);
            }
          },
        });
      }
    }

    template.push({ type: "separator" });
    template.push({
      label: "Open davecal",
      click: () => {
        if (screenMode === "app" && pageLoadFailed) {
          if (configuredMode === "local") {
            void ensureLocalServerAndReconnect().catch(() => {});
          } else {
            void loadMainAppUrl();
          }
        }
        showMainWindow();
      },
    });
    template.push({
      label: "Sync Now",
      enabled: configuredMode !== "unconfigured" && !recoveryRequired,
      click: () => {
        if (configuredMode === "local" && embeddedSupervisor) {
          void embeddedSupervisor.triggerBackgroundSync().finally(() => {
            void pollCalendarFromServer(false);
          });
        } else {
          if (screenMode === "app" && pageLoadFailed) {
            void loadMainAppUrl();
          }
          void pollCalendarFromServer(false);
          if (screenMode === "app" && mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send("davecal:refresh-requested");
          }
        }
      },
    });
    template.push({
      label: "Calendar Mode & OAuth Settings…",
      click: () => {
        void showOnboardingScreen({ startLocalPreview: configuredMode !== "cloud" });
      },
    });

    template.push({
      label: "Launch at Login",
      type: "checkbox",
      checked: cachedOpenAtLogin,
      click: (menuItem) => {
        cachedOpenAtLogin = Boolean(menuItem.checked);
        app.setLoginItemSettings({ openAtLogin: cachedOpenAtLogin });
        lastTrayMenuSignature = null;
      },
    });

    template.push({ type: "separator" });
    template.push({
      label: "Quit davecal",
      accelerator: "CommandOrControl+Q",
      click: () => {
        isQuitting = true;
        app.quit();
      },
    });

    return Menu.buildFromTemplate(template);
  }

  function scheduleNextTick(snapshot) {
    if (tickTimer) {
      clearTimeout(tickTimer);
      tickTimer = null;
    }
    const now = Date.now();
    const nextMinuteMs = 60_000 - (now % 60_000) + 50;
    let delayMs = nextMinuteMs;
    if (snapshot.nextTransitionMs && snapshot.nextTransitionMs > now) {
      delayMs = Math.min(delayMs, Math.max(250, snapshot.nextTransitionMs - now + 50));
    }
    if (snapshot.nextEvent && snapshot.nextEvent.startMs - 60_000 > now) {
      delayMs = Math.min(delayMs, Math.max(250, snapshot.nextEvent.startMs - 60_000 - now + 50));
    }
    tickTimer = setTimeout(() => {
      refreshMenuBarAndHud();
    }, delayMs);
  }

  function computeTrayMenuSignature(snapshot) {
    const joinList =
      Array.isArray(snapshot.joinTargets) && snapshot.joinTargets.length > 0
        ? snapshot.joinTargets
        : snapshot.joinTarget
          ? [snapshot.joinTarget]
          : [];
    const joinSig = joinList
      .map(
        (item) =>
          `${item.occurrenceKey}|${item.primaryEventId}|${item.title}|${item.timeLabel}|${item.conferenceUrl ?? ""}|${item.primaryColorHex}`,
      )
      .join(";;");
    const agendaSig = snapshot.agendaItems
      .slice(0, 10)
      .map(
        (item) =>
          `${item.occurrenceKey}|${item.primaryEventId}|${item.title}|${item.timeLabel}|${item.conferenceUrl ?? ""}|${item.primaryColorHex}`,
      )
      .join(";;");
    return [
      configuredMode,
      screenMode,
      activeThemeId,
      recoveryRequired ? "1" : "0",
      pageLoadFailed ? "1" : "0",
      validatedApp.origin,
      shortcutRegistered ? "1" : "0",
      cachedOpenAtLogin ? "1" : "0",
      joinSig,
      agendaSig,
    ].join("##");
  }

  function refreshMenuBarAndHud() {
    const now = Date.now();
    const invitedEvents = store.getInvitedMergedEvents();
    const ownEmails = store.getEffectiveVisibleAccounts().map((acc) => acc.email);
    const snapshot = resolveMenuBarSnapshot(invitedEvents, now, { ownEmails });

    if (tray) {
      if (snapshot.trayTitle !== lastTrayTitle) {
        lastTrayTitle = snapshot.trayTitle;
        tray.setTitle(snapshot.trayTitle);
      }
      if (snapshot.tooltip !== lastTrayTooltip) {
        lastTrayTooltip = snapshot.tooltip;
        tray.setToolTip(snapshot.tooltip);
      }
      const nextMenuSig = computeTrayMenuSignature(snapshot);
      if (nextMenuSig !== lastTrayMenuSignature) {
        lastTrayMenuSignature = nextMenuSig;
        tray.setContextMenu(buildTrayContextMenu(snapshot));
      }
    }

    const hudCandidate = evaluatePreMeetingHud(invitedEvents, hudTracker, now, { ownEmails });
    updateHud(hudCandidate);
    scheduleNextTick(snapshot);
  }

  cachedOpenAtLogin = Boolean(app.getLoginItemSettings().openAtLogin);
  appSession = session.fromPartition(PARTITION_NAME);

  const trayIcon = nativeImage.createFromBuffer(createTrayCalendarTemplatePng(18));
  trayIcon.setTemplateImage(true);
  tray = new Tray(trayIcon);
  tray.setIgnoreDoubleClickEvents(true);

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 920,
    minHeight: 620,
    show: false,
    backgroundColor:
      configuredMode === "unconfigured"
        ? "#0d1017"
        : getVariantSpec(activeThemeId).canvas.appBg,
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 14, y: 14 },
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      additionalArguments: [`--davecal-onboarding-url=${onboardingFileUrl}`],
      partition: PARTITION_NAME,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: true,
    },
  });

  mainWindow.once("ready-to-show", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
    }
  });

  mainWindow.on("close", (event) => {
    if (!isQuitting && process.platform === "darwin") {
      event.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on("focus", () => {
    if (screenMode !== "app" || configuredMode === "unconfigured") return;
    const now = Date.now();
    if (
      lastOAuthLaunchAtMs > 0 &&
      now - lastOAuthLaunchAtMs <= OAUTH_RETURN_FOCUS_WINDOW_MS &&
      now - lastOAuthFocusPollAtMs >= OAUTH_RETURN_POLL_DEBOUNCE_MS
    ) {
      lastOAuthFocusPollAtMs = now;
      const focusAuthGen = authGeneration;
      const focusOrigin = validatedApp.origin;
      void pollCalendarFromServer(false).then((res) => {
        if (
          !isQuitting &&
          screenMode === "app" &&
          focusAuthGen === authGeneration &&
          focusOrigin === validatedApp.origin &&
          (res?.changed || res?.accountsChanged)
        ) {
          sendRefreshToMainWindow({ pullOnly: true });
        }
      });
    }
  });

  function probeAuthenticatedCookieRecovery(rawUrlString) {
    if (
      screenMode !== "app" ||
      authMode !== "unauthenticated" ||
      !appSession ||
      !mainWindow ||
      mainWindow.isDestroyed()
    ) {
      return;
    }
    let loadedUrl = null;
    try {
      loadedUrl = new URL(rawUrlString || mainWindow.webContents.getURL());
    } catch {
      loadedUrl = null;
    }
    if (
      !loadedUrl ||
      loadedUrl.origin !== validatedApp.origin ||
      loadedUrl.pathname.startsWith("/login")
    ) {
      return;
    }
    const probeAuthGen = authGeneration;
    const probeOrigin = validatedApp.origin;
    void fetchProtectedReadEndpoint({
      appUrl: validatedApp.url,
      endpointPath: "/api/deltas",
      queryString: "since=0",
      ownerSecret: null,
      authMode: "cookie",
      fetchImpl: (url, init) => appSession.fetch(url, init),
    })
      .then((res) => {
        if (
          screenMode !== "app" ||
          probeAuthGen !== authGeneration ||
          probeOrigin !== validatedApp.origin
        ) {
          return;
        }
        if (res.ok) {
          authMode = "cookie";
          recoveryRequired = false;
          recoveryReason = null;
          store.unlockAuth();
          void pollCalendarFromServer(false);
          if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isLoading()) {
            mainWindow.webContents.send("davecal:refresh-requested");
          }
        }
      })
      .catch(() => {});
  }

  mainWindow.webContents.on("did-finish-load", () => {
    if (screenMode === "onboarding") {
      pushOnboardingState();
      refreshMenuBarAndHud();
      return;
    }
    pageLoadFailed = false;
    if (retryLoadTimer) {
      clearTimeout(retryLoadTimer);
      retryLoadTimer = null;
    }
    probeAuthenticatedCookieRecovery();
    refreshMenuBarAndHud();
  });

  mainWindow.webContents.on("did-navigate-in-page", (_event, navUrl, isMainFrame) => {
    if (!isMainFrame || screenMode !== "app") return;
    probeAuthenticatedCookieRecovery(navUrl);
  });

  mainWindow.webContents.on(
    "did-fail-load",
    (_event, errorCode, errorDescription, _validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3 || screenMode !== "app") return;
      pageLoadFailed = true;
      recoveryReason = `Unable to reach ${validatedApp.origin} (${errorDescription}).`;
      scheduleOfflineReconnect();
      refreshMenuBarAndHud();
    },
  );

  mainWindow.webContents.on("will-navigate", (event, navUrl) => {
    if (screenMode === "onboarding") {
      event.preventDefault();
      return;
    }
    let parsed;
    try {
      parsed = new URL(navUrl);
    } catch {
      event.preventDefault();
      return;
    }
    if (parsed.origin === validatedApp.origin) {
      if (parsed.pathname === "/api/accounts/oauth/start") {
        event.preventDefault();
        const nextTarget = `${parsed.pathname}${parsed.search}`;
        void launchGoogleOAuthInBrowser(nextTarget);
      }
      return;
    }
    event.preventDefault();
    const safeMeeting = validateConferenceUrl(navUrl);
    if (safeMeeting) {
      void shell.openExternal(safeMeeting);
    }
  });

  mainWindow.webContents.on("will-redirect", (event, redirectUrl) => {
    if (screenMode === "onboarding") {
      event.preventDefault();
      return;
    }
    let parsed;
    try {
      parsed = new URL(redirectUrl);
    } catch {
      event.preventDefault();
      return;
    }
    if (parsed.origin !== validatedApp.origin) {
      event.preventDefault();
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (screenMode === "onboarding") {
      return { action: "deny" };
    }
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return { action: "deny" };
    }
    if (parsed.origin === validatedApp.origin && parsed.pathname === "/api/accounts/oauth/start") {
      const nextTarget = `${parsed.pathname}${parsed.search}`;
      void launchGoogleOAuthInBrowser(nextTarget);
      return { action: "deny" };
    }
    const safeMeeting = validateConferenceUrl(url);
    if (safeMeeting) {
      void shell.openExternal(safeMeeting);
      return { action: "deny" };
    }
    if (
      parsed.protocol === "https:" &&
      !parsed.username &&
      !parsed.password &&
      parsed.hostname.toLowerCase() === "calendar.google.com"
    ) {
      void shell.openExternal(parsed.toString());
    }
    return { action: "deny" };
  });

  // ---- Onboarding & Settings IPC ----

  ipcMain.handle("davecal:onboarding-get-state", (event) => {
    if (!isAuthorizedOnboardingIpc(event)) {
      return null;
    }
    return buildOnboardingStatePayload();
  });

  ipcMain.handle("davecal:onboarding-ensure-local-preview", async (event) => {
    if (!isAuthorizedOnboardingIpc(event)) {
      return { ok: false, error: "Unauthorized IPC sender." };
    }
    await startLocalPreviewIfNeeded();
    return { ok: true, state: buildOnboardingStatePayload() };
  });

  ipcMain.handle("davecal:onboarding-copy-redirect-uri", (event) => {
    if (!isAuthorizedOnboardingIpc(event)) {
      return { ok: false, error: "Unauthorized IPC sender." };
    }
    const state = buildOnboardingStatePayload();
    clipboard.writeText(state.redirectUri);
    return { ok: true, redirectUri: state.redirectUri };
  });

  ipcMain.handle("davecal:onboarding-open-external", async (event, linkKey) => {
    if (!isAuthorizedOnboardingIpc(event)) {
      return { ok: false, error: "Unauthorized IPC sender." };
    }
    const safeUrl = resolveExternalOnboardingUrl(linkKey);
    if (!safeUrl) {
      return { ok: false, error: "Blocked unapproved external link." };
    }
    await shell.openExternal(safeUrl);
    return { ok: true };
  });

  ipcMain.handle("davecal:onboarding-retry-credentials", async (event) => {
    if (!isAuthorizedOnboardingIpc(event)) {
      return { ok: false, error: "Unauthorized IPC sender." };
    }
    return retryCredentialsAndReload();
  });

  ipcMain.handle("davecal:onboarding-save-local-and-connect", async (event, payload) => {
    if (!isAuthorizedOnboardingIpc(event)) {
      return { ok: false, error: "Unauthorized IPC sender." };
    }
    const validation = validateLocalOAuthInput({
      googleClientId: payload?.googleClientId,
      googleClientSecret: payload?.googleClientSecret,
      allowEmpty: false,
    });
    if (!validation.ok || !validation.googleClientId || !validation.googleClientSecret) {
      return { ok: false, error: validation.error ?? "Invalid Google OAuth credentials." };
    }

    const myOpGen = ++settingsOpGeneration;
    const prevConfig = activeConfig;
    const prevOriginUrl = validatedApp.url;
    const prevSupStatus = embeddedSupervisor?.getStatus() ?? null;
    const previousState = buildOnboardingStatePayload();
    const expectedPort = previousState.localPort;
    const expectedRedirectUri =
      typeof payload?.expectedRedirectUri === "string" && payload.expectedRedirectUri.trim()
        ? payload.expectedRedirectUri.trim()
        : previousState.redirectUri;

    // Verify replacement embedded server before committing local mode whenever localSecrets exist.
    if (prevConfig?.localSecrets) {
      let started;
      try {
        started = await ensureEmbeddedServer(
          {
            ownerSecret: prevConfig.localSecrets.ownerSecret,
            envelopeKey: prevConfig.localSecrets.envelopeKey,
            cronSecret: prevConfig.localSecrets.cronSecret,
            preferredPort: expectedPort,
            googleClientId: validation.googleClientId,
            googleClientSecret: validation.googleClientSecret,
            googleOAuthClientType: "web",
          },
          { restart: true },
        );
      } catch (err) {
        await restorePreviousLocalServerState(prevSupStatus, prevConfig);
        return {
          ok: false,
          error:
            err instanceof Error
              ? err.message
              : "Failed to restart local server with Google OAuth credentials.",
        };
      }

      if (!isSettingsOpActive(myOpGen)) {
        await restorePreviousLocalServerState(prevSupStatus, prevConfig);
        return { ok: false, cancelled: true, error: "Operation cancelled." };
      }

      if (expectedRedirectUri && started.oauthRedirectUri !== expectedRedirectUri) {
        const newPort = started.port;
        const newRedirect = started.oauthRedirectUri;
        // Restore prior server if returning to an already-working mode so Cancel stays consistent.
        if (prevConfig.mode === "local" || prevConfig.mode === "cloud") {
          await restorePreviousLocalServerState(prevSupStatus, prevConfig);
        }
        localServerUiPort = newPort;
        localServerUiOrigin = `http://localhost:${newPort}`;
        pushOnboardingState();
        return {
          ok: false,
          portChanged: true,
          redirectUri: newRedirect,
          error: `Local server bound to port ${newPort}. Update the Authorized redirect URI in Google Cloud Console to ${newRedirect}, then click Save & Connect again.`,
        };
      }

      const saved = await saveLocalModeConfig(
        {
          googleClientId: validation.googleClientId,
          googleClientSecret: validation.googleClientSecret,
          skipOAuth: false,
          preferredPort: started.port,
        },
        getStandaloneConfigOptions(),
      );
      if (!isSettingsOpActive(myOpGen)) {
        await rollbackPersistedConfigAfterFailedTransition(prevConfig);
        await restorePreviousLocalServerState(prevSupStatus, prevConfig);
        return { ok: false, cancelled: true, error: "Operation cancelled." };
      }
      if (!saved.ok || !saved.config) {
        await restorePreviousLocalServerState(prevSupStatus, prevConfig);
        return {
          ok: false,
          error: saved.reason ?? "Failed to save local OAuth configuration.",
        };
      }

      const commitRes = await commitActiveConfig(saved.config, started.origin, {
        clearBrowserStorage: prevConfig.mode !== "local",
      });
      if (!commitRes.ok) {
        await restoreOnboardingAfterFailedLocalCommit(prevSupStatus, prevConfig, prevOriginUrl);
        return { ok: false, error: commitRes.error ?? "Failed to open local calendar." };
      }
      const oauthRes = await launchGoogleOAuthInBrowser("/api/accounts/oauth/start");
      if (!oauthRes.ok) {
        void notifyOAuthLaunchFailure(oauthRes.error);
      }
      return { ok: true };
    }

    // Legacy cloud config without persisted localSecrets yet: save generates localSecrets, then boot & verify.
    const saved = await saveLocalModeConfig(
      {
        googleClientId: validation.googleClientId,
        googleClientSecret: validation.googleClientSecret,
        skipOAuth: false,
        preferredPort: expectedPort,
      },
      getStandaloneConfigOptions(),
    );
    if (!isSettingsOpActive(myOpGen)) {
      await rollbackPersistedCloudIfAllowed(prevConfig);
      return { ok: false, cancelled: true, error: "Operation cancelled." };
    }
    if (!saved.ok || !saved.config || !saved.config.localSecrets) {
      return {
        ok: false,
        error: saved.reason ?? "Failed to save local OAuth configuration.",
      };
    }

    let started;
    try {
      started = await ensureEmbeddedServer(
        {
          ownerSecret: saved.config.localSecrets.ownerSecret,
          envelopeKey: saved.config.localSecrets.envelopeKey,
          cronSecret: saved.config.localSecrets.cronSecret,
          preferredPort: expectedPort,
          googleClientId: validation.googleClientId,
          googleClientSecret: validation.googleClientSecret,
          googleOAuthClientType: "web",
        },
        { restart: true },
      );
    } catch (err) {
      await rollbackPersistedCloudIfAllowed(prevConfig);
      await restorePreviousLocalServerState(prevSupStatus, prevConfig);
      return {
        ok: false,
        error: err instanceof Error ? err.message : "Failed to start local embedded server.",
      };
    }

    if (!isSettingsOpActive(myOpGen)) {
      await rollbackPersistedCloudIfAllowed(prevConfig);
      await restorePreviousLocalServerState(prevSupStatus, prevConfig);
      return { ok: false, cancelled: true, error: "Operation cancelled." };
    }

    if (expectedRedirectUri && started.oauthRedirectUri !== expectedRedirectUri) {
      const newPort = started.port;
      const newRedirect = started.oauthRedirectUri;
      await rollbackPersistedCloudIfAllowed(prevConfig);
      await restorePreviousLocalServerState(prevSupStatus, prevConfig);
      localServerUiPort = newPort;
      localServerUiOrigin = `http://localhost:${newPort}`;
      pushOnboardingState();
      return {
        ok: false,
        portChanged: true,
        redirectUri: newRedirect,
        error: `Local server bound to port ${newPort}. Update the Authorized redirect URI in Google Cloud Console to ${newRedirect}, then click Save & Connect again.`,
      };
    }

    const commitRes = await commitActiveConfig(saved.config, started.origin, {
      clearBrowserStorage: true,
    });
    if (!commitRes.ok) {
      await restoreOnboardingAfterFailedLocalCommit(prevSupStatus, prevConfig, prevOriginUrl);
      return { ok: false, error: commitRes.error ?? "Failed to open local calendar." };
    }
    const oauthRes = await launchGoogleOAuthInBrowser("/api/accounts/oauth/start");
    if (!oauthRes.ok) {
      void notifyOAuthLaunchFailure(oauthRes.error);
    }
    return { ok: true };
  });

  ipcMain.handle("davecal:onboarding-connect-bundled-local", async (event) => {
    if (!isAuthorizedOnboardingIpc(event)) {
      return { ok: false, error: "Unauthorized IPC sender." };
    }
    const bundled = getBundledOAuth();
    if (!bundled.available || !bundled.googleClientId || !bundled.googleClientSecret) {
      return { ok: false, error: "Built-in Google OAuth is not available in this build." };
    }

    const myOpGen = ++settingsOpGeneration;
    const prevConfig = activeConfig;
    const prevOriginUrl = validatedApp.url;
    const prevSupStatus = embeddedSupervisor?.getStatus() ?? null;
    const expectedPort =
      prevSupStatus?.port ?? prevConfig?.local?.preferredPort ?? DEFAULT_PREFERRED_PORT;
    const bundledServerOAuth = {
      googleClientId: bundled.googleClientId,
      googleClientSecret: bundled.googleClientSecret,
      googleOAuthClientType: "desktop",
    };

    if (prevConfig?.localSecrets) {
      let started;
      try {
        started = await ensureEmbeddedServer({
          ownerSecret: prevConfig.localSecrets.ownerSecret,
          envelopeKey: prevConfig.localSecrets.envelopeKey,
          cronSecret: prevConfig.localSecrets.cronSecret,
          preferredPort: expectedPort,
          ...bundledServerOAuth,
        });
      } catch (err) {
        await restorePreviousLocalServerState(prevSupStatus, prevConfig);
        return {
          ok: false,
          error:
            err instanceof Error
              ? err.message
              : "Failed to start local server with built-in Google OAuth.",
        };
      }

      if (!isSettingsOpActive(myOpGen)) {
        await restorePreviousLocalServerState(prevSupStatus, prevConfig);
        return { ok: false, cancelled: true, error: "Operation cancelled." };
      }

      const saved = await saveLocalModeConfig(
        {
          useBundledOAuth: true,
          preferredPort: started.port,
        },
        getStandaloneConfigOptions(),
      );
      if (!isSettingsOpActive(myOpGen)) {
        await rollbackPersistedConfigAfterFailedTransition(prevConfig);
        await restorePreviousLocalServerState(prevSupStatus, prevConfig);
        return { ok: false, cancelled: true, error: "Operation cancelled." };
      }
      if (!saved.ok || !saved.config) {
        await restorePreviousLocalServerState(prevSupStatus, prevConfig);
        return {
          ok: false,
          error: saved.reason ?? "Failed to save local mode configuration.",
        };
      }

      const commitRes = await commitActiveConfig(saved.config, started.origin, {
        clearBrowserStorage: prevConfig.mode !== "local",
      });
      if (!commitRes.ok) {
        await restoreOnboardingAfterFailedLocalCommit(prevSupStatus, prevConfig, prevOriginUrl);
        return { ok: false, error: commitRes.error ?? "Failed to open local calendar." };
      }
      const oauthRes = await launchGoogleOAuthInBrowser("/api/accounts/oauth/start");
      if (!oauthRes.ok) {
        void notifyOAuthLaunchFailure(oauthRes.error);
      }
      return { ok: true };
    }

    const saved = await saveLocalModeConfig(
      { useBundledOAuth: true, preferredPort: expectedPort },
      getStandaloneConfigOptions(),
    );
    if (!isSettingsOpActive(myOpGen)) {
      await rollbackPersistedConfigAfterFailedTransition(prevConfig);
      return { ok: false, cancelled: true, error: "Operation cancelled." };
    }
    if (!saved.ok || !saved.config || !saved.config.localSecrets) {
      return {
        ok: false,
        error: saved.reason ?? "Failed to save local mode configuration.",
      };
    }

    let started;
    try {
      started = await ensureEmbeddedServer({
        ownerSecret: saved.config.localSecrets.ownerSecret,
        envelopeKey: saved.config.localSecrets.envelopeKey,
        cronSecret: saved.config.localSecrets.cronSecret,
        preferredPort: expectedPort,
        ...bundledServerOAuth,
      });
    } catch (err) {
      await rollbackPersistedConfigAfterFailedTransition(prevConfig);
      await restorePreviousLocalServerState(prevSupStatus, prevConfig);
      return {
        ok: false,
        error: err instanceof Error ? err.message : "Failed to start local embedded server.",
      };
    }

    if (!isSettingsOpActive(myOpGen)) {
      await rollbackPersistedConfigAfterFailedTransition(prevConfig);
      await restorePreviousLocalServerState(prevSupStatus, prevConfig);
      return { ok: false, cancelled: true, error: "Operation cancelled." };
    }

    const commitRes = await commitActiveConfig(saved.config, started.origin, {
      clearBrowserStorage: true,
    });
    if (!commitRes.ok) {
      await restoreOnboardingAfterFailedLocalCommit(prevSupStatus, prevConfig, prevOriginUrl);
      return { ok: false, error: commitRes.error ?? "Failed to open local calendar." };
    }
    const oauthRes = await launchGoogleOAuthInBrowser("/api/accounts/oauth/start");
    if (!oauthRes.ok) {
      void notifyOAuthLaunchFailure(oauthRes.error);
    }
    return { ok: true };
  });

  ipcMain.handle("davecal:onboarding-clear-custom-oauth", async (event) => {
    if (!isAuthorizedOnboardingIpc(event)) {
      return { ok: false, error: "Unauthorized IPC sender." };
    }
    const bundled = getBundledOAuth();
    if (!bundled.available || !bundled.googleClientId || !bundled.googleClientSecret) {
      return { ok: false, error: "Built-in Google OAuth is not available in this build." };
    }

    const myOpGen = ++settingsOpGeneration;
    const prevConfig = activeConfig;
    const prevSupStatus = embeddedSupervisor?.getStatus() ?? null;

    if (configuredMode === "local" && prevConfig?.localSecrets) {
      let started;
      try {
        started = await ensureEmbeddedServer(
          {
            ownerSecret: prevConfig.localSecrets.ownerSecret,
            envelopeKey: prevConfig.localSecrets.envelopeKey,
            cronSecret: prevConfig.localSecrets.cronSecret,
            preferredPort:
              prevSupStatus?.port ?? prevConfig.local?.preferredPort ?? DEFAULT_PREFERRED_PORT,
            googleClientId: bundled.googleClientId,
            googleClientSecret: bundled.googleClientSecret,
            googleOAuthClientType: "desktop",
          },
          { restart: true },
        );
      } catch (err) {
        await restorePreviousLocalServerState(prevSupStatus, prevConfig);
        return {
          ok: false,
          error:
            err instanceof Error
              ? err.message
              : "Failed to restart local server with built-in Google OAuth.",
        };
      }

      if (!isSettingsOpActive(myOpGen)) {
        await restorePreviousLocalServerState(prevSupStatus, prevConfig);
        return { ok: false, cancelled: true, error: "Operation cancelled." };
      }

      const cleared = await clearLocalCustomOAuthConfig(
        { preferredPort: started.port },
        getStandaloneConfigOptions(),
      );
      if (!isSettingsOpActive(myOpGen)) {
        if (prevConfig.local) {
          await saveLocalModeConfig(
            buildLocalRestoreInput(prevConfig),
            getStandaloneConfigOptions(),
          ).catch(() => {});
        }
        await restorePreviousLocalServerState(prevSupStatus, prevConfig);
        return { ok: false, cancelled: true, error: "Operation cancelled." };
      }
      if (!cleared.ok || !cleared.config) {
        await restorePreviousLocalServerState(prevSupStatus, prevConfig);
        return {
          ok: false,
          error: cleared.reason ?? "Failed to clear custom Google OAuth configuration.",
        };
      }

      activeConfig = cleared.config;
      const nextValidated = validateAppUrl(started.origin);
      if (nextValidated.origin !== validatedApp.origin) {
        validatedApp = nextValidated;
        lastTrayMenuSignature = null;
        store.setOrigin(nextValidated.origin);
        loadOriginThemePreference(nextValidated.origin);
        clearAndHideHud();
        refreshMenuBarAndHud();
        await authenticateSession();
        refreshMenuBarAndHud();
      }
      pushOnboardingState();
      return { ok: true, state: buildOnboardingStatePayload() };
    }

    // Cloud or unconfigured mode: configuration-only change preserving current startup mode.
    const cleared = await clearLocalCustomOAuthConfig({}, getStandaloneConfigOptions());
    if (!isSettingsOpActive(myOpGen)) {
      return { ok: false, cancelled: true, error: "Operation cancelled." };
    }
    if (!cleared.ok || !cleared.config) {
      return {
        ok: false,
        error: cleared.reason ?? "Failed to clear custom Google OAuth configuration.",
      };
    }
    activeConfig = cleared.config;
    pushOnboardingState();
    return { ok: true, state: buildOnboardingStatePayload() };
  });

  ipcMain.handle("davecal:onboarding-skip-oauth-local", async (event) => {
    if (!isAuthorizedOnboardingIpc(event)) {
      return { ok: false, error: "Unauthorized IPC sender." };
    }

    const myOpGen = ++settingsOpGeneration;
    const prevConfig = activeConfig;
    const prevOriginUrl = validatedApp.url;
    const prevSupStatus = embeddedSupervisor?.getStatus() ?? null;
    // otherwise fall back to bundled Desktop OAuth when available so "+ Add Account" works in 1 click.
    const keepSavedOAuth = hasStoredLocalGoogleOAuth(prevConfig);
    const bundled = getBundledOAuth();
    const targetServerOAuth = keepSavedOAuth
      ? {
          googleClientId: prevConfig.local.googleClientId,
          googleClientSecret: prevConfig.local.googleClientSecret,
          googleOAuthClientType: "web",
        }
      : bundled.available
        ? {
            googleClientId: bundled.googleClientId,
            googleClientSecret: bundled.googleClientSecret,
            googleOAuthClientType: "desktop",
          }
        : {
            googleClientId: null,
            googleClientSecret: null,
            googleOAuthClientType: null,
          };

    if (prevConfig?.localSecrets) {
      let started;
      try {
        started = await ensureEmbeddedServer({
          ownerSecret: prevConfig.localSecrets.ownerSecret,
          envelopeKey: prevConfig.localSecrets.envelopeKey,
          cronSecret: prevConfig.localSecrets.cronSecret,
          preferredPort:
            prevSupStatus?.port ?? prevConfig.local?.preferredPort ?? DEFAULT_PREFERRED_PORT,
          ...targetServerOAuth,
        });
      } catch (err) {
        await restorePreviousLocalServerState(prevSupStatus, prevConfig);
        return {
          ok: false,
          error: err instanceof Error ? err.message : "Failed to start local embedded server.",
        };
      }

      if (!isSettingsOpActive(myOpGen)) {
        await restorePreviousLocalServerState(prevSupStatus, prevConfig);
        return { ok: false, cancelled: true, error: "Operation cancelled." };
      }

      const saved = await saveLocalModeConfig(
        keepSavedOAuth
          ? {
              googleClientId: prevConfig.local.googleClientId,
              googleClientSecret: prevConfig.local.googleClientSecret,
              skipOAuth: false,
              preferredPort: started.port,
            }
          : {
              skipOAuth: true,
              preferredPort: started.port,
            },
        getStandaloneConfigOptions(),
      );
      if (!isSettingsOpActive(myOpGen)) {
        await rollbackPersistedConfigAfterFailedTransition(prevConfig);
        await restorePreviousLocalServerState(prevSupStatus, prevConfig);
        return { ok: false, cancelled: true, error: "Operation cancelled." };
      }
      if (!saved.ok || !saved.config) {
        await restorePreviousLocalServerState(prevSupStatus, prevConfig);
        return {
          ok: false,
          error: saved.reason ?? "Failed to save local mode configuration.",
        };
      }

      const commitRes = await commitActiveConfig(saved.config, started.origin, {
        clearBrowserStorage: prevConfig.mode !== "local",
      });
      if (!commitRes.ok) {
        await restoreOnboardingAfterFailedLocalCommit(prevSupStatus, prevConfig, prevOriginUrl);
        return { ok: false, error: commitRes.error ?? "Failed to open local calendar." };
      }
      return { ok: true };
    }

    const saved = await saveLocalModeConfig(
      { skipOAuth: true, preferredPort: localServerUiPort },
      getStandaloneConfigOptions(),
    );
    if (!isSettingsOpActive(myOpGen)) {
      await rollbackPersistedCloudIfAllowed(prevConfig);
      return { ok: false, cancelled: true, error: "Operation cancelled." };
    }
    if (!saved.ok || !saved.config || !saved.config.localSecrets) {
      return { ok: false, error: saved.reason ?? "Failed to save local mode configuration." };
    }

    let started;
    try {
      started = await ensureEmbeddedServer({
        ownerSecret: saved.config.localSecrets.ownerSecret,
        envelopeKey: saved.config.localSecrets.envelopeKey,
        cronSecret: saved.config.localSecrets.cronSecret,
        preferredPort: saved.config.local?.preferredPort ?? DEFAULT_PREFERRED_PORT,
        ...targetServerOAuth,
      });
    } catch (err) {
      await rollbackPersistedCloudIfAllowed(prevConfig);
      await restorePreviousLocalServerState(prevSupStatus, prevConfig);
      return {
        ok: false,
        error: err instanceof Error ? err.message : "Failed to start local embedded server.",
      };
    }

    if (!isSettingsOpActive(myOpGen)) {
      await rollbackPersistedCloudIfAllowed(prevConfig);
      await restorePreviousLocalServerState(prevSupStatus, prevConfig);
      return { ok: false, cancelled: true, error: "Operation cancelled." };
    }

    const commitRes = await commitActiveConfig(saved.config, started.origin, {
      clearBrowserStorage: true,
    });
    if (!commitRes.ok) {
      await restoreOnboardingAfterFailedLocalCommit(prevSupStatus, prevConfig, prevOriginUrl);
      return { ok: false, error: commitRes.error ?? "Failed to open local calendar." };
    }
    return { ok: true };
  });

  ipcMain.handle("davecal:onboarding-verify-cloud", async (event, payload) => {
    if (!isAuthorizedOnboardingIpc(event)) {
      return { ok: false, error: "Unauthorized IPC sender." };
    }
    const validation = validateCloudConnectInput({
      appUrl: payload?.appUrl,
      ownerSecret: payload?.ownerSecret,
    });
    if (!validation.ok || !validation.appUrl || !validation.ownerSecret) {
      return { ok: false, error: validation.error ?? "Invalid Cloud URL or Owner Secret." };
    }

    const myOpGen = ++settingsOpGeneration;
    const prevConfig = activeConfig;
    const prevOriginUrl = validatedApp.url;

    // Verify in a temporary in-memory session so failed probes never pollute persist:davecal.
    const probeSession = session.fromPartition(`davecal-cloud-probe-${Date.now()}-${Math.random()}`);
    let probeRes;
    try {
      probeRes = await probeCloudServer({
        appUrl: validation.appUrl,
        ownerSecret: validation.ownerSecret,
        fetchImpl: (url, init) => probeSession.fetch(url, init),
      });
    } finally {
      await probeSession.clearStorageData().catch(() => {});
    }

    if (!isSettingsOpActive(myOpGen)) {
      return { ok: false, cancelled: true, error: "Operation cancelled." };
    }

    if (!probeRes.ok) {
      return { ok: false, error: probeRes.error ?? "Unable to verify cloud server." };
    }

    // Save verified cloud config before stopping the running local server so any write failure
    // leaves the working local calendar intact.
    const saved = await saveCloudModeConfig(
      {
        appUrl: validation.appUrl,
        ownerSecret: validation.ownerSecret,
      },
      getStandaloneConfigOptions(),
    );
    if (!isSettingsOpActive(myOpGen)) {
      if (prevConfig?.mode === "local" && prevConfig.local) {
        await saveLocalModeConfig(
          buildLocalRestoreInput(prevConfig),
          getStandaloneConfigOptions(),
        ).catch(() => {});
      } else {
        await rollbackPersistedCloudIfAllowed(prevConfig);
      }
      return { ok: false, cancelled: true, error: "Operation cancelled." };
    }

    if (!saved.ok || !saved.config || !saved.config.appUrl) {
      return { ok: false, error: saved.reason ?? "Failed to save cloud configuration." };
    }

    const commitRes = await commitActiveConfig(saved.config, saved.config.appUrl, {
      clearBrowserStorage: true,
    });
    if (!commitRes.ok) {
      // Restore previous working config if persistent authentication/load failed.
      if (prevConfig?.ok && prevConfig.mode === "local" && prevConfig.local) {
        const restored = await saveLocalModeConfig(
          buildLocalRestoreInput(prevConfig),
          getStandaloneConfigOptions(),
        ).catch(() => null);
        if (restored?.ok && restored.config) {
          activeConfig = restored.config;
          configuredMode = "local";
          validatedApp = validateAppUrl(prevOriginUrl);
          store.setOrigin(validatedApp.origin);
          loadOriginThemePreference(validatedApp.origin);
        }
      } else if (prevConfig?.ok && prevConfig.mode === "cloud") {
        await rollbackPersistedCloudIfAllowed(prevConfig);
        activeConfig = prevConfig;
        configuredMode = "cloud";
        validatedApp = validateAppUrl(prevOriginUrl);
        store.setOrigin(validatedApp.origin);
        loadOriginThemePreference(validatedApp.origin);
      }
      recoveryRequired = false;
      recoveryReason = null;
      await showOnboardingScreen({ startLocalPreview: configuredMode === "local" });
      return {
        ok: false,
        error: commitRes.error ?? "Cloud server authentication failed in persistent desktop session.",
      };
    }

    await stopEmbeddedServerSupervisor();
    localServerUiStatus = "idle";
    localServerUiError = null;
    return { ok: true };
  });

  ipcMain.handle("davecal:onboarding-cancel", async (event) => {
    if (!isAuthorizedOnboardingIpc(event)) {
      return { ok: false, error: "Unauthorized IPC sender." };
    }
    if (configuredMode === "unconfigured" || !activeConfig?.ok || recoveryRequired) {
      return { ok: false, error: "Initial setup or recovery must be completed first." };
    }
    settingsOpGeneration += 1;
    if (configuredMode === "cloud" && localPreviewStartedForCloudSettings) {
      localPreviewStartedForCloudSettings = false;
      await stopEmbeddedServerSupervisor();
      localServerUiStatus = "idle";
      localServerUiError = null;
    }

    screenMode = "app";
    viewGeneration += 1;
    refreshMenuBarAndHud();
    await loadMainAppUrl();
    return { ok: true };
  });

  // ---- Main Calendar App IPC ----

  ipcMain.on("davecal:get-initial-theme", (event) => {
    if (!isAuthorizedMainIpc(event)) {
      event.returnValue = "baseline";
      return;
    }
    event.returnValue = activeThemeId;
  });

  ipcMain.on("davecal:set-theme", (event, rawThemeId) => {
    if (isQuitting) return;
    const check = evaluateDesktopSetThemeRequest({
      isAuthorizedSender: isAuthorizedMainIpc(event),
      rawThemeId,
      isValidThemeId,
    });
    if (!check.accepted || !check.themeId) return;
    const acceptedOrigin = validatedApp.origin;
    const changed = check.themeId !== activeThemeId;
    activeThemeId = check.themeId;
    syncWindowsBackgroundToActiveTheme();
    void saveOriginThemePreference(acceptedOrigin, activeThemeId);
    if (changed) {
      lastTrayMenuSignature = null;
      refreshMenuBarAndHud();
    }
  });

  ipcMain.on("davecal:sync-state", (event, payload) => {
    if (!isAuthorizedMainIpc(event)) return;
    if (!payload || typeof payload !== "object") return;
    const res = store.applyRendererSync(payload);
    if (!res.accepted) return;
    if (payload.authRequired) {
      applyDesktopAuthLock("Session expired. Sign in again to resume syncing.", {
        recoveryRequired: false,
        rendererDocumentId:
          typeof payload.documentId === "string" ? payload.documentId : undefined,
        rendererRevision:
          typeof payload.revision === "number" ? payload.revision : undefined,
      });
      return;
    }
    if (payload.resetPending) {
      void saveOriginDiskCache(validatedApp.origin, store.getOriginGeneration());
      updateHud(null);
      refreshMenuBarAndHud();
      void pollCalendarFromServer(true);
      return;
    }
    refreshMenuBarAndHud();
  });

  ipcMain.handle("davecal:open-external-meeting", async (event, url) => {
    if (!isAuthorizedMainIpc(event)) {
      return { ok: false, error: "Unauthorized IPC sender." };
    }
    return openValidatedExternalMeeting(url, validateConferenceUrl);
  });

  ipcMain.handle(
    "davecal:start-google-oauth",
    async (event, startPath = "/api/accounts/oauth/start") => {
      if (!isAuthorizedMainIpc(event)) {
        return { ok: false, error: "Unauthorized IPC sender." };
      }
      return launchGoogleOAuthInBrowser(startPath);
    },
  );

  ipcMain.handle("davecal:get-status", (event) => {
    if (!isAuthorizedMainIpc(event)) {
      return null;
    }
    const loginSettings = app.getLoginItemSettings();
    return {
      isDesktop: true,
      mode: configuredMode,
      appUrl: validatedApp.url,
      origin: validatedApp.origin,
      authMode,
      recoveryRequired,
      recoveryReason,
      shortcutRegistered,
      launchAtLogin: loginSettings.openAtLogin,
      soloAccountId: store.getSoloAccountId(),
      lastSyncedAt,
    };
  });

  ipcMain.handle("davecal:set-launch-at-login", (event, enabled) => {
    if (!isAuthorizedMainIpc(event)) {
      return { ok: false, launchAtLogin: false };
    }
    app.setLoginItemSettings({ openAtLogin: Boolean(enabled) });
    cachedOpenAtLogin = Boolean(app.getLoginItemSettings().openAtLogin);
    lastTrayMenuSignature = null;
    refreshMenuBarAndHud();
    return { ok: true, launchAtLogin: cachedOpenAtLogin };
  });

  ipcMain.handle("davecal:retry-auth", async (event) => {
    if (!isAuthorizedMainIpc(event)) {
      return { ok: false, error: "Unauthorized IPC sender." };
    }
    return retryCredentialsAndReload();
  });

  ipcMain.handle("davecal:hud-join", async (event, occurrenceKey) => {
    if (!isAuthorizedHudIpc(event)) {
      return { ok: false, error: "Unauthorized HUD sender." };
    }
    if (typeof occurrenceKey !== "string" || !occurrenceKey) {
      return { ok: false, error: "Missing occurrenceKey." };
    }
    const target = resolveJoinTarget(
      store.getInvitedMergedEvents(),
      Date.now(),
      occurrenceKey,
    );
    return joinMeetingByTarget(target);
  });

  ipcMain.on("davecal:hud-rendered", (event, revision) => {
    if (!isAuthorizedHudIpc(event)) return;
    if (
      typeof revision !== "number" ||
      revision !== hudRenderRevision ||
      !latestHudCandidate ||
      !hudWindow ||
      hudWindow.isDestroyed()
    ) {
      return;
    }
    if (!hudWindow.isVisible()) {
      hudWindow.showInactive();
    }
  });

  ipcMain.handle("davecal:hud-dismiss", (event, occurrenceKey) => {
    if (!isAuthorizedHudIpc(event)) {
      return { ok: false };
    }
    if (typeof occurrenceKey === "string" && occurrenceKey.length > 0) {
      dismissHudOccurrence(hudTracker, occurrenceKey);
    }
    if (!occurrenceKey || currentHudOccurrenceKey === occurrenceKey) {
      clearAndHideHud();
    }
    refreshMenuBarAndHud();
    return { ok: true };
  });

  // ---- App Activation & Power Lifecycle ----

  app.on("activate", () => {
    if (screenMode === "app" && pageLoadFailed) {
      if (configuredMode === "local") {
        void ensureLocalServerAndReconnect().catch(() => {});
      } else {
        void loadMainAppUrl();
      }
    }
    showMainWindow();
  });

  app.on("second-instance", () => {
    if (screenMode === "app" && pageLoadFailed) {
      if (configuredMode === "local") {
        void ensureLocalServerAndReconnect().catch(() => {});
      } else {
        void loadMainAppUrl();
      }
    }
    showMainWindow();
  });

  powerMonitor.on("resume", () => {
    if (isQuitting || configuredMode === "unconfigured" || recoveryRequired) return;
    if (
      screenMode === "app" &&
      mainWindow &&
      !mainWindow.isDestroyed() &&
      mainWindow.isVisible() &&
      !mainWindow.webContents.isLoading()
    ) {
      mainWindow.webContents.send("davecal:window-shown");
    }
    if (configuredMode === "local" && embeddedSupervisor) {
      void embeddedSupervisor.triggerBackgroundSync().finally(() => {
        if (!isQuitting && configuredMode === "local") {
          void pollCalendarFromServer(false);
        }
      });
      return;
    }
    if (configuredMode === "cloud") {
      void pollCalendarFromServer(false);
      refreshMenuBarAndHud();
    }
  });

  shortcutRegistered = globalShortcut.register(GLOBAL_JOIN_SHORTCUT, () => {
    void handleGlobalJoinShortcut();
  });
  if (!shortcutRegistered && Notification.isSupported()) {
    new Notification({
      title: "davecal",
      body: "Cmd+Shift+J is owned by another app. Use the menu bar Join action instead.",
    }).show();
  }

  pollTimer = setInterval(() => {
    void pollCalendarFromServer(false);
  }, POLL_INTERVAL_MS);

  // ---- Initial Dual-Mode Boot ----

  if (!activeConfig.ok) {
    // Credential failure (e.g., Keychain denied/malformed): keep recoveryRequired=true so tray
    // and onboarding surface the actual reason and offer Retry Credentials.
    applyDesktopAuthLock(activeConfig.reason ?? "Vault credentials need attention.", {
      recoveryRequired: true,
    });
    await showOnboardingScreen({ startLocalPreview: false });
    return;
  }

  if (configuredMode === "unconfigured") {
    refreshMenuBarAndHud();
    await showOnboardingScreen({ startLocalPreview: true });
    return;
  }

  if (configuredMode === "local" && activeConfig.localSecrets) {
    screenMode = "app";
    const effectiveOAuth = toServerOAuthArgs(getEffectiveLocalOAuth(activeConfig));
    try {
      const started = await ensureEmbeddedServer({
        ownerSecret: activeConfig.localSecrets.ownerSecret,
        envelopeKey: activeConfig.localSecrets.envelopeKey,
        cronSecret: activeConfig.localSecrets.cronSecret,
        preferredPort: activeConfig.local?.preferredPort ?? DEFAULT_PREFERRED_PORT,
        ...effectiveOAuth,
      });
      validatedApp = validateAppUrl(started.origin);
      store.setOrigin(validatedApp.origin);
      loadOriginThemePreference(validatedApp.origin);
      loadOriginDiskCache();
      await authenticateSession();
      refreshMenuBarAndHud();
      await loadMainAppUrl();
      void pollCalendarFromServer(false);
    } catch (err) {
      pageLoadFailed = true;
      recoveryReason =
        err instanceof Error ? err.message : "Failed to start local embedded calendar server.";
      refreshMenuBarAndHud();
      await showOnboardingScreen({ startLocalPreview: false });
    }
    return;
  }

  // Cloud mode (including existing Keychain DAVECAL_DESKTOP_CONFIG / legacy entries or env overrides):
  // Boot straight into the cloud calendar with zero onboarding interruption.
  screenMode = "app";
  loadOriginDiskCache();
  await authenticateSession();
  refreshMenuBarAndHud();
  await loadMainAppUrl();
  void pollCalendarFromServer(false);
}

boot().catch((err) => {
  console.error("davecal desktop bootstrap failed:", err);
  void stopEmbeddedServerSupervisor().finally(() => {
    app.quit();
  });
});

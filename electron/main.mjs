import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  screen,
  session,
  shell,
  Tray,
} from "electron";
import {
  createSolidDotPng,
  createTrayCalendarTemplatePng,
} from "./png.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, "..");

const PARTITION_NAME = "persist:davecal";
const GLOBAL_JOIN_SHORTCUT = "CommandOrControl+Shift+J";
const POLL_INTERVAL_MS = 60_000;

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
let cachedOpenAtLogin = false;
let lastTrayTitle = null;
let lastTrayTooltip = null;
let lastTrayMenuSignature = null;
let diskWriteChain = Promise.resolve();
let diskWritesInFlight = 0;
let diskFlushedForQuit = false;
let pendingAuthLockDiskClear = false;
let diskWriteSeq = 0;

const dotIconCache = new Map();

function getDotIcon(colorHex) {
  const key = /^#[0-9A-Fa-f]{6}$/.test(colorHex ?? "") ? colorHex.toUpperCase() : "#2563EB";
  let cached = dotIconCache.get(key);
  if (!cached) {
    cached = nativeImage.createFromBuffer(createSolidDotPng(key, 12));
    dotIconCache.set(key, cached);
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
  if (focusEventId && !mainWindow.webContents.isLoading()) {
    mainWindow.webContents.send("davecal:focus-event", focusEventId);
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

async function boot() {
  if (!app.isPackaged) {
    const { compileElectronTypeScript } = await import("./compile.mjs");
    await compileElectronTypeScript({ projectRoot });
  }

  const credentials = await import("../dist-electron/credentials.mjs");
  const menubar = await import("../dist-electron/menubar.mjs");

  const {
    DEFAULT_APP_URL,
    exchangeOwnerSession,
    fetchProtectedReadEndpoint,
    redactSecrets,
    resolveDesktopCredentials,
    resolveEffectiveDesktopEnv,
    syncKeychainFromOnePassword,
    validateAppUrl,
  } = credentials;

  const {
    createPreMeetingHudTracker,
    DesktopCalendarStore,
    dismissHudOccurrence,
    evaluatePreMeetingHud,
    getOriginCacheFilename,
    markHudOccurrenceJoined,
    resolveJoinTarget,
    resolveMenuBarSnapshot,
    validateConferenceUrl,
  } = menubar;

  const devDotEnvPath = app.isPackaged ? null : path.join(projectRoot, ".env.local");
  const getDesktopEnv = () =>
    resolveEffectiveDesktopEnv({ baseEnv: process.env, dotEnvPath: devDotEnvPath });

  let activeCredentials = await resolveDesktopCredentials({ env: getDesktopEnv() });
  let validatedApp = validateAppUrl(activeCredentials.appUrl || DEFAULT_APP_URL);
  const store = new DesktopCalendarStore(validatedApp.origin);
  const hudTracker = createPreMeetingHudTracker();
  const hudHtmlPath = path.join(__dirname, "hud.html");
  const hudFileUrl = pathToFileURL(hudHtmlPath).href;

  function getDiskCachePath() {
    return path.join(app.getPath("userData"), getOriginCacheFilename(validatedApp.origin));
  }

  function loadOriginDiskCache() {
    try {
      const cachePath = getDiskCachePath();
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
    const cachePath = path.join(
      app.getPath("userData"),
      getOriginCacheFilename(expectedOrigin),
    );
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

  function applyDesktopAuthLock(reason, options = {}) {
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
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    if (event.sender !== mainWindow.webContents) return false;
    if (event.senderFrame !== mainWindow.webContents.mainFrame) return false;
    try {
      return new URL(event.senderFrame.url).origin === validatedApp.origin;
    } catch {
      return false;
    }
  }

  function isAuthorizedHudIpc(event) {
    if (!hudWindow || hudWindow.isDestroyed()) return false;
    if (event.sender !== hudWindow.webContents) return false;
    if (event.senderFrame !== hudWindow.webContents.mainFrame) return false;
    return event.senderFrame.url === hudFileUrl;
  }

  async function authenticateSession() {
    if (!appSession) return;
    const myAuthGen = ++authGeneration;
    const targetUrl = validatedApp.url;
    const targetOrigin = validatedApp.origin;
    const credsSnapshot = activeCredentials;

    if (!credsSnapshot.ok || !credsSnapshot.ownerSecret) {
      if (myAuthGen !== authGeneration || targetOrigin !== validatedApp.origin) return;
      applyDesktopAuthLock(credsSnapshot.reason, {
        recoveryRequired: credsSnapshot.recoveryRequired,
      });
      return;
    }

    const result = await exchangeOwnerSession({
      appUrl: targetUrl,
      ownerSecret: credsSnapshot.ownerSecret,
      fetchImpl: (url, init) => appSession.fetch(url, init),
    });

    if (myAuthGen !== authGeneration || targetOrigin !== validatedApp.origin) {
      return;
    }

    if (result.authenticated) {
      authMode = "cookie";
      recoveryRequired = false;
      recoveryReason = null;
      store.unlockAuth();
      return;
    }

    if (result.mode === "bearer-fallback") {
      authMode = "bearer-fallback";
      recoveryRequired = false;
      recoveryReason = null;
      store.unlockAuth();
      return;
    }

    applyDesktopAuthLock(result.reason ?? "Authentication failed.", {
      recoveryRequired: true,
    });
  }

  async function pollCalendarFromServer(forceBootstrap = false) {
    if (!appSession) return;
    if (authMode === "unauthenticated") return;
    const pollOrigin = validatedApp.origin;
    const pollUrl = validatedApp.url;
    const pollGeneration = store.getOriginGeneration();
    const pollSecret = activeCredentials.ownerSecret;
    const fetchImpl = (url, init) => appSession.fetch(url, init);
    const effectiveMode = authMode === "bearer-fallback" ? "bearer-fallback" : "cookie";

    const isStillCurrent = () =>
      pollOrigin === validatedApp.origin && pollGeneration === store.getOriginGeneration();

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
        if (!isStillCurrent()) return;
        if (res.status === 401 || res.status === 403) {
          applyDesktopAuthLock("Server rejected session credentials (401/403).", {
            recoveryRequired: true,
          });
          return;
        }
        if (!res.ok) return;
        const data = await res.json();
        if (!isStillCurrent()) return;
        const applied = store.applyPollBootstrap(data, {
          expectedGeneration: pollGeneration,
          forceReset: forceBootstrap,
        });
        if (!applied.applied) return;
        lastSyncedAt = new Date().toISOString();
        void saveOriginDiskCache(pollOrigin, store.getOriginGeneration());
        refreshMenuBarAndHud();
        return;
      }

      const res = await fetchProtectedReadEndpoint({
        appUrl: pollUrl,
        endpointPath: "/api/deltas",
        queryString: `since=${encodeURIComponent(currentCursor)}`,
        ownerSecret: pollSecret,
        authMode: effectiveMode,
        fetchImpl,
      });
      if (!isStillCurrent()) return;
      if (res.status === 401 || res.status === 403) {
        applyDesktopAuthLock("Server rejected session credentials (401/403).", {
          recoveryRequired: true,
        });
        return;
      }
      if (!res.ok) return;
      const deltas = await res.json();
      if (!isStillCurrent()) return;
      const applied = store.applyPollDeltas(deltas, {
        expectedGeneration: pollGeneration,
        expectedSinceCursor: currentCursor,
      });
      if (!applied.applied) return;
      if (applied.resetRequired) {
        void saveOriginDiskCache(pollOrigin, store.getOriginGeneration());
        refreshMenuBarAndHud();
        if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isLoading()) {
          mainWindow.webContents.send("davecal:refresh-requested");
        }
        await pollCalendarFromServer(true);
        return;
      }
      lastSyncedAt = new Date().toISOString();
      if (applied.changed || pendingAuthLockDiskClear) {
        void saveOriginDiskCache(pollOrigin, store.getOriginGeneration());
        refreshMenuBarAndHud();
      }
    } catch (err) {
      if (!isStillCurrent()) return;
      const msg = redactSecrets(err instanceof Error ? err.message : String(err), [
        pollSecret,
      ]);
      if (/redirect/i.test(msg)) {
        applyDesktopAuthLock(msg, { recoveryRequired: true });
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
      if (currentHudOccurrenceKey === target.occurrenceKey && hudWindow && !hudWindow.isDestroyed()) {
        hudWindow.hide();
        currentHudOccurrenceKey = null;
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

  function showRecoveryPrompt() {
    showMainWindow();
    void dialog
      .showMessageBox(mainWindow, {
        type: "warning",
        title: "davecal Credential Recovery",
        message: "Vault credentials need attention",
        detail:
          recoveryReason ??
          "Allow macOS Keychain access, unlock 1Password CLI for davecal, or configure .env.local in development, then retry.",
        buttons: ["Retry Keychain / 1Password", "Sync Keychain from 1Password", "Cancel"],
        defaultId: 0,
        cancelId: 2,
      })
      .then(async ({ response }) => {
        if (response === 2) return;
        if (response === 1) {
          await syncKeychainFromOnePassword();
        }
        await retryCredentialsAndReload();
      });
  }

  async function loadMainAppUrl() {
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    try {
      const safeTarget = validateAppUrl(validatedApp.url);
      await mainWindow.loadURL(safeTarget.url);
      pageLoadFailed = false;
      if (retryLoadTimer) {
        clearTimeout(retryLoadTimer);
        retryLoadTimer = null;
      }
      return true;
    } catch (err) {
      pageLoadFailed = true;
      recoveryReason = `Unable to reach ${validatedApp.origin} (${err instanceof Error ? err.message : "offline"}).`;
      scheduleOfflineReconnect();
      refreshMenuBarAndHud();
      return false;
    }
  }

  function scheduleOfflineReconnect() {
    if (retryLoadTimer || isQuitting) return;
    retryLoadTimer = setTimeout(async () => {
      retryLoadTimer = null;
      if (isQuitting || !pageLoadFailed) return;
      if (authMode === "unauthenticated") {
        await authenticateSession();
      }
      const loaded = await loadMainAppUrl();
      if (loaded) {
        void pollCalendarFromServer(false);
      }
    }, 15_000);
  }

  async function retryCredentialsAndReload() {
    activeCredentials = await resolveDesktopCredentials({ env: getDesktopEnv() });
    const nextValidated = validateAppUrl(activeCredentials.appUrl || DEFAULT_APP_URL);
    if (nextValidated.origin !== validatedApp.origin) {
      validatedApp = nextValidated;
      lastTrayMenuSignature = null;
      store.setOrigin(validatedApp.origin);
      loadOriginDiskCache();
    }
    await authenticateSession();
    await loadMainAppUrl();
    await pollCalendarFromServer(true);
    refreshMenuBarAndHud();
  }

  function ensureHudWindow() {
    if (hudWindow && !hudWindow.isDestroyed()) return hudWindow;
    hudWindow = new BrowserWindow({
      width: 360,
      height: 122,
      frame: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      alwaysOnTop: true,
      visibleOnAllWorkspaces: true,
      skipTaskbar: true,
      backgroundColor: "#111520",
      show: false,
      webPreferences: {
        preload: path.join(__dirname, "hud-preload.cjs"),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    hudWindow.setAlwaysOnTop(true, "floating");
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

  function updateHud(candidate) {
    latestHudCandidate = candidate;
    if (!candidate) {
      currentHudOccurrenceKey = null;
      if (hudWindow && !hudWindow.isDestroyed() && hudWindow.isVisible()) {
        hudWindow.hide();
      }
      return;
    }

    const win = ensureHudWindow();
    const workArea = screen.getPrimaryDisplay().workArea;
    win.setPosition(
      Math.round(workArea.x + workArea.width - 376),
      Math.round(workArea.y + 12),
      false,
    );
    currentHudOccurrenceKey = candidate.occurrenceKey;
    if (!win.webContents.isLoading()) {
      win.webContents.send("davecal:hud-update", candidate);
    }
    if (!win.isVisible()) {
      win.showInactive();
    }
  }

  function buildTrayContextMenu(snapshot) {
    const template = [];

    if (recoveryRequired) {
      template.push({
        label: "Credential Recovery Needed…",
        click: () => showRecoveryPrompt(),
      });
      template.push({ type: "separator" });
    } else if (pageLoadFailed) {
      template.push({
        label: `Offline (${validatedApp.origin}) — Retry Connection`,
        click: () => {
          void (async () => {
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
          icon: getDotIcon(targetItem.primaryColorHex),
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
          icon: getDotIcon(item.primaryColorHex),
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
        if (pageLoadFailed) {
          void loadMainAppUrl();
        }
        showMainWindow();
      },
    });
    template.push({
      label: "Sync Now",
      click: () => {
        if (pageLoadFailed) {
          void loadMainAppUrl();
        }
        void pollCalendarFromServer(false);
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send("davecal:refresh-requested");
        }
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

  await app.whenReady();

  cachedOpenAtLogin = Boolean(app.getLoginItemSettings().openAtLogin);
  appSession = session.fromPartition(PARTITION_NAME);
  loadOriginDiskCache();
  await authenticateSession();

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
    backgroundColor: "#0b0d12",
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 14, y: 14 },
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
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

  function probeAuthenticatedCookieRecovery(rawUrlString) {
    if (authMode !== "unauthenticated" || !appSession || !mainWindow || mainWindow.isDestroyed()) {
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
        if (probeAuthGen !== authGeneration || probeOrigin !== validatedApp.origin) {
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
    pageLoadFailed = false;
    if (retryLoadTimer) {
      clearTimeout(retryLoadTimer);
      retryLoadTimer = null;
    }
    probeAuthenticatedCookieRecovery();
    refreshMenuBarAndHud();
  });

  mainWindow.webContents.on("did-navigate-in-page", (_event, navUrl, isMainFrame) => {
    if (!isMainFrame) return;
    probeAuthenticatedCookieRecovery(navUrl);
  });

  mainWindow.webContents.on("did-fail-load", (_event, errorCode, errorDescription, _validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return;
    pageLoadFailed = true;
    recoveryReason = `Unable to reach ${validatedApp.origin} (${errorDescription}).`;
    scheduleOfflineReconnect();
    refreshMenuBarAndHud();
  });

  mainWindow.webContents.on("will-navigate", (event, navUrl) => {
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
        void shell.openExternal(
          `${validatedApp.origin}/login?next=${encodeURIComponent(nextTarget)}`,
        );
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
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return { action: "deny" };
    }
    if (parsed.origin === validatedApp.origin && parsed.pathname === "/api/accounts/oauth/start") {
      const nextTarget = `${parsed.pathname}${parsed.search}`;
      void shell.openExternal(
        `${validatedApp.origin}/login?next=${encodeURIComponent(nextTarget)}`,
      );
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

  ipcMain.handle("davecal:start-google-oauth", async (event, startPath = "/api/accounts/oauth/start") => {
    if (!isAuthorizedMainIpc(event)) {
      return { ok: false, error: "Unauthorized IPC sender." };
    }
    if (typeof startPath !== "string" || !startPath.startsWith("/")) {
      return { ok: false, error: "Invalid OAuth start path." };
    }
    let resolved;
    try {
      resolved = new URL(startPath, validatedApp.origin);
    } catch {
      return { ok: false, error: "Invalid OAuth start path." };
    }
    if (
      resolved.origin !== validatedApp.origin ||
      resolved.pathname !== "/api/accounts/oauth/start"
    ) {
      return { ok: false, error: "Invalid OAuth start path." };
    }
    const safeRelative = `${resolved.pathname}${resolved.search}`;
    const loginNextUrl = `${validatedApp.origin}/login?next=${encodeURIComponent(safeRelative)}`;
    await shell.openExternal(loginNextUrl);
    return { ok: true };
  });

  ipcMain.handle("davecal:get-status", (event) => {
    if (!isAuthorizedMainIpc(event)) {
      return null;
    }
    const loginSettings = app.getLoginItemSettings();
    return {
      isDesktop: true,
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
    await retryCredentialsAndReload();
    return { ok: !recoveryRequired, error: recoveryReason ?? undefined };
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

  ipcMain.handle("davecal:hud-dismiss", (event, occurrenceKey) => {
    if (!isAuthorizedHudIpc(event)) {
      return { ok: false };
    }
    if (typeof occurrenceKey === "string" && occurrenceKey.length > 0) {
      dismissHudOccurrence(hudTracker, occurrenceKey);
    }
    currentHudOccurrenceKey = null;
    if (hudWindow && !hudWindow.isDestroyed()) {
      hudWindow.hide();
    }
    return { ok: true };
  });

  app.on("activate", () => {
    if (pageLoadFailed) {
      void loadMainAppUrl();
    }
    showMainWindow();
  });

  app.on("second-instance", () => {
    if (pageLoadFailed) {
      void loadMainAppUrl();
    }
    showMainWindow();
  });

  app.on("before-quit", (event) => {
    isQuitting = true;
    if (tickTimer) clearTimeout(tickTimer);
    if (pollTimer) clearInterval(pollTimer);
    if (retryLoadTimer) clearTimeout(retryLoadTimer);
    if (diskWritesInFlight > 0 && !diskFlushedForQuit) {
      event.preventDefault();
      void diskWriteChain.finally(() => {
        diskFlushedForQuit = true;
        app.quit();
      });
    }
  });

  app.on("will-quit", () => {
    globalShortcut.unregisterAll();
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

  refreshMenuBarAndHud();
  await loadMainAppUrl();
  void pollCalendarFromServer(false);
}

boot().catch((err) => {
  console.error("davecal desktop bootstrap failed:", err);
  app.quit();
});

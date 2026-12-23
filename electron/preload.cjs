"use strict";

const { contextBridge, ipcRenderer } = require("electron");

const ONBOARDING_ARG_PREFIX = "--davecal-onboarding-url=";

function getExpectedOnboardingUrl() {
  const argv = Array.isArray(process.argv) ? process.argv : [];
  for (const arg of argv) {
    if (typeof arg === "string" && arg.startsWith(ONBOARDING_ARG_PREFIX)) {
      const url = arg.slice(ONBOARDING_ARG_PREFIX.length);
      if (url.length > 0) return url;
    }
  }
  return null;
}

if (process.isMainFrame) {
  const expectedOnboardingUrl = getExpectedOnboardingUrl();
  const currentHref = typeof window !== "undefined" && window.location ? window.location.href : "";
  const currentProtocol =
    typeof window !== "undefined" && window.location ? window.location.protocol : "";

  if (expectedOnboardingUrl && currentHref === expectedOnboardingUrl) {
    contextBridge.exposeInMainWorld("davecalOnboarding", {
      getState() {
        return ipcRenderer.invoke("davecal:onboarding-get-state");
      },
      ensureLocalPreview() {
        return ipcRenderer.invoke("davecal:onboarding-ensure-local-preview");
      },
      copyRedirectUri() {
        return ipcRenderer.invoke("davecal:onboarding-copy-redirect-uri");
      },
      saveLocalAndConnect(payload) {
        return ipcRenderer.invoke("davecal:onboarding-save-local-and-connect", payload);
      },
      connectBundledLocal() {
        return ipcRenderer.invoke("davecal:onboarding-connect-bundled-local");
      },
      clearCustomOAuth() {
        return ipcRenderer.invoke("davecal:onboarding-clear-custom-oauth");
      },
      skipOAuthLocal() {
        return ipcRenderer.invoke("davecal:onboarding-skip-oauth-local");
      },
      verifyAndConnectCloud(payload) {
        return ipcRenderer.invoke("davecal:onboarding-verify-cloud", payload);
      },
      cancel() {
        return ipcRenderer.invoke("davecal:onboarding-cancel");
      },
      retryCredentials() {
        return ipcRenderer.invoke("davecal:onboarding-retry-credentials");
      },
      openExternalLink(linkKey) {
        return ipcRenderer.invoke("davecal:onboarding-open-external", linkKey);
      },
      onStateUpdate(callback) {
        if (typeof callback !== "function") {
          return () => {};
        }
        const listener = (_event, state) => {
          if (state && typeof state === "object") {
            callback(state);
          }
        };
        ipcRenderer.on("davecal:onboarding-state", listener);
        return () => {
          ipcRenderer.removeListener("davecal:onboarding-state", listener);
        };
      },
    });
  } else if (currentProtocol === "http:" || currentProtocol === "https:") {
    contextBridge.exposeInMainWorld("davecalDesktop", {
      syncState(payload) {
        ipcRenderer.send("davecal:sync-state", payload);
      },
      setTheme(themeId) {
        if (typeof themeId === "string" && themeId.length > 0) {
          ipcRenderer.send("davecal:set-theme", themeId);
        }
      },
      getInitialThemeId() {
        return ipcRenderer.sendSync("davecal:get-initial-theme");
      },
      openExternalMeeting(url) {
        return ipcRenderer.invoke("davecal:open-external-meeting", url);
      },
      startGoogleOAuth(startPath) {
        return ipcRenderer.invoke("davecal:start-google-oauth", startPath);
      },
      getDesktopStatus() {
        return ipcRenderer.invoke("davecal:get-status");
      },
      setLaunchAtLogin(enabled) {
        return ipcRenderer.invoke("davecal:set-launch-at-login", Boolean(enabled));
      },
      retryAuth() {
        return ipcRenderer.invoke("davecal:retry-auth");
      },
      onFocusEvent(callback) {
        if (typeof callback !== "function") {
          return () => {};
        }
        const listener = (_event, eventId) => {
          if (typeof eventId === "string" && eventId.length > 0) {
            callback(eventId);
          }
        };
        ipcRenderer.on("davecal:focus-event", listener);
        return () => {
          ipcRenderer.removeListener("davecal:focus-event", listener);
        };
      },
      onRefreshRequested(callback) {
        if (typeof callback !== "function") {
          return () => {};
        }
        const listener = (_event, options) => {
          callback(options);
        };
        ipcRenderer.on("davecal:refresh-requested", listener);
        return () => {
          ipcRenderer.removeListener("davecal:refresh-requested", listener);
        };
      },
      onWindowShown(callback) {
        if (typeof callback !== "function") {
          return () => {};
        }
        const listener = () => {
          callback();
        };
        ipcRenderer.on("davecal:window-shown", listener);
        return () => {
          ipcRenderer.removeListener("davecal:window-shown", listener);
        };
      },
    });
  }
}

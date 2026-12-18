"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("davecalDesktop", {
  syncState(payload) {
    ipcRenderer.send("davecal:sync-state", payload);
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
    const listener = () => {
      callback();
    };
    ipcRenderer.on("davecal:refresh-requested", listener);
    return () => {
      ipcRenderer.removeListener("davecal:refresh-requested", listener);
    };
  },
});

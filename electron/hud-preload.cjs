"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("davecalHud", {
  join(occurrenceKey) {
    return ipcRenderer.invoke("davecal:hud-join", occurrenceKey);
  },
  dismiss(occurrenceKey) {
    return ipcRenderer.invoke("davecal:hud-dismiss", occurrenceKey);
  },
  ackRendered(revision) {
    if (typeof revision === "number" && Number.isFinite(revision)) {
      ipcRenderer.send("davecal:hud-rendered", revision);
    }
  },
  onHudUpdate(callback) {
    if (typeof callback !== "function") {
      return () => {};
    }
    const listener = (_event, candidate) => {
      if (candidate === null || (candidate && typeof candidate === "object")) {
        callback(candidate);
      }
    };
    ipcRenderer.on("davecal:hud-update", listener);
    return () => {
      ipcRenderer.removeListener("davecal:hud-update", listener);
    };
  },
});

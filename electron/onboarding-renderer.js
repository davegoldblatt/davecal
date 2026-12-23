"use strict";

(() => {
  const api = window.davecalOnboarding;
  if (!api) return;

  const tabLocal = document.getElementById("tab-local");
  const tabCloud = document.getElementById("tab-cloud");
  const panelLocal = document.getElementById("panel-local");
  const panelCloud = document.getElementById("panel-cloud");
  const cancelBtn = document.getElementById("cancel-settings-btn");
  const statusBanner = document.getElementById("status-banner");
  const recoveryActions = document.getElementById("recovery-actions");
  const retryCredentialsBtn = document.getElementById("retry-credentials-btn");
  const subtitleEl = document.getElementById("setup-subtitle");

  const pglitePathLabel = document.getElementById("pglite-path-label");
  const localServerDot = document.getElementById("local-server-dot");
  const localServerStatus = document.getElementById("local-server-status");
  const oauthConfiguredBadge = document.getElementById("oauth-configured-badge");
  const redirectUriInput = document.getElementById("redirect-uri-input");
  const copyRedirectBtn = document.getElementById("copy-redirect-btn");
  const openGcloudBtn = document.getElementById("open-gcloud-btn");

  const localForm = document.getElementById("local-form");
  const bundledOAuthHero = document.getElementById("bundled-oauth-hero");
  const localConnectBundledBtn = document.getElementById("local-connect-bundled-btn");
  const localSkipBundledBtn = document.getElementById("local-skip-bundled-btn");
  const customOAuthDetails = document.getElementById("custom-oauth-details");
  const customOAuthActiveBox = document.getElementById("custom-oauth-active-box");
  const clearCustomOAuthBtn = document.getElementById("clear-custom-oauth-btn");
  const googleClientIdInput = document.getElementById("google-client-id");
  const googleClientSecretInput = document.getElementById("google-client-secret");
  const toggleGoogleSecretBtn = document.getElementById("toggle-google-secret");
  const localSecretHint = document.getElementById("local-secret-hint");
  const localSaveConnectBtn = document.getElementById("local-save-connect-btn");
  const localSkipBtn = document.getElementById("local-skip-btn");

  const cloudForm = document.getElementById("cloud-form");
  const cloudUrlInput = document.getElementById("cloud-url-input");
  const cloudSecretInput = document.getElementById("cloud-secret-input");
  const toggleCloudSecretBtn = document.getElementById("toggle-cloud-secret");
  const cloudConnectBtn = document.getElementById("cloud-connect-btn");

  let currentState = null;
  let activeTab = "local";
  let busy = false;
  let initializedDefaults = false;
  let copyResetTimer = null;

  const THEME_VAR_NAMES = [
    "--bg",
    "--surface",
    "--surface-2",
    "--border",
    "--border-strong",
    "--text",
    "--muted",
    "--dim",
    "--accent",
    "--accent-hover",
    "--accent-ink",
    "--link",
    "--ok-bg",
    "--ok-border",
    "--ok-ink",
    "--warn-bg",
    "--warn-border",
    "--warn-ink",
    "--err-bg",
    "--err-border",
    "--err-ink",
    "--info-bg",
    "--info-border",
    "--info-ink",
    "--danger-ink",
    "--danger-border",
  ];

  function isSafeCssColor(val) {
    return (
      typeof val === "string" &&
      (/^#[0-9A-Fa-f]{6}$/.test(val) ||
        /^rgba\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*(?:0|1|0?\.\d+)\s*\)$/.test(val))
    );
  }

  function applyOnboardingThemeTokens(tokens) {
    const root = document.documentElement;
    if (!root || !root.style) return;
    if (!tokens || typeof tokens !== "object") {
      root.style.removeProperty("color-scheme");
      for (const name of THEME_VAR_NAMES) {
        root.style.removeProperty(name);
      }
      return;
    }
    root.style.colorScheme = tokens.colorScheme === "light" ? "light" : "dark";
    if (isSafeCssColor(tokens.bg)) root.style.setProperty("--bg", tokens.bg);
    if (isSafeCssColor(tokens.surface)) root.style.setProperty("--surface", tokens.surface);
    if (isSafeCssColor(tokens.surface2)) root.style.setProperty("--surface-2", tokens.surface2);
    if (isSafeCssColor(tokens.border)) root.style.setProperty("--border", tokens.border);
    if (isSafeCssColor(tokens.borderStrong)) {
      root.style.setProperty("--border-strong", tokens.borderStrong);
    }
    if (isSafeCssColor(tokens.text)) root.style.setProperty("--text", tokens.text);
    if (isSafeCssColor(tokens.muted)) {
      root.style.setProperty("--muted", tokens.muted);
      root.style.setProperty("--dim", tokens.muted);
    }
    if (isSafeCssColor(tokens.accent)) {
      root.style.setProperty("--accent", tokens.accent);
      root.style.setProperty("--accent-hover", tokens.accent);
    }
    if (isSafeCssColor(tokens.accentInk)) {
      root.style.setProperty("--accent-ink", tokens.accentInk);
    }
    if (isSafeCssColor(tokens.linkInk)) root.style.setProperty("--link", tokens.linkInk);
    if (isSafeCssColor(tokens.okBg)) root.style.setProperty("--ok-bg", tokens.okBg);
    if (isSafeCssColor(tokens.okBorder)) root.style.setProperty("--ok-border", tokens.okBorder);
    if (isSafeCssColor(tokens.okInk)) root.style.setProperty("--ok-ink", tokens.okInk);
    if (isSafeCssColor(tokens.warnBg)) root.style.setProperty("--warn-bg", tokens.warnBg);
    if (isSafeCssColor(tokens.warnBorder)) {
      root.style.setProperty("--warn-border", tokens.warnBorder);
    }
    if (isSafeCssColor(tokens.warnInk)) root.style.setProperty("--warn-ink", tokens.warnInk);
    if (isSafeCssColor(tokens.errBg)) root.style.setProperty("--err-bg", tokens.errBg);
    if (isSafeCssColor(tokens.errBorder)) root.style.setProperty("--err-border", tokens.errBorder);
    if (isSafeCssColor(tokens.errInk)) root.style.setProperty("--err-ink", tokens.errInk);
    if (isSafeCssColor(tokens.infoBg)) root.style.setProperty("--info-bg", tokens.infoBg);
    if (isSafeCssColor(tokens.infoBorder)) {
      root.style.setProperty("--info-border", tokens.infoBorder);
    }
    if (isSafeCssColor(tokens.infoInk)) root.style.setProperty("--info-ink", tokens.infoInk);
    if (isSafeCssColor(tokens.dangerGhostInk)) {
      root.style.setProperty("--danger-ink", tokens.dangerGhostInk);
    }
    if (isSafeCssColor(tokens.dangerGhostBorder)) {
      root.style.setProperty("--danger-border", tokens.dangerGhostBorder);
    }
  }

  function showBanner(kind, message) {
    if (!statusBanner) return;
    if (!message) {
      statusBanner.hidden = true;
      statusBanner.textContent = "";
      statusBanner.className = "alert";
      return;
    }
    statusBanner.hidden = false;
    statusBanner.textContent = message;
    statusBanner.className = `alert ${kind === "info" ? "alert-info" : "alert-error"}`;
  }

  function setBusy(nextBusy, label, busySource) {
    busy = Boolean(nextBusy);
    const controls = [
      tabLocal,
      tabCloud,
      cancelBtn,
      retryCredentialsBtn,
      localConnectBundledBtn,
      localSkipBundledBtn,
      clearCustomOAuthBtn,
      localSaveConnectBtn,
      localSkipBtn,
      cloudConnectBtn,
      copyRedirectBtn,
    ];
    for (const el of controls) {
      if (el) el.disabled = busy;
    }
    if (localConnectBundledBtn) {
      localConnectBundledBtn.textContent =
        busy && busySource === "bundled-connect" && label
          ? label
          : "Connect Google Calendar";
    }
    if (clearCustomOAuthBtn) {
      clearCustomOAuthBtn.textContent =
        busy && busySource === "clear-custom" && label
          ? label
          : "Clear Custom OAuth & Use Built-In Default";
    }
    if (localSaveConnectBtn) {
      localSaveConnectBtn.textContent =
        busy && busySource === "custom-connect" && label
          ? label
          : currentState?.hasBundledOAuth
            ? "Save Custom OAuth & Connect Google Calendar"
            : "Save & Connect Google Calendar";
    }
    if (cloudConnectBtn) {
      cloudConnectBtn.textContent =
        busy && busySource === "cloud-connect" && label ? label : "Verify & Connect";
    }
  }

  function selectTab(nextTab, options = {}) {
    if (nextTab !== "local" && nextTab !== "cloud") return;
    activeTab = nextTab;
    const isLocal = activeTab === "local";

    if (tabLocal) {
      tabLocal.setAttribute("aria-selected", String(isLocal));
      tabLocal.tabIndex = isLocal ? 0 : -1;
    }
    if (tabCloud) {
      tabCloud.setAttribute("aria-selected", String(!isLocal));
      tabCloud.tabIndex = isLocal ? -1 : 0;
    }
    if (panelLocal) panelLocal.hidden = !isLocal;
    if (panelCloud) panelCloud.hidden = isLocal;

    if (!options.keepBanner) {
      showBanner(null, "");
    }

    if (isLocal && !options.skipPreviewRequest) {
      void api.ensureLocalPreview().catch(() => {});
    }
  }

  function applyState(state) {
    if (!state || typeof state !== "object") return;
    currentState = state;
    applyOnboardingThemeTokens(state.themeTokens ?? null);

    if (cancelBtn) {
      cancelBtn.hidden = !state.canCancel;
    }
    if (subtitleEl) {
      subtitleEl.textContent = state.canCancel
        ? "Switch between local mode and a hosted server, or update your Google OAuth keys."
        : "Keep everything local on this Mac, or connect to your own server.";
    }

    if (pglitePathLabel && typeof state.pgliteDisplayPath === "string" && state.pgliteDisplayPath) {
      pglitePathLabel.textContent = state.pgliteDisplayPath;
    }

    if (redirectUriInput && typeof state.redirectUri === "string" && state.redirectUri) {
      redirectUriInput.value = state.redirectUri;
    }

    if (localServerDot && localServerStatus) {
      const serverState = state.localServerStatus || "idle";
      if (serverState === "running") {
        localServerDot.className = "dot-status ready";
        localServerStatus.textContent = state.localPort
          ? `Local server ready on localhost:${state.localPort}`
          : "Local server ready";
      } else if (serverState === "error") {
        localServerDot.className = "dot-status error";
        localServerStatus.textContent = "Local server error";
        if (typeof state.localServerError === "string" && state.localServerError) {
          showBanner("error", state.localServerError);
        }
      } else if (serverState === "starting") {
        localServerDot.className = "dot-status starting";
        localServerStatus.textContent = "Starting local server…";
      } else {
        localServerDot.className = "dot-status";
        localServerStatus.textContent = "Local server standby";
      }
    }

    if (recoveryActions) {
      recoveryActions.hidden = !state.recoveryRequired;
    }
    if (state.recoveryRequired && typeof state.recoveryReason === "string" && state.recoveryReason) {
      showBanner("error", state.recoveryReason);
    }

    const hasBundledOAuth = Boolean(state.hasBundledOAuth);
    const usingCustomOAuth = Boolean(state.usingCustomOAuth);

    if (oauthConfiguredBadge) {
      if (usingCustomOAuth) {
        oauthConfiguredBadge.hidden = false;
        oauthConfiguredBadge.textContent = "Custom Google OAuth configured";
      } else if (hasBundledOAuth) {
        oauthConfiguredBadge.hidden = false;
        oauthConfiguredBadge.textContent = "Built-in Google OAuth ready";
      } else {
        oauthConfiguredBadge.hidden = true;
      }
    }

    if (bundledOAuthHero) {
      bundledOAuthHero.hidden = !(hasBundledOAuth && !usingCustomOAuth);
    }

    if (customOAuthActiveBox) {
      customOAuthActiveBox.hidden = !(hasBundledOAuth && usingCustomOAuth);
    }

    if (customOAuthDetails) {
      if (hasBundledOAuth) {
        customOAuthDetails.classList.remove("always-open");
        if (!initializedDefaults) {
          customOAuthDetails.open = usingCustomOAuth;
        }
      } else {
        customOAuthDetails.classList.add("always-open");
        customOAuthDetails.open = true;
      }
    }

    if (localSaveConnectBtn && !busy) {
      localSaveConnectBtn.textContent = hasBundledOAuth
        ? "Save Custom OAuth & Connect Google Calendar"
        : "Save & Connect Google Calendar";
    }

    if (localSecretHint) {
      const storageDetail =
        state.storageBackend === "file"
          ? state.safeStorageAvailable
            ? "Stored locally in an OS-encrypted config file inside your profile folder."
            : "Keychain and OS encryption are unavailable; config falls back to an owner-only (0600) local file in your profile folder."
          : "Stored locally in macOS Keychain (with auto-generated local encryption keys).";
      localSecretHint.textContent = usingCustomOAuth
        ? `Custom Google OAuth credentials are saved. Paste a new Client ID and Secret above to rotate them, or clear them to use the built-in default. ${storageDetail}`
        : hasBundledOAuth
          ? `Optional override: paste your own Google Cloud Web OAuth credentials here if you prefer not to use the built-in Desktop client. Switching OAuth clients requires reconnecting existing accounts. ${storageDetail}`
          : `${storageDetail} Never sent anywhere except Google OAuth.`;
    }

    if (localSkipBundledBtn) {
      localSkipBundledBtn.textContent =
        state.configuredMode === "local"
          ? "Open Calendar"
          : "Open Empty Calendar";
    }

    if (localSkipBtn) {
      localSkipBtn.hidden = hasBundledOAuth && !usingCustomOAuth;
      localSkipBtn.textContent = usingCustomOAuth
        ? "Open Local Calendar (Keep Saved Custom OAuth)"
        : state.configuredMode === "local"
          ? "Open Local Calendar Without OAuth"
          : "Skip OAuth for Now — Open Empty Local Calendar";
    }

    if (!initializedDefaults) {
      initializedDefaults = true;
      if (
        googleClientIdInput &&
        typeof state.googleClientIdHint === "string" &&
        state.googleClientIdHint &&
        !googleClientIdInput.value
      ) {
        googleClientIdInput.value = state.googleClientIdHint;
      }
      if (
        cloudUrlInput &&
        typeof state.cloudAppUrl === "string" &&
        state.cloudAppUrl &&
        !cloudUrlInput.value
      ) {
        cloudUrlInput.value = state.cloudAppUrl;
      }
      if (state.configuredMode === "cloud") {
        selectTab("cloud", { keepBanner: true, skipPreviewRequest: true });
      } else {
        selectTab("local", { keepBanner: true, skipPreviewRequest: true });
      }
    }
  }

  function wirePasswordToggle(inputEl, btnEl, labelName) {
    if (!inputEl || !btnEl) return;
    btnEl.addEventListener("click", () => {
      const showing = inputEl.type === "text";
      inputEl.type = showing ? "password" : "text";
      btnEl.textContent = showing ? "Show" : "Hide";
      btnEl.setAttribute("aria-pressed", String(!showing));
      btnEl.setAttribute("aria-label", `${showing ? "Show" : "Hide"} ${labelName}`);
    });
  }

  wirePasswordToggle(googleClientSecretInput, toggleGoogleSecretBtn, "Google Client Secret");
  wirePasswordToggle(cloudSecretInput, toggleCloudSecretBtn, "Owner Secret");

  tabLocal?.addEventListener("click", () => selectTab("local"));
  tabCloud?.addEventListener("click", () => selectTab("cloud"));

  function handleTabKeydown(event) {
    if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      event.preventDefault();
      const target = activeTab === "local" ? "cloud" : "local";
      selectTab(target);
      (target === "local" ? tabLocal : tabCloud)?.focus();
    }
  }
  tabLocal?.addEventListener("keydown", handleTabKeydown);
  tabCloud?.addEventListener("keydown", handleTabKeydown);

  openGcloudBtn?.addEventListener("click", () => {
    void api.openExternalLink("google-cloud-console").catch(() => {});
  });

  copyRedirectBtn?.addEventListener("click", async () => {
    if (!redirectUriInput) return;
    let copied = false;
    try {
      const res = await api.copyRedirectUri();
      copied = Boolean(res && res.ok);
    } catch {
      copied = false;
    }
    if (!copied && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      try {
        await navigator.clipboard.writeText(redirectUriInput.value);
        copied = true;
      } catch {
        copied = false;
      }
    }
    if (copyResetTimer) {
      clearTimeout(copyResetTimer);
      copyResetTimer = null;
    }
    if (copied) {
      copyRedirectBtn.textContent = "Copied!";
      copyResetTimer = setTimeout(() => {
        copyRedirectBtn.textContent = "Copy";
      }, 1800);
    } else {
      redirectUriInput.focus();
      redirectUriInput.select();
      copyRedirectBtn.textContent = "Press ⌘C";
      copyResetTimer = setTimeout(() => {
        copyRedirectBtn.textContent = "Copy";
      }, 2600);
    }
  });

  async function handleOpenLocalWithoutPrompt() {
    if (busy) return;
    showBanner(null, "");
    setBusy(true, "Opening Local Calendar…", "local-skip");
    try {
      const res = await api.skipOAuthLocal();
      if (!res || !res.ok) {
        showBanner("error", (res && res.error) || "Failed to open local calendar.");
        setBusy(false);
      }
    } catch (err) {
      showBanner("error", err instanceof Error ? err.message : "Failed to open local calendar.");
      setBusy(false);
    }
  }

  localConnectBundledBtn?.addEventListener("click", async () => {
    if (busy) return;
    showBanner(null, "");
    setBusy(true, "Opening Google Sign-In…", "bundled-connect");
    try {
      const res = await api.connectBundledLocal();
      if (!res || !res.ok) {
        showBanner("error", (res && res.error) || "Failed to start built-in Google Sign-In.");
        setBusy(false);
      }
    } catch (err) {
      showBanner(
        "error",
        err instanceof Error ? err.message : "Failed to start built-in Google Sign-In.",
      );
      setBusy(false);
    }
  });

  localSkipBundledBtn?.addEventListener("click", () => {
    void handleOpenLocalWithoutPrompt();
  });

  clearCustomOAuthBtn?.addEventListener("click", async () => {
    if (busy) return;
    showBanner(null, "");
    setBusy(true, "Switching to Built-In Default…", "clear-custom");
    try {
      const res = await api.clearCustomOAuth();
      if (!res || !res.ok) {
        showBanner("error", (res && res.error) || "Failed to clear custom Google OAuth.");
        setBusy(false);
        return;
      }
      if (googleClientIdInput) googleClientIdInput.value = "";
      if (googleClientSecretInput) googleClientSecretInput.value = "";
      if (customOAuthDetails) customOAuthDetails.open = false;
      if (res.state) {
        applyState(res.state);
      }
      showBanner(
        "info",
        "Custom OAuth cleared. Built-in Google OAuth is now active. Reconnect any previously linked Google accounts so refresh tokens match the built-in client.",
      );
      setBusy(false);
    } catch (err) {
      showBanner("error", err instanceof Error ? err.message : "Failed to clear custom Google OAuth.");
      setBusy(false);
    }
  });

  localForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (busy) return;
    showBanner(null, "");
    setBusy(true, "Saving & Connecting…", "custom-connect");
    try {
      const res = await api.saveLocalAndConnect({
        googleClientId: googleClientIdInput?.value ?? "",
        googleClientSecret: googleClientSecretInput?.value ?? "",
        expectedRedirectUri: redirectUriInput?.value ?? "",
      });
      if (!res || !res.ok) {
        if (res && typeof res.redirectUri === "string" && redirectUriInput) {
          redirectUriInput.value = res.redirectUri;
        }
        showBanner("error", (res && res.error) || "Failed to save local Google OAuth settings.");
        setBusy(false);
        return;
      }
      if (res.warning) {
        showBanner("info", res.warning);
      }
    } catch (err) {
      showBanner("error", err instanceof Error ? err.message : "Failed to save local settings.");
      setBusy(false);
    }
  });

  localSkipBtn?.addEventListener("click", () => {
    void handleOpenLocalWithoutPrompt();
  });

  cloudForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (busy) return;
    showBanner(null, "");
    setBusy(true, "Verifying Connection…", "cloud-connect");
    try {
      const res = await api.verifyAndConnectCloud({
        appUrl: cloudUrlInput?.value ?? "",
        ownerSecret: cloudSecretInput?.value ?? "",
      });
      if (!res || !res.ok) {
        showBanner("error", (res && res.error) || "Failed to connect to cloud server.");
        setBusy(false);
      }
    } catch (err) {
      showBanner("error", err instanceof Error ? err.message : "Failed to verify cloud server.");
      setBusy(false);
    }
  });

  cancelBtn?.addEventListener("click", async () => {
    if (busy || !currentState?.canCancel) return;
    setBusy(true);
    try {
      await api.cancel();
    } finally {
      setBusy(false);
    }
  });

  retryCredentialsBtn?.addEventListener("click", async () => {
    if (busy) return;
    showBanner(null, "");
    setBusy(true);
    try {
      const res = await api.retryCredentials();
      if (res && !res.ok && res.error) {
        showBanner("error", res.error);
      }
    } catch (err) {
      showBanner("error", err instanceof Error ? err.message : "Failed to retry credentials.");
    } finally {
      setBusy(false);
    }
  });

  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && currentState?.canCancel && !busy) {
      event.preventDefault();
      void api.cancel();
    }
  });

  api.onStateUpdate(applyState);
  void api
    .getState()
    .then(applyState)
    .catch(() => {
      showBanner("error", "Unable to load setup state.");
    });
})();

"use strict";

(() => {
  let currentCandidate = null;
  const dotEl = document.getElementById("dot");
  const metaEl = document.getElementById("meta");
  const titleEl = document.getElementById("title");
  const timeEl = document.getElementById("time");
  const joinBtn = document.getElementById("join-btn");
  const dismissBtn = document.getElementById("dismiss-btn");

  function isHexColor(value) {
    return typeof value === "string" && /^#[0-9A-Fa-f]{6}$/.test(value);
  }

  function applyHudTheme(hudTheme, fallbackColorHex) {
    const rootStyle = document.documentElement?.style;
    if (!rootStyle) return;
    if (hudTheme && typeof hudTheme === "object") {
      if (isHexColor(hudTheme.bg)) rootStyle.setProperty("--hud-bg", hudTheme.bg);
      if (isHexColor(hudTheme.ink)) rootStyle.setProperty("--hud-ink", hudTheme.ink);
      if (isHexColor(hudTheme.muted)) rootStyle.setProperty("--hud-muted", hudTheme.muted);
      if (isHexColor(hudTheme.metaInk)) rootStyle.setProperty("--hud-meta", hudTheme.metaInk);
      if (isHexColor(hudTheme.border)) rootStyle.setProperty("--hud-border", hudTheme.border);
      if (isHexColor(hudTheme.dotCore)) rootStyle.setProperty("--hud-dot-core", hudTheme.dotCore);
      if (isHexColor(hudTheme.dotRing)) rootStyle.setProperty("--hud-dot-ring", hudTheme.dotRing);
      if (isHexColor(hudTheme.joinBg)) rootStyle.setProperty("--hud-join-bg", hudTheme.joinBg);
      if (isHexColor(hudTheme.joinInk)) rootStyle.setProperty("--hud-join-ink", hudTheme.joinInk);
      if (isHexColor(hudTheme.dismissBg)) {
        rootStyle.setProperty("--hud-dismiss-bg", hudTheme.dismissBg);
      }
      if (isHexColor(hudTheme.dismissInk)) {
        rootStyle.setProperty("--hud-dismiss-ink", hudTheme.dismissInk);
      }
      if (typeof hudTheme.fontFamily === "string" && hudTheme.fontFamily.length < 240) {
        rootStyle.setProperty("--hud-font", hudTheme.fontFamily);
      }
      return;
    }

    const cleanFallback = isHexColor(fallbackColorHex) ? fallbackColorHex : "#2563eb";
    rootStyle.setProperty("--hud-dot-core", cleanFallback);
    rootStyle.setProperty("--hud-dot-ring", cleanFallback);
  }

  function render(candidate) {
    currentCandidate = candidate;
    if (!candidate) {
      if (metaEl) metaEl.textContent = "";
      if (titleEl) titleEl.textContent = "";
      if (timeEl) timeEl.textContent = "";
      if (joinBtn) joinBtn.disabled = true;
      return;
    }
    applyHudTheme(candidate.hudTheme, candidate.primaryColorHex);
    if (dotEl && !candidate.hudTheme && typeof candidate.primaryColorHex === "string") {
      const hex = isHexColor(candidate.primaryColorHex)
        ? candidate.primaryColorHex
        : "#2563eb";
      dotEl.style.background = hex;
      dotEl.style.borderColor = hex;
    } else if (dotEl) {
      dotEl.style.removeProperty("background");
      dotEl.style.removeProperty("border-color");
    }
    if (metaEl) {
      const secs = Number(candidate.secondsUntilStart) || 0;
      const acct = candidate.primaryShortLabel ? `${candidate.primaryShortLabel} · ` : "";
      metaEl.textContent = `${acct}Starting in ${secs}s`;
    }
    if (titleEl) {
      titleEl.textContent = candidate.title || "Upcoming meeting";
    }
    if (timeEl) {
      timeEl.textContent = candidate.timeLabel || "";
    }
    if (joinBtn) {
      joinBtn.disabled = !candidate.conferenceUrl;
    }
    if (typeof candidate.revision === "number") {
      const rev = candidate.revision;
      // Force synchronous style & layout calculation; use setTimeout(0) rather than
      // requestAnimationFrame because Chromium suspends rAF callbacks while the HUD BrowserWindow is hidden.
      void document.documentElement?.offsetHeight;
      setTimeout(() => {
        window.davecalHud?.ackRendered?.(rev);
      }, 0);
    }
  }

  function triggerJoin() {
    if (!currentCandidate || !currentCandidate.conferenceUrl) return;
    window.davecalHud?.join(currentCandidate.occurrenceKey);
  }

  function triggerDismiss() {
    if (!currentCandidate) return;
    window.davecalHud?.dismiss(currentCandidate.occurrenceKey);
  }

  joinBtn?.addEventListener("click", triggerJoin);
  dismissBtn?.addEventListener("click", triggerDismiss);

  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      triggerDismiss();
    } else if (event.key === "Enter") {
      event.preventDefault();
      triggerJoin();
    }
  });

  window.davecalHud?.onHudUpdate(render);
})();

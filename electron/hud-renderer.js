"use strict";

(() => {
  let currentCandidate = null;
  const dotEl = document.getElementById("dot");
  const metaEl = document.getElementById("meta");
  const titleEl = document.getElementById("title");
  const timeEl = document.getElementById("time");
  const joinBtn = document.getElementById("join-btn");
  const dismissBtn = document.getElementById("dismiss-btn");

  function render(candidate) {
    currentCandidate = candidate;
    if (!candidate) return;
    if (dotEl && typeof candidate.primaryColorHex === "string") {
      dotEl.style.background = /^#[0-9A-Fa-f]{6}$/.test(candidate.primaryColorHex)
        ? candidate.primaryColorHex
        : "#2563eb";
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

"use strict";

const { canOfferLocalFolder, focusUnavailableReasonKey } = globalThis.ClawdSessionFocusUnavailable;
const { taggedFallbackTag } = globalThis.ClawdSessionHudTaggedFallback;

const HUD_MAX_EXPANDED_ROWS = 3;
const HUD_MAX_EXPANDED_ROWS_LABELS = 5;
const RECENT_DONE_UNREAD_MS = 60 * 1000;
const SESSION_ACTION_FEEDBACK_MS = 4000;

let snapshot = { sessions: [], orderedIds: [], hudTotalNonIdle: 0, hudLastTitle: null, hudShowStateLabels: true, hudShowElapsed: true, hudShowContextUsage: true, hudShowQuota: true, hudPinned: false, accountQuota: [] };
let i18nPayload = { lang: "en", translations: {} };

const unreadSessions = new Set();
const prevBadges = new Map();
const pendingFolderSessions = new Set();
let sessionActionFeedback = null;
let sessionActionFeedbackTimer = null;

const hudEl = document.getElementById("hud");

function isHudSession(session) {
  return !!session && !session.headless && session.state !== "sleeping"
    && !session.hiddenFromHud && !session.hudHiddenByPreference;
}

function t(key) {
  const dict = i18nPayload && i18nPayload.translations ? i18nPayload.translations : {};
  return dict[key] || key;
}

function formatElapsed(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 5) return t("sessionJustNow");
  if (sec < 60) return t("sessionHudElapsedSec").replace("{n}", sec);
  const min = Math.floor(sec / 60);
  if (min < 5) {
    const secRem = sec % 60;
    return t("sessionHudElapsedMinSec")
      .replace("{m}", min)
      .replace("{s}", secRem);
  }
  if (min < 60) return t("sessionMinAgo").replace("{n}", min);
  const hr = Math.floor(min / 60);
  return t("sessionHrAgo").replace("{n}", hr);
}

function formatTokenCount(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return "";
  if (n >= 1000000) {
    const formatted = (n / 1000000).toFixed(n >= 10000000 ? 0 : 1);
    return `${formatted.replace(/\.0$/, "")}m`;
  }
  if (n >= 1000) {
    const formatted = (n / 1000).toFixed(n >= 10000 ? 0 : 1);
    return `${formatted.replace(/\.0$/, "")}k`;
  }
  return String(Math.round(n));
}

function titleFor(session) {
  return session.displayTitle || session.sessionTitle || session.id || "";
}

// The title is shown whole and the row CSS (.title: flex 1 1 auto, min-width 0,
// text-overflow: ellipsis) cuts it at the pixels each row actually has left
// after its own chips. A fixed character budget used to cut every row for the
// busiest possible row, leaving visible space unused on quieter rows.
function hudDisplayTitle(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function orderedHudSessions(currentSnapshot) {
  const sessions = Array.isArray(currentSnapshot.sessions) ? currentSnapshot.sessions : [];
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const ids = Array.isArray(currentSnapshot.orderedIds)
    ? currentSnapshot.orderedIds
    : sessions.map((session) => session.id);
  const ordered = ids.map((id) => byId.get(id)).filter(Boolean);
  const orderedIds = new Set(ordered.map((session) => session.id));
  const missing = sessions.filter((session) => !orderedIds.has(session.id));
  return ordered.concat(missing).filter(isHudSession);
}

// State chips render as a compact icon; the translated label stays available
// as the tooltip and accessible name so nothing is lost by dropping the text.
function chipSvg(paths) {
  return `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths.map((d) => `<path d="${d}"/>`).join("")}</svg>`;
}

const CHIP_ICONS = {
  thinking: chipSvg(["M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5", "M9 18h6", "M10 22h4"]),
  working: chipSvg(["M13 2 3 14h9l-1 8 10-12h-9l1-8z"]),
  executing: chipSvg(["M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"]),
  juggling: chipSvg(["M12 2 2 7l10 5 10-5-10-5z", "M2 17l10 5 10-5", "M2 12l10 5 10-5"]),
  sweeping: chipSvg(["M12 22v-6", "M12 8V2", "m15 19-3-3-3 3", "m15 5-3 3-3-3", "M4 12h16"]),
  notification: chipSvg(["M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0z", "M12 7v6", "M12 17h.01"]),
  worktree: chipSvg(["M6 3v12", "M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6z", "M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6z", "M18 9a9 9 0 0 1-9 9"]),
  interrupted: chipSvg(["M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0z", "M15 9l-6 6", "M9 9l6 6"]),
  running: chipSvg(["M6 3l14 9-14 9V3z"]),
  recovered: chipSvg(["M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8", "M3 3v5h5"]),
};

const STATE_CHIP_MAP = {
  thinking: { key: "sessionThinking", cls: "chip-thinking", icon: "thinking" },
  working: { key: "sessionWorking", cls: "chip-working", icon: "working" },
  executing: { key: "sessionExecuting", cls: "chip-working", icon: "executing" },
  juggling: { key: "sessionJuggling", cls: "chip-juggling", icon: "juggling" },
};

const EVENT_CHIP_MAP = {
  PreCompact: { key: "sessionSweeping", cls: "chip-sweeping", icon: "sweeping" },
  PreCompress: { key: "sessionSweeping", cls: "chip-sweeping", icon: "sweeping" },
  PermissionRequest: { key: "sessionNotification", cls: "chip-notification", icon: "notification" },
  Elicitation: { key: "sessionNotification", cls: "chip-notification", icon: "notification" },
  Notification: { key: "sessionNotification", cls: "chip-notification", icon: "notification" },
  WorktreeCreate: { key: "sessionWorktree", cls: "chip-worktree", icon: "worktree" },
};

function makeChipInfo(entry) {
  return entry ? { label: t(entry.key), cls: entry.cls, icon: entry.icon } : null;
}

function hasActiveSubagents(session) {
  return Number.isSafeInteger(session && session.activeSubagentCount) && session.activeSubagentCount > 0;
}

function showUnreadCompletion(session) {
  return !hasActiveSubagents(session) && !session.pendingAttention && session.badge === "done" && unreadSessions.has(session.id);
}

function stateChipInfo(session) {
  if (snapshot.hudShowStateLabels === false) {
    return session && session.startupRecovered
      ? { label: t("sessionRecovered"), cls: "chip-recovered", icon: "recovered" }
      : null;
  }
  if (session.badge === "interrupted") return { label: t("sessionBadgeInterrupted"), cls: "chip-interrupted", icon: "interrupted" };
  if (session.pendingAttention) return makeChipInfo(EVENT_CHIP_MAP.PermissionRequest);
  const rawEvent = session && session.lastEvent && session.lastEvent.rawEvent;
  const eventChip = makeChipInfo(EVENT_CHIP_MAP[rawEvent]);
  if (eventChip && (hasActiveSubagents(session) || (session.badge !== "done" && session.badge !== "interrupted"))) return eventChip;
  if (hasActiveSubagents(session)) return makeChipInfo(STATE_CHIP_MAP[session.effectiveState] || STATE_CHIP_MAP.juggling);

  if (session.badge === "running") {
    const stateChip = makeChipInfo(STATE_CHIP_MAP[session.state]);
    if (stateChip) {
      return session.startupRecovered
        ? { label: `${t("sessionRecovered")} · ${stateChip.label}`, cls: `${stateChip.cls} chip-recovered`, icon: stateChip.icon }
        : stateChip;
    }
    if (session.startupRecovered) return { label: t("sessionRecovered"), cls: "chip-recovered", icon: "recovered" };
    return { label: t("sessionBadgeRunning"), cls: "chip-working", icon: "running" };
  }
  if (session.badge === "interrupted") {
    return { label: t("sessionBadgeInterrupted"), cls: "chip-interrupted", icon: "interrupted" };
  }
  return null;
}

function usageChipInfo(session) {
  if (snapshot.hudShowContextUsage === false) return null;
  const usage = session && session.contextUsage;
  if (!usage) return null;
  const usedKnown = Number.isFinite(Number(usage.used));
  const percentKnown = Number.isFinite(Number(usage.percent));
  if (!usedKnown && !percentKnown) return null;
  if (percentKnown) {
    const percent = Math.max(0, Math.min(100, Math.round(Number(usage.percent))));
    const hasLimit = Number.isFinite(Number(usage.limit));
    let title;
    if (usedKnown && hasLimit) {
      title = t("sessionHudContextUsageTooltip")
        .replace("{used}", formatTokenCount(usage.used))
        .replace("{limit}", formatTokenCount(usage.limit))
        .replace("{percent}", percent);
    } else if (usedKnown) {
      title = t("sessionHudContextUsageTooltipUnknownLimit").replace("{used}", formatTokenCount(usage.used));
    } else {
      // Token counts unavailable (e.g. Qoder tokenCountsAvailable:false):
      // show only the percentage, never a misleading "0 tokens" tooltip.
      title = `${percent}%`;
    }
    return {
      label: `${percent}%`,
      percent,
      cls: percent >= 90 ? "usage-hot" : (percent >= 75 ? "usage-warm" : "usage-neutral"),
      title,
    };
  }
  const usedLabel = formatTokenCount(usage.used);
  return {
    label: usedLabel,
    cls: "usage-neutral",
    title: t("sessionHudContextUsageTooltipUnknownLimit").replace("{used}", usedLabel),
  };
}

// Context usage with a known limit renders as a 14px ring instead of a "73%"
// pill, so it costs a fixed sliver of row width; the number lives in the tooltip.
const USAGE_RING_R = 9;
const USAGE_RING_C = 2 * Math.PI * USAGE_RING_R;
function usageRingSvg(percent) {
  const filled = (Math.max(0, Math.min(100, percent)) / 100) * USAGE_RING_C;
  return `<svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true">`
    + `<circle class="usage-ring-track" cx="12" cy="12" r="${USAGE_RING_R}" fill="none" stroke="currentColor" stroke-width="4"/>`
    + `<circle cx="12" cy="12" r="${USAGE_RING_R}" fill="none" stroke="currentColor" stroke-width="4" `
    + `stroke-dasharray="${filled.toFixed(2)} ${USAGE_RING_C.toFixed(2)}" transform="rotate(-90 12 12)"/></svg>`;
}

const BELL_SVG = `<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 22c1.1 0 2-.9 2-2h-4c0 1.1.9 2 2 2zm6-6v-5c0-3.07-1.64-5.64-4.5-6.32V4c0-.83-.67-1.5-1.5-1.5s-1.5.67-1.5 1.5v.68C7.63 5.36 6 7.92 6 11v5l-2 2v1h16v-1l-2-2z"/></svg>`;
const FOCUS_UNAVAILABLE_SVG = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 4l16 16"/><path d="M9.5 5h5"/><path d="M7 9h10"/><path d="M5 14h9"/><path d="M12 19h5"/></svg>`;
const FOLDER_SVG = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7h6l2 2h10v9H3z"/><path d="M3 7V5h6l2 2"/></svg>`;
const PIN_SVG_FILLED = `<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M14 4l6 6-4 1-3 3 1 5-2 1-4-4-5 5-1-1 5-5-4-4 1-2 5 1 3-3 1-4z"/></svg>`;
const PIN_SVG_OUTLINE = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><path d="M14 4l6 6-4 1-3 3 1 5-2 1-4-4-5 5-1-1 5-5-4-4 1-2 5 1 3-3 1-4z"/></svg>`;

function updateUnread(sessions) {
  const now = Date.now();
  const currentIds = new Set(sessions.map((s) => s.id));
  for (const id of unreadSessions) {
    if (!currentIds.has(id)) unreadSessions.delete(id);
  }
  for (const session of sessions) {
    const prev = prevBadges.get(session.id);
    const curr = session.badge;
    if (curr !== "done") {
      unreadSessions.delete(session.id);
    } else if (prev !== undefined && prev !== "done") {
      unreadSessions.add(session.id);
    } else if (prev === undefined) {
      const updatedAt = Number(session.updatedAt);
      if (Number.isFinite(updatedAt) && now - updatedAt <= RECENT_DONE_UNREAD_MS) {
        unreadSessions.add(session.id);
      }
    }
    prevBadges.set(session.id, curr);
  }
  for (const id of prevBadges.keys()) {
    if (!currentIds.has(id)) prevBadges.delete(id);
  }
}

function splitHudLayout(sessions) {
  // Main sends the effective cap (user setting or per-label-mode default) so
  // the rendered rows always match the height session-hud.js sized for.
  const configured = Number(snapshot.hudMaxRows);
  const maxRows = Number.isInteger(configured) && configured > 0
    ? configured
    : (snapshot.hudShowStateLabels === false
      ? HUD_MAX_EXPANDED_ROWS
      : HUD_MAX_EXPANDED_ROWS_LABELS);
  const expanded = sessions.slice(0, maxRows);
  const folded = sessions.slice(maxRows);
  return { expanded, folded };
}

function focusUnavailableTooltip(session) {
  return t(focusUnavailableReasonKey(session));
}

function showSessionFeedback(sessionId, message) {
  if (sessionActionFeedbackTimer) clearTimeout(sessionActionFeedbackTimer);
  sessionActionFeedback = {
    sessionId,
    message,
    expiresAt: Date.now() + SESSION_ACTION_FEEDBACK_MS,
  };
  render();
  sessionActionFeedbackTimer = setTimeout(() => {
    sessionActionFeedbackTimer = null;
    sessionActionFeedback = null;
    render();
  }, SESSION_ACTION_FEEDBACK_MS);
}

function sessionFeedbackText(sessionId, now) {
  if (!sessionActionFeedback || sessionActionFeedback.sessionId !== sessionId) return "";
  return sessionActionFeedback.expiresAt > now ? sessionActionFeedback.message : "";
}

function openFolderFailureText(result) {
  if (result && result.status === "error" && result.message) {
    return t("sessionOpenFolderFailed").replace("{reason}", result.message);
  }
  return t("sessionOpenFolderUnavailable");
}

function createRowForSession(session, now) {
  const row = document.createElement("div");
  row.className = "row";
  row.dataset.sessionId = session.id;
  const canFocus = session.canFocus === true;
  const feedbackText = sessionFeedbackText(session.id, now);
  if (!canFocus) {
    row.classList.add("row-unfocusable");
    row.title = focusUnavailableTooltip(session);
  }

  const left = document.createElement("div");
  left.className = "left";

  // The live state sits where the status dot would be, as a coloured icon,
  // instead of a text pill on the right that ate title width. Rows with no
  // live state (done, idle) keep the plain dot.
  const dotState = hasActiveSubagents(session) && session.badge !== "interrupted" ? "running" : (session.badge || "idle");
  const chipInfo = feedbackText ? null : stateChipInfo(session);
  const iconSvg = chipInfo && CHIP_ICONS[chipInfo.icon];
  if (iconSvg) {
    const chip = document.createElement("span");
    chip.className = `state-chip ${chipInfo.cls}${dotState === "running" ? " state-chip-live" : ""}`;
    chip.innerHTML = iconSvg;
    chip.title = chipInfo.label;
    chip.setAttribute("aria-label", chipInfo.label);
    chip.setAttribute("role", "img");
    left.appendChild(chip);
  } else {
    const dot = document.createElement("span");
    dot.className = `dot dot-${dotState}`;
    left.appendChild(dot);
  }

  if (session.iconUrl) {
    const img = document.createElement("img");
    img.className = "agent-icon";
    img.alt = "";
    img.src = session.iconUrl;
    left.appendChild(img);
  }

  // Source marker for non-local sessions (compact emoji indicator)
  if (session.sourceType && session.sourceType !== "local") {
    const sourceMarker = document.createElement("span");
    sourceMarker.className = `hud-source hud-source-${session.sourceType}`;
    sourceMarker.title = session.sourceDisplayLabel || session.sourceLabel || "";
    sourceMarker.textContent = session.sourceType === "wsl" ? "🐧" : "🔗";
    left.appendChild(sourceMarker);
  }

  const title = document.createElement("span");
  const sessionTitle = titleFor(session);
  const fullTitle = session.codexProfileLabel
    ? `${session.codexProfileLabel} · ${sessionTitle}`
    : sessionTitle;
  const shortTitle = hudDisplayTitle(fullTitle);
  title.className = feedbackText ? "title session-inline-feedback" : "title";
  const fallbackTag = !feedbackText && taggedFallbackTag(session);
  if (fallbackTag) {
    // Reserve the entire separator/tag, yielding project text and elapsed time
    // first when the compact HUD cannot fit every secondary field.
    title.classList.add("title-tagged-fallback");
    left.classList.add("left-tagged-fallback");
    row.classList.add("row-tagged-fallback");
    const suffix = ` · ${fallbackTag}`;
    const label = document.createElement("span");
    label.className = "title-fallback-label";
    label.textContent = fullTitle.slice(0, -suffix.length);
    const tag = document.createElement("span");
    tag.className = "title-fallback-tag";
    tag.textContent = suffix;
    title.appendChild(label);
    title.appendChild(tag);
    title.title = fullTitle;
  } else {
    title.textContent = feedbackText || shortTitle;
  }
  if (feedbackText) {
    title.title = feedbackText;
    title.setAttribute("aria-live", "polite");
  } else if (fullTitle) {
    // CSS may still ellipsize a long title, so hover always shows it whole.
    title.title = fullTitle;
  }
  left.appendChild(title);

  const showElapsed = snapshot.hudShowElapsed !== false;
  const right = document.createElement("span");
  right.className = "right";
  let hasRightContent = false;

  if (!feedbackText && showUnreadCompletion(session)) {
    const bell = document.createElement("span");
    bell.className = "completion-bell unread-bell";
    bell.innerHTML = BELL_SVG;
    right.appendChild(bell);
    hasRightContent = true;

  }

  if (!canFocus) {
    if (!feedbackText) {
      const marker = document.createElement("span");
      marker.className = "focus-unavailable";
      marker.innerHTML = FOCUS_UNAVAILABLE_SVG;
      marker.title = focusUnavailableTooltip(session);
      marker.setAttribute("aria-label", focusUnavailableTooltip(session));
      right.appendChild(marker);
      hasRightContent = true;
    }

    if (canOfferLocalFolder(session)) {
      const openFolder = document.createElement("button");
      openFolder.type = "button";
      openFolder.className = "open-folder-button";
      openFolder.innerHTML = FOLDER_SVG;
      openFolder.title = t("dashboardOpenFolder");
      openFolder.setAttribute("aria-label", t("dashboardOpenFolder"));
      openFolder.disabled = pendingFolderSessions.has(session.id);
      openFolder.addEventListener("click", async (event) => {
        event.stopPropagation();
        if (pendingFolderSessions.has(session.id)) return;
        pendingFolderSessions.add(session.id);
        openFolder.disabled = true;
        render();
        let feedbackMessage = "";
        try {
          const result = await window.sessionHudAPI.openSessionFolder(session.id);
          if (!result || result.status !== "ok") {
            feedbackMessage = openFolderFailureText(result);
          }
        } catch (err) {
          feedbackMessage = t("sessionOpenFolderFailed")
            .replace("{reason}", err && err.message ? err.message : String(err));
          console.warn("open session folder threw:", err);
        }
        pendingFolderSessions.delete(session.id);
        if (feedbackMessage) showSessionFeedback(session.id, feedbackMessage);
        else render();
      });
      right.appendChild(openFolder);
      hasRightContent = true;
    }
  }

  if (!feedbackText && session.claudeProfileLabel) {
    const profileChip = document.createElement("span");
    profileChip.className = "profile-chip";
    profileChip.textContent = session.claudeProfileLabel;
    profileChip.title = session.claudeConfigDir
      ? `${t("sessionClaudeProfile")}: ${session.claudeConfigDir}`
      : t("sessionClaudeProfile");
    right.appendChild(profileChip);
    hasRightContent = true;
  }

  if (chipInfo && !iconSvg) {
    const chip = document.createElement("span");
    chip.className = `state-chip ${chipInfo.cls}`;
    chip.textContent = chipInfo.label;
    right.appendChild(chip);
    hasRightContent = true;
  }

  const usageInfo = feedbackText ? null : usageChipInfo(session);
  if (usageInfo && usageInfo.label) {
    const chip = document.createElement("span");
    if (Number.isFinite(usageInfo.percent)) {
      chip.className = `usage-chip usage-ring ${usageInfo.cls}`;
      chip.innerHTML = usageRingSvg(usageInfo.percent);
      chip.setAttribute("aria-label", usageInfo.title);
      chip.setAttribute("role", "img");
    } else {
      chip.className = `usage-chip ${usageInfo.cls}`;
      chip.textContent = usageInfo.label;
    }
    chip.title = usageInfo.title;
    right.appendChild(chip);
    hasRightContent = true;
  }

  if (showElapsed && !feedbackText) {
    const updatedAt = Number(session.updatedAt) || now;
    const elapsed = document.createElement("span");
    elapsed.className = "elapsed";
    elapsed.dataset.updatedAt = String(updatedAt);
    elapsed.textContent = formatElapsed(now - updatedAt);
    right.appendChild(elapsed);
    hasRightContent = true;
  }

  row.appendChild(left);
  if (hasRightContent) {
    if (fallbackTag) {
      // The elapsed column contributes zero to the grid's intrinsic floor;
      // mandatory chips retain their complete width while time can ellipsize.
      right.classList.add("right-tagged-fallback");
      right.style.gridTemplateColumns = Array.from(right.children, (child) =>
        child.className === "elapsed" ? "minmax(0, 1fr)" : "max-content").join(" ");
    }
    row.appendChild(right);
  }

  if (!feedbackText && session.planProgress) {
    const plan = session.planProgress;
    const progressText = t("codexPlanProgress")
      .replace("{completed}", plan.completed)
      .replace("{total}", plan.total)
      .replace("{percent}", plan.percent);
    // An absolute 2px overlay uses no horizontal flex space, including at
    // 160% HUD scale. The full steps/percentage stay available on hover.
    const track = document.createElement("div");
    track.className = "plan-progress-track";
    track.setAttribute("aria-label", progressText);
    const fill = document.createElement("div");
    fill.className = "plan-progress-fill";
    fill.style.width = String(Math.max(0, Math.min(100, plan.percent))) + "%";
    track.appendChild(fill);
    row.appendChild(track);
    row.title = row.title ? row.title + " · " + progressText : progressText;
  }

  row.addEventListener("click", () => {
    unreadSessions.delete(session.id);
    if (canFocus) {
      render();
      window.sessionHudAPI.focusSession(session.id);
    } else {
      showSessionFeedback(session.id, focusUnavailableTooltip(session));
    }
    // Fire-and-forget: the row click's primary intent is focus / unread
    // dismissal. ack failure shouldn't block the UI — the next snapshot
    // will reconcile the lifecycle flag.
    if (window.sessionHudAPI && typeof window.sessionHudAPI.ackCompletion === "function") {
      Promise.resolve(window.sessionHudAPI.ackCompletion(session.id)).catch((err) => {
        console.warn("ack completion threw:", err);
      });
    }
  });

  return row;
}

function createFoldedRow(count) {
  const row = document.createElement("div");
  row.className = "row row-folded";

  const left = document.createElement("div");
  left.className = "left";

  const dot = document.createElement("span");
  dot.className = "dot dot-idle";
  left.appendChild(dot);

  const title = document.createElement("span");
  title.className = "title";
  title.textContent = t("sessionHudOtherActive").replace("{n}", count);
  left.appendChild(title);

  row.appendChild(left);

  row.addEventListener("click", () => {
    window.sessionHudAPI.openDashboard();
  });

  return row;
}

function createPinButton(pinned) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = pinned ? "pin-btn pinned" : "pin-btn";
  btn.innerHTML = pinned ? PIN_SVG_FILLED : PIN_SVG_OUTLINE;
  const tipKey = pinned ? "sessionHudUnpinTooltip" : "sessionHudPinTooltip";
  btn.title = t(tipKey);
  btn.setAttribute("aria-label", t(tipKey));
  btn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    window.sessionHudAPI.setPinned(!pinned);
  });
  return btn;
}

function render() {
  const sessions = orderedHudSessions(snapshot);
  const currentIds = new Set(sessions.map((session) => session.id));
  for (const sessionId of pendingFolderSessions) {
    if (!currentIds.has(sessionId)) pendingFolderSessions.delete(sessionId);
  }
  if (sessionActionFeedback && !currentIds.has(sessionActionFeedback.sessionId)) {
    if (sessionActionFeedbackTimer) clearTimeout(sessionActionFeedbackTimer);
    sessionActionFeedbackTimer = null;
    sessionActionFeedback = null;
  }
  updateUnread(sessions);
  hudEl.replaceChildren();
  hudEl.classList.add("has-pin");
  // The HUD shows sessions only; account quota now lives in the pet-attached
  // quota ring window (quota-ring.html).
  if (!sessions.length) return;

  const now = Date.now();
  const { expanded, folded } = splitHudLayout(sessions);

  for (const session of expanded) {
    hudEl.appendChild(createRowForSession(session, now));
  }
  if (folded.length > 0) {
    hudEl.appendChild(createFoldedRow(folded.length));
  }

  hudEl.appendChild(createPinButton(snapshot.hudPinned === true));
  updateTallRows();
}

// A title that overflows one line gets a second (clamped) line and a 36px
// row. Measured at rest, single-line, with hover-only details hidden, so the
// result does not flip as the cursor moves. Main sizes the window from the
// reported ids; a resize (width or text scale) re-measures.
let lastReportedTallIds = null;
function updateTallRows() {
  const rows = [...hudEl.querySelectorAll(".row[data-session-id]")];
  hudEl.classList.add("hud-measuring");
  for (const row of rows) row.classList.remove("row-tall");
  const tallIds = [];
  for (const row of rows) {
    const title = row.querySelector(".left > .title");
    if (!title || title.classList.contains("title-tagged-fallback")
      || title.classList.contains("session-inline-feedback")) continue;
    if (title.scrollWidth > title.clientWidth + 1) tallIds.push(row.dataset.sessionId);
  }
  for (const row of rows) {
    if (tallIds.includes(row.dataset.sessionId)) row.classList.add("row-tall");
  }
  hudEl.classList.remove("hud-measuring");
  const key = JSON.stringify(tallIds);
  if (key === lastReportedTallIds) return;
  lastReportedTallIds = key;
  if (window.sessionHudAPI && typeof window.sessionHudAPI.reportTallRows === "function") {
    window.sessionHudAPI.reportTallRows(tallIds);
  }
}

function updateElapsedLabels() {
  const now = Date.now();
  for (const elapsed of document.querySelectorAll(".elapsed[data-updated-at]")) {
    const updatedAt = Number(elapsed.dataset.updatedAt);
    if (!Number.isFinite(updatedAt)) continue;
    elapsed.textContent = formatElapsed(now - updatedAt);
  }
}

async function init() {
  window.sessionHudAPI.onLangChange((payload) => {
    i18nPayload = payload || i18nPayload;
    render();
  });
  window.sessionHudAPI.onSessionSnapshot((nextSnapshot) => {
    snapshot = nextSnapshot || snapshot;
    render();
  });

  i18nPayload = await window.sessionHudAPI.getI18n() || i18nPayload;
  render();
  setInterval(updateElapsedLabels, 1000);
  window.addEventListener("resize", updateTallRows);
}

init().catch((err) => {
  hudEl.textContent = err && err.message ? err.message : String(err);
});

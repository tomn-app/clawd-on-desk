"use strict";

// Blocks idle system sleep while agent work runs. Two things hold it:
//   - any session in progress (the caller's isWorking)
//   - background tasks a Claude turn left running when it stopped. These are
//     kept apart from the session, because its row goes idle and may be removed
//     while the task still runs. The next Stop reports a fresh count; the hold
//     also ends when the Claude process exits or after BACKGROUND_HOLD_MAX_MS,
//     so a dev server left in the background cannot keep the PC awake for good.
// Every hold and release is logged.

const BACKGROUND_HOLD_MAX_MS = 60 * 60 * 1000;
const BACKGROUND_CHECK_MS = 30 * 1000;

function createKeepAwake(options) {
  const { powerSaveBlocker, isEnabled, isWorking, isProcessAlive } = options;
  const nowFn = options.now || Date.now;
  const log = options.log || (() => {});
  const setIntervalImpl = options.setInterval || setInterval;
  const clearIntervalImpl = options.clearInterval || clearInterval;
  const background = new Map(); // session id -> { agentPid, count, until }
  let blockerId = null;
  let timer = null;

  function pruneBackground() {
    const now = nowFn();
    for (const [id, hold] of background) {
      const reason = now >= hold.until ? "time-limit"
        : hold.agentPid && !isProcessAlive(hold.agentPid) ? "process-exit"
          : null;
      if (!reason) continue;
      background.delete(id);
      log(`background end reason=${reason} sid=${id}`);
    }
    if (background.size > 0 && !timer) {
      timer = setIntervalImpl(reconcile, BACKGROUND_CHECK_MS);
      if (timer && typeof timer.unref === "function") timer.unref();
    } else if (background.size === 0 && timer) {
      clearIntervalImpl(timer);
      timer = null;
    }
  }

  function reconcile() {
    try {
      pruneBackground();
      const working = isWorking();
      const shouldBlock = isEnabled() && (working || background.size > 0);
      const active = blockerId !== null && powerSaveBlocker.isStarted(blockerId);
      if (shouldBlock && !active) {
        blockerId = powerSaveBlocker.start("prevent-app-suspension");
        log(`hold working=${working ? 1 : 0} background=${background.size}`);
      } else if (!shouldBlock && active) {
        powerSaveBlocker.stop(blockerId);
        blockerId = null;
        log(`release ${isEnabled() ? "reason=no-work" : "reason=setting-off"}`);
      }
    } catch (err) {
      log(`reconcile failed: ${err && err.message}`);
      console.warn("Clawd: keep-awake reconcile failed:", err);
    }
  }

  function setBackgroundTasks({ sessionId, agentPid = null, count = 0 }) {
    if (count > 0) {
      background.set(sessionId, { agentPid, count, until: nowFn() + BACKGROUND_HOLD_MAX_MS });
      log(`background start tasks=${count} sid=${sessionId}`);
    } else if (background.delete(sessionId)) {
      log(`background end reason=finished sid=${sessionId}`);
    } else {
      return;
    }
    reconcile();
  }

  function dispose() {
    background.clear();
    if (timer) clearIntervalImpl(timer);
    timer = null;
    try {
      if (blockerId !== null && powerSaveBlocker.isStarted(blockerId)) {
        powerSaveBlocker.stop(blockerId);
        log("release reason=quit");
      }
    } catch {}
    blockerId = null;
  }

  return { reconcile, setBackgroundTasks, dispose };
}

module.exports = { BACKGROUND_HOLD_MAX_MS, createKeepAwake };

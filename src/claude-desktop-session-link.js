"use strict";

// Opens the clicked session in Claude Desktop (Code tab) on Windows through the
// app's own link, claude://claude.ai/epitaxy/local_<uuid>. Claude Desktop hands
// this link out itself (its session tools return it), but it is not publicly
// documented. Any miss ends quietly: the window focus that runs alongside stays
// the user-visible result.

const RAW_SESSION_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;
const DESKTOP_SESSION_ID_RE = /^local_[A-Za-z0-9_-]{1,128}$/;
const LINK_PREFIX = "claude://claude.ai/epitaxy/";

function shouldOpenClaudeDesktopSession(session, platform = process.platform) {
  return platform === "win32"
    && !!session
    && session.agentId === "claude-code"
    && session.claudeEntrypoint === "claude-desktop"
    && !session.host
    && !session.wslDistro
    && typeof session.rawSessionId === "string"
    && RAW_SESSION_ID_RE.test(session.rawSessionId);
}

function buildClaudeDesktopSessionLink(desktopSessionId) {
  return typeof desktopSessionId === "string" && DESKTOP_SESSION_ID_RE.test(desktopSessionId)
    ? LINK_PREFIX + desktopSessionId
    : null;
}

function createClaudeDesktopSessionLink(options = {}) {
  const { resolveDesktopSessionId, openExternal } = options;
  const log = typeof options.focusLog === "function" ? options.focusLog : () => {};

  async function openSession(session, sid = "") {
    let reason;
    try {
      const link = buildClaudeDesktopSessionLink(await resolveDesktopSessionId(session && session.rawSessionId));
      if (link) {
        await openExternal(link);
        reason = "opened";
      } else {
        reason = "session-not-found";
      }
    } catch {
      reason = "open-failed";
    }
    log(`focus result branch=claude-desktop-link reason=${reason}${sid ? ` sid=${sid}` : ""}`);
    return reason;
  }

  return { openSession };
}

module.exports = {
  buildClaudeDesktopSessionLink,
  createClaudeDesktopSessionLink,
  shouldOpenClaudeDesktopSession,
};

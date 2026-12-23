"use strict";

// Read-only view of Claude Desktop's own session files. It maps a hook session
// id to Claude Desktop's own id (for its session link), and decides when a
// finished Claude Desktop (Code tab) session may leave the HUD:
//   - archived in Claude Desktop      -> drop it now
//   - finished but not yet viewed     -> keep it past the idle timeout
//   - viewed                          -> normal idle timeout
//
// Undocumented Claude Desktop details this relies on, in
// %APPDATA%\Claude\claude-code-sessions\<account>\<org>\local_*.json:
//   cliSessionId / priorCliSessionIds  the ids Claude Code hooks report
//   isArchived                         archived in the sidebar
//   lastTurnEdgeAt                     last turn start/end
//   lastFocusedAt                      last time the session GAINED focus. It
//                                      is not updated when focus leaves, so a
//                                      session counts as viewed until another
//                                      session's lastFocusedAt (or forever if
//                                      it is still the most recently focused).
//   sessionId                          local_<uuid>, this record's own id
//   spawnedFrom { btw, sessionId }     a /btw side chat and its parent. A side
//                                      chat has no sidebar row of its own: it is
//                                      archived with its parent, and once its
//                                      panel is closed it is never "viewed"
//                                      again, so it must not hold the HUD as
//                                      unread.
// If the files are missing or change shape, getState() returns null and the
// caller keeps its old behavior.

const fs = require("fs");
const path = require("path");

const REFRESH_MIN_INTERVAL_MS = 5000;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const SESSION_FILE_RE = /^local_[A-Za-z0-9_-]+\.json$/;

function getClaudeDesktopSessionsRoot(env = process.env) {
  const appData = env && typeof env.APPDATA === "string" ? env.APPDATA : "";
  return appData ? path.join(appData, "Claude", "claude-code-sessions") : null;
}

async function listSessionFiles(root, fsp) {
  const files = [];
  let level1;
  try { level1 = await fsp.readdir(root, { withFileTypes: true }); } catch { return files; }
  for (const a of level1) {
    if (!a.isDirectory()) continue;
    let level2;
    try { level2 = await fsp.readdir(path.join(root, a.name), { withFileTypes: true }); } catch { continue; }
    for (const b of level2) {
      if (!b.isDirectory()) continue;
      const dir = path.join(root, a.name, b.name);
      let entries;
      try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        if (e.isFile() && SESSION_FILE_RE.test(e.name)) files.push(path.join(dir, e.name));
      }
    }
  }
  return files;
}

function finiteOr0(value) {
  return Number.isFinite(value) ? value : 0;
}

function parseSessionRecord(text) {
  let parsed;
  try { parsed = JSON.parse(text); } catch { return null; }
  if (!parsed || typeof parsed !== "object" || typeof parsed.cliSessionId !== "string") return null;
  const ids = [parsed.cliSessionId];
  if (Array.isArray(parsed.priorCliSessionIds)) {
    for (const id of parsed.priorCliSessionIds) if (typeof id === "string") ids.push(id);
  }
  const spawnedFrom = parsed.spawnedFrom && typeof parsed.spawnedFrom === "object" ? parsed.spawnedFrom : null;
  const isSideChat = !!spawnedFrom && spawnedFrom.btw === true && spawnedFrom.detached !== true;
  return {
    ids,
    sessionId: typeof parsed.sessionId === "string" ? parsed.sessionId : null,
    parentSessionId: isSideChat && typeof spawnedFrom.sessionId === "string" ? spawnedFrom.sessionId : null,
    isSideChat,
    isArchived: parsed.isArchived === true,
    lastFocusedAt: finiteOr0(parsed.lastFocusedAt),
    lastTurnEdgeAt: finiteOr0(parsed.lastTurnEdgeAt),
  };
}

// Pure: given every parsed record, decide unread per record.
function computeUnread(records) {
  const focusTimes = records
    .filter((r) => !r.isArchived)
    .map((r) => r.lastFocusedAt)
    .sort((a, b) => a - b);
  return records.map((r) => {
    if (r.isArchived || !r.lastTurnEdgeAt) return false;
    // Viewed from lastFocusedAt until the next session took focus.
    const next = focusTimes.find((t) => t > r.lastFocusedAt);
    if (next === undefined) return false; // still the most recently focused one
    return r.lastTurnEdgeAt > next;
  });
}

function createClaudeDesktopSessionFiles(options = {}) {
  const fsp = options.fsPromises || fs.promises;
  const env = options.env || process.env;
  const nowFn = typeof options.now === "function" ? options.now : Date.now;
  const fileCache = new Map(); // file -> { mtimeMs, size, record }
  let byId = new Map(); // cli session id -> { archived, unread }
  let desktopIdById = new Map(); // cli session id -> local_<uuid> to open
  let lastRefreshAt = 0;
  let inFlight = null;

  async function doRefresh() {
    const root = getClaudeDesktopSessionsRoot(env);
    if (!root) { byId = new Map(); desktopIdById = new Map(); return; }
    const files = await listSessionFiles(root, fsp);
    const seen = new Set();
    for (const file of files) {
      seen.add(file);
      let stat;
      try { stat = await fsp.stat(file); } catch { continue; }
      const cached = fileCache.get(file);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) continue;
      if (stat.size > MAX_FILE_BYTES) { fileCache.delete(file); continue; }
      let text;
      try { text = await fsp.readFile(file, "utf8"); } catch { continue; }
      const record = parseSessionRecord(text);
      if (record) fileCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, record });
      // A half-written file keeps its previous record until the next change.
    }
    for (const file of [...fileCache.keys()]) if (!seen.has(file)) fileCache.delete(file);

    const records = [...fileCache.values()].map((c) => c.record);
    const unread = computeUnread(records);
    const archivedBySessionId = new Map();
    for (const r of records) if (r.sessionId) archivedBySessionId.set(r.sessionId, r.isArchived);
    const next = new Map();
    const nextDesktopIds = new Map();
    records.forEach((r, i) => {
      const parentArchived = r.parentSessionId ? archivedBySessionId.get(r.parentSessionId) === true : false;
      const state = {
        archived: r.isArchived || parentArchived,
        unread: r.isSideChat ? false : unread[i],
      };
      // The current cliSessionId wins over another file's prior id.
      next.set(r.ids[0], state);
      for (const id of r.ids.slice(1)) if (!next.has(id)) next.set(id, state);
      // A side chat has no page of its own; open its parent.
      const desktopId = r.parentSessionId || r.sessionId;
      if (desktopId) {
        nextDesktopIds.set(r.ids[0], desktopId);
        for (const id of r.ids.slice(1)) if (!nextDesktopIds.has(id)) nextDesktopIds.set(id, desktopId);
      }
    });
    byId = next;
    desktopIdById = nextDesktopIds;
  }

  function refresh({ force = false } = {}) {
    if (inFlight) return inFlight;
    const now = nowFn();
    if (!force && now - lastRefreshAt < REFRESH_MIN_INTERVAL_MS) return Promise.resolve();
    lastRefreshAt = now;
    inFlight = doRefresh().catch(() => {}).finally(() => { inFlight = null; });
    return inFlight;
  }

  // Synchronous, from the last refresh. null = unknown (keep old behavior).
  function getState(rawSessionId) {
    if (typeof rawSessionId !== "string" || !rawSessionId) return null;
    return byId.get(rawSessionId) || null;
  }

  // Claude Desktop's id for a hook session id; null when it has no record.
  async function resolveDesktopSessionId(rawSessionId) {
    if (!desktopIdById.has(rawSessionId)) await refresh({ force: true });
    return desktopIdById.get(rawSessionId) || null;
  }

  return { refresh, getState, resolveDesktopSessionId };
}

module.exports = {
  getClaudeDesktopSessionsRoot,
  createClaudeDesktopSessionFiles,
  parseSessionRecord,
  computeUnread,
};

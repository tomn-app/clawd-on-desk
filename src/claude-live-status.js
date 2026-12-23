"use strict";

// Claude Code's own busy/idle answer, from the documented `claude agents --json`.
// Hooks are silent during a long tool call or a long think, so before the working
// timeout marks such a session idle, stale cleanup asks here whether it is still
// busy. Sessions hosted by Claude Desktop are listed too. Any failure yields
// null, and the caller keeps its plain timeout.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");
const { findClaudeCmd } = require("./launch-claude");

const REFRESH_MIN_INTERVAL_MS = 30 * 1000;
const STATUS_MAX_AGE_MS = 90 * 1000;
const EXEC_TIMEOUT_MS = 10 * 1000;

// Claude Desktop bundles its own CLI at claude-code\<version>\<build>\claude.exe.
function findBundledClaude(env = process.env, fsImpl = fs) {
  if (!env.APPDATA) return null;
  const root = path.join(env.APPDATA, "Claude", "claude-code");
  const list = (dir) => { try { return fsImpl.readdirSync(dir); } catch { return []; } };
  let best = null;
  for (const version of list(root)) {
    for (const build of list(path.join(root, version))) {
      const file = path.join(root, version, build, "claude.exe");
      try {
        const { mtimeMs } = fsImpl.statSync(file);
        if (!best || mtimeMs > best.mtimeMs) best = { file, mtimeMs };
      } catch {}
    }
  }
  return best && best.file;
}

async function findClaude() {
  return (await findClaudeCmd().catch(() => null))
    || (process.platform === "win32" ? findBundledClaude() : null);
}

function parseAgentStatuses(text) {
  const statuses = new Map();
  const parsed = JSON.parse(text);
  if (!Array.isArray(parsed)) throw new Error("unexpected output");
  for (const entry of parsed) {
    if (entry && typeof entry.sessionId === "string" && typeof entry.status === "string") {
      statuses.set(entry.sessionId, entry.status);
    }
  }
  return statuses;
}

function createClaudeLiveStatus(options = {}) {
  const execFileImpl = options.execFile || execFile;
  const find = options.findClaude || findClaude;
  const nowFn = options.now || Date.now;
  const log = options.log || (() => {});
  let statuses = new Map();
  let fetchedAt = -Infinity;
  let lastAttemptAt = -Infinity;
  let bin = null;
  let inFlight = null;

  function run(file) {
    // npm's claude.cmd only starts through a shell; the arguments are constants.
    const shell = /\.(cmd|bat)$/i.test(file);
    return new Promise((resolve, reject) => {
      execFileImpl(shell ? `"${file}"` : file, ["agents", "--json"], {
        cwd: os.homedir(), encoding: "utf8", maxBuffer: 8 * 1024 * 1024,
        shell, timeout: EXEC_TIMEOUT_MS, windowsHide: true,
      }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
    });
  }

  async function doRefresh() {
    try {
      if (!bin) bin = await find();
      if (!bin) throw new Error("claude not found");
      statuses = parseAgentStatuses(await run(bin));
      fetchedAt = nowFn();
    } catch (err) {
      bin = null; // it may have been updated or moved; look again next time
      log(`claude live status failed: ${String(err && (err.code || err.message)).split("\n")[0].slice(0, 120)}`);
    }
  }

  function refresh() {
    if (inFlight) return inFlight;
    if (nowFn() - lastAttemptAt < REFRESH_MIN_INTERVAL_MS) return Promise.resolve();
    lastAttemptAt = nowFn();
    inFlight = doRefresh().finally(() => { inFlight = null; });
    return inFlight;
  }

  // Synchronous, from the last refresh. null = unknown or too old.
  function getStatus(rawSessionId) {
    if (nowFn() - fetchedAt > STATUS_MAX_AGE_MS) return null;
    return statuses.get(rawSessionId) || null;
  }

  return { refresh, getStatus };
}

module.exports = { createClaudeLiveStatus, findBundledClaude, parseAgentStatuses };

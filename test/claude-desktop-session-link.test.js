"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");

const {
  buildClaudeDesktopSessionLink,
  createClaudeDesktopSessionLink,
  shouldOpenClaudeDesktopSession,
} = require("../src/claude-desktop-session-link");

const CLI_ID = "b85c68bd-04d4-4300-a815-3f70dbf15077";
const desktopSession = (overrides = {}) => ({
  agentId: "claude-code", claudeEntrypoint: "claude-desktop", rawSessionId: CLI_ID, ...overrides,
});

describe("shouldOpenClaudeDesktopSession", () => {
  it("accepts only a local Windows Claude Desktop session", () => {
    assert.strictEqual(shouldOpenClaudeDesktopSession(desktopSession(), "win32"), true);
    assert.strictEqual(shouldOpenClaudeDesktopSession(desktopSession(), "darwin"), false);
    for (const over of [
      { claudeEntrypoint: "cli" }, { agentId: "codex" }, { host: "devbox" },
      { wslDistro: "Ubuntu" }, { rawSessionId: "x" }, { rawSessionId: "a b/../c" },
    ]) assert.strictEqual(shouldOpenClaudeDesktopSession(desktopSession(over), "win32"), false);
    assert.strictEqual(shouldOpenClaudeDesktopSession(null, "win32"), false);
  });
});

describe("buildClaudeDesktopSessionLink", () => {
  it("links only a well-formed desktop id", () => {
    assert.strictEqual(buildClaudeDesktopSessionLink("local_ab-1"), "claude://claude.ai/epitaxy/local_ab-1");
    for (const bad of [null, "", "ab-1", "local_", "local_a/../b", "local_a?x=1"]) {
      assert.strictEqual(buildClaudeDesktopSessionLink(bad), null);
    }
  });
});

describe("openSession", () => {
  function setup(resolve, open = async () => {}) {
    const opened = [];
    const logs = [];
    const link = createClaudeDesktopSessionLink({
      resolveDesktopSessionId: resolve,
      openExternal: async (url) => { opened.push(url); await open(url); },
      focusLog: (line) => logs.push(line),
    });
    return { link, opened, logs };
  }

  it("opens the resolved session", async () => {
    const h = setup(async (id) => (id === CLI_ID ? "local_1" : null));
    assert.strictEqual(await h.link.openSession(desktopSession(), "sid1"), "opened");
    assert.deepStrictEqual(h.opened, ["claude://claude.ai/epitaxy/local_1"]);
    assert.deepStrictEqual(h.logs, ["focus result branch=claude-desktop-link reason=opened sid=sid1"]);
  });

  it("ends quietly when the session is unknown or the link fails", async () => {
    const missing = setup(async () => null);
    assert.strictEqual(await missing.link.openSession(desktopSession()), "session-not-found");
    assert.deepStrictEqual(missing.opened, []);
    const broken = setup(async () => "local_1", async () => { throw new Error("no handler"); });
    assert.strictEqual(await broken.link.openSession(desktopSession()), "open-failed");
  });
});

"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createClaudeLiveStatus, findBundledClaude, parseAgentStatuses } = require("../src/claude-live-status");

const OUTPUT = JSON.stringify([
  { sessionId: "aaaaaaaa", kind: "interactive", status: "busy" },
  { sessionId: "bbbbbbbb", kind: "interactive", status: "idle" },
  { sessionId: "cccccccc", kind: "background", state: "blocked" },
]);

function setup({ bin = "C:\\bin\\claude.exe", respond = () => [null, OUTPUT] } = {}) {
  const calls = [];
  const logs = [];
  let now = 1_000_000;
  const live = createClaudeLiveStatus({
    findClaude: async () => bin,
    execFile: (file, args, options, done) => { calls.push({ file, args, options }); setImmediate(() => done(...respond())); },
    now: () => now,
    log: (line) => logs.push(line),
  });
  return { live, calls, logs, tick: (ms) => { now += ms; } };
}

describe("claude live status", () => {
  it("reads busy/idle per session and skips entries without a status", () => {
    assert.deepStrictEqual([...parseAgentStatuses(OUTPUT)], [["aaaaaaaa", "busy"], ["bbbbbbbb", "idle"]]);
    assert.throws(() => parseAgentStatuses("{}"));
  });

  it("throttles calls and drops an old answer", async () => {
    const h = setup();
    assert.strictEqual(h.live.getStatus("aaaaaaaa"), null);
    await h.live.refresh();
    await h.live.refresh();
    assert.strictEqual(h.calls.length, 1);
    assert.deepStrictEqual(h.calls[0].args, ["agents", "--json"]);
    assert.strictEqual(h.calls[0].options.shell, false);
    assert.strictEqual(h.live.getStatus("aaaaaaaa"), "busy");
    assert.strictEqual(h.live.getStatus("missing1"), null);
    h.tick(91_000);
    assert.strictEqual(h.live.getStatus("aaaaaaaa"), null);
    await h.live.refresh();
    assert.strictEqual(h.calls.length, 2);
  });

  it("starts an npm .cmd through a shell with a quoted path", async () => {
    const h = setup({ bin: "C:\\Users\\A B\\npm\\claude.cmd" });
    await h.live.refresh();
    assert.strictEqual(h.calls[0].file, "\"C:\\Users\\A B\\npm\\claude.cmd\"");
    assert.strictEqual(h.calls[0].options.shell, true);
  });

  it("reports unknown when Claude is missing, fails or prints something else", async () => {
    for (const options of [{ bin: null }, { respond: () => [new Error("boom")] }, { respond: () => [null, "nope"] }]) {
      const h = setup(options);
      await h.live.refresh();
      assert.strictEqual(h.live.getStatus("aaaaaaaa"), null);
      assert.strictEqual(h.logs.length, 1);
    }
  });

  it("finds the newest CLI bundled with Claude Desktop", () => {
    const appData = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-bundled-"));
    const make = (version, seconds) => {
      const file = path.join(appData, "Claude", "claude-code", version, "build", "claude.exe");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "");
      fs.utimesSync(file, seconds, seconds);
      return file;
    };
    make("2.1.9", 1000);
    const newest = make("2.1.10", 2000);
    assert.strictEqual(findBundledClaude({ APPDATA: appData }), newest);
    assert.strictEqual(findBundledClaude({}), null);
  });
});

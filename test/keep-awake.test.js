"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");

const { BACKGROUND_HOLD_MAX_MS, createKeepAwake } = require("../src/keep-awake");

function setup() {
  const h = { enabled: true, working: false, alive: true, now: 0, held: false, timer: null, logs: [] };
  h.keepAwake = createKeepAwake({
    powerSaveBlocker: {
      start: (type) => { assert.strictEqual(type, "prevent-app-suspension"); h.held = true; return 0; },
      stop: () => { h.held = false; },
      isStarted: () => h.held,
    },
    isEnabled: () => h.enabled,
    isWorking: () => h.working,
    isProcessAlive: () => h.alive,
    now: () => h.now,
    log: (line) => h.logs.push(line),
    setInterval: (fn) => { h.timer = fn; return 1; },
    clearInterval: () => { h.timer = null; },
  });
  return h;
}

describe("keep-awake", () => {
  it("holds while a session works, and logs each change once", () => {
    const h = setup();
    h.keepAwake.reconcile();
    assert.strictEqual(h.held, false);
    h.working = true;
    h.keepAwake.reconcile();
    h.keepAwake.reconcile();
    assert.strictEqual(h.held, true);
    h.working = false;
    h.keepAwake.reconcile();
    assert.strictEqual(h.held, false);
    assert.deepStrictEqual(h.logs, ["hold working=1 background=0", "release reason=no-work"]);
  });

  it("keeps holding for background tasks until a later Stop reports none", () => {
    const h = setup();
    h.keepAwake.setBackgroundTasks({ sessionId: "s1", agentPid: 5, count: 2 });
    h.keepAwake.reconcile();
    assert.strictEqual(h.held, true);
    h.keepAwake.setBackgroundTasks({ sessionId: "s1", agentPid: 5, count: 0 });
    assert.strictEqual(h.held, false);
    h.keepAwake.reconcile();
    assert.strictEqual(h.timer, null);
  });

  it("lets go by itself when Claude exits or the time limit passes", () => {
    for (const end of [(h) => { h.alive = false; }, (h) => { h.now = BACKGROUND_HOLD_MAX_MS; }]) {
      const h = setup();
      h.keepAwake.setBackgroundTasks({ sessionId: "s1", agentPid: 5, count: 1 });
      h.timer();
      assert.strictEqual(h.held, true);
      end(h);
      h.timer();
      assert.strictEqual(h.held, false);
      assert.strictEqual(h.timer, null);
    }
  });

  it("obeys the setting and releases on quit", () => {
    const h = setup();
    h.working = true;
    h.enabled = false;
    h.keepAwake.setBackgroundTasks({ sessionId: "s1", count: 1 });
    assert.strictEqual(h.held, false);
    h.enabled = true;
    h.keepAwake.reconcile();
    assert.strictEqual(h.held, true);
    h.enabled = false;
    h.keepAwake.reconcile();
    assert.strictEqual(h.held, false);
    h.enabled = true;
    h.keepAwake.reconcile();
    h.keepAwake.dispose();
    assert.strictEqual(h.held, false);
    assert.strictEqual(h.timer, null);
  });
});

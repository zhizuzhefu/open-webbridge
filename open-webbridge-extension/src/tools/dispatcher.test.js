import assert from "node:assert/strict";
import { test } from "node:test";

// Install chrome mock before importing dispatcher.js (cdp.js/dialogs.js/network.js
// register top-level chrome.debugger / chrome.tabs listeners on module load).
globalThis.chrome = {
  runtime: { lastError: null },
  storage: {
    local: {
      async get() {
        return {};
      },
      async set() {},
    },
  },
  tabGroups: {
    async query() {
      return [];
    },
  },
  tabs: {
    onRemoved: { addListener() {} },
    onUpdated: { addListener() {}, removeListener() {} },
    async get(tabId) {
      return { id: tabId, url: "https://example.com/", title: "Example", status: "complete" };
    },
    async reload() {},
  },
  debugger: {
    onEvent: { addListener() {} },
    onDetach: { addListener() {} },
    attach(_d, _v, cb) {
      cb();
    },
    detach(_d, cb) {
      cb();
    },
    getTargets(cb) {
      cb([]);
    },
    sendCommand(_d, _m, _p, cb) {
      cb({});
    },
  },
};

const { dispatch, actionNames } = await import("../dispatcher.js");
const { bindTab } = await import("../sessions.js");

const EXPECTED_ACTIONS = [
  // tabs / sessions
  "navigate",
  "find_tab",
  "list_tabs",
  "list_sessions",
  "activate_tab",
  "close_tab",
  "close_session",
  "go_back",
  "go_forward",
  "reload",
  // reading / waiting
  "snapshot",
  "wait_for",
  "evaluate",
  "frames",
  // interaction
  "click",
  "fill",
  "hover",
  "scroll",
  "press_key",
  "select_option",
  "upload",
  "drag",
  "tap",
  // capture
  "screenshot",
  "save_as_pdf",
  // human <-> AI annotations
  "annotate",
  "annotations",
  // network / console / emulation / downloads / dialogs / cookies / storage
  "network",
  "console",
  "emulate",
  "download",
  "dialog",
  "cookies",
  "storage",
];

test("actionNames includes all existing and new actions", () => {
  const registered = actionNames();
  const registeredSet = new Set(registered);
  assert.equal(registeredSet.size, registered.length, "actionNames should not contain duplicates");

  for (const name of EXPECTED_ACTIONS) {
    assert.ok(registeredSet.has(name), `missing registered action: ${name}`);
  }
  assert.equal(registered.length, EXPECTED_ACTIONS.length);
});

test("dispatch rejects unknown_action with unknown action error", async () => {
  await assert.rejects(
    () => dispatch("unknown_action", {}, "default"),
    /unknown action: unknown_action/,
  );
});

test("dispatch routes newly wired actions to their handlers", async () => {
  const session = "dispatcher-test-session";
  bindTab(session, 8801);

  await assert.rejects(
    () => dispatch("wait_for", {}, session),
    /wait_for requires at least one condition/,
  );

  const consoleRes = await dispatch("console", { cmd: "list" }, session);
  assert.deepEqual(consoleRes, { count: 0, capturing: false, entries: [] });

  await assert.rejects(
    () => dispatch("storage", { type: "invalid" }, session),
    /unknown storage type/,
  );

  await assert.rejects(
    () => dispatch("go_back", {}, session),
    /no previous history entry/,
  );

  await assert.rejects(
    () => dispatch("go_forward", {}, session),
    /no forward history entry/,
  );

  const reloadRes = await dispatch("reload", { timeoutMs: 0 }, session);
  assert.deepEqual(reloadRes, {
    success: true,
    url: "https://example.com/",
    tabId: 8801,
    title: "Example",
  });
});

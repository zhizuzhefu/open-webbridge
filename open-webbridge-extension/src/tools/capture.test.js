import assert from "node:assert/strict";
import { test } from "node:test";

const tabStates = new Map();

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
    async get(tabId) {
      return { id: tabId, url: "https://example.com/", status: "complete", title: "Example" };
    },
    async query() {
      return [];
    },
  },
  debugger: {
    onDetach: { addListener() {} },
    attach(debuggee, version, cb) {
      globalThis.chrome.runtime.lastError = null;
      cb();
    },
    detach(debuggee, cb) {
      globalThis.chrome.runtime.lastError = null;
      cb();
    },
    getTargets(cb) {
      cb([]);
    },
    sendCommand(debuggee, method, params, cb) {
      globalThis.chrome.runtime.lastError = null;
      let state = tabStates.get(debuggee.tabId);
      if (!state) {
        state = { commands: [], metrics: { cssContentSize: { width: 1280.4, height: 3400.2 } } };
        tabStates.set(debuggee.tabId, state);
      }
      state.commands.push({ method, params });

      if (method === "Page.getLayoutMetrics") {
        cb(state.metrics);
        return;
      }
      if (method === "Runtime.evaluate") {
        cb({ result: { objectId: "el-1", subtype: "node" } });
        return;
      }
      if (method === "DOM.getBoxModel") {
        cb({ model: { content: [10, 20, 110, 20, 110, 80, 10, 80] } });
        return;
      }
      if (method === "Page.captureScreenshot") {
        cb({ data: "AQIDBA==" });
        return;
      }
      cb({});
    },
  },
};

const sessionsMod = await import("../sessions.js");
const captureMod = await import("./capture.js");

let nextTabId = 200;
function setupSession(metrics) {
  const tabId = nextTabId++;
  const session = `capture-test-${tabId}`;
  tabStates.set(tabId, {
    commands: [],
    metrics: metrics || { cssContentSize: { width: 1280.4, height: 3400.2 } },
  });
  sessionsMod.bindTab(session, tabId);
  return { tabId, session, state: tabStates.get(tabId) };
}

test("screenshot default behavior omits getLayoutMetrics and sets captureBeyondViewport: false", async () => {
  const { session, state } = setupSession();
  const res = await captureMod.screenshot({}, session);

  assert.deepEqual(res, {
    format: "png",
    dataLength: 8,
    data: "AQIDBA==",
    fullPage: false,
  });
  assert.equal(state.commands.some((c) => c.method === "Page.getLayoutMetrics"), false);
  const shot = state.commands.find((c) => c.method === "Page.captureScreenshot");
  assert.deepEqual(shot.params, { format: "png", captureBeyondViewport: false });
});

test("screenshot fullPage queries layout metrics and sets clip with captureBeyondViewport: true", async () => {
  const { session, state } = setupSession({
    cssContentSize: { width: 1440.2, height: 4200.7 },
  });
  const res = await captureMod.screenshot({ fullPage: true, format: "jpg", quality: 85 }, session);

  assert.deepEqual(res, {
    format: "jpeg",
    dataLength: 8,
    data: "AQIDBA==",
    fullPage: true,
  });
  assert.equal(state.commands.some((c) => c.method === "Page.getLayoutMetrics"), true);
  const shot = state.commands.find((c) => c.method === "Page.captureScreenshot");
  assert.deepEqual(shot.params, {
    format: "jpeg",
    quality: 85,
    captureBeyondViewport: true,
    clip: { x: 0, y: 0, width: 1441, height: 4201, scale: 1 },
  });
});

test("screenshot fullPage falls back to contentSize when cssContentSize is absent", async () => {
  const { session, state } = setupSession({
    contentSize: { width: 1000, height: 2500 },
  });
  const res = await captureMod.screenshot({ fullPage: true }, session);
  assert.equal(res.fullPage, true);
  const shot = state.commands.find((c) => c.method === "Page.captureScreenshot");
  assert.deepEqual(shot.params.clip, { x: 0, y: 0, width: 1000, height: 2500, scale: 1 });
});

test("screenshot selector sets captureBeyondViewport: true and element clip", async () => {
  const { session, state } = setupSession();
  const res = await captureMod.screenshot({ selector: "#box" }, session);
  assert.equal(res.fullPage, false);
  const shot = state.commands.find((c) => c.method === "Page.captureScreenshot");
  assert.equal(shot.params.captureBeyondViewport, true);
  assert.deepEqual(shot.params.clip, { x: 10, y: 20, width: 100, height: 60, scale: 1 });
});

import assert from "node:assert/strict";
import { test } from "node:test";

const tabRegistry = new Map(); // tabId -> { id, url, title, status, history, onGoBack, onGoForward, onReload }
const updatedListeners = new Set();

function emitUpdated(tabId, changeInfo, tab) {
  for (const fn of updatedListeners) {
    fn(tabId, changeInfo, tab);
  }
}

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
    onUpdated: {
      addListener(fn) {
        updatedListeners.add(fn);
      },
      removeListener(fn) {
        updatedListeners.delete(fn);
      },
    },
    async get(tabId) {
      const t = tabRegistry.get(tabId);
      if (!t) throw new Error(`missing tab ${tabId}`);
      if (t.onGet) t.onGet(t);
      return { id: t.id, url: t.url, title: t.title, status: t.status };
    },
    async query() {
      return [];
    },
    async goBack(tabId) {
      const t = tabRegistry.get(tabId);
      if (t.onGoBack) t.onGoBack(t);
    },
    async goForward(tabId) {
      const t = tabRegistry.get(tabId);
      if (t.onGoForward) t.onGoForward(t);
    },
    async reload(tabId, opts) {
      const t = tabRegistry.get(tabId);
      t.reloadOpts = opts;
      if (t.onReload) t.onReload(t, opts);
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
      const t = tabRegistry.get(debuggee.tabId);
      if (method === "Page.getNavigationHistory") {
        cb(t.history);
        return;
      }
      cb({});
    },
  },
};

const sessionsMod = await import("../sessions.js");
const tabsMod = await import("./tabs.js");

let nextTabId = 300;
function setupTab(config) {
  const tabId = nextTabId++;
  const session = `tabs-test-${tabId}`;
  const state = {
    id: tabId,
    url: "https://example.com/page2",
    title: "Page 2",
    status: "complete",
    history: {
      currentIndex: 1,
      entries: [
        { id: 1, url: "https://example.com/page1", title: "Page 1" },
        { id: 2, url: "https://example.com/page2", title: "Page 2" },
      ],
    },
    ...config,
  };
  tabRegistry.set(tabId, state);
  sessionsMod.bindTab(session, tabId);
  return { tabId, session, state };
}

test("go_back throws when at start of navigation history", async () => {
  const { session } = setupTab({
    history: {
      currentIndex: 0,
      entries: [{ id: 1, url: "https://example.com/page1", title: "Page 1" }],
    },
  });
  await assert.rejects(() => tabsMod.go_back({}, session), /history|back/i);
});

test("go_back waits for loading -> complete and returns tab info", async () => {
  let getCount = 0;
  const { tabId, session } = setupTab({
    onGoBack(t) {
      t.status = "loading";
      t.url = "https://example.com/page1";
      t.title = "Page 1";
      getCount = 0;
    },
    onGet(t) {
      getCount++;
      if (t.status === "loading" && getCount >= 2) {
        t.status = "complete";
      }
    },
  });

  const res = await tabsMod.go_back({ timeoutMs: 2000 }, session);
  assert.deepEqual(res, {
    success: true,
    url: "https://example.com/page1",
    tabId,
    title: "Page 1",
  });
  assert.equal(updatedListeners.size, 0);
});

test("go_back handles bfcache instant restore when url changes without loading state", async () => {
  const { tabId, session } = setupTab({
    onGoBack(t) {
      t.url = "https://example.com/page1";
      t.title = "Page 1 (bfcache)";
      t.status = "complete";
    },
  });

  const start = Date.now();
  const res = await tabsMod.go_back({ timeoutMs: 5000 }, session);
  const elapsed = Date.now() - start;

  assert.deepEqual(res, {
    success: true,
    url: "https://example.com/page1",
    tabId,
    title: "Page 1 (bfcache)",
  });
  assert.ok(elapsed < 500, `expected fast bfcache completion, took ${elapsed}ms`);
});

test("go_forward throws at end of history and succeeds otherwise", async () => {
  const { session: sEnd } = setupTab({
    history: {
      currentIndex: 1,
      entries: [
        { id: 1, url: "https://example.com/page1", title: "Page 1" },
        { id: 2, url: "https://example.com/page2", title: "Page 2" },
      ],
    },
  });
  await assert.rejects(() => tabsMod.go_forward({}, sEnd), /history|forward/i);

  const { tabId, session } = setupTab({
    url: "https://example.com/page1",
    title: "Page 1",
    history: {
      currentIndex: 0,
      entries: [
        { id: 1, url: "https://example.com/page1", title: "Page 1" },
        { id: 2, url: "https://example.com/page2", title: "Page 2" },
      ],
    },
    onGoForward(t) {
      t.url = "https://example.com/page2";
      t.title = "Page 2";
      t.status = "complete";
    },
  });

  const res = await tabsMod.go_forward({}, session);
  assert.deepEqual(res, {
    success: true,
    url: "https://example.com/page2",
    tabId,
    title: "Page 2",
  });
});

test("reload forwards ignoreCache and completes via onUpdated", async () => {
  const { tabId, session, state } = setupTab({
    onReload(t) {
      t.status = "loading";
      setTimeout(() => {
        t.status = "complete";
        t.title = "Page 2 Reloaded";
        emitUpdated(t.id, { status: "complete" }, t);
      }, 20);
    },
  });

  const res = await tabsMod.reload({ ignoreCache: true, timeoutMs: 2000 }, session);
  assert.deepEqual(state.reloadOpts, { bypassCache: true });
  assert.deepEqual(res, {
    success: true,
    url: "https://example.com/page2",
    tabId,
    title: "Page 2 Reloaded",
  });
  assert.equal(updatedListeners.size, 0);
});

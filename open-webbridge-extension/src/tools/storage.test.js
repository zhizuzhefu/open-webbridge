import assert from "node:assert/strict";
import { test } from "node:test";
import vm from "node:vm";

const tabs = new Map();
const targetHandlers = new Map();
const cdpCalls = new Map();

function targetKey(debuggee) {
  return debuggee.tabId != null ? `tab:${debuggee.tabId}` : `target:${debuggee.targetId}`;
}

function createFakeStorage({ quotaLimitKeys = Infinity } = {}) {
  const map = new Map();
  return {
    get length() {
      return map.size;
    },
    key(index) {
      return [...map.keys()][index] ?? null;
    },
    getItem(k) {
      const key = String(k);
      return map.has(key) ? map.get(key) : null;
    },
    setItem(k, v) {
      const key = String(k);
      if (!map.has(key) && map.size >= quotaLimitKeys) {
        const err = new Error("Setting the value exceeded the quota.");
        err.name = "QuotaExceededError";
        throw err;
      }
      map.set(key, String(v));
    },
    removeItem(k) {
      map.delete(String(k));
    },
    clear() {
      map.clear();
    },
  };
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
    async get(tabId) {
      const t = tabs.get(tabId);
      if (!t) throw new Error(`missing tab ${tabId}`);
      return t;
    },
  },
  debugger: {
    onDetach: { addListener() {} },
    attach(_debuggee, _version, cb) {
      cb();
    },
    detach(_debuggee, cb) {
      cb();
    },
    getTargets(cb) {
      cb([]);
    },
    sendCommand(debuggee, method, params, cb) {
      const k = targetKey(debuggee);
      if (!cdpCalls.has(k)) cdpCalls.set(k, []);
      cdpCalls.get(k).push({ method, params });
      const handler = targetHandlers.get(k);
      if (!handler) {
        cb({});
        return;
      }
      Promise.resolve(handler(method, params))
        .then((res) => cb(res))
        .catch((err) => {
          globalThis.chrome.runtime.lastError = { message: err.message };
          cb(undefined);
          globalThis.chrome.runtime.lastError = null;
        });
    },
  },
};

const { storage } = await import("./storage.js");
const { bindTab } = await import("../sessions.js");

let nextId = 2000;
function setupStorageCase({ localOpts, sessionOpts, frameId } = {}) {
  const tabId = nextId++;
  const session = `storage-test-${tabId}`;
  tabs.set(tabId, { id: tabId, url: "https://example.com/", title: "Storage" });
  bindTab(session, tabId);

  const key = frameId ? `target:${frameId}` : `tab:${tabId}`;
  const fakeWindow = {
    localStorage: createFakeStorage(localOpts),
    sessionStorage: createFakeStorage(sessionOpts),
  };

  cdpCalls.set(key, []);
  targetHandlers.set(key, (method, params) => {
    if (method === "Runtime.enable" || method === "Page.enable") return {};
    if (method === "Runtime.evaluate") {
      try {
        const raw = vm.runInNewContext(params.expression, { window: fakeWindow });
        const value = raw === undefined ? undefined : JSON.parse(JSON.stringify(raw));
        return { result: { type: typeof value, value } };
      } catch (err) {
        return {
          exceptionDetails: {
            text: err.message,
            exception: { description: `${err.name}: ${err.message}` },
          },
        };
      }
    }
    throw new Error(`unexpected method ${method}`);
  });

  return { tabId, session, fakeWindow, calls: cdpCalls.get(key) };
}

test("storage defaults to local + get, handles existing and missing keys", async () => {
  const { session, fakeWindow } = setupStorageCase();
  fakeWindow.localStorage.setItem("theme", "dark");

  const hit = await storage({ key: "theme" }, session);
  assert.deepEqual(hit, { type: "local", key: "theme", exists: true, value: "dark" });

  const miss = await storage({ key: "absent" }, session);
  assert.deepEqual(miss, { type: "local", key: "absent", exists: false, value: null });
});

test("storage set validates key/value and stores strings and JSON values", async () => {
  const { session } = setupStorageCase();

  await assert.rejects(() => storage({ cmd: "set", value: "x" }, session), /key/i);
  await assert.rejects(() => storage({ cmd: "set", key: " ", value: "x" }, session), /key/i);
  await assert.rejects(() => storage({ cmd: "set", key: "k" }, session), /value/i);
  await assert.rejects(() => storage({ cmd: "set", key: "k", value: null }, session), /value/i);

  const s1 = await storage({ cmd: "set", key: "token", value: "abc" }, session);
  assert.equal(s1.success, true);
  assert.equal(s1.type, "local");
  assert.equal(s1.key, "token");

  const s2 = await storage({ cmd: "set", key: "count", value: 0 }, session);
  assert.equal(s2.success, true);
  assert.deepEqual(await storage({ key: "count" }, session), {
    type: "local",
    key: "count",
    exists: true,
    value: "0",
  });

  const s3 = await storage({ cmd: "set", key: "empty", value: "" }, session);
  assert.equal(s3.success, true);
  assert.deepEqual(await storage({ key: "empty" }, session), {
    type: "local",
    key: "empty",
    exists: true,
    value: "",
  });

  const s4 = await storage({ cmd: "set", key: "obj", value: { ok: true } }, session);
  assert.equal(s4.success, true);
  assert.deepEqual(await storage({ key: "obj" }, session), {
    type: "local",
    key: "obj",
    exists: true,
    value: '{"ok":true}',
  });
});

test("storage set handles QuotaExceededError cleanly", async () => {
  const { session } = setupStorageCase({ localOpts: { quotaLimitKeys: 1 } });
  await storage({ cmd: "set", key: "k1", value: "v1" }, session);

  await assert.rejects(
    () => storage({ cmd: "set", key: "k2", value: "v2" }, session),
    /QuotaExceededError/i,
  );
});

test("storage list (and get without key) supports prefix and filter", async () => {
  const { session, fakeWindow } = setupStorageCase();
  fakeWindow.localStorage.setItem("auth_token", "t1");
  fakeWindow.localStorage.setItem("auth_user", "alice");
  fakeWindow.localStorage.setItem("prefs_theme", "light");

  // get without key behaves like list
  const all = await storage({ cmd: "get" }, session);
  assert.deepEqual(all, {
    type: "local",
    count: 3,
    items: [
      { key: "auth_token", value: "t1" },
      { key: "auth_user", value: "alice" },
      { key: "prefs_theme", value: "light" },
    ],
  });

  const byPrefix = await storage({ cmd: "list", prefix: "auth_" }, session);
  assert.equal(byPrefix.count, 2);
  assert.deepEqual(
    byPrefix.items.map((i) => i.key),
    ["auth_token", "auth_user"],
  );

  const byFilter = await storage({ cmd: "list", filter: "THEME" }, session);
  assert.equal(byFilter.count, 1);
  assert.equal(byFilter.items[0].key, "prefs_theme");
});

test("storage isolates sessionStorage from localStorage", async () => {
  const { session } = setupStorageCase();
  await storage({ cmd: "set", type: "local", key: "k", value: "local-v" }, session);
  await storage({ cmd: "set", type: "session", key: "k", value: "session-v" }, session);

  assert.equal((await storage({ type: "local", key: "k" }, session)).value, "local-v");
  assert.equal((await storage({ type: "session", key: "k" }, session)).value, "session-v");
});

test("storage delete and remove return existed flag and validate key", async () => {
  const { session } = setupStorageCase();
  await assert.rejects(() => storage({ cmd: "delete" }, session), /key/i);
  await assert.rejects(() => storage({ cmd: "remove", key: "" }, session), /key/i);

  await storage({ cmd: "set", key: "temp", value: "123" }, session);
  assert.deepEqual(await storage({ cmd: "delete", key: "temp" }, session), {
    success: true,
    type: "local",
    key: "temp",
    existed: true,
  });
  assert.deepEqual(await storage({ cmd: "remove", key: "temp" }, session), {
    success: true,
    type: "local",
    key: "temp",
    existed: false,
  });
});

test("storage clear supports full clear and prefix-scoped clear", async () => {
  const { session, fakeWindow } = setupStorageCase();
  fakeWindow.localStorage.setItem("cache:a", "1");
  fakeWindow.localStorage.setItem("cache:b", "2");
  fakeWindow.localStorage.setItem("keep:c", "3");

  const partial = await storage({ cmd: "clear", prefix: "cache:" }, session);
  assert.deepEqual(partial, { success: true, type: "local", cleared: 2 });
  assert.equal(fakeWindow.localStorage.length, 1);
  assert.equal(fakeWindow.localStorage.getItem("keep:c"), "3");

  const full = await storage({ cmd: "clear" }, session);
  assert.deepEqual(full, { success: true, type: "local", cleared: 1 });
  assert.equal(fakeWindow.localStorage.length, 0);
});

test("storage routes CDP calls to frame targetId when frame is specified", async () => {
  const frameId = "IFRAME_TARGET_99";
  const { session, calls } = setupStorageCase({ frameId });

  await storage({ cmd: "set", key: "fk", value: "fv", frame: frameId }, session);
  const got = await storage({ key: "fk", frame: frameId }, session);

  assert.deepEqual(got, { type: "local", key: "fk", exists: true, value: "fv" });
  assert.equal(calls.some((c) => c.method === "Runtime.evaluate"), true);
});

test("storage rejects invalid type or cmd", async () => {
  const { session } = setupStorageCase();
  await assert.rejects(() => storage({ type: "indexeddb" }, session), /storage type/i);
  await assert.rejects(() => storage({ cmd: "unknown" }, session), /storage cmd/i);
});

test("storage surfaces Runtime.evaluate exceptionDetails errors", async () => {
  const tabId = nextId++;
  const session = `storage-exc-${tabId}`;
  tabs.set(tabId, { id: tabId, url: "about:blank", title: "Opaque" });
  bindTab(session, tabId);
  targetHandlers.set(`tab:${tabId}`, (method) => {
    if (method === "Runtime.enable" || method === "Page.enable") return {};
    if (method === "Runtime.evaluate") {
      return {
        exceptionDetails: {
          text: "Uncaught",
          exception: { description: "SecurityError: Failed to read the 'localStorage' property from 'Window'" },
        },
      };
    }
    return {};
  });

  await assert.rejects(() => storage({ key: "a" }, session), /SecurityError/);
});

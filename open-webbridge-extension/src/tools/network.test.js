import assert from "node:assert/strict";
import { test } from "node:test";

// Install globalThis.chrome mock BEFORE importing modules that depend on cdp.js.
const eventListeners = [];
const detachListeners = [];
const tabRemovedListeners = [];
const sentCommands = []; // { tabId, method, params }
const tabCommandHandlers = new Map(); // tabId -> (method, params) => any

function resetMockForTab(tabId, handler) {
  if (handler) tabCommandHandlers.set(tabId, handler);
  else tabCommandHandlers.delete(tabId);
}

function commandsForTab(tabId, method) {
  return sentCommands.filter((c) => c.tabId === tabId && (!method || c.method === method));
}

function emitDebuggerEvent(tabId, method, params) {
  for (const fn of eventListeners) {
    fn({ tabId }, method, params);
  }
}

function emitDebuggerDetach(tabId) {
  for (const fn of detachListeners) {
    fn({ tabId });
  }
}

function flushAsync() {
  return new Promise((resolve) => setTimeout(resolve, 15));
}

globalThis.chrome = {
  runtime: { lastError: null },
  tabs: {
    onRemoved: {
      addListener(fn) {
        tabRemovedListeners.push(fn);
      },
    },
  },
  debugger: {
    onEvent: {
      addListener(fn) {
        eventListeners.push(fn);
      },
    },
    onDetach: {
      addListener(fn) {
        detachListeners.push(fn);
      },
    },
    attach(debuggee, version, callback) {
      callback();
    },
    detach(debuggee, callback) {
      callback();
    },
    getTargets(callback) {
      callback([]);
    },
    sendCommand(debuggee, method, params, callback) {
      const tabId = debuggee && debuggee.tabId;
      sentCommands.push({ tabId, method, params });
      const handler = tabCommandHandlers.get(tabId);
      if (!handler) {
        callback({});
        return;
      }
      Promise.resolve()
        .then(() => handler(method, params))
        .then(
          (res) => {
            globalThis.chrome.runtime.lastError = null;
            callback(res ?? {});
          },
          (err) => {
            globalThis.chrome.runtime.lastError = { message: err?.message || String(err) };
            callback(undefined);
            globalThis.chrome.runtime.lastError = null;
          }
        );
    },
  },
};

const { bindTab } = await import("../sessions.js");
const { network, cleanupTab } = await import("./network.js");

let nextId = 1000;
function newSessionContext(name, handler) {
  const tabId = nextId++;
  const session = `${name}-${tabId}`;
  bindTab(session, tabId);
  resetMockForTab(tabId, handler);
  return { tabId, session };
}

test("network capture records headers, ExtraInfo merge, timing, encodedDataLength, and compact list", async () => {
  const { tabId, session } = newSessionContext("net-full", (method) => {
    if (method === "Network.getResponseBody") {
      return { body: '{"ok":true}', base64Encoded: false };
    }
    return {};
  });

  const startRes = await network({ cmd: "start" }, session);
  assert.equal(startRes.success, true);
  assert.equal(startRes.capturing, true);

  emitDebuggerEvent(tabId, "Network.requestWillBeSent", {
    requestId: "req-1",
    type: "XHR",
    timestamp: 100.0,
    wallTime: 1700000000,
    request: {
      url: "https://example.com/api/items",
      method: "GET",
      headers: { Accept: "application/json" },
      hasPostData: false,
    },
  });

  emitDebuggerEvent(tabId, "Network.requestWillBeSentExtraInfo", {
    requestId: "req-1",
    headers: { Cookie: "sid=abc", "X-Trace": "t1" },
  });

  emitDebuggerEvent(tabId, "Network.responseReceived", {
    requestId: "req-1",
    type: "XHR",
    timestamp: 100.1,
    response: {
      status: 200,
      mimeType: "application/json",
      headers: { "Content-Type": "application/json" },
      fromDiskCache: false,
      fromServiceWorker: true,
      timing: { receiveHeadersEnd: 22.5 },
      responseTime: 1700000000100,
    },
  });

  emitDebuggerEvent(tabId, "Network.responseReceivedExtraInfo", {
    requestId: "req-1",
    statusCode: 200,
    headers: { "Set-Cookie": "a=1" },
  });

  emitDebuggerEvent(tabId, "Network.loadingFinished", {
    requestId: "req-1",
    timestamp: 100.25,
    encodedDataLength: 1024,
  });

  const listRes = await network({ cmd: "list", filter: "items" }, session);
  assert.equal(listRes.count, 1);
  assert.deepEqual(listRes.requests[0], {
    requestId: "req-1",
    url: "https://example.com/api/items",
    method: "GET",
    type: "XHR",
    status: 200,
    mimeType: "application/json",
    durationMs: 250,
    encodedDataLength: 1024,
    failed: false,
    errorText: null,
    hasPostData: false,
  });

  const detailRes = await network({ cmd: "detail", requestId: "req-1" }, session);
  assert.deepEqual(detailRes.requestHeaders, {
    Accept: "application/json",
    Cookie: "sid=abc",
    "X-Trace": "t1",
  });
  assert.deepEqual(detailRes.responseHeaders, {
    "Content-Type": "application/json",
    "Set-Cookie": "a=1",
  });
  assert.equal(detailRes.fromDiskCache, false);
  assert.equal(detailRes.fromServiceWorker, true);
  assert.deepEqual(detailRes.timing, { receiveHeadersEnd: 22.5 });
  assert.equal(detailRes.responseTime, 1700000000100);
  assert.equal(detailRes.encodedDataLength, 1024);
  assert.equal(detailRes.durationMs, 250);
  assert.equal(detailRes.completed, true);
  assert.equal(detailRes.body, '{"ok":true}');
  assert.equal(detailRes.base64Encoded, false);
});

test("network detail falls back to Network.getRequestPostData when hasPostData && !postData", async () => {
  const { tabId, session } = newSessionContext("net-post", (method, params) => {
    if (method === "Network.getResponseBody") {
      return { body: '{"created":true}', base64Encoded: false };
    }
    if (method === "Network.getRequestPostData" && params.requestId === "req-post") {
      return { postData: '{"name":"alice"}' };
    }
    return {};
  });

  await network({ cmd: "start" }, session);

  emitDebuggerEvent(tabId, "Network.requestWillBeSent", {
    requestId: "req-post",
    type: "Fetch",
    timestamp: 10.0,
    request: {
      url: "https://example.com/api/users",
      method: "POST",
      headers: { "Content-Type": "application/json" },
      hasPostData: true,
    },
  });

  emitDebuggerEvent(tabId, "Network.responseReceived", {
    requestId: "req-post",
    timestamp: 10.05,
    response: { status: 201, mimeType: "application/json", headers: {} },
  });

  emitDebuggerEvent(tabId, "Network.loadingFinished", {
    requestId: "req-post",
    timestamp: 10.1,
    encodedDataLength: 64,
  });

  const detailRes = await network({ cmd: "detail", requestId: "req-post" }, session);
  assert.equal(detailRes.hasPostData, true);
  assert.equal(detailRes.requestBody, '{"name":"alice"}');
  assert.equal(commandsForTab(tabId, "Network.getRequestPostData").length, 1);
});

test("network loadingFailed records error metadata and detail catches getResponseBody failure", async () => {
  const { tabId, session } = newSessionContext("net-fail", (method) => {
    if (method === "Network.getResponseBody") {
      throw new Error("No resource with given identifier found");
    }
    return {};
  });

  await network({ cmd: "start" }, session);

  emitDebuggerEvent(tabId, "Network.requestWillBeSent", {
    requestId: "req-fail",
    type: "XHR",
    timestamp: 200.0,
    request: {
      url: "https://example.com/api/broken",
      method: "GET",
      headers: {},
    },
  });

  emitDebuggerEvent(tabId, "Network.loadingFailed", {
    requestId: "req-fail",
    timestamp: 200.08,
    errorText: "net::ERR_CONNECTION_REFUSED",
    canceled: false,
    blockedReason: "other",
  });

  const listRes = await network({ cmd: "list" }, session);
  assert.equal(listRes.requests[0].failed, true);
  assert.equal(listRes.requests[0].errorText, "net::ERR_CONNECTION_REFUSED");
  assert.equal(listRes.requests[0].durationMs, 80);

  const detailRes = await network({ cmd: "detail", requestId: "req-fail" }, session);
  assert.equal(detailRes.failed, true);
  assert.equal(detailRes.errorText, "net::ERR_CONNECTION_REFUSED");
  assert.equal(detailRes.canceled, false);
  assert.equal(detailRes.blockedReason, "other");
  assert.equal(detailRes.body, null);
  assert.match(detailRes.bodyError, /No resource with given identifier found/);
});

test("network mock encodes UTF-8 Chinese/Unicode JSON body to base64 and sets JSON Content-Type", async () => {
  const { tabId, session } = newSessionContext("fetch-mock");

  const mockRes = await network(
    {
      cmd: "mock",
      urlPattern: "/api/greeting",
      method: "POST",
      status: 201,
      body: { message: "你好，世界", ok: true },
    },
    session
  );
  assert.equal(mockRes.success, true);

  const enableCalls = commandsForTab(tabId, "Fetch.enable");
  assert.equal(enableCalls.length, 1);
  assert.deepEqual(enableCalls[0].params, {
    patterns: [{ urlPattern: "*/api/greeting*" }],
  });

  const routesRes = await network({ cmd: "routes" }, session);
  assert.equal(routesRes.count, 1);

  // Matching method + URL -> Fetch.fulfillRequest
  emitDebuggerEvent(tabId, "Fetch.requestPaused", {
    requestId: "pause-1",
    resourceType: "Fetch",
    request: { url: "https://example.com/api/greeting?lang=zh", method: "POST" },
  });
  await flushAsync();

  const fulfillCalls = commandsForTab(tabId, "Fetch.fulfillRequest");
  assert.equal(fulfillCalls.length, 1);
  assert.equal(fulfillCalls[0].params.requestId, "pause-1");
  assert.equal(fulfillCalls[0].params.responseCode, 201);
  assert.ok(
    fulfillCalls[0].params.responseHeaders.some(
      (h) => h.name.toLowerCase() === "content-type" && h.value.includes("application/json")
    )
  );
  const decoded = Buffer.from(fulfillCalls[0].params.body, "base64").toString("utf8");
  assert.equal(decoded, '{"message":"你好，世界","ok":true}');

  // Non-matching method -> Fetch.continueRequest
  emitDebuggerEvent(tabId, "Fetch.requestPaused", {
    requestId: "pause-2",
    resourceType: "Fetch",
    request: { url: "https://example.com/api/greeting", method: "GET" },
  });
  await flushAsync();

  const contCalls = commandsForTab(tabId, "Fetch.continueRequest");
  assert.equal(contCalls.length, 1);
  assert.equal(contCalls[0].params.requestId, "pause-2");
});

test("network route/abort matches first rule, calls failRequest/continueRequest, and unroute triggers Fetch.disable", async () => {
  const { tabId, session } = newSessionContext("fetch-abort-unroute");

  await network({ cmd: "route", urlPattern: "/api/allow", action: "continue" }, session);
  await network({ cmd: "abort", urlPattern: "/api/*", resourceType: "XHR" }, session);

  emitDebuggerEvent(tabId, "Fetch.requestPaused", {
    requestId: "p-allow",
    resourceType: "XHR",
    request: { url: "https://example.com/api/allow", method: "GET" },
  });
  emitDebuggerEvent(tabId, "Fetch.requestPaused", {
    requestId: "p-block",
    resourceType: "XHR",
    request: { url: "https://example.com/api/secret", method: "GET" },
  });
  await flushAsync();

  const contCalls = commandsForTab(tabId, "Fetch.continueRequest");
  assert.equal(contCalls.length, 1);
  assert.equal(contCalls[0].params.requestId, "p-allow");

  const failCalls = commandsForTab(tabId, "Fetch.failRequest");
  assert.equal(failCalls.length, 1);
  assert.equal(failCalls[0].params.requestId, "p-block");
  assert.equal(failCalls[0].params.errorReason, "BlockedByClient");

  // Unroute single pattern -> still 1 route left, no Fetch.disable yet
  const unrouteOne = await network({ cmd: "unroute", urlPattern: "/api/allow" }, session);
  assert.equal(unrouteOne.success, true);
  assert.equal(commandsForTab(tabId, "Fetch.disable").length, 0);

  // Unroute all -> clears remaining route and calls Fetch.disable
  const unrouteAll = await network({ cmd: "unroute" }, session);
  assert.equal(unrouteAll.success, true);
  assert.equal(commandsForTab(tabId, "Fetch.disable").length, 1);
  const routesRes = await network({ cmd: "routes" }, session);
  assert.equal(routesRes.count, 0);
});

test("Fetch.requestPaused exception falls back to Fetch.continueRequest to prevent hung requests", async () => {
  const { tabId, session } = newSessionContext("fetch-fallback", (method) => {
    if (method === "Fetch.fulfillRequest") {
      throw new Error("simulated fulfill failure");
    }
    return {};
  });

  await network({ cmd: "mock", urlPattern: "/api/boom", body: "ok" }, session);

  emitDebuggerEvent(tabId, "Fetch.requestPaused", {
    requestId: "p-err",
    resourceType: "Fetch",
    request: { url: "https://example.com/api/boom", method: "GET" },
  });
  await flushAsync();

  const contCalls = commandsForTab(tabId, "Fetch.continueRequest");
  assert.equal(contCalls.length, 1);
  assert.equal(contCalls[0].params.requestId, "p-err");

  // Also test synchronous serialization error (circular object)
  const circular = {};
  circular.self = circular;
  await network({ cmd: "mock", urlPattern: "/api/circular", body: circular }, session);
  emitDebuggerEvent(tabId, "Fetch.requestPaused", {
    requestId: "p-circ",
    resourceType: "Fetch",
    request: { url: "https://example.com/api/circular", method: "GET" },
  });
  await flushAsync();

  const contCallsAfter = commandsForTab(tabId, "Fetch.continueRequest");
  assert.equal(contCallsAfter.length, 2);
  assert.equal(contCallsAfter[1].params.requestId, "p-circ");
});

test("debugger detach and cleanupTab clear routes and capture buffers", async () => {
  const { tabId: tabA, session: sessA } = newSessionContext("cleanup-detach");
  await network({ cmd: "start" }, sessA);
  await network({ cmd: "mock", urlPattern: "*", body: "hi" }, sessA);
  emitDebuggerEvent(tabA, "Network.requestWillBeSent", {
    requestId: "r1",
    request: { url: "https://example.com/", method: "GET" },
  });

  emitDebuggerDetach(tabA);
  assert.equal((await network({ cmd: "routes" }, sessA)).count, 0);
  assert.equal((await network({ cmd: "list" }, sessA)).count, 0);

  const { tabId: tabB, session: sessB } = newSessionContext("cleanup-fn");
  await network({ cmd: "mock", urlPattern: "*", body: "hi" }, sessB);
  cleanupTab(tabB);
  assert.equal((await network({ cmd: "routes" }, sessB)).count, 0);

  const { tabId: tabC, session: sessC } = newSessionContext("cleanup-tab-removed");
  await network({ cmd: "mock", urlPattern: "*", body: "hi" }, sessC);
  for (const fn of tabRemovedListeners) fn(tabC);
  assert.equal((await network({ cmd: "routes" }, sessC)).count, 0);
});

test("network capture handles early ExtraInfo, >20000 char postData truncation, and stop", async () => {
  const { tabId, session } = newSessionContext("net-edge", (method) => {
    if (method === "Network.getResponseBody") {
      return { body: "abc", base64Encoded: false };
    }
    return {};
  });

  await network({ cmd: "start" }, session);

  // ExtraInfo arrives before requestWillBeSent
  emitDebuggerEvent(tabId, "Network.requestWillBeSentExtraInfo", {
    requestId: "req-early",
    headers: { Cookie: "early=1" },
  });

  const longPost = "x".repeat(20500);
  emitDebuggerEvent(tabId, "Network.requestWillBeSent", {
    requestId: "req-early",
    type: "XHR",
    timestamp: 50.0,
    request: {
      url: "https://example.com/api/upload",
      method: "POST",
      headers: { "X-Init": "1" },
      hasPostData: true,
      postData: longPost,
    },
  });

  const detailRes = await network({ cmd: "detail", requestId: "req-early" }, session);
  assert.deepEqual(detailRes.requestHeaders, { "X-Init": "1", Cookie: "early=1" });
  assert.equal(detailRes.postData.endsWith("…(truncated)"), true);
  assert.equal(detailRes.postData.length, 20000 + "…(truncated)".length);
  assert.equal(detailRes.requestBody, detailRes.postData);
  assert.equal(commandsForTab(tabId, "Network.getRequestPostData").length, 0);

  // Stop capturing ignores subsequent events
  const stopRes = await network({ cmd: "stop" }, session);
  assert.equal(stopRes.capturing, false);
  emitDebuggerEvent(tabId, "Network.requestWillBeSent", {
    requestId: "req-ignored",
    request: { url: "https://example.com/ignored", method: "GET" },
  });
  assert.equal((await network({ cmd: "list" }, session)).count, 1);
});

test("network mock supports plain-text Chinese string body, custom headers, and resourceType filter", async () => {
  const { tabId, session } = newSessionContext("fetch-text-restype");

  await network(
    {
      cmd: "mock",
      urlPattern: "example.com/text",
      resourceType: "Fetch",
      headers: { "X-Custom": "v1" },
      contentType: "text/plain; charset=utf-8",
      body: "你好，纯文本！",
    },
    session
  );

  // Non-matching resourceType -> continueRequest
  emitDebuggerEvent(tabId, "Fetch.requestPaused", {
    requestId: "p-img",
    resourceType: "Image",
    request: { url: "https://example.com/text", method: "GET" },
  });
  // Matching resourceType -> fulfillRequest
  emitDebuggerEvent(tabId, "Fetch.requestPaused", {
    requestId: "p-fetch",
    resourceType: "Fetch",
    request: { url: "https://example.com/text", method: "GET" },
  });
  await flushAsync();

  const cont = commandsForTab(tabId, "Fetch.continueRequest");
  assert.equal(cont.length, 1);
  assert.equal(cont[0].params.requestId, "p-img");

  const fulfill = commandsForTab(tabId, "Fetch.fulfillRequest");
  assert.equal(fulfill.length, 1);
  assert.equal(fulfill[0].params.requestId, "p-fetch");
  assert.deepEqual(fulfill[0].params.responseHeaders, [
    { name: "X-Custom", value: "v1" },
    { name: "Content-Type", value: "text/plain; charset=utf-8" },
  ]);
  assert.equal(Buffer.from(fulfill[0].params.body, "base64").toString("utf8"), "你好，纯文本！");
});

import assert from "node:assert/strict";
import { test } from "node:test";

const sent = [];
const eventListeners = [];
const detachListeners = [];

globalThis.chrome = {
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
      return { id: tabId, url: "https://example.com", title: "Example" };
    },
    async query() {
      return [];
    },
  },
  debugger: {
    attach(_debuggee, _version, cb) {
      cb();
    },
    detach(_debuggee, cb) {
      cb();
    },
    sendCommand(debuggee, method, params, cb) {
      sent.push({ debuggee, method, params });
      cb({});
    },
    getTargets(cb) {
      cb([]);
    },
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
  },
  runtime: { lastError: null },
};

const sessions = await import("../sessions.js");
const mod = await import("./console.js");
const consoleTool = mod.console;

function emitEvent(source, method, params) {
  for (const fn of eventListeners) fn(source, method, params);
}

function emitDetach(source, reason = "canceled_by_user") {
  for (const fn of detachListeners) fn(source, reason);
}

let nextTabId = 100;
function newSessionTab(tag) {
  const tabId = ++nextTabId;
  const sessionName = `sess-${tag}-${tabId}`;
  sessions.bindTab(sessionName, tabId);
  return { tabId, sessionName };
}

test("formatRemoteObjects serializes primitives, previews, descriptions and truncates at 2000 chars", () => {
  const { formatRemoteObjects } = mod;

  assert.equal(formatRemoteObjects([]), "");
  assert.equal(
    formatRemoteObjects([
      { type: "string", value: "hello" },
      { type: "number", value: 42 },
      { type: "boolean", value: true },
      { type: "object", subtype: "null", value: null },
      { type: "undefined" },
      { type: "number", unserializableValue: "NaN" },
    ]),
    "hello 42 true null undefined NaN"
  );

  assert.equal(
    formatRemoteObjects([
      {
        type: "object",
        description: "Object",
        preview: {
          type: "object",
          overflow: true,
          properties: [
            { name: "a", type: "number", value: "1" },
            { name: "b", type: "string", value: "x" },
          ],
        },
      },
      {
        type: "object",
        subtype: "array",
        description: "Array(2)",
        preview: {
          type: "object",
          subtype: "array",
          overflow: false,
          properties: [
            { name: "0", type: "number", value: "10" },
            { name: "1", type: "string", value: "hi" },
          ],
        },
      },
      {
        type: "object",
        subtype: "error",
        description: "Error: boom\n    at test.js:1:1",
      },
    ]),
    '{a: 1, b: "x", …} [10, "hi"] Error: boom\n    at test.js:1:1'
  );

  const longStr = "x".repeat(2500);
  const formatted = formatRemoteObjects([{ type: "string", value: longStr }]);
  assert.equal(formatted.length, 2000);
  assert.ok(formatted.endsWith("…"));
});

test("console start, warning->warn normalization, exceptionThrown, Log.entryAdded, truncation, and stop", async () => {
  const { tabId, sessionName } = newSessionTab("collect");

  // Default cmd before start returns empty non-capturing list
  const before = await consoleTool({}, sessionName);
  assert.deepEqual(before, { count: 0, capturing: false, entries: [] });

  const started = await consoleTool({ cmd: "start" }, sessionName);
  assert.deepEqual(started, { success: true, capturing: true });
  assert.ok(sent.some((c) => c.debuggee.tabId === tabId && c.method === "Runtime.enable"));
  assert.ok(sent.some((c) => c.debuggee.tabId === tabId && c.method === "Log.enable"));

  // Runtime.consoleAPICalled with warning -> warn
  emitEvent({ tabId }, "Runtime.consoleAPICalled", {
    type: "warning",
    timestamp: 1000,
    args: [{ type: "string", value: "deprecated api" }, { type: "number", value: 2 }],
    stackTrace: {
      callFrames: [{ url: "https://example.com/app.js", lineNumber: 12, columnNumber: 4 }],
    },
  });

  // Runtime.exceptionThrown
  emitEvent({ tabId }, "Runtime.exceptionThrown", {
    timestamp: 1001,
    exceptionDetails: {
      text: "Uncaught",
      url: "https://example.com/crash.js",
      lineNumber: 99,
      columnNumber: 7,
      exception: {
        type: "object",
        subtype: "error",
        description: "TypeError: cannot read foo",
      },
    },
  });

  // Log.entryAdded with warning -> warn
  emitEvent({ tabId }, "Log.entryAdded", {
    entry: {
      source: "network",
      level: "warning",
      text: "Failed to load resource: 404",
      timestamp: 1002,
      url: "https://example.com/missing.png",
      lineNumber: 0,
    },
  });

  // Oversized Log.entryAdded is truncated to 2000 chars
  emitEvent({ tabId }, "Log.entryAdded", {
    entry: {
      source: "other",
      level: "error",
      text: "z".repeat(2500),
      timestamp: 1003,
    },
  });

  const listed = await consoleTool({ cmd: "list" }, sessionName);
  assert.equal(listed.capturing, true);
  assert.equal(listed.count, 4);
  assert.equal(listed.entries.length, 4);

  assert.equal(listed.entries[0].level, "warn");
  assert.equal(listed.entries[0].source, "console");
  assert.equal(listed.entries[0].text, "deprecated api 2");
  assert.equal(listed.entries[0].url, "https://example.com/app.js");
  assert.equal(listed.entries[0].lineNumber, 12);

  assert.equal(listed.entries[1].level, "error");
  assert.equal(listed.entries[1].source, "exception");
  assert.equal(listed.entries[1].text, "TypeError: cannot read foo");
  assert.equal(listed.entries[1].url, "https://example.com/crash.js");
  assert.equal(listed.entries[1].lineNumber, 99);
  assert.equal(listed.entries[1].columnNumber, 7);

  assert.equal(listed.entries[2].level, "warn");
  assert.equal(listed.entries[2].source, "log");
  assert.equal(listed.entries[2].logSource, "network");
  assert.equal(listed.entries[2].text, "Failed to load resource: 404");

  assert.equal(listed.entries[3].level, "error");
  assert.equal(listed.entries[3].text.length, 2000);

  // Stop ignores further events
  const stopped = await consoleTool({ cmd: "stop" }, sessionName);
  assert.deepEqual(stopped, { success: true, capturing: false });

  emitEvent({ tabId }, "Runtime.consoleAPICalled", {
    type: "log",
    timestamp: 1004,
    args: [{ type: "string", value: "after stop" }],
  });

  const afterStop = await consoleTool({}, sessionName);
  assert.equal(afterStop.capturing, false);
  assert.equal(afterStop.count, 4);
});

test("console list filters by level (string and array with warning alias), source, filter, and limit", async () => {
  const { tabId, sessionName } = newSessionTab("filter");
  await consoleTool({ cmd: "start" }, sessionName);

  emitEvent({ tabId }, "Runtime.consoleAPICalled", {
    type: "log",
    timestamp: 1,
    args: [{ type: "string", value: "Booting App" }],
    stackTrace: { callFrames: [{ url: "https://example.com/boot.js", lineNumber: 1 }] },
  });
  emitEvent({ tabId }, "Runtime.consoleAPICalled", {
    type: "warning",
    timestamp: 2,
    args: [{ type: "string", value: "Slow render" }],
    stackTrace: { callFrames: [{ url: "https://example.com/ui.js", lineNumber: 5 }] },
  });
  emitEvent({ tabId }, "Runtime.exceptionThrown", {
    timestamp: 3,
    exceptionDetails: {
      text: "Uncaught",
      url: "https://example.com/api.js",
      lineNumber: 10,
      columnNumber: 2,
      exception: { description: "ReferenceError: x is not defined" },
    },
  });
  emitEvent({ tabId }, "Log.entryAdded", {
    entry: {
      source: "security",
      level: "error",
      text: "Blocked mixed content",
      timestamp: 4,
      url: "https://example.com/secure.js",
    },
  });

  // Single level with "warning" alias
  const warnOnly = await consoleTool({ cmd: "list", level: "warning" }, sessionName);
  assert.equal(warnOnly.count, 1);
  assert.equal(warnOnly.entries[0].text, "Slow render");

  // Array level with "warning" and "error"
  const warnAndErr = await consoleTool({ cmd: "list", level: ["warning", "error"] }, sessionName);
  assert.equal(warnAndErr.count, 3);

  // Source filter
  const exOnly = await consoleTool({ cmd: "list", source: "exception" }, sessionName);
  assert.equal(exOnly.count, 1);
  assert.equal(exOnly.entries[0].text, "ReferenceError: x is not defined");

  // Case-insensitive substring filter matching text or url
  const byText = await consoleTool({ cmd: "list", filter: "BOOTING" }, sessionName);
  assert.equal(byText.count, 1);
  assert.equal(byText.entries[0].text, "Booting App");

  const byUrl = await consoleTool({ cmd: "list", filter: "SECURE.JS" }, sessionName);
  assert.equal(byUrl.count, 1);
  assert.equal(byUrl.entries[0].text, "Blocked mixed content");

  // Limit keeps newest entries
  const limited = await consoleTool({ cmd: "list", limit: 2 }, sessionName);
  assert.equal(limited.count, 2);
  assert.deepEqual(
    limited.entries.map((e) => e.timestamp),
    [3, 4]
  );
});

test("console enforces MAX_ENTRIES=500 ring buffer and supports clear + start(clear:true)", async () => {
  const { tabId, sessionName } = newSessionTab("ring");
  await consoleTool({ cmd: "start" }, sessionName);

  for (let i = 1; i <= 550; i++) {
    emitEvent({ tabId }, "Runtime.consoleAPICalled", {
      type: "log",
      timestamp: i,
      args: [{ type: "string", value: `msg-${i}` }],
    });
  }

  // Default limit is 200
  const defList = await consoleTool({ cmd: "list" }, sessionName);
  assert.equal(defList.count, 200);
  assert.equal(defList.entries[0].text, "msg-351");
  assert.equal(defList.entries[199].text, "msg-550");

  // Max limit 500 shows full ring buffer (51..550)
  const maxList = await consoleTool({ cmd: "list", limit: 999 }, sessionName);
  assert.equal(maxList.count, 500);
  assert.equal(maxList.entries[0].text, "msg-51");
  assert.equal(maxList.entries[499].text, "msg-550");

  // Clear empties buffer and returns cleared count
  const cleared = await consoleTool({ cmd: "clear" }, sessionName);
  assert.deepEqual(cleared, { success: true, cleared: 500 });
  const afterClear = await consoleTool({ cmd: "list" }, sessionName);
  assert.equal(afterClear.count, 0);
  assert.equal(afterClear.capturing, true);

  // start preserves buffer by default, resets when clear:true
  emitEvent({ tabId }, "Runtime.consoleAPICalled", {
    type: "info",
    timestamp: 600,
    args: [{ type: "string", value: "keep-me" }],
  });
  await consoleTool({ cmd: "start" }, sessionName);
  assert.equal((await consoleTool({ cmd: "list" }, sessionName)).count, 1);

  await consoleTool({ cmd: "start", clear: true }, sessionName);
  assert.equal((await consoleTool({ cmd: "list" }, sessionName)).count, 0);
});

test("console supports frame isolation, onDetach, cleanupTab, and invalid cmd error", async () => {
  const { tabId, sessionName } = newSessionTab("lifecycle");

  await assert.rejects(() => consoleTool({ cmd: "bogus" }, sessionName), /unknown console cmd/);

  // Frame capture isolation
  await consoleTool({ cmd: "start", frame: "frame-1" }, sessionName);
  emitEvent({ targetId: "frame-1" }, "Runtime.consoleAPICalled", {
    type: "log",
    timestamp: 10,
    args: [{ type: "string", value: "inside-iframe" }],
  });
  emitEvent({ tabId }, "Runtime.consoleAPICalled", {
    type: "log",
    timestamp: 11,
    args: [{ type: "string", value: "top-frame" }],
  });

  const frameList = await consoleTool({ cmd: "list", frame: "frame-1" }, sessionName);
  assert.equal(frameList.count, 1);
  assert.equal(frameList.capturing, true);
  assert.equal(frameList.entries[0].text, "inside-iframe");

  const tabList = await consoleTool({ cmd: "list" }, sessionName);
  assert.equal(tabList.count, 0);
  assert.equal(tabList.capturing, false);

  // onDetach exits capturing for target
  emitDetach({ targetId: "frame-1" });
  const afterDetach = await consoleTool({ cmd: "list", frame: "frame-1" }, sessionName);
  assert.equal(afterDetach.capturing, false);
  assert.equal(afterDetach.count, 1);

  // cleanupTab cleans up tab and associated frames
  await consoleTool({ cmd: "start" }, sessionName);
  emitEvent({ tabId }, "Runtime.consoleAPICalled", {
    type: "log",
    timestamp: 12,
    args: [{ type: "string", value: "will-be-cleaned" }],
  });
  mod.cleanupTab(tabId);

  const afterTabClean = await consoleTool({ cmd: "list" }, sessionName);
  assert.deepEqual(afterTabClean, { count: 0, capturing: false, entries: [] });
  const afterFrameClean = await consoleTool({ cmd: "list", frame: "frame-1" }, sessionName);
  assert.deepEqual(afterFrameClean, { count: 0, capturing: false, entries: [] });
});

import assert from "node:assert/strict";
import { test } from "node:test";

const tabs = new Map();
const cdpHandlers = new Map();
const cdpCalls = new Map();

function targetKey(debuggee) {
  return debuggee.tabId != null ? `tab:${debuggee.tabId}` : `target:${debuggee.targetId}`;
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
      const handler = cdpHandlers.get(k);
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

const { cookies } = await import("./cookies.js");
const { bindTab } = await import("../sessions.js");

function createCookieJar(initial = []) {
  let jar = initial.map((c) => ({ path: "/", httpOnly: false, secure: false, ...c }));

  function matchesDomain(cookieDomain, want) {
    const c = String(cookieDomain || "").toLowerCase().replace(/^\./, "");
    const w = String(want).toLowerCase().replace(/^\./, "");
    return c === w || c.endsWith("." + w);
  }

  return (method, params) => {
    if (method === "Network.enable") return {};
    if (method === "Network.getAllCookies") {
      return { cookies: jar.map((c) => ({ ...c })) };
    }
    if (method === "Network.getCookies") {
      if (params.urls && params.urls.length > 0) {
        const hosts = params.urls.map((u) => new URL(u).hostname);
        return {
          cookies: jar.filter((c) => hosts.some((h) => matchesDomain(h, c.domain) || matchesDomain(c.domain, h))),
        };
      }
      return { cookies: jar.map((c) => ({ ...c })) };
    }
    if (method === "Network.setCookie") {
      const domain = params.domain || new URL(params.url).hostname;
      const entry = {
        name: params.name,
        value: params.value,
        domain,
        path: params.path || "/",
        httpOnly: !!params.httpOnly,
        secure: !!params.secure,
        sameSite: params.sameSite,
        expires: params.expires,
      };
      jar = jar.filter((c) => !(c.name === entry.name && c.domain === entry.domain && c.path === entry.path));
      jar.push(entry);
      return { success: true };
    }
    if (method === "Network.deleteCookies") {
      jar = jar.filter((c) => {
        if (c.name !== params.name) return true;
        if (params.domain && c.domain !== params.domain) return true;
        if (params.path && c.path !== params.path) return true;
        if (params.url) {
          const host = new URL(params.url).hostname;
          if (!matchesDomain(host, c.domain)) return true;
        }
        return false;
      });
      return {};
    }
    if (method === "Network.clearBrowserCookies") {
      jar = [];
      return {};
    }
    throw new Error(`unexpected CDP method: ${method}`);
  };
}

let nextId = 1000;
function setupCase(url, initialCookies = []) {
  const tabId = nextId++;
  const session = `cookies-test-${tabId}`;
  tabs.set(tabId, { id: tabId, url, title: "Test" });
  bindTab(session, tabId);
  cdpCalls.set(`tab:${tabId}`, []);
  cdpHandlers.set(`tab:${tabId}`, createCookieJar(initialCookies));
  return { tabId, session, calls: cdpCalls.get(`tab:${tabId}`) };
}

test("cookies get and all preserve existing output structure", async () => {
  const { session } = setupCase("https://app.example.com/page", [
    { name: "sid", value: "s1", domain: "app.example.com", httpOnly: true, secure: true, expires: 1900000000 },
    { name: "other", value: "o1", domain: "other.org" },
  ]);

  const got = await cookies({ cmd: "get", urls: ["https://app.example.com/page"] }, session);
  assert.equal(got.count, 1);
  assert.equal(got.header, "sid=s1");
  assert.deepEqual(got.cookies[0], {
    name: "sid",
    value: "s1",
    domain: "app.example.com",
    path: "/",
    expires: 1900000000,
    session: false,
    httpOnly: true,
    secure: true,
    sameSite: null,
  });

  const all = await cookies({ cmd: "all", domain: "example.com" }, session);
  assert.equal(all.count, 1);
  assert.equal(all.cookies[0].name, "sid");
});

test("cookies set validates required name and value", async () => {
  const { session } = setupCase("https://app.example.com/page");
  await assert.rejects(() => cookies({ cmd: "set", value: "v" }, session), /name/i);
  await assert.rejects(() => cookies({ cmd: "set", name: "  ", value: "v" }, session), /name/i);
  await assert.rejects(() => cookies({ cmd: "set", name: "k" }, session), /value/i);
  await assert.rejects(() => cookies({ cmd: "set", name: "k", value: null }, session), /value/i);
});

test("cookies set defaults url to active tab url and forwards optional attributes", async () => {
  const { session, calls } = setupCase("https://app.example.com/dashboard");
  const res = await cookies(
    {
      cmd: "set",
      name: "token",
      value: "abc123",
      path: "/api",
      secure: true,
      httpOnly: true,
      sameSite: "Strict",
      expires: 1893456000,
    },
    session,
  );

  assert.equal(res.success, true);
  assert.equal(res.cookie.name, "token");
  assert.equal(res.cookie.value, "abc123");
  assert.equal(res.cookie.url, "https://app.example.com/dashboard");

  const setCall = calls.find((c) => c.method === "Network.setCookie");
  assert.ok(setCall);
  assert.deepEqual(setCall.params, {
    name: "token",
    value: "abc123",
    url: "https://app.example.com/dashboard",
    path: "/api",
    secure: true,
    httpOnly: true,
    sameSite: "Strict",
    expires: 1893456000,
  });

  // Empty string value is valid
  const emptyVal = await cookies({ cmd: "set", name: "empty", value: "" }, session);
  assert.equal(emptyVal.success, true);
});

test("cookies set errors when active tab is non-http/https and no url or domain is given", async () => {
  const { session, calls } = setupCase("about:blank");
  await assert.rejects(() => cookies({ cmd: "set", name: "a", value: "1" }, session), /http/i);

  // Succeeds when explicit domain is passed
  const res = await cookies({ cmd: "set", name: "a", value: "1", domain: "example.com" }, session);
  assert.equal(res.success, true);
  const setCall = calls.find((c) => c.method === "Network.setCookie");
  assert.equal(setCall.params.domain, "example.com");
  assert.equal(setCall.params.url, undefined);
});

test("cookies set throws when Network.setCookie returns success: false", async () => {
  const tabId = nextId++;
  const session = `cookies-fail-${tabId}`;
  tabs.set(tabId, { id: tabId, url: "https://example.com/", title: "Fail" });
  bindTab(session, tabId);
  cdpHandlers.set(`tab:${tabId}`, (method) => {
    if (method === "Network.setCookie") return { success: false };
    return {};
  });

  await assert.rejects(() => cookies({ cmd: "set", name: "bad", value: "1" }, session), /set cookie|failed/i);
});

test("cookies delete validates name and defaults url to active tab url", async () => {
  const { session, calls } = setupCase("https://app.example.com/settings", [
    { name: "prefs", value: "dark", domain: "app.example.com" },
  ]);

  await assert.rejects(() => cookies({ cmd: "delete" }, session), /name/i);

  const res = await cookies({ cmd: "delete", name: "prefs" }, session);
  assert.deepEqual(res, { success: true, deleted: "prefs" });

  const delCall = calls.find((c) => c.method === "Network.deleteCookies");
  assert.deepEqual(delCall.params, { name: "prefs", url: "https://app.example.com/settings" });

  // Non-http/https tab errors without url/domain, succeeds with explicit domain
  const blankCase = setupCase("about:blank");
  await assert.rejects(() => cookies({ cmd: "delete", name: "prefs" }, blankCase.session), /http/i);
  const delDomain = await cookies({ cmd: "delete", name: "prefs", domain: ".example.com" }, blankCase.session);
  assert.deepEqual(delDomain, { success: true, deleted: "prefs" });
  const blankDelCall = blankCase.calls.find((c) => c.method === "Network.deleteCookies");
  assert.deepEqual(blankDelCall.params, { name: "prefs", domain: ".example.com" });
});

test("cookies clear without all:true NEVER calls Network.clearBrowserCookies (active tab scope)", async () => {
  const { session, calls } = setupCase("https://app.example.com/home", [
    { name: "app_sid", value: "1", domain: "app.example.com", path: "/" },
    { name: "root_sid", value: "2", domain: ".example.com", path: "/app" },
    { name: "bank_sid", value: "keep", domain: "bank.example.net", path: "/" },
  ]);

  const res = await cookies({ cmd: "clear" }, session);
  assert.deepEqual(res, { success: true, cleared: 2 });
  assert.equal(calls.some((c) => c.method === "Network.clearBrowserCookies"), false);

  const remaining = await cookies({ cmd: "all" }, session);
  assert.equal(remaining.count, 1);
  assert.equal(remaining.cookies[0].name, "bank_sid");

  // Non-boolean truthy value like "true" or explicit false must NOT trigger clearBrowserCookies
  await cookies({ cmd: "clear", all: "true" }, session);
  await cookies({ cmd: "clear", all: false }, session);
  assert.equal(calls.some((c) => c.method === "Network.clearBrowserCookies"), false);
});

test("cookies clear with domain scopes deletion via matchesDomain and does not call clearBrowserCookies", async () => {
  const { session, calls } = setupCase("about:blank", [
    { name: "c1", value: "1", domain: "sub.example.com", path: "/" },
    { name: "c2", value: "2", domain: ".example.com", path: "/" },
    { name: "c3", value: "3", domain: "badexample.com", path: "/" },
    { name: "c4", value: "4", domain: "other.org", path: "/" },
  ]);

  const res = await cookies({ cmd: "clear", domain: "example.com" }, session);
  assert.deepEqual(res, { success: true, cleared: 2 });
  assert.equal(calls.some((c) => c.method === "Network.clearBrowserCookies"), false);

  const remaining = await cookies({ cmd: "all" }, session);
  assert.deepEqual(
    remaining.cookies.map((c) => c.name),
    ["c3", "c4"],
  );
});

test("cookies clear with urls uses Network.getCookies and does not call clearBrowserCookies", async () => {
  const { session, calls } = setupCase("about:blank", [
    { name: "api_tok", value: "1", domain: "api.example.com", path: "/" },
    { name: "keep", value: "2", domain: "other.org", path: "/" },
  ]);

  const res = await cookies({ cmd: "clear", urls: ["https://api.example.com/v1"] }, session);
  assert.deepEqual(res, { success: true, cleared: 1 });
  assert.equal(calls.some((c) => c.method === "Network.clearBrowserCookies"), false);
  assert.equal(calls.some((c) => c.method === "Network.getCookies"), true);
});

test("cookies clear with explicit all: true calls Network.clearBrowserCookies", async () => {
  const { session, calls } = setupCase("https://app.example.com/", [
    { name: "a", value: "1", domain: "app.example.com" },
    { name: "b", value: "2", domain: "other.org" },
  ]);

  const res = await cookies({ cmd: "clear", all: true }, session);
  assert.equal(res.success, true);
  assert.equal(calls.filter((c) => c.method === "Network.clearBrowserCookies").length, 1);

  const remaining = await cookies({ cmd: "all" }, session);
  assert.equal(remaining.count, 0);
});

test("cookies unknown cmd throws descriptive error", async () => {
  const { session } = setupCase("https://app.example.com/");
  await assert.rejects(() => cookies({ cmd: "bogus" }, session), /unknown cookies cmd/);
});

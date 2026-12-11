// network.js — capture network activity (CDP Network) and intercept/mock/abort
// requests (CDP Fetch) on a session's active tab.
//
//   cmd:"start"                       begin capturing on the session's active tab
//   cmd:"stop"                        stop capturing
//   cmd:"list"    [filter]            list compact summaries of captured requests
//   cmd:"detail"  requestId           fetch request/response details & bodies
//   cmd:"route"   [urlPattern, ...]   register a general Fetch interception rule
//   cmd:"mock"    [urlPattern, ...]   shorthand for route with action:"fulfill"
//   cmd:"abort"   [urlPattern, ...]   shorthand for route with action:"abort"
//   cmd:"unroute" [id|urlPattern]     remove matching route(s) or all routes
//   cmd:"routes"                      list active Fetch interception rules

import { cdp } from "../cdp.js";
import { getActiveTab } from "../sessions.js";

const buffers = new Map(); // tabId -> entry[]
const capturing = new Set(); // tabId
const pendingRequestExtra = new Map(); // tabId -> Map<requestId, headers>
const pendingResponseExtra = new Map(); // tabId -> Map<requestId, { headers, statusCode }>
const routes = new Map(); // tabId -> route[]
const fetchEnabled = new Set(); // tabId

const MAX_ENTRIES = 500;
const MAX_BODY_CHARS = 20000;
let nextRouteSeq = 1;

function truncateText(text, max = MAX_BODY_CHARS) {
  if (typeof text !== "string") return text;
  if (text.length <= max) return text;
  return text.slice(0, max) + "…(truncated)";
}

function findEntry(buf, requestId) {
  for (let i = buf.length - 1; i >= 0; i--) {
    if (buf[i].requestId === requestId) return buf[i];
  }
  return null;
}

function computeDurationMs(startTime, endTime) {
  if (typeof startTime !== "number" || typeof endTime !== "number") return null;
  return Math.max(0, Math.round((endTime - startTime) * 1000));
}

function getPendingMap(store, tabId) {
  let m = store.get(tabId);
  if (!m) {
    m = new Map();
    store.set(tabId, m);
  }
  return m;
}

function trimPendingMap(m) {
  while (m.size > MAX_ENTRIES) {
    const oldest = m.keys().next().value;
    m.delete(oldest);
  }
}

export function encodeBase64Utf8(str) {
  const bytes = new TextEncoder().encode(str);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function normalizeUrlPattern(pattern) {
  if (pattern == null || pattern === "") return "*";
  const s = String(pattern).trim();
  if (!s || s === "*") return "*";
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) return s;
  if (s.includes("*") || s.includes("?")) {
    return s.startsWith("*") || s.startsWith("?") ? s : `*${s}`;
  }
  return `*${s}*`;
}

function wildcardToRegex(pattern) {
  let re = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\" && i + 1 < pattern.length) {
      const next = pattern[++i];
      re += next.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    } else if (ch === "*") {
      re += ".*";
    } else if (ch === "?") {
      re += ".";
    } else {
      re += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  re += "$";
  return new RegExp(re);
}

function buildFetchPatterns(tabRoutes) {
  const seen = new Set();
  const patterns = [];
  for (const r of tabRoutes) {
    const pat = { urlPattern: r.urlPattern };
    if (r.resourceType) pat.resourceType = r.resourceType;
    const key = `${pat.urlPattern}\0${pat.resourceType || ""}`;
    if (!seen.has(key)) {
      seen.add(key);
      patterns.push(pat);
    }
  }
  return patterns;
}

function matchesRoute(route, params) {
  const url = params?.request?.url || "";
  if (!route.urlRegex.test(url)) return false;
  if (route.method) {
    const reqMethod = String(params?.request?.method || "").toUpperCase();
    if (reqMethod !== route.method) return false;
  }
  if (route.resourceType) {
    const resType = String(params?.resourceType || "").toLowerCase();
    if (resType !== route.resourceType.toLowerCase()) return false;
  }
  return true;
}

function normalizeHeaders(headersInput) {
  const list = [];
  if (!headersInput) return list;
  if (Array.isArray(headersInput)) {
    for (const h of headersInput) {
      if (h && h.name != null) {
        list.push({ name: String(h.name), value: h.value != null ? String(h.value) : "" });
      }
    }
    return list;
  }
  if (typeof headersInput === "object") {
    for (const [k, v] of Object.entries(headersInput)) {
      if (v !== undefined) {
        list.push({ name: String(k), value: String(v) });
      }
    }
  }
  return list;
}

function hasContentType(headersList) {
  return headersList.some((h) => h.name.toLowerCase() === "content-type");
}

function buildFulfillParams(requestId, route) {
  const responseHeaders = normalizeHeaders(route.headers);
  let bodyText;
  let inferredJson = false;

  if (route.body !== undefined && route.body !== null) {
    if (typeof route.body === "string") {
      bodyText = route.body;
    } else {
      bodyText = JSON.stringify(route.body);
      inferredJson = true;
    }
  }

  if (!hasContentType(responseHeaders)) {
    if (route.contentType) {
      responseHeaders.push({ name: "Content-Type", value: String(route.contentType) });
    } else if (inferredJson) {
      responseHeaders.push({ name: "Content-Type", value: "application/json" });
    }
  }

  const parsedStatus = Number(route.status);
  const responseCode = Number.isFinite(parsedStatus) ? parsedStatus : 200;

  const fulfillParams = {
    requestId,
    responseCode,
    responseHeaders,
  };

  if (bodyText !== undefined) {
    fulfillParams.body = route.isBase64 ? bodyText : encodeBase64Utf8(bodyText);
  }

  return fulfillParams;
}

async function handleRequestPaused(tabId, params) {
  const requestId = params && params.requestId;
  if (!requestId) return;
  try {
    const tabRoutes = routes.get(tabId) || [];
    const matched = tabRoutes.find((r) => matchesRoute(r, params));
    if (!matched) {
      await cdp.send(tabId, "Fetch.continueRequest", { requestId });
      return;
    }
    if (matched.action === "abort") {
      await cdp.send(tabId, "Fetch.failRequest", {
        requestId,
        errorReason: matched.errorReason || "BlockedByClient",
      });
      return;
    }
    if (matched.action === "fulfill") {
      const fulfillParams = buildFulfillParams(requestId, matched);
      await cdp.send(tabId, "Fetch.fulfillRequest", fulfillParams);
      return;
    }
    await cdp.send(tabId, "Fetch.continueRequest", { requestId });
  } catch {
    try {
      await cdp.send(tabId, "Fetch.continueRequest", { requestId });
    } catch {
      /* request or tab may already be gone */
    }
  }
}

function handleNetworkEvent(tabId, method, params) {
  let buf = buffers.get(tabId);
  if (!buf) {
    buf = [];
    buffers.set(tabId, buf);
  }

  if (method === "Network.requestWillBeSent") {
    const req = params.request || {};
    const pendingReq = pendingRequestExtra.get(tabId);
    const earlyReqHeaders = pendingReq?.get(params.requestId);
    if (earlyReqHeaders) pendingReq.delete(params.requestId);

    const pendingResp = pendingResponseExtra.get(tabId);
    const earlyResp = pendingResp?.get(params.requestId);
    if (earlyResp) pendingResp.delete(params.requestId);

    const entry = {
      requestId: params.requestId,
      url: req.url || "",
      method: req.method || "",
      type: params.type || null,
      status: earlyResp?.statusCode ?? null,
      mimeType: null,
      requestHeaders: { ...(req.headers || {}), ...(earlyReqHeaders || {}) },
      hasPostData: !!req.hasPostData || req.postData != null,
      postData: req.postData != null ? truncateText(String(req.postData)) : null,
      startTime: typeof params.timestamp === "number" ? params.timestamp : null,
      wallTime: typeof params.wallTime === "number" ? params.wallTime : null,
      responseHeaders: earlyResp?.headers ? { ...earlyResp.headers } : null,
      fromDiskCache: false,
      fromServiceWorker: false,
      timing: null,
      responseTime: null,
      encodedDataLength: null,
      endTime: null,
      durationMs: null,
      completed: false,
      failed: false,
      errorText: null,
      canceled: false,
      blockedReason: null,
    };
    buf.push(entry);
    if (buf.length > MAX_ENTRIES) buf.splice(0, buf.length - MAX_ENTRIES);
    return;
  }

  if (method === "Network.requestWillBeSentExtraInfo") {
    const e = findEntry(buf, params.requestId);
    if (e) {
      e.requestHeaders = { ...(e.requestHeaders || {}), ...(params.headers || {}) };
    } else if (params.requestId) {
      const m = getPendingMap(pendingRequestExtra, tabId);
      m.set(params.requestId, { ...(m.get(params.requestId) || {}), ...(params.headers || {}) });
      trimPendingMap(m);
    }
    return;
  }

  if (method === "Network.responseReceived") {
    const e = findEntry(buf, params.requestId);
    if (e) {
      const resp = params.response || {};
      if (resp.status != null) e.status = resp.status;
      if (resp.mimeType != null) e.mimeType = resp.mimeType;
      if (!e.type && params.type) e.type = params.type;
      e.responseHeaders = { ...(e.responseHeaders || {}), ...(resp.headers || {}) };
      e.fromDiskCache = !!resp.fromDiskCache;
      e.fromServiceWorker = !!resp.fromServiceWorker;
      e.timing = resp.timing || null;
      e.responseTime = typeof resp.responseTime === "number" ? resp.responseTime : null;
    }
    return;
  }

  if (method === "Network.responseReceivedExtraInfo") {
    const e = findEntry(buf, params.requestId);
    if (e) {
      if (params.headers) {
        e.responseHeaders = { ...(e.responseHeaders || {}), ...params.headers };
      }
      if (e.status == null && typeof params.statusCode === "number") {
        e.status = params.statusCode;
      }
    } else if (params.requestId) {
      const m = getPendingMap(pendingResponseExtra, tabId);
      const prev = m.get(params.requestId) || {};
      m.set(params.requestId, {
        headers: { ...(prev.headers || {}), ...(params.headers || {}) },
        statusCode: typeof params.statusCode === "number" ? params.statusCode : prev.statusCode,
      });
      trimPendingMap(m);
    }
    return;
  }

  if (method === "Network.loadingFinished") {
    const e = findEntry(buf, params.requestId);
    if (e) {
      if (typeof params.encodedDataLength === "number") {
        e.encodedDataLength = params.encodedDataLength;
      }
      e.endTime = typeof params.timestamp === "number" ? params.timestamp : e.endTime;
      e.durationMs = computeDurationMs(e.startTime, e.endTime);
      e.completed = true;
    }
    return;
  }

  if (method === "Network.loadingFailed") {
    const e = findEntry(buf, params.requestId);
    if (e) {
      e.failed = true;
      e.errorText = params.errorText || null;
      e.canceled = !!params.canceled;
      e.blockedReason = params.blockedReason || null;
      e.endTime = typeof params.timestamp === "number" ? params.timestamp : e.endTime;
      e.durationMs = computeDurationMs(e.startTime, e.endTime);
    }
  }
}

function toSummary(e) {
  return {
    requestId: e.requestId,
    url: e.url,
    method: e.method,
    type: e.type,
    status: e.status,
    mimeType: e.mimeType,
    durationMs: e.durationMs,
    encodedDataLength: e.encodedDataLength,
    failed: e.failed,
    errorText: e.errorText,
    hasPostData: e.hasPostData,
  };
}

function resolveRouteAction(cmd, args) {
  if (cmd === "mock") return "fulfill";
  if (cmd === "abort") return "abort";
  const raw = args.action ?? args.mode;
  if (raw != null) {
    const lower = String(raw).toLowerCase();
    if (lower === "fulfill" || lower === "mock") return "fulfill";
    if (lower === "abort" || lower === "fail") return "abort";
    if (lower === "continue") return "continue";
    throw new Error(`unknown route action: ${raw} (use fulfill|abort|continue)`);
  }
  if (
    args.body !== undefined ||
    args.status !== undefined ||
    args.responseCode !== undefined ||
    args.headers !== undefined ||
    args.responseHeaders !== undefined ||
    args.contentType !== undefined
  ) {
    return "fulfill";
  }
  if (args.errorReason !== undefined || args.reason !== undefined) {
    return "abort";
  }
  return "continue";
}

function serializeRoute(r) {
  const out = {
    id: r.id,
    urlPattern: r.urlPattern,
    rawUrlPattern: r.rawUrlPattern,
    method: r.method,
    resourceType: r.resourceType,
    action: r.action,
  };
  if (r.action === "fulfill") out.status = r.status;
  if (r.action === "abort") out.errorReason = r.errorReason;
  return out;
}

async function addRoute(tabId, cmd, args) {
  const action = resolveRouteAction(cmd, args);
  const rawUrlPattern = args.urlPattern ?? args.url ?? args.pattern ?? "*";
  const urlPattern = normalizeUrlPattern(rawUrlPattern);
  const method = args.method ? String(args.method).toUpperCase() : null;
  const resourceType = args.resourceType ? String(args.resourceType) : null;

  const route = {
    id: args.id != null ? String(args.id) : `route-${nextRouteSeq++}`,
    rawUrlPattern: String(rawUrlPattern),
    urlPattern,
    urlRegex: wildcardToRegex(urlPattern),
    method,
    resourceType,
    action,
    status: args.status ?? args.responseCode ?? 200,
    headers: args.responseHeaders ?? args.headers ?? null,
    contentType: args.contentType ?? null,
    body: args.body,
    isBase64: !!(args.isBase64 || args.base64),
    errorReason: args.errorReason ?? args.reason ?? "BlockedByClient",
  };

  const existing = routes.get(tabId) || [];
  const nextRoutes = [...existing, route];
  await cdp.send(tabId, "Fetch.enable", { patterns: buildFetchPatterns(nextRoutes) });
  routes.set(tabId, nextRoutes);
  fetchEnabled.add(tabId);

  return {
    success: true,
    id: route.id,
    count: nextRoutes.length,
    route: serializeRoute(route),
  };
}

async function removeRoutes(tabId, args) {
  const existing = routes.get(tabId) || [];
  let remaining = [];

  if (args.id != null || args.routeId != null) {
    const targetId = String(args.id ?? args.routeId);
    remaining = existing.filter((r) => r.id !== targetId);
  } else if (args.urlPattern != null || args.url != null || args.pattern != null) {
    const rawTarget = String(args.urlPattern ?? args.url ?? args.pattern);
    const normTarget = normalizeUrlPattern(rawTarget);
    remaining = existing.filter((r) => r.rawUrlPattern !== rawTarget && r.urlPattern !== normTarget);
  }

  const removed = existing.length - remaining.length;

  if (remaining.length > 0) {
    await cdp.send(tabId, "Fetch.enable", { patterns: buildFetchPatterns(remaining) });
    routes.set(tabId, remaining);
    fetchEnabled.add(tabId);
  } else {
    if (fetchEnabled.has(tabId) || existing.length > 0) {
      await cdp.send(tabId, "Fetch.disable");
    }
    routes.delete(tabId);
    fetchEnabled.delete(tabId);
  }

  return {
    success: true,
    removed,
    count: remaining.length,
    routes: remaining.map(serializeRoute),
  };
}

export function cleanupTab(tabId) {
  if (tabId == null) return;
  buffers.delete(tabId);
  capturing.delete(tabId);
  pendingRequestExtra.delete(tabId);
  pendingResponseExtra.delete(tabId);
  routes.delete(tabId);
  fetchEnabled.delete(tabId);
}

// Guard top-level chrome.* listeners so unit tests can import after mocking chrome.
if (typeof chrome !== "undefined" && chrome.debugger?.onEvent) {
  chrome.debugger.onEvent.addListener((source, method, params) => {
    const tabId = source && source.tabId;
    if (tabId == null) return;

    if (method === "Fetch.requestPaused") {
      if (fetchEnabled.has(tabId) || routes.has(tabId)) {
        void handleRequestPaused(tabId, params);
      }
      return;
    }

    if (!capturing.has(tabId)) return;
    handleNetworkEvent(tabId, method, params);
  });
}

if (typeof chrome !== "undefined" && chrome.debugger?.onDetach) {
  chrome.debugger.onDetach.addListener((source) => {
    if (source && source.tabId != null) cleanupTab(source.tabId);
  });
}

if (typeof chrome !== "undefined" && chrome.tabs?.onRemoved) {
  chrome.tabs.onRemoved.addListener((tabId) => {
    cleanupTab(tabId);
  });
}

export async function network(args, session) {
  const tabId = getActiveTab(session);
  switch (args.cmd) {
    case "start":
      await cdp.ensureDomain(tabId, "Network");
      capturing.add(tabId);
      buffers.set(tabId, []);
      pendingRequestExtra.delete(tabId);
      pendingResponseExtra.delete(tabId);
      return { success: true, capturing: true };
    case "stop":
      capturing.delete(tabId);
      return { success: true, capturing: false };
    case "list": {
      let buf = buffers.get(tabId) || [];
      if (args.filter) {
        const f = String(args.filter).toLowerCase();
        buf = buf.filter((e) => e.url.toLowerCase().includes(f));
      }
      return { count: buf.length, requests: buf.slice(-200).map(toSummary) };
    }
    case "detail": {
      if (!args.requestId) throw new Error("network detail requires requestId");
      const meta = findEntry(buffers.get(tabId) || [], args.requestId) || {};

      let base64Encoded = false;
      let body = null;
      let bodyError;
      try {
        const res = await cdp.send(tabId, "Network.getResponseBody", { requestId: args.requestId });
        base64Encoded = !!(res && res.base64Encoded);
        if (base64Encoded) {
          body = "(binary, base64-encoded omitted)";
        } else if (res && res.body != null) {
          body = truncateText(res.body);
        } else {
          body = res?.body ?? null;
        }
      } catch (err) {
        body = null;
        bodyError = err?.message || String(err);
      }

      let requestBody = meta.postData ?? null;
      let requestBodyError;
      if (meta.hasPostData && !meta.postData) {
        try {
          const postRes = await cdp.send(tabId, "Network.getRequestPostData", { requestId: args.requestId });
          if (postRes && postRes.postData != null) {
            requestBody = truncateText(String(postRes.postData));
          }
        } catch (err) {
          requestBodyError = err?.message || String(err);
        }
      }

      return {
        ...meta,
        base64Encoded,
        body,
        ...(requestBody !== null ? { requestBody } : {}),
        ...(bodyError ? { bodyError } : {}),
        ...(requestBodyError ? { requestBodyError } : {}),
      };
    }
    case "route":
    case "mock":
    case "abort":
      return addRoute(tabId, args.cmd, args);
    case "unroute":
      return removeRoutes(tabId, args);
    case "routes": {
      const list = routes.get(tabId) || [];
      return { count: list.length, routes: list.map(serializeRoute) };
    }
    default:
      throw new Error(
        `unknown network cmd: ${args.cmd} (use start|stop|list|detail|route|mock|abort|unroute|routes)`
      );
  }
}

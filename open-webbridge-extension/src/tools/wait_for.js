// wait_for.js — poll until one or more page conditions are satisfied:
// selector state (visible/attached/hidden/detached), text, url, JS condition,
// or networkIdle. Supports cross-origin iframes via `frame` (targetId) and
// @e<N> element refs from snapshot.

import { cdp } from "../cdp.js";
import { getActiveTab } from "../sessions.js";
import { getBackendId } from "../refs.js";
import { resolveObjectId } from "./interact.js";

const VALID_STATES = new Set(["visible", "attached", "hidden", "detached", "networkidle"]);
const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_INTERVAL_MS = 100;
const DEFAULT_IDLE_MS = 500;
const STALE_REQUEST_MS = 30000;

const networkStates = new Map(); // targetKey -> { inflight: Map<requestId, number>, lastActivityAt: number }

class TransientContextError extends Error {}

function keyForTarget(target) {
  if (typeof target === "number") return `tab:${target}`;
  if (target && target.targetId != null) return `target:${target.targetId}`;
  if (target && target.tabId != null) return `tab:${target.tabId}`;
  return null;
}

function keyForSource(source) {
  if (!source) return null;
  if (source.targetId != null) return `target:${source.targetId}`;
  if (source.tabId != null) return `tab:${source.tabId}`;
  return null;
}

function getOrCreateNetworkState(key) {
  let state = networkStates.get(key);
  if (!state) {
    state = { inflight: new Map(), lastActivityAt: Date.now() };
    networkStates.set(key, state);
  }
  return state;
}

if (typeof chrome !== "undefined" && chrome.debugger?.onEvent) {
  chrome.debugger.onEvent.addListener((source, method, params) => {
    const key = keyForSource(source);
    if (!key) return;
    if (method === "Network.requestWillBeSent") {
      if (!params || !params.requestId) return;
      if (params.type === "WebSocket" || params.type === "EventSource") return;
      const state = getOrCreateNetworkState(key);
      state.inflight.set(params.requestId, Date.now());
      state.lastActivityAt = Date.now();
    } else if (
      method === "Network.loadingFinished" ||
      method === "Network.loadingFailed" ||
      method === "Network.requestServedFromCache"
    ) {
      if (!params || !params.requestId) return;
      const state = networkStates.get(key);
      if (state && state.inflight.delete(params.requestId)) {
        state.lastActivityAt = Date.now();
      }
    }
  });
}

if (typeof chrome !== "undefined" && chrome.debugger?.onDetach) {
  chrome.debugger.onDetach.addListener((source) => {
    if (!source) return;
    if (source.tabId != null) networkStates.delete(`tab:${source.tabId}`);
    if (source.targetId != null) networkStates.delete(`target:${source.targetId}`);
  });
}

/** Remove tracked network state for a closed tab or detached target. */
export function cleanupTab(tabId) {
  const key = keyForTarget(tabId);
  if (key) networkStates.delete(key);
}

function compileUrlMatcher(pattern) {
  if (typeof pattern !== "string" || pattern === "") {
    throw new Error("wait_for url must be a non-empty string");
  }
  const regexMatch = /^\/(.+)\/([dgimsuvy]*)$/.exec(pattern);
  if (regexMatch) {
    const re = new RegExp(regexMatch[1], regexMatch[2]);
    return (href) => re.test(href);
  }
  if (pattern.includes("*")) {
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
    const re = new RegExp(`^${escaped}$`);
    return (href) => re.test(href);
  }
  return (href) => href.includes(pattern);
}

/** Match a URL against a /regex/flags literal, * wildcard glob, or substring. */
export function matchUrl(href, pattern) {
  if (typeof href !== "string" || typeof pattern !== "string" || pattern === "") return false;
  return compileUrlMatcher(pattern)(href);
}

function isTransientContextError(err) {
  const msg = typeof err === "string" ? err : (err && err.message) || "";
  return /Cannot find context|Execution context was destroyed|Inspected target navigated or closed/i.test(msg);
}

function isMissingNodeError(err) {
  const msg = typeof err === "string" ? err : (err && err.message) || "";
  return /could not resolve ref|No node with given id|Could not find node|Cannot find object|does not belong to the document/i.test(msg);
}

function extractExceptionMessage(exceptionDetails, fallback) {
  return (
    (exceptionDetails.exception && exceptionDetails.exception.description) ||
    exceptionDetails.text ||
    fallback
  );
}

function isTruthyRemoteResult(result) {
  if (!result) return false;
  if (result.type === "undefined" || result.subtype === "null") return false;
  if (Object.prototype.hasOwnProperty.call(result, "value")) {
    return Boolean(result.value);
  }
  return result.type === "object" || result.type === "function";
}

function validateNumberArg(value, name, { allowZero }) {
  const num = Number(value);
  if (!Number.isFinite(num) || (allowZero ? num < 0 : num <= 0)) {
    const cmp = allowZero ? "non-negative" : "positive";
    throw new Error(`wait_for ${name} must be a ${cmp} finite number`);
  }
  return num;
}

function parseArgs(args) {
  const opts = args || {};
  const timeoutMs = opts.timeout == null ? DEFAULT_TIMEOUT_MS : validateNumberArg(opts.timeout, "timeout", { allowZero: true });
  const intervalMs = opts.interval == null ? DEFAULT_INTERVAL_MS : validateNumberArg(opts.interval, "interval", { allowZero: false });
  const idleMs = opts.idleMs == null ? DEFAULT_IDLE_MS : validateNumberArg(opts.idleMs, "idleMs", { allowZero: true });

  if (opts.state != null && (typeof opts.state !== "string" || !VALID_STATES.has(opts.state))) {
    throw new Error(`invalid wait_for state: ${opts.state} (expected visible|attached|hidden|detached|networkidle)`);
  }
  if (opts.networkIdle != null && typeof opts.networkIdle !== "boolean") {
    throw new Error("wait_for networkIdle must be a boolean");
  }
  if (opts.selector != null && (typeof opts.selector !== "string" || opts.selector.trim() === "")) {
    throw new Error("wait_for selector must be a non-empty string");
  }
  if (opts.text != null && (typeof opts.text !== "string" || opts.text === "")) {
    throw new Error("wait_for text must be a non-empty string");
  }
  if (opts.url != null && (typeof opts.url !== "string" || opts.url.trim() === "")) {
    throw new Error("wait_for url must be a non-empty string");
  }
  if (opts.condition != null && (typeof opts.condition !== "string" || opts.condition.trim() === "")) {
    throw new Error("wait_for condition must be a non-empty string");
  }
  if (opts.frame != null && (typeof opts.frame !== "string" || opts.frame.trim() === "")) {
    throw new Error("wait_for frame must be a non-empty string");
  }

  const hasSelector = opts.selector != null;
  const hasText = opts.text != null;
  const hasUrl = opts.url != null;
  const hasCondition = opts.condition != null;
  const wantNetworkIdle = opts.networkIdle === true || opts.state === "networkidle";

  if (!hasSelector && opts.state != null && opts.state !== "networkidle") {
    throw new Error("wait_for state requires selector unless state is 'networkidle'");
  }
  if (!hasSelector && !hasText && !hasUrl && !hasCondition && !wantNetworkIdle) {
    throw new Error("wait_for requires at least one condition: selector, text, url, condition, or networkIdle");
  }

  const urlMatcher = hasUrl ? compileUrlMatcher(opts.url) : null;
  const selectorState = hasSelector
    ? (opts.state && opts.state !== "networkidle" ? opts.state : "visible")
    : null;

  return {
    timeoutMs,
    intervalMs,
    idleMs,
    hasSelector,
    selector: opts.selector,
    selectorState,
    hasText,
    text: opts.text,
    hasUrl,
    url: opts.url,
    urlMatcher,
    hasCondition,
    condition: opts.condition,
    wantNetworkIdle,
    frame: opts.frame || null,
  };
}

function matchesSelectorResult(info, state, hasText) {
  if (!info || !info.found || !info.attached) {
    return state === "detached" || state === "hidden";
  }
  let stateOk = false;
  switch (state) {
    case "attached":
      stateOk = true;
      break;
    case "detached":
      stateOk = false;
      break;
    case "visible":
      stateOk = Boolean(info.visible);
      break;
    case "hidden":
      stateOk = !info.visible;
      break;
  }
  if (!stateOk) return false;
  return hasText ? Boolean(info.textOk) : true;
}

// Shared visibility + text probe serialized into page context for CSS and @e<N> checks.
const ELEMENT_PROBE_FN = `function(expectedText) {
  const el = this;
  if (!el || el.isConnected === false) {
    return { found: false, attached: false, visible: false, textOk: false };
  }
  const style = window.getComputedStyle(el);
  const opacity = !style || style.opacity === "" || style.opacity == null ? 1 : parseFloat(style.opacity);
  const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : { width: 0, height: 0 };
  const rects = el.getClientRects ? el.getClientRects() : [];
  const visible = Boolean(
    style &&
    style.display !== "none" &&
    style.visibility !== "hidden" &&
    style.visibility !== "collapse" &&
    opacity > 0 &&
    (rects.length > 0 || (rect.width > 0 && rect.height > 0))
  );
  const actualText = String(el.innerText || el.textContent || "");
  const textOk = expectedText === null ? true : actualText.includes(expectedText);
  return { found: true, attached: true, visible, textOk };
}`;

async function checkRefSelector(target, refKey, selector, refNum, state, expectedText) {
  if (getBackendId(refKey, refNum) == null) {
    throw new Error(`unknown element ref ${selector} — take a fresh snapshot first (same frame)`);
  }
  let objectId;
  try {
    objectId = await resolveObjectId(target, selector, refKey);
  } catch (err) {
    if (isTransientContextError(err)) throw new TransientContextError(err.message);
    if (isMissingNodeError(err)) {
      return matchesSelectorResult({ found: false, attached: false, visible: false, textOk: false }, state, expectedText != null);
    }
    throw err;
  }

  let res;
  try {
    res = await cdp.send(target, "Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: ELEMENT_PROBE_FN,
      arguments: [{ value: expectedText }],
      returnByValue: true,
    });
  } catch (err) {
    if (isTransientContextError(err)) throw new TransientContextError(err.message);
    if (isMissingNodeError(err)) {
      return matchesSelectorResult({ found: false, attached: false, visible: false, textOk: false }, state, expectedText != null);
    }
    throw err;
  }

  if (res.exceptionDetails) {
    const msg = extractExceptionMessage(res.exceptionDetails, "ref probe failed");
    if (isTransientContextError(msg)) throw new TransientContextError(msg);
    if (isMissingNodeError(msg)) {
      return matchesSelectorResult({ found: false, attached: false, visible: false, textOk: false }, state, expectedText != null);
    }
    throw new Error(msg);
  }
  return matchesSelectorResult(res.result && res.result.value, state, expectedText != null);
}

async function checkCssSelector(target, selector, state, expectedText) {
  const expr = `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return { found: false, attached: false, visible: false, textOk: false };
    return (${ELEMENT_PROBE_FN}).call(el, ${expectedText != null ? JSON.stringify(expectedText) : "null"});
  })()`;
  const res = await evalWithContextRetry(target, { expression: expr, returnByValue: true }, `invalid selector: ${selector}`);
  return matchesSelectorResult(res.result && res.result.value, state, expectedText != null);
}

async function evalWithContextRetry(target, evalParams, errorPrefix) {
  let res;
  try {
    res = await cdp.send(target, "Runtime.evaluate", evalParams);
  } catch (err) {
    if (isTransientContextError(err)) throw new TransientContextError(err.message);
    throw err;
  }
  if (res && res.exceptionDetails) {
    const msg = extractExceptionMessage(res.exceptionDetails, "evaluation error");
    if (isTransientContextError(msg)) throw new TransientContextError(msg);
    throw new Error(errorPrefix ? `${errorPrefix} (${msg})` : msg);
  }
  return res || {};
}

function isNetworkIdle(targetKey, idleMs) {
  const state = getOrCreateNetworkState(targetKey);
  const now = Date.now();
  for (const [reqId, startedAt] of state.inflight.entries()) {
    if (now - startedAt > STALE_REQUEST_MS) {
      state.inflight.delete(reqId);
    }
  }
  if (state.inflight.size > 0) return false;
  return now - state.lastActivityAt >= idleMs;
}

function describeConditions(parsed) {
  const parts = [];
  if (parsed.hasSelector) parts.push(`selector=${JSON.stringify(parsed.selector)} (state=${parsed.selectorState})`);
  if (parsed.hasText) parts.push(`text=${JSON.stringify(parsed.text)}`);
  if (parsed.hasUrl) parts.push(`url=${JSON.stringify(parsed.url)}`);
  if (parsed.hasCondition) parts.push(`condition=${JSON.stringify(parsed.condition)}`);
  if (parsed.wantNetworkIdle) parts.push(`networkIdle (idleMs=${parsed.idleMs})`);
  return parts.join(", ");
}

/** Wait until all specified page/network conditions hold or timeout expires. */
export async function wait_for(args, session) {
  const parsed = parseArgs(args);
  const tabId = getActiveTab(session);
  const target = parsed.frame ? { targetId: parsed.frame } : tabId;
  const refKey = parsed.frame || tabId;
  const targetKey = keyForTarget(target);

  const refMatch = parsed.hasSelector ? /^@?e(\d+)$/i.exec(parsed.selector.trim()) : null;

  if (parsed.hasSelector || parsed.hasText || parsed.hasUrl || parsed.hasCondition) {
    await cdp.ensureDomain(target, "Runtime");
  }
  if (refMatch) {
    await cdp.ensureDomain(target, "DOM");
  }
  if (parsed.wantNetworkIdle) {
    await cdp.ensureDomain(target, "Network");
    getOrCreateNetworkState(targetKey);
  }

  const startedAt = Date.now();
  const deadline = startedAt + parsed.timeoutMs;

  while (true) {
    let allMatched = true;
    let matchedUrl = null;

    try {
      if (parsed.hasSelector) {
        const expectedText = parsed.hasText ? parsed.text : null;
        const ok = refMatch
          ? await checkRefSelector(target, refKey, parsed.selector, refMatch[1], parsed.selectorState, expectedText)
          : await checkCssSelector(target, parsed.selector, parsed.selectorState, expectedText);
        if (!ok) allMatched = false;
      } else if (parsed.hasText) {
        const expr = `(() => {
          const root = document.body || document.documentElement;
          const content = root ? String(root.innerText || root.textContent || "") : "";
          return content.includes(${JSON.stringify(parsed.text)});
        })()`;
        const res = await evalWithContextRetry(target, { expression: expr, returnByValue: true });
        if (!isTruthyRemoteResult(res.result)) allMatched = false;
      }

      if (allMatched && parsed.hasUrl) {
        const res = await evalWithContextRetry(target, {
          expression: "window.location.href",
          returnByValue: true,
        });
        const href = String((res.result && res.result.value) || "");
        if (!parsed.urlMatcher(href)) {
          allMatched = false;
        } else {
          matchedUrl = href;
        }
      }

      if (allMatched && parsed.hasCondition) {
        const res = await evalWithContextRetry(
          target,
          {
            expression: parsed.condition,
            awaitPromise: true,
            returnByValue: true,
          },
          "wait_for condition error"
        );
        if (!isTruthyRemoteResult(res.result)) allMatched = false;
      }

      if (allMatched && parsed.wantNetworkIdle) {
        if (!isNetworkIdle(targetKey, parsed.idleMs)) allMatched = false;
      }
    } catch (err) {
      if (!(err instanceof TransientContextError)) {
        throw err;
      }
      allMatched = false;
    }

    if (allMatched) {
      return {
        success: true,
        waitedMs: Date.now() - startedAt,
        matched: {
          ...(parsed.hasSelector ? { selector: parsed.selector, state: parsed.selectorState } : {}),
          ...(parsed.hasText ? { text: parsed.text } : {}),
          ...(parsed.hasUrl ? { url: matchedUrl } : {}),
          ...(parsed.hasCondition ? { condition: true } : {}),
          ...(parsed.wantNetworkIdle ? { networkIdle: true } : {}),
        },
        frame: parsed.frame,
      };
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(`wait_for timed out after ${parsed.timeoutMs}ms waiting for ${describeConditions(parsed)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(parsed.intervalMs, remaining)));
  }
}

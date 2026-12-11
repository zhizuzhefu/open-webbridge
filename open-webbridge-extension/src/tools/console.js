// console.js — capture console logs, uncaught exceptions, and browser Log
// entries for a tab or cross-origin iframe via CDP Runtime + Log domains.
//
//   cmd:"start" [clear]         begin capturing on the active tab (or frame)
//   cmd:"stop"                  stop capturing
//   cmd:"list"  [level|source|filter|limit]  list captured entries (default)
//   cmd:"clear"                 clear the entry buffer for the target

import { cdp } from "../cdp.js";
import { getActiveTab } from "../sessions.js";

const MAX_ENTRIES = 500;
const MAX_MESSAGE_CHARS = 2000;
const DEFAULT_LIST_LIMIT = 200;

const buffers = new Map(); // targetKey -> entry[]
const capturing = new Set(); // targetKey
const tabFrames = new Map(); // tabId -> Set<targetId>

function normalizeLevel(level) {
  if (level == null) return "";
  const lower = String(level).toLowerCase();
  if (lower === "warning") return "warn";
  return lower;
}

function truncateText(text, max = MAX_MESSAGE_CHARS) {
  const s = String(text ?? "");
  if (s.length <= max) return s;
  return s.slice(0, max - 1) + "…";
}

function formatPreviewProperty(prop) {
  if (!prop) return "";
  if (prop.type === "string" && prop.value !== undefined) {
    return JSON.stringify(prop.value);
  }
  if (prop.value !== undefined) return String(prop.value);
  return prop.type || "undefined";
}

function formatRemoteObject(obj) {
  if (obj === null || typeof obj !== "object") return String(obj);

  if (Object.prototype.hasOwnProperty.call(obj, "value") && obj.value !== undefined) {
    if (typeof obj.value === "string") return obj.value;
    if (obj.value === null) return "null";
    if (typeof obj.value === "number" || typeof obj.value === "boolean") return String(obj.value);
    try {
      return JSON.stringify(obj.value);
    } catch {
      return String(obj.value);
    }
  }

  if (obj.unserializableValue != null) {
    return String(obj.unserializableValue);
  }

  if (obj.type === "undefined") {
    return "undefined";
  }

  if (obj.subtype === "error" && obj.description != null) {
    return String(obj.description);
  }

  if (obj.preview && Array.isArray(obj.preview.properties)) {
    const props = obj.preview.properties;
    if (obj.preview.subtype === "array") {
      const items = props
        .filter((p) => /^\d+$/.test(String(p.name)))
        .map((p) => formatPreviewProperty(p));
      if (obj.preview.overflow) items.push("…");
      return `[${items.join(", ")}]`;
    }
    const pairs = props.map((p) => `${p.name}: ${formatPreviewProperty(p)}`);
    if (obj.preview.overflow) pairs.push("…");
    const desc = obj.preview.description || obj.description;
    const prefix = desc && desc !== "Object" ? `${desc} ` : "";
    return `${prefix}{${pairs.join(", ")}}`;
  }

  if (obj.description != null) {
    return String(obj.description);
  }

  return obj.type ? `[${obj.type}]` : "";
}

/**
 * Format an array of CDP Runtime.RemoteObject values into a single string
 * truncated to 2000 characters.
 */
export function formatRemoteObjects(args) {
  if (!Array.isArray(args) || args.length === 0) return "";
  const joined = args.map((obj) => formatRemoteObject(obj)).join(" ");
  return truncateText(joined, MAX_MESSAGE_CHARS);
}

function pushEntry(key, entry) {
  let buf = buffers.get(key);
  if (!buf) {
    buf = [];
    buffers.set(key, buf);
  }
  buf.push(entry);
  if (buf.length > MAX_ENTRIES) {
    buf.splice(0, buf.length - MAX_ENTRIES);
  }
}

function sourceKey(source) {
  if (!source) return null;
  if (source.targetId != null) return source.targetId;
  if (source.tabId != null) return source.tabId;
  return null;
}

if (typeof chrome !== "undefined" && chrome.debugger?.onEvent) {
  chrome.debugger.onEvent.addListener((source, method, params) => {
    const key = sourceKey(source);
    if (key == null || !capturing.has(key)) return;

    if (method === "Runtime.consoleAPICalled") {
      const frame = params?.stackTrace?.callFrames?.[0];
      pushEntry(key, {
        level: normalizeLevel(params?.type || "log") || "log",
        source: "console",
        text: formatRemoteObjects(params?.args),
        timestamp: params?.timestamp != null ? params.timestamp : Date.now(),
        url: frame?.url || null,
        lineNumber: frame?.lineNumber ?? null,
        columnNumber: frame?.columnNumber ?? null,
      });
    } else if (method === "Runtime.exceptionThrown") {
      const details = params?.exceptionDetails || {};
      const exc = details.exception;
      const frame = details.stackTrace?.callFrames?.[0];
      const rawText =
        (exc && (exc.description || (exc.value !== undefined ? String(exc.value) : ""))) ||
        details.text ||
        "Uncaught exception";
      pushEntry(key, {
        level: "error",
        source: "exception",
        text: truncateText(rawText, MAX_MESSAGE_CHARS),
        timestamp: params?.timestamp != null ? params.timestamp : Date.now(),
        url: details.url || frame?.url || null,
        lineNumber: details.lineNumber ?? frame?.lineNumber ?? null,
        columnNumber: details.columnNumber ?? frame?.columnNumber ?? null,
      });
    } else if (method === "Log.entryAdded") {
      const entry = params?.entry || {};
      pushEntry(key, {
        level: normalizeLevel(entry.level || "info") || "info",
        source: "log",
        logSource: entry.source || null,
        text: truncateText(entry.text != null ? String(entry.text) : "", MAX_MESSAGE_CHARS),
        timestamp: entry.timestamp != null ? entry.timestamp : Date.now(),
        url: entry.url || null,
        lineNumber: entry.lineNumber ?? null,
      });
    }
  });
}

if (typeof chrome !== "undefined" && chrome.debugger?.onDetach) {
  chrome.debugger.onDetach.addListener((source) => {
    if (!source) return;
    if (source.targetId != null) capturing.delete(source.targetId);
    if (source.tabId != null) capturing.delete(source.tabId);
  });
}

/**
 * Release captured console buffers and capturing state when a tab closes.
 */
export function cleanupTab(tabId) {
  capturing.delete(tabId);
  buffers.delete(tabId);
  const frames = tabFrames.get(tabId);
  if (frames) {
    for (const targetId of frames) {
      capturing.delete(targetId);
      buffers.delete(targetId);
    }
    tabFrames.delete(tabId);
  }
}

function filterEntries(entries, opts) {
  let out = entries;

  if (opts.level != null && opts.level !== "") {
    const levels = Array.isArray(opts.level) ? opts.level : [opts.level];
    if (levels.length > 0) {
      const want = new Set(levels.map((l) => normalizeLevel(l)));
      out = out.filter((e) => want.has(e.level));
    }
  }

  if (opts.source != null && opts.source !== "") {
    const sources = Array.isArray(opts.source) ? opts.source : [opts.source];
    if (sources.length > 0) {
      const want = new Set(sources.map((s) => String(s).toLowerCase()));
      out = out.filter((e) => want.has(String(e.source || "").toLowerCase()));
    }
  }

  if (opts.filter != null && opts.filter !== "") {
    const f = String(opts.filter).toLowerCase();
    out = out.filter(
      (e) =>
        (e.text && e.text.toLowerCase().includes(f)) ||
        (e.url && e.url.toLowerCase().includes(f)),
    );
  }

  let limit = DEFAULT_LIST_LIMIT;
  if (opts.limit != null) {
    const parsed = Number(opts.limit);
    if (!Number.isFinite(parsed) || parsed < 0) {
      throw new Error("console list limit must be a non-negative number");
    }
    limit = Math.min(Math.floor(parsed), MAX_ENTRIES);
  }

  return limit === 0 ? [] : out.slice(-limit);
}

/**
 * Capture and query console messages, exceptions, and browser log entries.
 */
export async function consoleTool(args = {}, session) {
  const opts = args || {};
  const tabId = getActiveTab(session);
  const target = opts.frame ? { targetId: opts.frame } : tabId;
  const key = opts.frame || tabId;

  if (opts.frame) {
    let frames = tabFrames.get(tabId);
    if (!frames) {
      frames = new Set();
      tabFrames.set(tabId, frames);
    }
    frames.add(opts.frame);
  }

  const cmd = opts.cmd === undefined || opts.cmd === null ? "list" : opts.cmd;
  switch (cmd) {
    case "start": {
      await cdp.ensureDomain(target, "Runtime");
      await cdp.ensureDomain(target, "Log");
      capturing.add(key);
      if (opts.clear === true || !buffers.has(key)) {
        buffers.set(key, []);
      }
      return { success: true, capturing: true };
    }
    case "stop": {
      capturing.delete(key);
      return { success: true, capturing: false };
    }
    case "list": {
      const entries = filterEntries(buffers.get(key) || [], opts);
      return {
        count: entries.length,
        capturing: capturing.has(key),
        entries,
      };
    }
    case "clear": {
      const buf = buffers.get(key);
      const cleared = buf ? buf.length : 0;
      if (buf) buffers.set(key, []);
      return { success: true, cleared };
    }
    default:
      throw new Error(`unknown console cmd: ${cmd} (use start|stop|list|clear)`);
  }
}

export { consoleTool as console };

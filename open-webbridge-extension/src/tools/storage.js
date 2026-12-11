// storage.js — read, write, list, delete, and clear Web Storage (localStorage /
// sessionStorage) in the active tab or a specific cross-origin frame via CDP
// Runtime.evaluate.

import { cdp } from "../cdp.js";
import { getActiveTab } from "../sessions.js";

async function evalStorage(target, type, body) {
  await cdp.ensureDomain(target, "Runtime");
  const storeExpr = type === "session" ? "window.sessionStorage" : "window.localStorage";
  const expression = `(() => {
    const store = ${storeExpr};
    ${body}
  })()`;
  const res = await cdp.send(target, "Runtime.evaluate", {
    expression,
    returnByValue: true,
  });
  if (res && res.exceptionDetails) {
    const d = res.exceptionDetails;
    const msg = (d.exception && d.exception.description) || d.text || "storage evaluation error";
    throw new Error(msg);
  }
  return res && res.result ? res.result.value : undefined;
}

/**
 * Manage localStorage or sessionStorage on the active tab or target frame.
 */
export async function storage(args = {}, session) {
  const tabId = getActiveTab(session);
  const target = args.frame ? { targetId: args.frame } : tabId;
  const type = args.type || "local";
  if (type !== "local" && type !== "session") {
    throw new Error(`unknown storage type: ${type} (use local|session)`);
  }

  const cmd = args.cmd || "get";

  if (cmd === "get" && args.key != null && String(args.key) !== "") {
    const key = String(args.key);
    const out = await evalStorage(
      target,
      type,
      `const k = ${JSON.stringify(key)};
      const v = store.getItem(k);
      return { exists: v !== null, value: v };`,
    );
    return {
      type,
      key,
      exists: Boolean(out && out.exists),
      value: out ? out.value : null,
    };
  }

  if (cmd === "list" || cmd === "get") {
    const prefix = args.prefix != null ? String(args.prefix) : "";
    const filter = args.filter != null ? String(args.filter).toLowerCase() : "";
    const out = await evalStorage(
      target,
      type,
      `const prefix = ${JSON.stringify(prefix)};
      const filter = ${JSON.stringify(filter)};
      const items = [];
      for (let i = 0; i < store.length; i++) {
        const k = store.key(i);
        if (prefix && !k.startsWith(prefix)) continue;
        if (filter && !k.toLowerCase().includes(filter)) continue;
        items.push({ key: k, value: store.getItem(k) });
      }
      items.sort((a, b) => a.key.localeCompare(b.key));
      return { count: items.length, items };`,
    );
    return {
      type,
      count: out ? out.count : 0,
      items: out ? out.items : [],
    };
  }

  if (cmd === "set") {
    if (typeof args.key !== "string" || args.key.trim() === "") {
      throw new Error("storage set requires non-empty key");
    }
    if (args.value == null) {
      throw new Error("storage set requires value");
    }
    const valueStr = typeof args.value === "string" ? args.value : JSON.stringify(args.value);
    const out = await evalStorage(
      target,
      type,
      `try {
        store.setItem(${JSON.stringify(args.key)}, ${JSON.stringify(valueStr)});
        return { ok: true };
      } catch (e) {
        return { ok: false, name: e && e.name, message: (e && e.message) || String(e) };
      }`,
    );
    if (out && out.ok === false) {
      const errName = out.name || "StorageError";
      const errMsg = out.message || errName;
      if (errName === "QuotaExceededError" || /quota/i.test(errMsg)) {
        throw new Error(`QuotaExceededError: failed to set ${type}Storage key "${args.key}": ${errMsg}`);
      }
      throw new Error(`${type}Storage set failed (${errName}): ${errMsg}`);
    }
    return { success: true, type, key: args.key, value: valueStr };
  }

  if (cmd === "delete" || cmd === "remove") {
    if (typeof args.key !== "string" || args.key.trim() === "") {
      throw new Error(`storage ${cmd} requires non-empty key`);
    }
    const out = await evalStorage(
      target,
      type,
      `const k = ${JSON.stringify(args.key)};
      const existed = store.getItem(k) !== null;
      store.removeItem(k);
      return { existed };`,
    );
    return {
      success: true,
      type,
      key: args.key,
      existed: Boolean(out && out.existed),
    };
  }

  if (cmd === "clear") {
    const prefix = args.prefix != null ? String(args.prefix) : "";
    const out = await evalStorage(
      target,
      type,
      `const prefix = ${JSON.stringify(prefix)};
      if (prefix) {
        const keys = [];
        for (let i = 0; i < store.length; i++) {
          const k = store.key(i);
          if (k.startsWith(prefix)) keys.push(k);
        }
        for (const k of keys) store.removeItem(k);
        return { cleared: keys.length };
      }
      const cleared = store.length;
      store.clear();
      return { cleared };`,
    );
    return {
      success: true,
      type,
      cleared: out ? out.cleared : 0,
    };
  }

  throw new Error(`unknown storage cmd: ${cmd} (use get|list|set|delete|remove|clear)`);
}

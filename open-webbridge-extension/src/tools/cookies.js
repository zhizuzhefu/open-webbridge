// cookies.js — read cookies (including HttpOnly) via the CDP Network domain.
//
// HttpOnly cookies are invisible to page JS (`document.cookie`), so `evaluate`
// can never see them — that is exactly the flag a login token like `_m_h5_tk`
// hides behind. The DevTools Protocol bypasses HttpOnly, so this tool can
// export the real session an AI needs to hand off to a backend (e.g. import a
// logged-in account elsewhere).
//
//   cmd:"get"    [urls] [domain]   cookies for the active tab (default: current
//                                  page's frames); pass urls to scope to specific
//                                  origins.
//   cmd:"all"    [domain]          every cookie in the browser profile, optionally
//                                  filtered to one domain (and its subdomains).
//   cmd:"set"    name value [...]  set a cookie (defaults url to active tab if
//                                  neither url nor domain is provided).
//   cmd:"delete" name [...]        delete matching cookie (defaults url to active tab).
//   cmd:"clear"  [domain|urls|all] clear cookies in scope; only calls
//                                  Network.clearBrowserCookies when all:true.
//
// Each cookie carries name, value, domain, path, expires, httpOnly, secure,
// sameSite, and a `session` flag. The result also includes a ready-to-paste
// `header` string ("k=v; k=v; …") for use as a request Cookie: header.

import { cdp } from "../cdp.js";
import { getActiveTab } from "../sessions.js";

// Match a cookie domain against a requested domain: exact, or a subdomain of
// it. Leading dots (".goofish.com") are normalized away on both sides.
function matchesDomain(cookieDomain, want) {
  const c = String(cookieDomain || "").toLowerCase().replace(/^\./, "");
  const w = String(want).toLowerCase().replace(/^\./, "");
  return c === w || c.endsWith("." + w);
}

function shape(c) {
  const persistent = typeof c.expires === "number" && c.expires > 0;
  return {
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path,
    expires: persistent ? c.expires : null, // unix seconds, or null for a session cookie
    session: !persistent,
    httpOnly: !!c.httpOnly,
    secure: !!c.secure,
    sameSite: c.sameSite || null,
  };
}

async function getActiveTabUrl(tabId) {
  const tab = await chrome.tabs.get(tabId);
  return (tab && tab.url) || "";
}

async function applyDefaultScope(tabId, args, params, action) {
  if (args.url) {
    params.url = String(args.url);
  } else if (!args.domain) {
    const tabUrl = await getActiveTabUrl(tabId);
    if (!/^https?:\/\//i.test(tabUrl)) {
      throw new Error(`cookies ${action} requires url or domain when active tab is not http/https`);
    }
    params.url = tabUrl;
  }
  if (args.domain) params.domain = String(args.domain);
}

export async function cookies(args = {}, session) {
  const tabId = getActiveTab(session);
  await cdp.ensureDomain(tabId, "Network");
  const cmd = args.cmd || "get";

  if (cmd === "set") {
    if (typeof args.name !== "string" || args.name.trim() === "") {
      throw new Error("cookies set requires non-empty name");
    }
    if (args.value == null) {
      throw new Error("cookies set requires value");
    }
    const params = { name: args.name, value: String(args.value) };
    await applyDefaultScope(tabId, args, params, "set");
    if (args.path != null) params.path = String(args.path);
    if (args.secure != null) params.secure = Boolean(args.secure);
    if (args.httpOnly != null) params.httpOnly = Boolean(args.httpOnly);
    if (args.sameSite != null) params.sameSite = String(args.sameSite);
    if (args.expires != null) {
      const expires = Number(args.expires);
      if (!Number.isFinite(expires)) {
        throw new Error("cookies set requires finite numeric expires");
      }
      params.expires = expires;
    }

    const res = await cdp.send(tabId, "Network.setCookie", params);
    if (res && res.success === false) {
      throw new Error(`Network.setCookie failed for "${args.name}"`);
    }
    return { success: true, cookie: params };
  }

  if (cmd === "delete") {
    if (typeof args.name !== "string" || args.name.trim() === "") {
      throw new Error("cookies delete requires non-empty name");
    }
    const params = { name: args.name };
    await applyDefaultScope(tabId, args, params, "delete");
    if (args.path != null) params.path = String(args.path);

    await cdp.send(tabId, "Network.deleteCookies", params);
    return { success: true, deleted: args.name };
  }

  if (cmd === "clear") {
    // Safety guard: only wipe the entire browser cookie jar when all:true is explicitly set.
    if (args.all === true) {
      await cdp.send(tabId, "Network.clearBrowserCookies");
      return { success: true, all: true };
    }

    let targets;
    let fallbackUrl = "";
    if (args.domain && !args.urls) {
      const res = await cdp.send(tabId, "Network.getAllCookies");
      targets = (res.cookies || []).filter((c) => matchesDomain(c.domain, args.domain));
    } else {
      let urls;
      if (args.urls) {
        urls = Array.isArray(args.urls) ? args.urls.map(String) : [String(args.urls)];
      } else {
        const tabUrl = await getActiveTabUrl(tabId);
        if (!/^https?:\/\//i.test(tabUrl)) {
          return { success: true, cleared: 0 };
        }
        urls = [tabUrl];
      }
      if (urls.length === 0) {
        return { success: true, cleared: 0 };
      }
      fallbackUrl = urls[0] || "";
      const res = await cdp.send(tabId, "Network.getCookies", { urls });
      targets = res.cookies || [];
      if (args.domain) {
        targets = targets.filter((c) => matchesDomain(c.domain, args.domain));
      }
    }

    let cleared = 0;
    for (const c of targets) {
      const delParams = { name: c.name };
      if (c.domain) delParams.domain = c.domain;
      if (c.path) delParams.path = c.path;
      if (!delParams.domain && fallbackUrl) delParams.url = fallbackUrl;
      await cdp.send(tabId, "Network.deleteCookies", delParams);
      cleared++;
    }
    return { success: true, cleared };
  }

  let list;
  if (cmd === "all") {
    const res = await cdp.send(tabId, "Network.getAllCookies");
    list = res.cookies || [];
  } else if (cmd === "get") {
    const params = {};
    if (args.urls) params.urls = Array.isArray(args.urls) ? args.urls : [String(args.urls)];
    const res = await cdp.send(tabId, "Network.getCookies", params);
    list = res.cookies || [];
  } else {
    throw new Error(`unknown cookies cmd: ${cmd} (use get|all|set|delete|clear)`);
  }

  if (args.domain) list = list.filter((c) => matchesDomain(c.domain, args.domain));
  list.sort(
    (a, b) =>
      String(a.domain || "").localeCompare(String(b.domain || "")) ||
      String(a.name || "").localeCompare(String(b.name || "")),
  );

  const out = list.map(shape);
  const header = out.map((c) => `${c.name}=${c.value}`).join("; ");
  return { count: out.length, cookies: out, header };
}

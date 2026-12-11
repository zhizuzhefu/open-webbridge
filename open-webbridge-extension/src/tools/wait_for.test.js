import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import vm from "node:vm";

// Mock chrome harness installed before importing extension modules (cdp.js
// attaches a top-level onDetach listener on import).
const eventListeners = [];
const detachListeners = [];
let sendHandler = async () => ({});
const sendCalls = [];
const ensuredDomains = [];

globalThis.chrome = {
  runtime: { lastError: null },
  debugger: {
    attach(_debuggee, _version, cb) {
      cb();
    },
    detach(_debuggee, cb) {
      cb();
    },
    sendCommand(debuggee, method, params, cb) {
      sendCalls.push({ debuggee, method, params });
      Promise.resolve(sendHandler(debuggee, method, params))
        .then((res) => {
          globalThis.chrome.runtime.lastError = null;
          cb(res);
        })
        .catch((err) => {
          globalThis.chrome.runtime.lastError = { message: err.message };
          cb(undefined);
          globalThis.chrome.runtime.lastError = null;
        });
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
};

const { cdp } = await import("../cdp.js");
const { bindTab } = await import("../sessions.js");
const { setRefs, clearRefs } = await import("../refs.js");
const { wait_for, cleanupTab, matchUrl } = await import("./wait_for.js");

function emitCdpEvent(source, method, params) {
  for (const fn of eventListeners) {
    fn(source, method, params);
  }
}

function emitDetach(source) {
  for (const fn of detachListeners) {
    fn(source);
  }
}

function createDomSandbox({ url = "https://example.com/", bodyText = "", elements = {} } = {}) {
  const objectTable = new Map();
  let nextObjId = 1;

  function makeDomNode(spec) {
    return {
      isConnected: spec.isConnected !== false,
      innerText: spec.innerText ?? spec.textContent ?? "",
      textContent: spec.textContent ?? spec.innerText ?? "",
      // Simulate position: fixed returning offsetParent === null like real browsers.
      offsetParent: spec.position === "fixed" ? null : (spec.offsetParent ?? {}),
      _style: {
        display: spec.display ?? "block",
        visibility: spec.visibility ?? "visible",
        opacity: spec.opacity ?? "1",
        position: spec.position ?? "static",
      },
      getBoundingClientRect() {
        return spec.rect ?? { width: 100, height: 24 };
      },
      getClientRects() {
        if (spec.clientRects) return spec.clientRects;
        const r = this.getBoundingClientRect();
        return r.width > 0 && r.height > 0 ? [r] : [];
      },
    };
  }

  const sandbox = {
    window: {
      location: { href: url },
      getComputedStyle(el) {
        return el._style;
      },
    },
    document: {
      body: { innerText: bodyText, textContent: bodyText },
      documentElement: { innerText: bodyText, textContent: bodyText },
      querySelector(sel) {
        if (sel === "??invalid" || sel.includes("[invalid")) {
          throw new SyntaxError(`Failed to execute 'querySelector': '${sel}' is not a valid selector.`);
        }
        const spec = elements[sel];
        return spec ? makeDomNode(spec) : null;
      },
    },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);

  return {
    setUrl(next) {
      sandbox.window.location.href = next;
    },
    setBodyText(next) {
      sandbox.document.body.innerText = next;
      sandbox.document.body.textContent = next;
    },
    setElement(sel, spec) {
      if (spec == null) delete elements[sel];
      else elements[sel] = spec;
    },
    registerBackendNode(backendNodeId, spec) {
      const objectId = `obj-${nextObjId++}`;
      objectTable.set(objectId, { backendNodeId, spec });
      return objectId;
    },
    updateBackendNode(backendNodeId, spec) {
      for (const [objectId, entry] of objectTable.entries()) {
        if (entry.backendNodeId === backendNodeId) {
          entry.spec = spec;
          return objectId;
        }
      }
      return null;
    },
    handle(debuggee, method, params) {
      if (method.endsWith(".enable")) {
        ensuredDomains.push({ debuggee, method });
        return {};
      }
      if (method === "DOM.resolveNode") {
        for (const [objectId, entry] of objectTable.entries()) {
          if (entry.backendNodeId === params.backendNodeId) {
            if (!entry.spec) {
              throw new Error("No node with given id found");
            }
            return { object: { objectId } };
          }
        }
        throw new Error("No node with given id found");
      }
      if (method === "Runtime.callFunctionOn") {
        const entry = objectTable.get(params.objectId);
        if (!entry || !entry.spec) {
          throw new Error("Cannot find object with given id");
        }
        const node = makeDomNode(entry.spec);
        const fnArgs = (params.arguments || []).map((a) => a.value);
        const fn = vm.runInContext(`(${params.functionDeclaration})`, sandbox);
        const value = fn.apply(node, fnArgs);
        return { result: { type: typeof value, value } };
      }
      if (method === "Runtime.evaluate") {
        try {
          const value = vm.runInContext(params.expression, sandbox);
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
      return {};
    },
  };
}

beforeEach(() => {
  sendCalls.length = 0;
  ensuredDomains.length = 0;
  cdp.cleanup(7);
  cdp.cleanup({ targetId: "frame-1" });
  cleanupTab(7);
  cleanupTab({ targetId: "frame-1" });
  clearRefs(7);
  clearRefs("frame-1");
  bindTab("default", 7);
});

test("rejects empty conditions and invalid parameters immediately", async () => {
  await assert.rejects(() => wait_for({}, "default"), /at least one condition/i);
  await assert.rejects(() => wait_for({ state: "bogus", selector: "#a" }, "default"), /state/i);
  await assert.rejects(() => wait_for({ state: "visible" }, "default"), /selector/i);
  await assert.rejects(() => wait_for({ selector: "#a", timeout: -1 }, "default"), /timeout/i);
  await assert.rejects(() => wait_for({ selector: "#a", interval: 0 }, "default"), /interval/i);
  await assert.rejects(() => wait_for({ networkIdle: true, idleMs: -5 }, "default"), /idleMs/i);
  await assert.rejects(() => wait_for({ url: "/[unclosed/" }, "default"), /SyntaxError|Invalid regular expression/i);

  const dom = createDomSandbox();
  sendHandler = dom.handle;
  await assert.rejects(
    () => wait_for({ selector: "??invalid", timeout: 500, interval: 10 }, "default"),
    /invalid selector/i
  );
});

test("selector visible handles transition and position: fixed (offsetParent === null)", async () => {
  const dom = createDomSandbox({
    elements: {
      "#banner": { position: "fixed", display: "none", visibility: "visible", opacity: "1", rect: { width: 0, height: 0 } },
    },
  });
  sendHandler = dom.handle;

  setTimeout(() => {
    dom.setElement("#banner", {
      position: "fixed",
      display: "block",
      visibility: "hidden",
      opacity: "1",
      rect: { width: 320, height: 48 },
    });
  }, 15);

  setTimeout(() => {
    dom.setElement("#banner", {
      position: "fixed",
      display: "block",
      visibility: "visible",
      opacity: "0",
      rect: { width: 320, height: 48 },
    });
  }, 30);

  setTimeout(() => {
    dom.setElement("#banner", {
      position: "fixed",
      display: "block",
      visibility: "visible",
      opacity: "1",
      rect: { width: 320, height: 48 },
    });
  }, 45);

  const res = await wait_for({ selector: "#banner", timeout: 500, interval: 10 }, "default");
  assert.equal(res.success, true);
  assert.equal(res.matched.selector, "#banner");
  assert.equal(res.matched.state, "visible");
});

test("selector attached, hidden, and detached states", async () => {
  const dom = createDomSandbox({
    elements: {
      "#hidden-el": { display: "none", rect: { width: 0, height: 0 } },
      "#temp": { display: "block", rect: { width: 50, height: 20 } },
    },
  });
  sendHandler = dom.handle;

  const attachedRes = await wait_for({ selector: "#hidden-el", state: "attached", timeout: 200, interval: 10 }, "default");
  assert.equal(attachedRes.success, true);

  const hiddenRes = await wait_for({ selector: "#hidden-el", state: "hidden", timeout: 200, interval: 10 }, "default");
  assert.equal(hiddenRes.success, true);

  setTimeout(() => dom.setElement("#temp", null), 25);
  const detachedRes = await wait_for({ selector: "#temp", state: "detached", timeout: 500, interval: 10 }, "default");
  assert.equal(detachedRes.success, true);
});

test("@e<N> ref selector resolves and treats node removal as detached/hidden", async () => {
  const dom = createDomSandbox();
  dom.registerBackendNode(42, { display: "block", rect: { width: 80, height: 20 }, innerText: "Save" });
  setRefs(7, new Map([["1", 42]]));
  sendHandler = dom.handle;

  const visRes = await wait_for({ selector: "@e1", state: "visible", timeout: 200, interval: 10 }, "default");
  assert.equal(visRes.success, true);

  setTimeout(() => dom.updateBackendNode(42, null), 25);
  const detRes = await wait_for({ selector: "@e1", state: "detached", timeout: 500, interval: 10 }, "default");
  assert.equal(detRes.success, true);

  await assert.rejects(() => wait_for({ selector: "@e999", timeout: 200 }, "default"), /unknown element ref/i);
});

test("text waits for document.body or selector element text", async () => {
  const dom = createDomSandbox({
    bodyText: "Initial page",
    elements: {
      "#status": { display: "none", innerText: "Ready", rect: { width: 0, height: 0 } },
    },
  });
  sendHandler = dom.handle;

  setTimeout(() => dom.setBodyText("Initial page - Loaded OK"), 25);
  const pageRes = await wait_for({ text: "Loaded OK", timeout: 500, interval: 10 }, "default");
  assert.equal(pageRes.success, true);

  // Element has text "Ready" but is hidden; must wait until visible too.
  setTimeout(() => {
    dom.setElement("#status", { display: "block", innerText: "Ready", rect: { width: 80, height: 20 } });
  }, 25);
  const elRes = await wait_for({ selector: "#status", text: "Ready", timeout: 500, interval: 10 }, "default");
  assert.equal(elRes.success, true);
});

test("url supports substring, wildcard *, and /regex/flags", async () => {
  assert.equal(matchUrl("https://example.com/dashboard/settings", "/dashboard/settings"), true);
  assert.equal(matchUrl("https://example.com/orders/42/confirm", "https://example.com/orders/*/confirm"), true);
  assert.equal(matchUrl("https://other.com/?next=https://example.com/orders/42/confirm", "https://example.com/orders/*/confirm"), false);
  assert.equal(matchUrl("https://example.com/Orders/42", "/orders\\/\\d+/i"), true);

  const dom = createDomSandbox({ url: "https://example.com/loading" });
  sendHandler = dom.handle;

  setTimeout(() => dom.setUrl("https://example.com/orders/99/confirm"), 25);
  const res = await wait_for({ url: "https://example.com/orders/*/confirm", timeout: 500, interval: 10 }, "default");
  assert.equal(res.success, true);
  assert.equal(res.matched.url, "https://example.com/orders/99/confirm");
});

test("condition retries transient navigation context errors and supports awaitPromise", async () => {
  let attempt = 0;
  sendHandler = async (_debuggee, method, params) => {
    if (method.endsWith(".enable")) return {};
    if (method === "Runtime.evaluate") {
      assert.equal(params.expression, "window.__appReady()");
      assert.equal(params.awaitPromise, true);
      assert.equal(params.returnByValue, true);
      attempt++;
      if (attempt === 1) throw new Error("Execution context was destroyed.");
      if (attempt === 2) {
        return {
          exceptionDetails: {
            text: "Cannot find context with specified id",
          },
        };
      }
      if (attempt === 3) return { result: { type: "boolean", value: false } };
      return { result: { type: "boolean", value: true } };
    }
    return {};
  };

  const res = await wait_for({ condition: "window.__appReady()", timeout: 500, interval: 10 }, "default");
  assert.equal(res.success, true);
  assert.equal(attempt, 4);
});

test("networkIdle ignores WebSocket/EventSource and waits for idleMs after last HTTP request", async () => {
  sendHandler = async () => ({});

  const promise = wait_for({ state: "networkidle", idleMs: 60, interval: 10, timeout: 1000 }, "default");

  // Give ensureDomain("Network") a tick to complete.
  await new Promise((r) => setTimeout(r, 15));

  // WebSocket & EventSource must be ignored.
  emitCdpEvent({ tabId: 7 }, "Network.requestWillBeSent", { requestId: "ws-1", type: "WebSocket" });
  emitCdpEvent({ tabId: 7 }, "Network.requestWillBeSent", { requestId: "sse-1", type: "EventSource" });

  // Start a real XHR request.
  emitCdpEvent({ tabId: 7 }, "Network.requestWillBeSent", { requestId: "xhr-1", type: "XHR" });

  await new Promise((r) => setTimeout(r, 40));
  emitCdpEvent({ tabId: 7 }, "Network.loadingFinished", { requestId: "xhr-1" });
  const finishedAt = Date.now();

  const res = await promise;
  const elapsedSinceFinish = Date.now() - finishedAt;
  assert.equal(res.success, true);
  assert.equal(res.matched.networkIdle, true);
  assert.ok(elapsedSinceFinish >= 50, `expected idle wait >= 50ms after loadingFinished, got ${elapsedSinceFinish}ms`);
  assert.ok(sendCalls.some((c) => c.method === "Network.enable"));
});

test("networkIdle clears inflight on requestServedFromCache and cleanupTab resets state", async () => {
  sendHandler = async () => ({});

  const promise = wait_for({ networkIdle: true, idleMs: 40, interval: 10, timeout: 500 }, "default");
  await new Promise((r) => setTimeout(r, 10));
  emitCdpEvent({ tabId: 7 }, "Network.requestWillBeSent", { requestId: "cached-1", type: "Script" });
  setTimeout(() => {
    emitCdpEvent({ tabId: 7 }, "Network.requestServedFromCache", { requestId: "cached-1" });
  }, 15);

  const res = await promise;
  assert.equal(res.success, true);

  // Verify cleanupTab drops stuck inflight requests.
  emitCdpEvent({ tabId: 7 }, "Network.requestWillBeSent", { requestId: "hung-1", type: "XHR" });
  cleanupTab(7);
  const res2 = await wait_for({ networkIdle: true, idleMs: 25, interval: 10, timeout: 300 }, "default");
  assert.equal(res2.success, true);
});

test("combines selector, text, url, and condition together", async () => {
  const dom = createDomSandbox({
    url: "https://example.com/step1",
    elements: {
      "#panel": { display: "block", innerText: "Loading", rect: { width: 100, height: 50 } },
    },
  });
  sendHandler = dom.handle;

  setTimeout(() => {
    dom.setUrl("https://example.com/step2");
    dom.setElement("#panel", { display: "block", innerText: "Ready!", rect: { width: 100, height: 50 } });
  }, 25);

  const res = await wait_for(
    {
      selector: "#panel",
      text: "Ready!",
      url: "*/step2",
      condition: "document.querySelector('#panel') !== null",
      timeout: 500,
      interval: 10,
    },
    "default"
  );
  assert.equal(res.success, true);
  assert.equal(res.matched.selector, "#panel");
  assert.equal(res.matched.text, "Ready!");
  assert.equal(res.matched.url, "https://example.com/step2");
  assert.equal(res.matched.condition, true);
});

test("supports frame targetId and clears network state on onDetach", async () => {
  const dom = createDomSandbox({ url: "https://iframe.example.com/inner" });
  sendHandler = dom.handle;

  const p = wait_for({ frame: "frame-1", url: "iframe.example.com", networkIdle: true, idleMs: 30, interval: 10, timeout: 500 }, "default");
  await new Promise((r) => setTimeout(r, 10));
  emitCdpEvent({ targetId: "frame-1" }, "Network.requestWillBeSent", { requestId: "f-1", type: "Fetch" });
  setTimeout(() => {
    emitCdpEvent({ targetId: "frame-1" }, "Network.loadingFailed", { requestId: "f-1" });
  }, 20);

  const res = await p;
  assert.equal(res.success, true);
  assert.equal(res.frame, "frame-1");
  assert.ok(sendCalls.some((c) => c.debuggee.targetId === "frame-1"));

  // After detach, an unclosed inflight request must be cleared so subsequent wait doesn't hang.
  emitCdpEvent({ targetId: "frame-1" }, "Network.requestWillBeSent", { requestId: "stuck", type: "Fetch" });
  emitDetach({ targetId: "frame-1" });
  const res2 = await wait_for({ frame: "frame-1", networkIdle: true, idleMs: 25, interval: 10, timeout: 500 }, "default");
  assert.equal(res2.success, true);
});

test("throws clear timeout error including waiting conditions", async () => {
  const dom = createDomSandbox({ url: "https://example.com/start" });
  sendHandler = dom.handle;

  await assert.rejects(
    () => wait_for({ selector: "#never", text: "Done", timeout: 60, interval: 10 }, "default"),
    (err) => {
      assert.match(err.message, /wait_for timed out after 60ms/);
      assert.match(err.message, /#never/);
      assert.match(err.message, /Done/);
      return true;
    }
  );
});

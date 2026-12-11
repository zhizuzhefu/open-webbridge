import assert from "node:assert/strict";
import { test } from "node:test";

// Install globalThis.chrome mock before importing modules that depend on cdp.js.
const tabStates = new Map(); // tabId -> { cdpCommands: [], boxFail: bool, lastCallOnFn: null }
const targetStates = new Map(); // targetId -> { cdpCommands: [] }

function getTargetState(debuggee) {
  if (debuggee.targetId != null) {
    let s = targetStates.get(debuggee.targetId);
    if (!s) {
      s = { cdpCommands: [], boxFail: false };
      targetStates.set(debuggee.targetId, s);
    }
    return s;
  }
  let s = tabStates.get(debuggee.tabId);
  if (!s) {
    s = { cdpCommands: [], boxFail: false };
    tabStates.set(debuggee.tabId, s);
  }
  return s;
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
      return { id: tabId, url: "https://example.com/", status: "complete", title: "Example" };
    },
    async query() {
      return [];
    },
  },
  debugger: {
    onDetach: { addListener() {} },
    attach(debuggee, version, cb) {
      globalThis.chrome.runtime.lastError = null;
      cb();
    },
    detach(debuggee, cb) {
      globalThis.chrome.runtime.lastError = null;
      cb();
    },
    getTargets(cb) {
      cb([]);
    },
    sendCommand(debuggee, method, params, cb) {
      globalThis.chrome.runtime.lastError = null;
      const state = getTargetState(debuggee);
      state.cdpCommands.push({ method, params });

      if (method === "Runtime.evaluate") {
        if (String(params.expression).includes("document.querySelector")) {
          cb({ result: { objectId: "obj-1", subtype: "node" } });
          return;
        }
        cb({ result: { value: undefined } });
        return;
      }
      if (method === "DOM.resolveNode") {
        cb({ object: { objectId: "obj-ref-1" } });
        return;
      }
      if (method === "DOM.getBoxModel") {
        if (state.boxFail) {
          globalThis.chrome.runtime.lastError = { message: "Could not compute box model." };
          cb(undefined);
          return;
        }
        cb({ model: { content: [100, 200, 140, 200, 140, 220, 100, 220] } });
        return;
      }
      if (method === "Runtime.callFunctionOn") {
        if (String(params.functionDeclaration).includes("tagName")) {
          cb({ result: { value: { tag: "button", text: "Submit" } } });
          return;
        }
        if (String(params.functionDeclaration).includes("scrollWidth")) {
          const [hasAbsolute, left, top, dx, dy] = (params.arguments || []).map((a) => a.value);
          const scrollLeft = (hasAbsolute && left != null ? left : 0) + (dx || 0);
          const scrollTop = (hasAbsolute && top != null ? top : 0) + (dy || 0);
          cb({
            result: {
              value: {
                scrollLeft,
                scrollTop,
                scrollWidth: 800,
                scrollHeight: 1200,
              },
            },
          });
          return;
        }
        cb({ result: { value: undefined } });
        return;
      }
      cb({});
    },
  },
};

const sessionsMod = await import("../sessions.js");
const interactMod = await import("./interact.js");

let nextId = 100;
function setupSession(opts = {}) {
  const tabId = nextId++;
  const session = `interact-test-${tabId}`;
  tabStates.set(tabId, { cdpCommands: [], boxFail: !!opts.boxFail });
  sessionsMod.bindTab(session, tabId);
  return { tabId, session, state: tabStates.get(tabId) };
}

test("resolveObjectId preserves 3-parameter signature", () => {
  assert.equal(interactMod.resolveObjectId.length, 3);
});

test("parseModifiers maps Alt/Control/Meta/Shift bitmasks from arrays and strings", () => {
  assert.equal(interactMod.parseModifiers(), 0);
  assert.equal(interactMod.parseModifiers([]), 0);
  assert.equal(interactMod.parseModifiers("Alt"), 1);
  assert.equal(interactMod.parseModifiers("Control"), 2);
  assert.equal(interactMod.parseModifiers("Ctrl"), 2);
  assert.equal(interactMod.parseModifiers("Meta"), 4);
  assert.equal(interactMod.parseModifiers("Cmd"), 4);
  assert.equal(interactMod.parseModifiers(["Control", "Shift"]), 2 | 8);
  assert.equal(interactMod.parseModifiers("Meta+Alt"), 4 | 1);
});

test("parseKeyCombo parses combos, Control++, and key codes", () => {
  const ctrlA = interactMod.parseKeyCombo("Control+A");
  assert.equal(ctrlA.modifiers, 2);
  assert.equal(ctrlA.code, "KeyA");
  assert.equal(ctrlA.windowsVirtualKeyCode, 65);
  assert.equal(ctrlA.text, undefined);

  const metaC = interactMod.parseKeyCombo("Meta+C");
  assert.equal(metaC.modifiers, 4);
  assert.equal(metaC.code, "KeyC");
  assert.equal(metaC.windowsVirtualKeyCode, 67);
  assert.equal(metaC.text, undefined);

  const shiftEnter = interactMod.parseKeyCombo("Shift+Enter");
  assert.equal(shiftEnter.modifiers, 8);
  assert.equal(shiftEnter.key, "Enter");
  assert.equal(shiftEnter.code, "Enter");
  assert.equal(shiftEnter.windowsVirtualKeyCode, 13);
  assert.equal(shiftEnter.text, "\r");

  const ctrlShiftZ = interactMod.parseKeyCombo("Control+Shift+Z");
  assert.equal(ctrlShiftZ.modifiers, 10);
  assert.equal(ctrlShiftZ.key, "Z");
  assert.equal(ctrlShiftZ.code, "KeyZ");
  assert.equal(ctrlShiftZ.windowsVirtualKeyCode, 90);
  assert.equal(ctrlShiftZ.text, undefined);

  const ctrlPlus = interactMod.parseKeyCombo("Control++");
  assert.equal(ctrlPlus.modifiers, 2);
  assert.equal(ctrlPlus.key, "+");
  assert.equal(ctrlPlus.text, undefined);

  const digit = interactMod.parseKeyCombo("0");
  assert.equal(digit.code, "Digit0");
  assert.equal(digit.windowsVirtualKeyCode, 48);
  assert.equal(digit.text, "0");

  const space = interactMod.parseKeyCombo("Space");
  assert.equal(space.key, " ");
  assert.equal(space.code, "Space");
  assert.equal(space.windowsVirtualKeyCode, 32);

  const f12 = interactMod.parseKeyCombo("F12");
  assert.equal(f12.code, "F12");
  assert.equal(f12.windowsVirtualKeyCode, 123);
  assert.equal(f12.text, undefined);
});

test("press_key Control+A sends modifier down/up without char event", async () => {
  const { session, state } = setupSession();
  const res = await interactMod.press_key({ key: "Control+A" }, session);
  assert.equal(res.success, true);

  const keyEvents = state.cdpCommands
    .filter((c) => c.method === "Input.dispatchKeyEvent")
    .map((c) => c.params);

  assert.equal(keyEvents.some((e) => e.type === "char"), false);
  assert.deepEqual(
    keyEvents.map((e) => [e.type, e.key, e.modifiers || 0]),
    [
      ["keyDown", "Control", 2],
      ["keyDown", "a", 2],
      ["keyUp", "a", 2],
      ["keyUp", "Control", 0],
    ]
  );
  assert.equal(keyEvents[1].code, "KeyA");
  assert.equal(keyEvents[1].windowsVirtualKeyCode, 65);
  assert.equal(keyEvents[1].text, undefined);
});

test("press_key Control+Shift+Z presses modifiers in order and releases in reverse", async () => {
  const { session, state } = setupSession();
  await interactMod.press_key({ key: "Control+Shift+Z" }, session);
  const keyEvents = state.cdpCommands
    .filter((c) => c.method === "Input.dispatchKeyEvent")
    .map((c) => [c.params.type, c.params.key, c.params.modifiers || 0]);

  assert.deepEqual(keyEvents, [
    ["keyDown", "Control", 2],
    ["keyDown", "Shift", 10],
    ["keyDown", "Z", 10],
    ["keyUp", "Z", 10],
    ["keyUp", "Shift", 2],
    ["keyUp", "Control", 0],
  ]);
});

test("press_key supports args.modifiers and preserves single-key and frame behavior", async () => {
  const { session } = setupSession();
  const frameId = "iframe-target-1";
  targetStates.set(frameId, { cdpCommands: [] });

  await interactMod.press_key({ key: "c", modifiers: ["Meta"], selector: "#input", frame: frameId }, session);
  const frameCmds = targetStates.get(frameId).cdpCommands;
  assert.equal(frameCmds.some((c) => c.method === "Runtime.callFunctionOn"), true);
  const keyEvents = frameCmds.filter((c) => c.method === "Input.dispatchKeyEvent").map((c) => c.params);
  assert.equal(keyEvents.some((e) => e.type === "char"), false);
  assert.equal(keyEvents[1].modifiers, 4);

  const { session: s2, state: st2 } = setupSession();
  await interactMod.press_key({ key: "Enter" }, s2);
  const singleEvents = st2.cdpCommands.filter((c) => c.method === "Input.dispatchKeyEvent").map((c) => c.params.type);
  assert.deepEqual(singleEvents, ["keyDown", "char", "keyUp"]);
});

test("click supports right, middle, doubleClick/clickCount and modifiers", async () => {
  const { session: s1, state: st1 } = setupSession();
  const rightRes = await interactMod.click({ selector: "#btn", button: "right", modifiers: ["Shift"] }, s1);
  assert.deepEqual(rightRes, {
    success: true,
    method: "mouse",
    button: "right",
    clickCount: 1,
    tag: "button",
    text: "Submit",
  });
  const rightMouse = st1.cdpCommands.filter((c) => c.method === "Input.dispatchMouseEvent").map((c) => c.params);
  assert.equal(rightMouse[1].type, "mousePressed");
  assert.equal(rightMouse[1].button, "right");
  assert.equal(rightMouse[1].buttons, 2);
  assert.equal(rightMouse[1].modifiers, 8);

  const { session: s2, state: st2 } = setupSession();
  const midRes = await interactMod.click({ selector: "#btn", button: "middle" }, s2);
  assert.equal(midRes.button, "middle");
  const midMouse = st2.cdpCommands.filter((c) => c.method === "Input.dispatchMouseEvent").map((c) => c.params);
  assert.equal(midMouse[1].buttons, 4);

  const { session: s3, state: st3 } = setupSession();
  const dblRes = await interactMod.click({ selector: "#btn", doubleClick: true }, s3);
  assert.equal(dblRes.clickCount, 2);
  const dblMouse = st3.cdpCommands.filter((c) => c.method === "Input.dispatchMouseEvent").map((c) => c.params);
  assert.deepEqual(
    dblMouse.map((e) => [e.type, e.clickCount || 0]),
    [
      ["mouseMoved", 0],
      ["mousePressed", 1],
      ["mouseReleased", 1],
      ["mousePressed", 2],
      ["mouseReleased", 2],
    ]
  );
});

test("click synthetic fallback supports right contextmenu and double-click dblclick", async () => {
  const { session: s1, state: st1 } = setupSession({ boxFail: true });
  const r1 = await interactMod.click({ selector: "#btn", button: "right" }, s1);
  assert.equal(r1.method, "synthetic");
  assert.equal(r1.button, "right");
  const call1 = st1.cdpCommands.find(
    (c) => c.method === "Runtime.callFunctionOn" && c.params.functionDeclaration.includes("contextmenu")
  );
  assert.ok(call1);

  const { session: s2, state: st2 } = setupSession({ boxFail: true });
  const r2 = await interactMod.click({ selector: "#btn", dblclick: true }, s2);
  assert.equal(r2.method, "synthetic");
  assert.equal(r2.clickCount, 2);
  const call2 = st2.cdpCommands.find(
    (c) => c.method === "Runtime.callFunctionOn" && c.params.functionDeclaration.includes("dblclick")
  );
  assert.ok(call2);
});

test("scroll supports container scroll, mouseWheel, and preserves element/window modes", async () => {
  const { session: s1 } = setupSession();
  const cRes = await interactMod.scroll({ selector: ".list", deltaY: 150, deltaX: 20 }, s1);
  assert.deepEqual(cRes, {
    success: true,
    mode: "container",
    scrollLeft: 20,
    scrollTop: 150,
    scrollWidth: 800,
    scrollHeight: 1200,
  });

  const { session: s2 } = setupSession();
  const absRes = await interactMod.scroll({ selector: ".list", top: 300, left: 40 }, s2);
  assert.equal(absRes.mode, "container");
  assert.equal(absRes.scrollLeft, 40);
  assert.equal(absRes.scrollTop, 300);

  const { session: s3, state: st3 } = setupSession();
  const wheelSel = await interactMod.scroll({ selector: ".list", wheel: true, deltaY: 240 }, s3);
  assert.deepEqual(wheelSel, {
    success: true,
    mode: "wheel",
    deltaX: 0,
    deltaY: 240,
    point: { x: 120, y: 210 },
  });
  const wheelEvt = st3.cdpCommands.find((c) => c.method === "Input.dispatchMouseEvent");
  assert.deepEqual(wheelEvt.params, {
    type: "mouseWheel",
    x: 120,
    y: 210,
    deltaX: 0,
    deltaY: 240,
  });

  const { session: s4, state: st4 } = setupSession();
  const wheelPt = await interactMod.scroll({ mode: "wheel", atX: 50, atY: 60, deltaX: -10, deltaY: 80 }, s4);
  assert.deepEqual(wheelPt, {
    success: true,
    mode: "wheel",
    deltaX: -10,
    deltaY: 80,
    point: { x: 50, y: 60 },
  });
  const wheelPtEvt = st4.cdpCommands.find((c) => c.method === "Input.dispatchMouseEvent");
  assert.equal(wheelPtEvt.params.type, "mouseWheel");

  const { session: s5 } = setupSession();
  const elemRes = await interactMod.scroll({ selector: "#item" }, s5);
  assert.deepEqual(elemRes, { success: true, mode: "element" });

  const { session: s6 } = setupSession();
  const winRes = await interactMod.scroll({ x: 10, y: 200 }, s6);
  assert.deepEqual(winRes, { success: true, mode: "window", x: 10, y: 200 });
});

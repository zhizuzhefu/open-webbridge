// interact.js — element-level actions: click, fill, hover, scroll, press_key,
// select_option, upload, drag, tap. Selectors are either @e<N> refs from
// snapshot or raw CSS selectors. An optional `frame` arg (a targetId from the
// `frames` tool) runs the action inside a cross-origin iframe.

import { cdp } from "../cdp.js";
import { getActiveTab } from "../sessions.js";
import { getBackendId } from "../refs.js";

// targetOf resolves the CDP target + ref-store key for a tool call.
function targetOf(session, args) {
  const tabId = getActiveTab(session);
  const target = args.frame ? { targetId: args.frame } : tabId;
  const refKey = args.frame || tabId;
  return { target, refKey };
}

// resolveObjectId turns a selector into a CDP Runtime objectId on `target`.
export async function resolveObjectId(target, selector, refKey) {
  if (!selector) throw new Error("selector is required");
  const refMatch = /^@?e(\d+)$/i.exec(String(selector).trim());
  if (refMatch) {
    const backendNodeId = getBackendId(refKey, refMatch[1]);
    if (backendNodeId == null) {
      throw new Error(`unknown element ref ${selector} — take a fresh snapshot first (same frame)`);
    }
    const res = await cdp.send(target, "DOM.resolveNode", { backendNodeId });
    if (!res.object || !res.object.objectId) {
      throw new Error(`could not resolve ref ${selector}`);
    }
    return res.object.objectId;
  }
  await cdp.ensureDomain(target, "Runtime");
  const res = await cdp.send(target, "Runtime.evaluate", {
    expression: `document.querySelector(${JSON.stringify(selector)})`,
    returnByValue: false,
  });
  if (res.exceptionDetails) throw new Error(`invalid selector: ${selector}`);
  if (!res.result || res.result.subtype === "null" || !res.result.objectId) {
    throw new Error(`no element matches selector: ${selector}`);
  }
  return res.result.objectId;
}

async function callOn(target, objectId, functionDeclaration, args) {
  const res = await cdp.send(target, "Runtime.callFunctionOn", {
    objectId,
    functionDeclaration,
    arguments: (args || []).map((v) => ({ value: v })),
    returnByValue: true,
    awaitPromise: true,
  });
  if (res.exceptionDetails) {
    const d = res.exceptionDetails;
    throw new Error((d.exception && d.exception.description) || d.text || "call failed");
  }
  return res.result.value;
}

function centerOf(boxModel) {
  const q = boxModel.model.content;
  const xs = [q[0], q[2], q[4], q[6]];
  const ys = [q[1], q[3], q[5], q[7]];
  return {
    x: (xs[0] + xs[1] + xs[2] + xs[3]) / 4,
    y: (ys[0] + ys[1] + ys[2] + ys[3]) / 4,
  };
}

// pointFor returns viewport coordinates from a selector or explicit x/y.
async function pointFor(target, refKey, selector, x, y) {
  if (selector) {
    const objectId = await resolveObjectId(target, selector, refKey);
    await callOn(target, objectId, "function(){ this.scrollIntoView({block:'center',inline:'center'}); }");
    const box = await cdp.send(target, "DOM.getBoxModel", { objectId });
    return centerOf(box);
  }
  if (x == null || y == null) throw new Error("provide a selector or explicit x/y");
  return { x: Number(x), y: Number(y) };
}

const BUTTON_MASKS = { left: 1, right: 2, middle: 4 };

export async function click(args, session) {
  const { target, refKey } = targetOf(session, args);
  const button = String(args.button || "left").toLowerCase();
  const buttons = BUTTON_MASKS[button];
  if (!buttons) throw new Error(`invalid mouse button: ${args.button}`);

  let clickCount = 1;
  if (args.clickCount != null) {
    clickCount = Math.floor(Number(args.clickCount));
    if (!Number.isFinite(clickCount) || clickCount < 1) {
      throw new Error(`invalid clickCount: ${args.clickCount}`);
    }
  } else if (args.doubleClick || args.dblclick) {
    clickCount = 2;
  }
  const modifiers = parseModifiers(args.modifiers);

  const objectId = await resolveObjectId(target, args.selector, refKey);
  await callOn(target, objectId, "function(){ this.scrollIntoView({block:'center',inline:'center'}); }");

  let dispatched = false;
  try {
    const box = await cdp.send(target, "DOM.getBoxModel", { objectId });
    const { x, y } = centerOf(box);
    await cdp.attach(target);
    const modOpt = modifiers ? { modifiers } : {};
    await cdp.send(target, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, ...modOpt });
    for (let i = 1; i <= clickCount; i++) {
      await cdp.send(target, "Input.dispatchMouseEvent", {
        type: "mousePressed",
        x,
        y,
        button,
        buttons,
        clickCount: i,
        ...modOpt,
      });
      await cdp.send(target, "Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x,
        y,
        button,
        buttons,
        clickCount: i,
        ...modOpt,
      });
    }
    dispatched = true;
  } catch {
    // Off-screen / zero-size; fall back to a synthetic click.
  }
  if (!dispatched) {
    await callOn(
      target,
      objectId,
      `function(button, clickCount, modifiers){
        const opts = {
          bubbles: true,
          cancelable: true,
          ctrlKey: !!(modifiers & 2),
          altKey: !!(modifiers & 1),
          shiftKey: !!(modifiers & 8),
          metaKey: !!(modifiers & 4),
        };
        if (button === "right") {
          this.dispatchEvent(new MouseEvent("mousedown", { ...opts, button: 2, buttons: 2 }));
          this.dispatchEvent(new MouseEvent("mouseup", { ...opts, button: 2, buttons: 2 }));
          this.dispatchEvent(new MouseEvent("contextmenu", { ...opts, button: 2, buttons: 2 }));
          return;
        }
        if (button === "middle") {
          this.dispatchEvent(new MouseEvent("mousedown", { ...opts, button: 1, buttons: 4 }));
          this.dispatchEvent(new MouseEvent("mouseup", { ...opts, button: 1, buttons: 4 }));
          this.dispatchEvent(new MouseEvent("auxclick", { ...opts, button: 1, buttons: 4 }));
          return;
        }
        for (let i = 0; i < clickCount; i++) this.click();
        if (clickCount >= 2) {
          this.dispatchEvent(new MouseEvent("dblclick", { ...opts, button: 0, detail: clickCount }));
        }
      }`,
      [button, clickCount, modifiers]
    );
  }
  const info = await callOn(
    target,
    objectId,
    "function(){ return {tag:(this.tagName||'').toLowerCase(), text:((this.innerText||this.value||this.getAttribute&&this.getAttribute('aria-label')||'')+'').trim().slice(0,120)}; }"
  );
  return { success: true, method: dispatched ? "mouse" : "synthetic", button, clickCount, ...info };
}

export async function fill(args, session) {
  const { target, refKey } = targetOf(session, args);
  const objectId = await resolveObjectId(target, args.selector, refKey);
  const fn = `function(value){
    const el=this; el.focus();
    const tag=(el.tagName||'').toLowerCase();
    if (el.isContentEditable){
      const sel=window.getSelection(); const r=document.createRange();
      r.selectNodeContents(el); sel.removeAllRanges(); sel.addRange(r);
      document.execCommand('insertText', false, value);
      return {mode:'contenteditable', tag};
    }
    let proto = HTMLInputElement.prototype;
    if (tag==='textarea') proto = HTMLTextAreaElement.prototype;
    const d = Object.getOwnPropertyDescriptor(proto,'value');
    if (d && d.set) d.set.call(el, value); else el.value = value;
    el.dispatchEvent(new Event('input',{bubbles:true}));
    el.dispatchEvent(new Event('change',{bubbles:true}));
    return {mode:'value', tag};
  }`;
  const r = await callOn(target, objectId, fn, [args.value == null ? "" : String(args.value)]);
  return { success: true, ...r };
}

export async function hover(args, session) {
  const { target, refKey } = targetOf(session, args);
  const pt = await pointFor(target, refKey, args.selector, args.x, args.y);
  await cdp.attach(target);
  await cdp.send(target, "Input.dispatchMouseEvent", { type: "mouseMoved", x: pt.x, y: pt.y });
  return { success: true };
}

export async function scroll(args, session) {
  const { target, refKey } = targetOf(session, args);
  await cdp.ensureDomain(target, "Runtime");

  if (args.wheel === true || args.mode === "wheel") {
    const deltaX = Number(args.deltaX != null ? args.deltaX : args.x || 0);
    const deltaY = Number(args.deltaY != null ? args.deltaY : args.y || 0);
    let point;
    if (args.selector) {
      point = await pointFor(target, refKey, args.selector, args.atX, args.atY);
    } else if (args.atX != null && args.atY != null) {
      point = { x: Number(args.atX), y: Number(args.atY) };
    } else {
      point = { x: 0, y: 0 };
    }
    const modifiers = parseModifiers(args.modifiers);
    await cdp.attach(target);
    await cdp.send(target, "Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: point.x,
      y: point.y,
      deltaX,
      deltaY,
      ...(modifiers ? { modifiers } : {}),
    });
    return { success: true, mode: "wheel", deltaX, deltaY, point };
  }

  if (args.selector) {
    const objectId = await resolveObjectId(target, args.selector, refKey);
    const hasOffset =
      args.x != null ||
      args.y != null ||
      args.deltaX != null ||
      args.deltaY != null ||
      args.top != null ||
      args.left != null;
    if (hasOffset) {
      const hasAbsolute = args.left != null || args.top != null;
      const left = args.left != null ? Number(args.left) : null;
      const top = args.top != null ? Number(args.top) : null;
      const dx = Number(args.deltaX != null ? args.deltaX : args.x || 0);
      const dy = Number(args.deltaY != null ? args.deltaY : args.y || 0);
      const res = await callOn(
        target,
        objectId,
        `function(hasAbsolute, left, top, dx, dy){
          if (hasAbsolute) {
            this.scrollTo(left != null ? left : this.scrollLeft, top != null ? top : this.scrollTop);
          }
          if (!hasAbsolute || dx || dy) {
            this.scrollBy(dx, dy);
          }
          return {
            scrollLeft: this.scrollLeft,
            scrollTop: this.scrollTop,
            scrollWidth: this.scrollWidth,
            scrollHeight: this.scrollHeight,
          };
        }`,
        [hasAbsolute, left, top, dx, dy]
      );
      return { success: true, mode: "container", ...res };
    }
    await callOn(target, objectId, "function(){ this.scrollIntoView({block:'center',inline:'center'}); }");
    return { success: true, mode: "element" };
  }
  const dx = Number(args.x != null ? args.x : args.deltaX || 0);
  const dy = Number(args.y != null ? args.y : args.deltaY || 0);
  await cdp.send(target, "Runtime.evaluate", { expression: `window.scrollBy(${dx}, ${dy})` });
  return { success: true, mode: "window", x: dx, y: dy };
}

const MODIFIER_SPECS = {
  alt: { bit: 1, key: "Alt", code: "AltLeft", windowsVirtualKeyCode: 18 },
  option: { bit: 1, key: "Alt", code: "AltLeft", windowsVirtualKeyCode: 18 },
  control: { bit: 2, key: "Control", code: "ControlLeft", windowsVirtualKeyCode: 17 },
  ctrl: { bit: 2, key: "Control", code: "ControlLeft", windowsVirtualKeyCode: 17 },
  meta: { bit: 4, key: "Meta", code: "MetaLeft", windowsVirtualKeyCode: 91 },
  cmd: { bit: 4, key: "Meta", code: "MetaLeft", windowsVirtualKeyCode: 91 },
  command: { bit: 4, key: "Meta", code: "MetaLeft", windowsVirtualKeyCode: 91 },
  shift: { bit: 8, key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 },
};

const CANONICAL_MODIFIERS = [
  MODIFIER_SPECS.control,
  MODIFIER_SPECS.alt,
  MODIFIER_SPECS.shift,
  MODIFIER_SPECS.meta,
];

// parseModifiers turns a modifier name, delimiter-separated string, or array into a CDP bitmask.
export function parseModifiers(modifiers) {
  if (modifiers == null || modifiers === "") return 0;
  if (typeof modifiers === "number") {
    if (!Number.isFinite(modifiers) || modifiers < 0) throw new Error(`invalid modifiers: ${modifiers}`);
    return modifiers & 15;
  }
  const parts = Array.isArray(modifiers)
    ? modifiers.flatMap((m) => String(m).split(/[+,\s]+/))
    : String(modifiers).split(/[+,\s]+/);
  let mask = 0;
  for (const raw of parts) {
    const token = raw.trim().toLowerCase();
    if (!token) continue;
    const spec = MODIFIER_SPECS[token];
    if (!spec) throw new Error(`unknown modifier: ${raw.trim()}`);
    mask |= spec.bit;
  }
  return mask;
}

const KEYS = {
  Enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
  Escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 },
  Delete: { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 },
  PageDown: { key: "PageDown", code: "PageDown", windowsVirtualKeyCode: 34 },
  PageUp: { key: "PageUp", code: "PageUp", windowsVirtualKeyCode: 33 },
  Home: { key: "Home", code: "Home", windowsVirtualKeyCode: 36 },
  End: { key: "End", code: "End", windowsVirtualKeyCode: 35 },
};

const KEYS_LOWER = Object.fromEntries(Object.entries(KEYS).map(([k, v]) => [k.toLowerCase(), v]));

const PUNCTUATION_KEYS = {
  "+": { code: "Equal", windowsVirtualKeyCode: 187 },
  "=": { code: "Equal", windowsVirtualKeyCode: 187 },
  "-": { code: "Minus", windowsVirtualKeyCode: 189 },
  _: { code: "Minus", windowsVirtualKeyCode: 189 },
  ".": { code: "Period", windowsVirtualKeyCode: 190 },
  ",": { code: "Comma", windowsVirtualKeyCode: 188 },
  "/": { code: "Slash", windowsVirtualKeyCode: 191 },
  "?": { code: "Slash", windowsVirtualKeyCode: 191 },
  ";": { code: "Semicolon", windowsVirtualKeyCode: 186 },
  "'": { code: "Quote", windowsVirtualKeyCode: 222 },
  "[": { code: "BracketLeft", windowsVirtualKeyCode: 219 },
  "]": { code: "BracketRight", windowsVirtualKeyCode: 221 },
  "\\": { code: "Backslash", windowsVirtualKeyCode: 220 },
  "`": { code: "Backquote", windowsVirtualKeyCode: 192 },
};

function resolveBaseKey(baseKey, modifiers) {
  const hasShift = (modifiers & 8) !== 0;
  const hasCtrlMetaAlt = (modifiers & 7) !== 0;
  const lower = baseKey.toLowerCase();

  const named = KEYS[baseKey] || KEYS_LOWER[lower];
  if (named) {
    return {
      key: named.key,
      code: named.code,
      windowsVirtualKeyCode: named.windowsVirtualKeyCode,
      text: hasCtrlMetaAlt ? undefined : named.text,
    };
  }
  if (lower === "space" || baseKey === " ") {
    return {
      key: " ",
      code: "Space",
      windowsVirtualKeyCode: 32,
      text: hasCtrlMetaAlt ? undefined : " ",
    };
  }
  const fMatch = /^f([1-9]|1[0-2])$/i.exec(baseKey);
  if (fMatch) {
    const fn = `F${fMatch[1]}`;
    return {
      key: fn,
      code: fn,
      windowsVirtualKeyCode: 111 + Number(fMatch[1]),
      text: undefined,
    };
  }
  if (/^[a-zA-Z]$/.test(baseKey)) {
    const up = baseKey.toUpperCase();
    const lo = baseKey.toLowerCase();
    const key = hasShift ? up : hasCtrlMetaAlt ? lo : baseKey;
    return {
      key,
      code: `Key${up}`,
      windowsVirtualKeyCode: up.charCodeAt(0),
      text: hasCtrlMetaAlt ? undefined : key,
    };
  }
  if (/^[0-9]$/.test(baseKey)) {
    return {
      key: baseKey,
      code: `Digit${baseKey}`,
      windowsVirtualKeyCode: baseKey.charCodeAt(0),
      text: hasCtrlMetaAlt ? undefined : baseKey,
    };
  }
  const modOnly = MODIFIER_SPECS[lower];
  if (modOnly) {
    return {
      key: modOnly.key,
      code: modOnly.code,
      windowsVirtualKeyCode: modOnly.windowsVirtualKeyCode,
      text: undefined,
    };
  }
  const punct = PUNCTUATION_KEYS[baseKey];
  if (punct) {
    return {
      key: baseKey,
      code: punct.code,
      windowsVirtualKeyCode: punct.windowsVirtualKeyCode,
      text: hasCtrlMetaAlt ? undefined : baseKey,
    };
  }
  return {
    key: baseKey,
    text: !hasCtrlMetaAlt && baseKey.length === 1 ? baseKey : undefined,
  };
}

// parseKeyCombo splits a combo string (e.g. "Control+Shift+Z", "Control++") and extra modifiers
// into CDP dispatchKeyEvent parameters and an ordered list of modifier keys.
export function parseKeyCombo(key, extraModifiers) {
  if (key == null || key === "") throw new Error("press_key requires key");
  let rest = String(key);
  let modifiers = 0;
  const modifierKeys = [];
  const seenBits = new Set();

  while (rest.length > 1) {
    const idx = rest.indexOf("+");
    if (idx <= 0) break;
    const prefix = rest.slice(0, idx).trim();
    const modSpec = MODIFIER_SPECS[prefix.toLowerCase()];
    if (!modSpec) break;
    modifiers |= modSpec.bit;
    if (!seenBits.has(modSpec.bit)) {
      seenBits.add(modSpec.bit);
      modifierKeys.push(modSpec);
    }
    const next = rest.slice(idx + 1);
    rest = next.trim().length > 0 ? next.trim() : next;
  }

  const extraMask = parseModifiers(extraModifiers);
  modifiers |= extraMask;
  for (const modSpec of CANONICAL_MODIFIERS) {
    if ((extraMask & modSpec.bit) !== 0 && !seenBits.has(modSpec.bit)) {
      seenBits.add(modSpec.bit);
      modifierKeys.push(modSpec);
    }
  }

  return {
    ...resolveBaseKey(rest, modifiers),
    modifiers,
    modifierKeys,
  };
}

export async function press_key(args, session) {
  const { target, refKey } = targetOf(session, args);
  if (!args.key) throw new Error("press_key requires key");
  if (args.selector) {
    const objectId = await resolveObjectId(target, args.selector, refKey);
    await callOn(target, objectId, "function(){ this.focus(); }");
  }
  await cdp.attach(target);
  const combo = parseKeyCombo(args.key, args.modifiers);
  const baseEvent = { key: combo.key };
  if (combo.code) baseEvent.code = combo.code;
  if (combo.windowsVirtualKeyCode != null) baseEvent.windowsVirtualKeyCode = combo.windowsVirtualKeyCode;
  if (combo.modifiers) baseEvent.modifiers = combo.modifiers;

  let activeMask = 0;
  for (const mod of combo.modifierKeys) {
    activeMask |= mod.bit;
    await cdp.send(target, "Input.dispatchKeyEvent", {
      type: "keyDown",
      key: mod.key,
      code: mod.code,
      windowsVirtualKeyCode: mod.windowsVirtualKeyCode,
      modifiers: activeMask,
    });
  }

  await cdp.send(target, "Input.dispatchKeyEvent", {
    type: "keyDown",
    ...baseEvent,
    ...(combo.text != null ? { text: combo.text } : {}),
  });
  if (combo.text != null) {
    await cdp.send(target, "Input.dispatchKeyEvent", {
      type: "char",
      text: combo.text,
      ...(combo.modifiers ? { modifiers: combo.modifiers } : {}),
    });
  }
  await cdp.send(target, "Input.dispatchKeyEvent", {
    type: "keyUp",
    ...baseEvent,
  });

  for (let i = combo.modifierKeys.length - 1; i >= 0; i--) {
    const mod = combo.modifierKeys[i];
    activeMask &= ~mod.bit;
    await cdp.send(target, "Input.dispatchKeyEvent", {
      type: "keyUp",
      key: mod.key,
      code: mod.code,
      windowsVirtualKeyCode: mod.windowsVirtualKeyCode,
      modifiers: activeMask,
    });
  }

  return { success: true, key: args.key, ...(combo.modifiers ? { modifiers: combo.modifiers } : {}) };
}

export async function select_option(args, session) {
  const { target, refKey } = targetOf(session, args);
  const objectId = await resolveObjectId(target, args.selector, refKey);
  const fn = `function(want){
    const el=this;
    if ((el.tagName||'').toLowerCase()!=='select') throw new Error('not a <select>');
    let matched=false;
    for (const o of el.options){
      if (o.value===want || o.label===want || o.textContent.trim()===want){ el.value=o.value; matched=true; break; }
    }
    if(!matched) throw new Error('no option matching '+want);
    el.dispatchEvent(new Event('input',{bubbles:true}));
    el.dispatchEvent(new Event('change',{bubbles:true}));
    return {value: el.value};
  }`;
  const r = await callOn(target, objectId, fn, [String(args.value != null ? args.value : args.label || "")]);
  return { success: true, ...r };
}

export async function upload(args, session) {
  const { target, refKey } = targetOf(session, args);
  const files = Array.isArray(args.files) ? args.files : [];
  if (files.length === 0) throw new Error("upload requires files: string[] of absolute paths");
  const objectId = await resolveObjectId(target, args.selector, refKey);
  await cdp.send(target, "DOM.setFileInputFiles", { objectId, files });
  return { success: true, fileCount: files.length };
}

// drag performs a real mouse drag from one point/element to another.
export async function drag(args, session) {
  const { target, refKey } = targetOf(session, args);
  const start = await pointFor(target, refKey, args.from, args.fromX, args.fromY);
  const end = await pointFor(target, refKey, args.to, args.toX, args.toY);
  await cdp.attach(target);
  await cdp.send(target, "Input.dispatchMouseEvent", { type: "mouseMoved", x: start.x, y: start.y });
  await cdp.send(target, "Input.dispatchMouseEvent", { type: "mousePressed", x: start.x, y: start.y, button: "left", buttons: 1, clickCount: 1 });
  const steps = 6;
  for (let i = 1; i <= steps; i++) {
    const x = start.x + ((end.x - start.x) * i) / steps;
    const y = start.y + ((end.y - start.y) * i) / steps;
    await cdp.send(target, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "left", buttons: 1 });
  }
  await cdp.send(target, "Input.dispatchMouseEvent", { type: "mouseReleased", x: end.x, y: end.y, button: "left", buttons: 1, clickCount: 1 });
  return { success: true, from: start, to: end };
}

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error("touch dispatch timed out")), ms)),
  ]);
}

// tap dispatches a touch tap at a point/element. On desktop Chrome the CDP touch
// dispatch is sometimes never acknowledged, so we cap it with a short timeout
// and fall back to a mouse tap — `tap` therefore always lands and never hangs.
export async function tap(args, session) {
  const { target, refKey } = targetOf(session, args);
  const pt = await pointFor(target, refKey, args.selector, args.x, args.y);
  await cdp.attach(target);
  try {
    await cdp.send(target, "Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 }).catch(() => {});
    await withTimeout(cdp.send(target, "Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: pt.x, y: pt.y, id: 0 }] }), 1500);
    await withTimeout(cdp.send(target, "Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }), 1500);
    return { success: true, point: pt, mode: "touch" };
  } catch {
    await cdp.send(target, "Input.dispatchMouseEvent", { type: "mousePressed", x: pt.x, y: pt.y, button: "left", buttons: 1, clickCount: 1 });
    await cdp.send(target, "Input.dispatchMouseEvent", { type: "mouseReleased", x: pt.x, y: pt.y, button: "left", buttons: 1, clickCount: 1 });
    return { success: true, point: pt, mode: "mouse-fallback" };
  }
}

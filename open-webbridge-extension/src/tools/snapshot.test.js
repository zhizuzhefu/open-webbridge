import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

function createChromeMock() {
  const tabs = new Map();
  const cdpCalls = [];
  let cdpHandler = async () => ({});

  globalThis.chrome = {
    tabs: {
      async get(tabId) {
        const tab = tabs.get(tabId);
        if (!tab) throw new Error(`missing tab ${tabId}`);
        return tab;
      },
      async query() {
        return [...tabs.values()];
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
        cdpCalls.push({ debuggee, method, params });
        Promise.resolve(cdpHandler(debuggee, method, params))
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
    },
    runtime: { lastError: null },
  };

  return {
    tabs,
    cdpCalls,
    setCdpHandler(fn) {
      cdpHandler = fn;
    },
  };
}

const mock = createChromeMock();
const { snapshot, formatAXTree } = await import("./snapshot.js");
const { bindTab } = await import("../sessions.js");
const { getBackendId } = await import("../refs.js");

let seq = 100;
function nextContext() {
  seq += 1;
  const tabId = seq;
  const session = `test-snapshot-${seq}`;
  mock.tabs.set(tabId, { id: tabId, url: `https://example.com/${seq}`, title: `Page ${seq}` });
  bindTab(session, tabId);
  return { tabId, session };
}

beforeEach(() => {
  mock.cdpCalls.length = 0;
  mock.setCdpHandler(async () => ({}));
});

test("formatAXTree formats all 7 accessibility state properties in fixed order and omits false values", () => {
  const nodes = [
    {
      nodeId: "root",
      role: { value: "RootWebArea" },
      name: { value: "Form" },
      childIds: ["n1", "n2", "n3", "n4", "n5", "n6"],
    },
    {
      nodeId: "n1",
      parentId: "root",
      role: { value: "textbox" },
      name: { value: "Email" },
      value: { value: "bad@" },
      backendDOMNodeId: 11,
      properties: [
        { name: "invalid", value: { type: "token", value: "spelling" } },
        { name: "required", value: { type: "boolean", value: true } },
        { name: "focused", value: { type: "boolean", value: true } },
        { name: "disabled", value: { type: "boolean", value: true } },
      ],
    },
    {
      nodeId: "n2",
      parentId: "root",
      role: { value: "checkbox" },
      name: { value: "Select all" },
      backendDOMNodeId: 12,
      properties: [
        { name: "checked", value: { type: "tristate", value: "mixed" } },
      ],
    },
    {
      nodeId: "n3",
      parentId: "root",
      role: { value: "checkbox" },
      name: { value: "Agree" },
      backendDOMNodeId: 13,
      properties: [
        { name: "checked", value: { type: "tristate", value: "true" } },
        { name: "invalid", value: { type: "token", value: "true" } },
      ],
    },
    {
      nodeId: "n4",
      parentId: "root",
      role: { value: "treeitem" },
      name: { value: "Folder" },
      backendDOMNodeId: 14,
      properties: [
        { name: "expanded", value: { type: "boolean", value: true } },
        { name: "selected", value: { type: "boolean", value: true } },
        { name: "invalid", value: { type: "token", value: "grammar" } },
      ],
    },
    {
      nodeId: "n5",
      parentId: "root",
      role: { value: "button" },
      name: { value: "Submit" },
      backendDOMNodeId: 15,
      properties: [
        { name: "disabled", value: { type: "boolean", value: false } },
        { name: "checked", value: { type: "tristate", value: "false" } },
        { name: "expanded", value: { type: "boolean", value: false } },
        { name: "selected", value: { type: "boolean", value: false } },
        { name: "focused", value: { type: "boolean", value: false } },
        { name: "required", value: { type: "boolean", value: false } },
        { name: "invalid", value: { type: "token", value: "false" } },
      ],
    },
    {
      nodeId: "n6",
      parentId: "root",
      role: { value: "StaticText" },
      name: { value: "Plain text" },
    },
  ];

  const { tree, refCount, refMap } = formatAXTree(nodes);
  assert.equal(refCount, 5);
  assert.equal(refMap.get("1"), 11);
  assert.equal(refMap.get("5"), 15);
  assert.equal(
    tree,
    [
      '- RootWebArea "Form"',
      '  - textbox "Email" value="bad@" [disabled] [focused] [required] [invalid=spelling] @e1',
      '  - checkbox "Select all" [checked=mixed] @e2',
      '  - checkbox "Agree" [checked] [invalid] @e3',
      '  - treeitem "Folder" [expanded] [selected] [invalid=grammar] @e4',
      '  - button "Submit" @e5',
      '  - StaticText "Plain text"',
    ].join("\n")
  );
});

test("formatAXTree supports rootBackendNodeId on generic container and interactiveOnly mode", () => {
  const nodes = [
    {
      nodeId: "root",
      role: { value: "RootWebArea" },
      name: { value: "App" },
      childIds: ["outsideBtn", "panel"],
    },
    {
      nodeId: "outsideBtn",
      parentId: "root",
      role: { value: "button" },
      name: { value: "Outside" },
      backendDOMNodeId: 100,
    },
    {
      nodeId: "panel",
      parentId: "root",
      role: { value: "generic" },
      backendDOMNodeId: 200,
      childIds: ["hdr", "list", "nestedTree"],
    },
    {
      nodeId: "hdr",
      parentId: "panel",
      role: { value: "heading" },
      name: { value: "Panel Title" },
      backendDOMNodeId: 201,
    },
    {
      nodeId: "list",
      parentId: "panel",
      role: { value: "list" },
      childIds: ["itemLink"],
    },
    {
      nodeId: "itemLink",
      parentId: "list",
      role: { value: "link" },
      name: { value: "Details" },
      backendDOMNodeId: 202,
    },
    {
      nodeId: "nestedTree",
      parentId: "panel",
      role: { value: "treeitem" },
      name: { value: "Branch" },
      backendDOMNodeId: 203,
      childIds: ["leafBtn"],
    },
    {
      nodeId: "leafBtn",
      parentId: "nestedTree",
      role: { value: "button" },
      name: { value: "Leaf Action" },
      backendDOMNodeId: 204,
    },
  ];

  const sub = formatAXTree(nodes, { rootBackendNodeId: 200 });
  assert.equal(sub.refCount, 4);
  assert.equal(
    sub.tree,
    [
      '- heading "Panel Title" @e1',
      '- link "Details" @e2',
      '- treeitem "Branch" @e3',
      '  - button "Leaf Action" @e4',
    ].join("\n")
  );

  const interactive = formatAXTree(nodes, { rootBackendNodeId: 200, interactiveOnly: true });
  assert.equal(interactive.refCount, 3);
  assert.deepEqual([...interactive.refMap.entries()], [
    ["1", 202],
    ["2", 203],
    ["3", 204],
  ]);
  assert.equal(
    interactive.tree,
    [
      '- link "Details" @e1',
      '- treeitem "Branch" @e2',
      '  - button "Leaf Action" @e3',
    ].join("\n")
  );

  const missing = formatAXTree(nodes, { rootBackendNodeId: 9999 });
  assert.equal(missing.tree, "");
  assert.equal(missing.refCount, 0);
  assert.equal(missing.refMap.size, 0);
});

test("snapshot with selector grabs generic container subtree and updates refs", async () => {
  const { tabId, session } = nextContext();
  const nodes = [
    { nodeId: "root", role: { value: "RootWebArea" }, name: { value: "Page" }, childIds: ["navBtn", "box"] },
    { nodeId: "navBtn", parentId: "root", role: { value: "button" }, name: { value: "Nav" }, backendDOMNodeId: 10 },
    { nodeId: "box", parentId: "root", role: { value: "generic" }, ignored: true, backendDOMNodeId: 20, childIds: ["saveBtn"] },
    {
      nodeId: "saveBtn",
      parentId: "box",
      role: { value: "button" },
      name: { value: "Save" },
      backendDOMNodeId: 21,
      properties: [{ name: "disabled", value: { type: "boolean", value: true } }],
    },
  ];

  mock.setCdpHandler(async (_d, method, params) => {
    if (method === "Runtime.evaluate" && params.expression.includes("#box")) {
      return { result: { type: "object", objectId: "obj-box" } };
    }
    if (method === "DOM.describeNode" && params.objectId === "obj-box") {
      return { node: { backendNodeId: 20 } };
    }
    if (method === "Accessibility.getFullAXTree") {
      return { nodes };
    }
    return {};
  });

  const res = await snapshot({ selector: "#box" }, session);
  assert.equal(res.url, `https://example.com/${tabId}`);
  assert.equal(res.refCount, 1);
  assert.equal(res.tree, '- button "Save" [disabled] @e1');
  assert.equal(getBackendId(tabId, "1"), 21);
});

test("snapshot with @e ref selector resolves target subtree and handles missing AX node", async () => {
  const { tabId, session } = nextContext();
  const nodes = [
    { nodeId: "root", role: { value: "RootWebArea" }, name: { value: "Page" }, childIds: ["box"] },
    { nodeId: "box", parentId: "root", role: { value: "region" }, name: { value: "Box" }, backendDOMNodeId: 50, childIds: ["input1"] },
    { nodeId: "input1", parentId: "box", role: { value: "textbox" }, name: { value: "Search" }, backendDOMNodeId: 51 },
  ];

  mock.setCdpHandler(async (_d, method, params) => {
    if (method === "DOM.resolveNode" && params.backendNodeId === 50) {
      return { object: { objectId: "obj-ref-box" } };
    }
    if (method === "DOM.describeNode" && params.objectId === "obj-ref-box") {
      return { node: { backendNodeId: 50 } };
    }
    if (method === "DOM.describeNode" && params.objectId === "obj-hidden") {
      return { node: { backendNodeId: 99 } };
    }
    if (method === "Runtime.evaluate" && params.expression.includes(".hidden")) {
      return { result: { type: "object", objectId: "obj-hidden" } };
    }
    if (method === "Accessibility.getFullAXTree") {
      return { nodes };
    }
    return {};
  });

  const full = await snapshot({}, session);
  assert.equal(full.refCount, 2);
  assert.equal(getBackendId(tabId, "1"), 50);

  const scoped = await snapshot({ selector: "@e1" }, session);
  assert.equal(scoped.refCount, 2);
  assert.equal(scoped.tree, ['- region "Box" @e1', '  - textbox "Search" @e2'].join("\n"));
  assert.equal(getBackendId(tabId, "2"), 51);

  const empty = await snapshot({ selector: ".hidden" }, session);
  assert.equal(empty.refCount, 0);
  assert.equal(empty.tree, "");
  assert.equal(getBackendId(tabId, "1"), undefined);
});

test("snapshot throws when selector matches no DOM node and supports interactiveOnly + frame", async () => {
  const { session } = nextContext();

  mock.setCdpHandler(async (_d, method, params) => {
    if (method === "Runtime.evaluate" && params.expression.includes(".does-not-exist")) {
      return { result: { type: "object", subtype: "null" } };
    }
    if (method === "Accessibility.getFullAXTree") {
      return {
        nodes: [
          { nodeId: "r", role: { value: "RootWebArea" }, name: { value: "Frame" }, childIds: ["h", "b"] },
          { nodeId: "h", parentId: "r", role: { value: "heading" }, name: { value: "Title" }, backendDOMNodeId: 301 },
          { nodeId: "b", parentId: "r", role: { value: "button" }, name: { value: "Go" }, backendDOMNodeId: 302 },
        ],
      };
    }
    return {};
  });

  await assert.rejects(() => snapshot({ selector: ".does-not-exist" }, session), /no element matches selector/);

  const res = await snapshot({ interactiveOnly: true, frame: "frame-target-1" }, session);
  assert.equal(res.frame, "frame-target-1");
  assert.equal(res.refCount, 1);
  assert.equal(res.tree, '- button "Go" @e1');
  assert.equal(getBackendId("frame-target-1", "1"), 302);
});

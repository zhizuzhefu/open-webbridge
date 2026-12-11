// snapshot.js — turns the page's accessibility tree into a compact, indented
// text outline where interactive nodes carry @e<N> refs. The AI reads this to
// understand the page and to target click/fill, instead of guessing CSS
// selectors that break when class hashes change.

import { cdp } from "../cdp.js";
import { getActiveTab } from "../sessions.js";
import { setRefs } from "../refs.js";
import { resolveObjectId } from "./interact.js";

// Roles that should always get a clickable/fillable ref.
const INTERACTIVE = new Set([
  "button", "link", "textbox", "searchbox", "checkbox", "radio", "combobox",
  "listbox", "menuitem", "menuitemcheckbox", "menuitemradio", "tab", "switch",
  "slider", "spinbutton", "option", "textarea", "treeitem",
]);

// Roles that add no information and whose presence just clutters the tree.
const SKIP_ROLES = new Set(["none", "generic", "presentation", "InlineTextBox"]);

const MAX_NODES = 4000;

const valOf = (f) => (f && typeof f.value !== "undefined" ? f.value : "");
const isTrueProp = (v) => v === true || v === "true";

// extractStateFlags extracts the 7 supported CDP AXNode.properties flags in fixed order.
function extractStateFlags(properties) {
  if (!Array.isArray(properties) || properties.length === 0) return [];
  const props = new Map();
  for (const prop of properties) {
    if (!prop || !prop.name) continue;
    const raw = prop.value && typeof prop.value === "object" ? prop.value.value : prop.value;
    props.set(prop.name, raw);
  }

  const flags = [];
  if (isTrueProp(props.get("disabled"))) flags.push("[disabled]");

  const checked = props.get("checked");
  if (isTrueProp(checked)) flags.push("[checked]");
  else if (checked === "mixed") flags.push("[checked=mixed]");

  if (isTrueProp(props.get("expanded"))) flags.push("[expanded]");
  if (isTrueProp(props.get("selected"))) flags.push("[selected]");
  if (isTrueProp(props.get("focused"))) flags.push("[focused]");
  if (isTrueProp(props.get("required"))) flags.push("[required]");

  const invalid = props.get("invalid");
  if (isTrueProp(invalid)) flags.push("[invalid]");
  else if (invalid && invalid !== "false") flags.push(`[invalid=${invalid}]`);

  return flags;
}

export function formatAXTree(nodes, options = {}) {
  const list = Array.isArray(nodes) ? nodes : [];
  const { rootBackendNodeId = null, interactiveOnly = false } = options;

  const byId = new Map();
  for (const n of list) byId.set(n.nodeId, n);

  let roots;
  if (rootBackendNodeId != null) {
    const rootNode = list.find((n) => n.backendDOMNodeId === rootBackendNodeId);
    roots = rootNode ? [rootNode] : [];
  } else {
    // Roots are nodes whose parent is missing from the set.
    roots = list.filter((n) => !n.parentId || !byId.has(n.parentId));
  }

  const lines = [];
  const refMap = new Map();
  const visited = new Set();
  let refCounter = 0;
  let emitted = 0;
  let truncated = false;

  function walk(node, depth) {
    if (visited.has(node.nodeId)) return;
    visited.add(node.nodeId);
    if (emitted >= MAX_NODES) {
      truncated = true;
      return;
    }
    const role = String(valOf(node.role) || "");
    const name = String(valOf(node.name) || "").trim().replace(/\s+/g, " ").slice(0, 120);
    const value = String(valOf(node.value) || "").trim().replace(/\s+/g, " ").slice(0, 80);

    const ignored = node.ignored || SKIP_ROLES.has(role);
    const isInteractive = INTERACTIVE.has(role);
    const shouldEmit = !ignored && (interactiveOnly ? isInteractive : (name || value || isInteractive));
    let childDepth = depth;

    if (shouldEmit) {
      let ref = "";
      if (node.backendDOMNodeId != null && (isInteractive || name)) {
        refCounter++;
        refMap.set(String(refCounter), node.backendDOMNodeId);
        ref = ` @e${refCounter}`;
      }
      const flags = extractStateFlags(node.properties);
      let line = "  ".repeat(depth) + `- ${role || "node"}`;
      if (name) line += ` "${name}"`;
      if (value) line += ` value="${value}"`;
      if (flags.length > 0) line += ` ${flags.join(" ")}`;
      line += ref;
      lines.push(line);
      emitted++;
      childDepth = depth + 1;
    }

    for (const cid of node.childIds || []) {
      const child = byId.get(cid);
      if (child) walk(child, childDepth);
    }
  }

  for (const r of roots) walk(r, 0);

  let tree = lines.join("\n");
  if (truncated) tree += `\n… (truncated at ${MAX_NODES} nodes)`;

  return { tree, refMap, refCount: refCounter };
}

export async function snapshot(args = {}, session) {
  const tabId = getActiveTab(session);
  const target = args.frame ? { targetId: args.frame } : tabId;
  const refKey = args.frame || tabId;
  await cdp.ensureDomain(target, "DOM");

  let rootBackendNodeId = null;
  if (args.selector) {
    const objectId = await resolveObjectId(target, args.selector, refKey);
    const described = await cdp.send(target, "DOM.describeNode", { objectId });
    rootBackendNodeId = described?.node?.backendNodeId;
    if (rootBackendNodeId == null) {
      throw new Error(`could not resolve backendNodeId for selector: ${args.selector}`);
    }
  }

  await cdp.ensureDomain(target, "Accessibility");
  const { nodes } = await cdp.send(target, "Accessibility.getFullAXTree", {});
  const { tree, refMap, refCount } = formatAXTree(nodes, {
    rootBackendNodeId,
    interactiveOnly: Boolean(args.interactiveOnly),
  });

  setRefs(refKey, refMap);

  const tab = await chrome.tabs.get(tabId);
  return { url: tab.url, title: tab.title, frame: args.frame || null, refCount, tree };
}

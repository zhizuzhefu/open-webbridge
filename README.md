# Open WebBridge · Free, open-source AI browser automation for Chrome

**English** | [中文](README.zh-CN.md)

Open WebBridge connects a local AI agent to your existing desktop Chrome browser.
An agent that can run shell commands can read pages, click, fill forms, download
files, and capture screenshots or PDFs using your signed-in browser sessions.
The Chrome extension and its companion program are free, open source, and run
locally on macOS, Linux, and Windows. Open WebBridge has no telemetry.

**[Install from the Chrome Web Store](https://chromewebstore.google.com/detail/open-webbridge/hioldppfhhbhgnnopkemdndhbmpfdgdj)** ·
**[Download the companion program](https://github.com/zhizuzhefu/open-webbridge/releases/latest)** ·
**[Official setup guide](https://apps.zhizuzhefu.com/open-webbridge/?lang=en)**

This manual covers installation, configuration, the command-line interface, the
full set of actions, common workflows, remote operation, and troubleshooting.

---

## Table of contents

1. [Overview](#1-overview)
2. [Key capabilities](#2-key-capabilities)
3. [Typical use cases](#3-typical-use-cases)
4. [System requirements](#4-system-requirements)
5. [Installation](#5-installation)
6. [Core concepts](#6-core-concepts)
7. [Command-line reference](#7-command-line-reference)
8. [Action reference](#8-action-reference)
9. [Examples and workflows](#9-examples-and-workflows)
10. [Remote operation](#10-remote-operation)
11. [Configuration and file locations](#11-configuration-and-file-locations)
12. [Updating](#12-updating)
13. [Security and privacy](#13-security-and-privacy)
14. [Troubleshooting](#14-troubleshooting)
15. [Uninstalling](#15-uninstalling)
16. [License](#16-license)

---

## 1. Overview

Open WebBridge has three parts that you install once:

- A **background service** (a small command-line program) that runs on your
  machine and accepts instructions.
- A **browser extension** that performs those instructions inside your Chrome.
- An optional **agent skill** that teaches a compatible AI assistant how to issue
  the instructions.

You — or your AI assistant — issue instructions with a single command,
`open-webbridge call <action>`. Each instruction is carried out in your own
browser, so the agent sees the same pages you would see, already signed in.

The extension sends requested page data to the companion program over loopback.
Your chosen AI agent controls how it processes tool results.

## 2. Key capabilities

- **Operate authenticated sites.** Work runs in your real browser profile, so the
  agent reaches anything you are already logged into — internal dashboards, SaaS
  applications, admin consoles, web mail — without re-authenticating or API keys.
- **Read pages & wait reliably.** The agent receives a clean, labelled outline
  of each page (with ARIA states, optional subtree `selector`, and
  `interactiveOnly` filtering) and can wait on element visibility/detachment,
  text, URL patterns, JS conditions, or `networkIdle` via `wait_for`.
- **Interact like a person.** Click (left/right/middle, double/multi-click,
  modifiers), type into inputs and rich text editors, choose dropdown options,
  hover, scroll (element, window, container, or `mouseWheel`), press key combos,
  drag, tap, and upload files.
- **Run JavaScript** in the context of a page to read values or perform custom
  logic.
- **Capture output.** Save viewport, element, or full-page screenshots and
  export pages to PDF. Captured files are written to the caller's local disk and
  referenced by path (even in remote mode).
- **Annotate pages by hand.** Click elements in a live page and attach comments;
  the agent reads them back with a usable selector and a picture of the element,
  and marks each one handled — so "this is broken" points at something exact.
- **Inspect, mock & manage state.** Capture console logs and exceptions, inspect
  full network request/response headers, bodies, and timing, intercept/mock/abort
  requests with CDP `Fetch`, read/write/delete cookies (including `HttpOnly`) and
  `localStorage`/`sessionStorage`, and emulate device screen size, user agent,
  and geolocation.
- **Connect via CLI or MCP.** Drive actions with `open-webbridge call` or expose
  all tools to MCP clients via `open-webbridge mcp`, with optional lightweight
  `trace` logging and automatic failure screenshots.
- **Manage files and pop-ups.** Start, list, and cancel downloads; handle native
  browser dialogs (alert / confirm / prompt) automatically so tasks never stall.
- **Work across frames.** Operate inside embedded (including cross-origin)
  iframes, not only the top-level page.
- **Run tasks in parallel.** Independent jobs are isolated in separate groups of
  tabs (“sessions”) so they do not interfere with one another.
- **Operate a remote browser.** Run the service on a server or spare machine and
  send instructions to it from your laptop or a CI pipeline.

## 3. Typical use cases

- AI agents that must use the live, logged-in web — research and operational
  tasks that an API cannot perform.
- Automating internal portals and SaaS interfaces that have no usable API.
- Extracting data from sites that require a login or render with JavaScript.
- Recurring web chores such as generating and downloading reports or filing
  records.
- Producing screenshots or PDF copies of web pages for records and review.
- Inspecting a web application's network behaviour.
- Verifying mobile or region-specific behaviour through device and location
  emulation.

## 4. System requirements

- **Operating system:** macOS, Linux, or Windows (x64 and ARM64).
- **Browser:** a Chromium-based browser (Google Chrome or Microsoft Edge).
- **To build from source (optional):** Go 1.24 or newer for the service;
  Node.js 18 or newer for the extension.

A prebuilt service binary is available, so most users do not need a build
toolchain.

## 5. Installation

Installation has three steps: install the background service, add the browser
extension, and connect them.

### 5.1 Install the background service

#### macOS and Linux

Run the installer, which downloads the prebuilt binary for your platform and
starts the service:

```bash
curl -fsSL https://raw.githubusercontent.com/zhizuzhefu/open-webbridge/main/scripts/install.sh | bash
```

To install a specific version, set `OWB_VERSION` (e.g. `OWB_VERSION=v1.0.2`).
To build from source instead, clone the repository and run
`./scripts/dev-install.sh`.

The program is installed to `~/.open-webbridge/bin/open-webbridge`. Add it to
your `PATH` for convenience:

```bash
export PATH="$PATH:$HOME/.open-webbridge/bin"
```

#### Windows

Download `open-webbridge-windows-amd64.exe` for x64 or
`open-webbridge-windows-arm64.exe` for ARM64 from [GitHub Releases](https://github.com/zhizuzhefu/open-webbridge/releases/latest).
In PowerShell, copy the download into the daemon's bin directory and start it.
Adjust the source filename or directory to match your download.

```powershell
$bin = Join-Path $HOME '.open-webbridge\bin'
New-Item -ItemType Directory -Path $bin -Force | Out-Null
Copy-Item "$HOME\Downloads\open-webbridge-windows-amd64.exe" (Join-Path $bin 'open-webbridge.exe')
$env:Path += ";$bin"
open-webbridge start
```

Add `%USERPROFILE%\.open-webbridge\bin` to your user `Path` in Windows settings
to use `open-webbridge` in future shells.

### 5.2 Install the browser extension

Choose one of the following:

- **Chrome Web Store** (recommended; updates automatically): [install Open WebBridge](https://chromewebstore.google.com/detail/open-webbridge/hioldppfhhbhgnnopkemdndhbmpfdgdj).
- **Manual install:** build the extension and load it unpacked.

  ```bash
  cd open-webbridge-extension
  npm install
  npm run build          # produces the dist/ folder
  ```

  Then open `chrome://extensions`, enable **Developer mode**, choose **Load
  unpacked**, and select the `dist/` folder.

### 5.3 Connect the extension

1. Print the connection link, which includes your machine's access token:

   ```bash
   open-webbridge url
   # ws://127.0.0.1:9234/ws?token=…
   ```

2. Click the Open WebBridge icon in the browser toolbar, paste the link into the
   field, and press **Connect**. The status indicator turns green.

The extension remembers the link and reconnects automatically afterwards.

### 5.4 Verify the installation

```bash
open-webbridge status
```

A healthy result reports `"running": true` and `"extension_connected": true`.

## 6. Core concepts

**Sessions.** Every instruction belongs to a session, named with `--session`.
Each session corresponds to a separate group of tabs in the browser, which keeps
parallel tasks isolated. If you omit `--session`, the session `default` is used.

**Element references.** The `snapshot` action returns a text outline of the page
in which interactive elements are labelled `@e1`, `@e2`, and so on. Pass these
labels to actions such as `click` and `fill`. Because the labels are derived from
the page's accessibility structure rather than its CSS, they remain valid across
cosmetic changes to the site. Take a fresh `snapshot` after the page changes.

**Captured files.** Screenshots and PDFs are written to
`~/.open-webbridge/files/` on the **caller's** machine (including when driving a
remote daemon). The action returns the local file path so that large image
data is never returned inline.

**Access token.** A secret token, generated on first run and stored in your
configuration file, is required for every instruction. The command-line tool
supplies it automatically. This prevents other programs or web pages on your
machine from driving your browser.

## 7. Command-line reference

General form:

```bash
open-webbridge <command> [options]
```

| Command | Description |
|---------|-------------|
| `start [--host H] [--port N]` | Start the background service. `--host` and `--port` are saved to the configuration. |
| `stop` | Stop the service. |
| `restart` | Restart the service. |
| `status [--daemon URL] [--token TOKEN]` | Print service and connection status as JSON (supports both local and remote daemons; Env: `OWB_DAEMON`, `OWB_TOKEN`). |
| `url` | Print the connection link (with token) for the extension. |
| `token` | Print the access token. |
| `logs [-n N] [-f]` | Show the last `N` log lines; `-f` follows the log live. |
| `update [--check] [--force]` | Update the service to the latest release. `--check` only reports availability. |
| `bind <host> [--port N]` | Set the network binding (`local`/`127.0.0.1`, or `remote`/`0.0.0.0`) and restart. See [Remote operation](#10-remote-operation). |
| `call <action> [options]` | Perform a browser action (or local `trace` action — see below). |
| `trace start\|stop\|status\|list\|clear [--session S] [--limit N]` | Manage client-side JSONL trace logs and automatic failure screenshots. |
| `mcp [--daemon URL] [--token TOKEN] [--session S] [--trace]` | Run the stdio JSON-RPC 2.0 MCP server (logs on `stderr` only). |
| `ratelimit` (`rl`) `list \| set <domain> --per <sec> [--max N] \| clear <domain> \| --all` | Throttle navigations per domain (hot-reloaded without restarting). |
| `tablimit` (`tl`) `list \| set <domain> --max N \| clear <domain> \| --all` | Cap concurrent Open WebBridge tabs per domain (hot-reloaded without restarting). |
| `version` (`-v`, `--version`) | Print the version. |
| `help` (`-h`, `--help`) | Show usage. |

### The `call` command

```bash
open-webbridge call <action> [--session NAME] [--args '<json>'] [json] \
                             [--daemon URL] [--token TOKEN] [--trace]
```

| Option | Description |
|--------|-------------|
| `<action>` | The action to perform (see [Action reference](#8-action-reference)), or `trace`. |
| `--session NAME` | The session (tab group) to act in. Default: `default`. |
| `--args '<json>'` | The action's arguments as a JSON object. Arguments may also be given as a trailing JSON string. |
| `--daemon URL` | Send the instruction to a remote service instead of the local one. Also settable via the `OWB_DAEMON` environment variable. |
| `--token TOKEN` | Access token for a remote service. Also settable via `OWB_TOKEN` (applied when `--daemon` or `OWB_DAEMON` is set). |
| `--trace` | Record this call to `~/.open-webbridge/traces/` and capture a failure screenshot if it fails. Also settable via `OWB_TRACE=1` or `true`. |

The command prints a JSON result of the form `{"ok": true, "data": …}` or
`{"ok": false, "error": "…"}` and exits non-zero on failure. When `--trace` (or
persistent tracing) triggers a failure screenshot, `[trace] failure screenshot: <path>`
is printed to `stderr` so `stdout` stays valid JSON.

### The `trace` command

```bash
open-webbridge trace start|stop|status|list|clear [--session S] [--limit N]
```

Trace state (`state.json`) and per-session JSONL logs (`<session>.jsonl`) are
stored on the caller machine under `~/.open-webbridge/traces/` (`0700` directory,
`0600` files). Sensitive top-level keys (`token`, `password`, `secret`,
`authorization`) are replaced with `"[REDACTED]"` and serialized args are capped at
512 bytes. When tracing is enabled for a session (or globally via `trace start`
without `--session`, or via `--trace` / `OWB_TRACE=1`), a failed browser call
automatically captures one 10s-timeout PNG screenshot (saved locally even in
remote mode) unless the action itself is non-capturable (`screenshot`,
`save_as_pdf`, `trace`, `status`, `list_tabs`, `list_sessions`, `close_tab`,
`close_session`) or the error indicates no open tab, disconnected extension, or
invalid token. You can also invoke `open-webbridge call trace --args '{"cmd":"list"}'`.

### The `mcp` command

```bash
open-webbridge mcp [--daemon URL] [--token TOKEN] [--session S] [--trace]
```

Starts a zero-dependency, newline-delimited JSON-RPC 2.0 stdio MCP server
supporting `initialize`, `notifications/initialized`, `ping`, `tools/list`, and
`tools/call`. All logs go strictly to `stderr`. It exposes all 34 browser tools
plus `status` and `trace`, and every tool accepts an optional `session` field to
override `--session`. Example MCP client configuration:

```json
{
  "mcpServers": {
    "open-webbridge": {
      "command": "open-webbridge",
      "args": ["mcp", "--session", "default"]
    }
  }
}
```

To connect an MCP client to a **remote** browser host:

```json
{
  "mcpServers": {
    "open-webbridge-remote": {
      "command": "open-webbridge",
      "args": ["mcp", "--session", "work", "--trace"],
      "env": {
        "OWB_DAEMON": "http://<remote-host>:9234",
        "OWB_TOKEN": "<token>"
      }
    }
  }
}
```

### The `status` result

| Field | Meaning |
|-------|---------|
| `running` | The service is listening (`false` with `"remote": true` if a remote target is unreachable). |
| `host`, `port` | The address the service is bound to. |
| `remote` | Whether the command endpoint is exposed beyond loopback (or a remote daemon is unreachable). |
| `version` | Service version. |
| `extension_connected` | Whether the browser extension is attached. |
| `extension_version` | Version reported by the extension. |
| `extension_compatible` | Whether the extension's protocol version matches the daemon's. |
| `uptime_seconds` | Service uptime. |
| `rate_limits`, `rate_limit_status`, `domain_tab_limits` | Configured per-domain rate/tab caps and live throttling counters (when set). |

## 8. Action reference

Every action is invoked through `open-webbridge call`. Arguments are passed as a
JSON object via `--args`. Many element actions also accept an optional `frame`
argument — a frame identifier obtained from `frames` — to act inside an embedded
iframe.

### Navigation and tabs

| Action | Arguments | Returns |
|--------|-----------|---------|
| `navigate` | `url` (string, required); `newTab` (bool); `group_title` (string) | `{ url, tabId, title }` |
| `find_tab` | `url` (string — URL or domain, required); `active` (bool) | `{ url, tabId }` |
| `list_tabs` | — | `{ tabs: [ { tabId, url, title, active, groupTitle } ] }` |
| `list_sessions` | — | `{ sessions: [ { session, groupId, color, tabCount, orphaned } ] }` |
| `activate_tab` | `tabId` (number, optional) | `{ tabId }` |
| `close_tab` | — | `{ closed }` |
| `close_session` | `groupId` (number, optional) | `{ closed }` |
| `go_back` | `timeoutMs` (number, optional, default `30000`) | `{ success, url, tabId, title }` |
| `go_forward` | `timeoutMs` (number, optional, default `30000`) | `{ success, url, tabId, title }` |
| `reload` | `ignoreCache` (bool, optional); `timeoutMs` (number, optional) | `{ success, url, tabId, title }` |

Use `newTab: true` on the first `navigate` of a session. Call `close_session`
when a task is finished. `go_back`, `go_forward`, and `reload` wait for page load
or bfcache restoration to finish (`go_back` / `go_forward` error cleanly when at
the start or end of history).

Sessions live only in the browser's tab groups (titled with the session name),
so a service-worker reload, an extension update, or a daemon restart can leave
"orphaned" groups behind. The bridge now reconciles a session against Chrome's
live groups before `navigate`/`list_tabs`/`close_session`, so those operations
re-adopt an orphan by name instead of spawning a duplicate. Use `list_sessions`
to discover every group (including orphans, flagged `orphaned: true`) and
`close_session` with a `groupId` to clear a specific one.

### Reading and waiting

| Action | Arguments | Returns |
|--------|-----------|---------|
| `snapshot` | `selector` (CSS or `@eN`, optional); `interactiveOnly` (bool, optional); `frame` (string, optional) | `{ url, title, frame, refCount, tree }` |
| `wait_for` | `selector`; `state` (`visible` \| `attached` \| `hidden` \| `detached` \| `networkidle`); `text`; `url` (substring, `*`, `/regex/flags`); `condition` (JS expr, supports `await`); `networkIdle` (bool); `idleMs` (500); `timeout` (30000); `interval` (100); `frame` | `{ success, waitedMs, matched, frame }` |
| `evaluate` | `code` (string, required); `frame` (string, optional) | `{ type, value }` |
| `frames` | — | `{ tabId, count, frames: [ { targetId, type, url, title, attached } ] }` |

`snapshot` is the primary way to read a page and to locate elements. Nodes
emit ARIA state tags (`[disabled]`, `[checked]` / `[checked=mixed]`,
`[expanded]`, `[selected]`, `[focused]`, `[required]`, `[invalid]` /
`[invalid=grammar|spelling]`) when active; pass `selector` to capture a partial
container subtree or `interactiveOnly: true` for a compact interactive-only tree.
`wait_for` combines all supplied conditions with AND semantics and retries across
transient navigation context destruction. `evaluate` runs JavaScript and returns
its (JSON-serialisable) result; it supports `await`.

### Interaction

| Action | Arguments | Returns |
|--------|-----------|---------|
| `click` | `selector` (`@eN` reference or CSS, required); `button` (`left` \| `right` \| `middle`); `clickCount`; `doubleClick` / `dblclick` (bool); `modifiers` (Alt/Control/Meta/Shift); `frame` | `{ success, method, button, clickCount, tag, text }` |
| `fill` | `selector` (required); `value` (string); `frame` | `{ mode, tag }` |
| `hover` | `selector`, or `x` and `y`; `frame` | `{ success }` |
| `scroll` | `selector`, `x`, `y`, `deltaX`, `deltaY`, `top`, `left`, `atX`, `atY`, `wheel` (bool), `mode` (`element` \| `window` \| `container` \| `wheel`), `modifiers`, `frame` | `{ success, mode, ... }` |
| `press_key` | `key` (e.g. `Enter`, `Control+A`, `Meta+Shift+Z`, `Control++`, `F5`); `selector` (optional); `modifiers` (optional); `frame` | `{ success, key, modifiers? }` |
| `select_option` | `selector` (required); `value` or `label`; `frame` | `{ value }` |
| `drag` | `from` and `to` (selectors), or `fromX`/`fromY` and `toX`/`toY`; `frame` | `{ from, to }` |
| `tap` | `selector`, or `x` and `y`; `frame` | `{ point, mode }` |
| `upload` | `selector` (required); `files` (array of absolute paths on browser host, required); `frame` | `{ fileCount }` |

`fill` replaces existing content. To append, read the current value with
`evaluate`, concatenate, and `fill` the result. For `scroll`, passing `selector`
plus `x`/`y`/`deltaX`/`deltaY`/`top`/`left` scrolls inside that container
(`mode: "container"`, returning `scrollLeft`, `scrollTop`, `scrollWidth`,
`scrollHeight`); passing `wheel: true` or `mode: "wheel"` dispatches a CDP
`mouseWheel` event.

### Capture

| Action | Arguments | Returns |
|--------|-----------|---------|
| `screenshot` | `format` (`png` or `jpeg`); `quality` (0–100, for JPEG); `selector` (optional); `fullPage` (bool, capture entire scrollable page) | `{ path, format, sizeBytes, fullPage }` |
| `save_as_pdf` | `paper_format` (`letter`/`a4`/`legal`/`a3`/`tabloid`); `landscape` (bool); `scale` (0.1–2.0); `print_background` (bool); `file_name` (string) | `{ path, sizeBytes }` |

### Inspect, mock, and state

| Action | Arguments | Returns |
|--------|-----------|---------|
| `network` | `cmd` (`start` / `stop` / `list` / `detail` / `route` / `mock` / `abort` / `unroute` / `routes`); `filter`, `requestId`; `urlPattern`, `method`, `resourceType`, `action` (`fulfill` / `abort` / `continue`), `status`, `headers`/`responseHeaders`, `body`, `contentType`, `errorReason`, `id` | Traffic summaries/details (headers, POST body, timing, failure info) or Fetch route status |
| `console` | `cmd` (`start` / `stop` / `list` / `clear`, default `list`); `level` (string or array); `source` (`console` / `exception` / `log`); `filter`; `limit` (default `200`, max `500`); `clear` (bool); `frame` | `{ count, capturing, entries }` or `{ success, ... }` |
| `cookies` | `cmd` (`get` / `all` / `set` / `delete` / `clear`, default `get`); `domain`; `urls`; `name`, `value`, `url`, `path`, `secure`, `httpOnly`, `sameSite`, `expires`; `all` (bool for `clear`) | `{ count, cookies, header }` or `{ success, ... }` — includes **HttpOnly** cookies |
| `storage` | `type` (`local` / `session`, default `local`); `cmd` (`get` / `list` / `set` / `delete` / `remove` / `clear`, default `get`); `key`, `value`, `prefix`, `filter`, `frame` | `get` → `{ type, key, exists, value }`; `list` → `{ type, count, items: [{ key, value }] }`; write/clear → `{ success, type, ... }` |
| `emulate` | `device` `{ width, height, deviceScaleFactor, mobile }`; `userAgent` (string); `geolocation` `{ latitude, longitude, accuracy }`; `clear` (bool) | `{ applied }` |

For `network`, call `start`, perform the activity, then `list` (compact summary
with `durationMs`, `encodedDataLength`, `failed`, `errorText`, `hasPostData`) and
`detail` (includes `requestHeaders`, `responseHeaders`, `requestBody`/`postData`,
`timing`, and failure fields without crashing when no response body exists). Use
`route` / `mock` / `abort` / `unroute` / `routes` to intercept requests via CDP
`Fetch` (supports UTF-8 Unicode/JSON mock bodies; `unroute` disables `Fetch` when
no rules remain).

For `console`, `"warning"` is normalized to `"warn"`, up to 500 entries per
target are retained in a ring buffer, and messages are truncated at 2000 chars.

`cookies` reads and modifies the browser's real cookie jar over CDP, so it
includes **HttpOnly** cookies that page JS (`document.cookie`) cannot see.
`cmd: "set"` and `cmd: "delete"` default to the active tab's URL when `url` and
`domain` are omitted. **Safety guard:** `cmd: "clear"` only clears the active
tab's URL or explicit `domain`/`urls` scope, and calls `Network.clearBrowserCookies`
**only when `all: true` is explicitly passed**.

For `storage`, `cmd: "list"` (or `cmd: "get"` without `key`) returns
`{ type, count, items: [{ key, value }] }`. Passing `frame` accesses storage in
a cross-origin iframe. For `emulate` geolocation, the site must already have
geolocation permission for the override to take effect.

### Annotations (marking up a page by hand)

Annotations are element-level comments **you** leave on a real page, which the
agent then reads back. They exist so that "this button is broken" becomes a note
attached to that exact button — with a selector the agent can act on and a
picture of it — instead of a paragraph of description.

| Action | Arguments | Returns |
|--------|-----------|---------|
| `annotate` | `mode` (`start` / `stop` / `toggle` / `status` / `locate`); `tabId` (optional); `target` (`"active"` to use the tab you are viewing); `all` (bool, with `stop`); `id` (for `locate`) | `{ mode, tabId, url, annotations_on_page }` |
| `annotations` | `op` (`list` / `get` / `clear` / `delete` / `resolve` / `reopen` / `note` / `screenshot` / `stats`); `status` (`open` / `resolved` / `all`); `url`, `ids`, `id`, `since`, `limit`; `wait_ms`; `note`; `verbose` | `{ count, annotations, cursor }` |

**Starting a session.** Press `Alt+Shift+A`, click **Start annotating** in the
extension popup, or let the agent call `annotate {"mode":"start"}`. The page
enters annotation mode: hovering outlines elements, clicking one opens a comment
box (⌘/Ctrl+Enter saves, `⌥↑` walks up to the parent element, Esc leaves). Notes
already on the page appear as numbered pins you can reopen, resolve, or delete.

**What the agent receives.** Each note carries the comment, the page
URL, and an element fingerprint: the most stable selector available (test id →
id → name → aria-label → structural path), plus XPath, attributes, ancestors and
geometry as fallbacks. A cropped screenshot of the element is captured
automatically and fetched on demand with `annotations {"op":"screenshot","id":…}`,
which writes a JPEG to `~/.open-webbridge/files/` and returns its path.

**Closing the loop.** `annotations {"op":"resolve","ids":["a3"],"note":"…"}`
marks a note handled and attaches the agent's reply — the pin turns green on the
page and shows the reply, so you can see what was addressed without leaving the
browser. `annotations {"op":"clear"}` empties the store.

Annotations are stored in your browser profile, not in the daemon: they survive
page reloads, navigation, daemon restarts, and running with no daemon at all.
Nothing is sent anywhere. `annotate {"mode":"locate","id":"a3"}` re-finds an
annotated element on the live page and reports which selector still matches —
useful after a page has changed.

### Files and dialogs

| Action | Arguments | Returns |
|--------|-----------|---------|
| `download` | `cmd` (`start` / `list` / `cancel`); `url` (for `start`); `filename` (optional); `id` (for `cancel`); `limit` (for `list`) | `{ id }` or `{ downloads: [ … ] }` |
| `dialog` | `action` (`accept` / `dismiss`); `promptText` (optional); or `cmd: "list"` | `{ policy }` or `{ dialogs: [ … ] }` |

Native dialogs are dismissed automatically by default so that automation never
freezes. Call `dialog` with `{"action":"accept"}` beforehand if a flow needs a
dialog accepted, and `{"cmd":"list"}` to review dialogs that appeared.

The complete reference, including notes and edge cases, is in
[`open-webbridge-skill/SKILL.md`](open-webbridge-skill/SKILL.md).

## 9. Examples and workflows

**Read a page and extract its title:**

```bash
open-webbridge call navigate --session demo --args '{"url":"https://example.com","newTab":true}'
open-webbridge call snapshot --session demo
open-webbridge call evaluate --session demo --args '{"code":"document.title"}'
open-webbridge call close_session --session demo
```

**Fill in and submit a form** (using element references from a snapshot):

```bash
open-webbridge call navigate --session form --args '{"url":"https://example.com/login","newTab":true}'
open-webbridge call snapshot --session form          # find the field/button references
open-webbridge call fill  --session form --args '{"selector":"@e3","value":"my-user"}'
open-webbridge call fill  --session form --args '{"selector":"@e4","value":"secret"}'
open-webbridge call click --session form --args '{"selector":"@e5"}'
```

**Capture a page as PDF:**

```bash
open-webbridge call navigate    --session cap --args '{"url":"https://example.com/report","newTab":true}'
open-webbridge call save_as_pdf --session cap --args '{"paper_format":"a4","file_name":"report"}'
```

**Record network activity:**

```bash
open-webbridge call network --session net --args '{"cmd":"start"}'
open-webbridge call navigate --session net --args '{"url":"https://example.com"}'
open-webbridge call network --session net --args '{"cmd":"list","filter":"api"}'
```

**Point at what is wrong, instead of describing it:**

```bash
# 1. turn on annotation mode, then click the elements and type your comments
open-webbridge call annotate --args '{"mode":"start"}'

# 2. the agent waits for your notes (this does not block its other work)
open-webbridge call annotations --args '{"op":"list","wait_ms":120000,"since":0}'

# 3. it looks at one, checks the element is still there, and reads the picture
open-webbridge call annotate    --args '{"mode":"locate","id":"a1"}'
open-webbridge call annotations --args '{"op":"screenshot","id":"a1"}'

# 4. it reports back on the note itself, and you see the pin turn green
open-webbridge call annotations --args '{"op":"resolve","ids":["a1"],"note":"fixed"}'
open-webbridge call annotations --args '{"op":"clear"}'
```

**Wait for readiness, capture console logs, and mock an API response:**

```bash
open-webbridge call console --session net --args '{"cmd":"start"}'
open-webbridge call network --session net --args '{"cmd":"mock","urlPattern":"*/api/user*","status":200,"body":{"name":"Demo"}}'
open-webbridge call navigate --session net --args '{"url":"https://example.com","newTab":true}'
open-webbridge call wait_for --session net --args '{"selector":"main","state":"visible","networkIdle":true}'
open-webbridge call console --session net --args '{"cmd":"list","level":["warn","error"]}'
open-webbridge call network --session net --args '{"cmd":"unroute"}'
```

**Manage cookies, Web Storage, and failure tracing:**

```bash
open-webbridge trace start --session qa
open-webbridge call cookies --session qa --args '{"cmd":"set","name":"preview","value":"1","path":"/"}'
open-webbridge call storage --session qa --args '{"type":"local","cmd":"set","key":"theme","value":"dark"}'
open-webbridge call storage --session qa --args '{"type":"local","cmd":"list"}'
open-webbridge call screenshot --session qa --args '{"fullPage":true}'
open-webbridge trace list --session qa --limit 20
open-webbridge trace stop --session qa
```

**Run two jobs in parallel** by using distinct session names:

```bash
open-webbridge call navigate --session research --args '{"url":"https://news.example","newTab":true}'
open-webbridge call navigate --session filing   --args '{"url":"https://admin.example","newTab":true}'
```

## 10. Remote operation

Open WebBridge **natively supports cross-host direct connection** — no SSH
command wrapper is required on a trusted network. The browser and the service
always run on the same machine; to drive that browser from another machine,
expose the `/command` (and `/status`) HTTP endpoint on the browser host:

```bash
# On the machine running Chrome:
open-webbridge bind remote      # bind /command to 0.0.0.0 (restarts daemon)
open-webbridge token            # note the access token
open-webbridge bind local       # revert to 127.0.0.1 when finished
```

From another machine, set `OWB_DAEMON` and `OWB_TOKEN` once (for AI agents or
CI, injecting them through an environment / secret manager keeps the token out
of prompts), then run standard `open-webbridge` commands unchanged:

```bash
export OWB_DAEMON="http://<remote-host>:9234"
export OWB_TOKEN="<token>"

# Health check (queries GET /status on the remote daemon directly)
open-webbridge status

# Run browser actions just like local mode:
open-webbridge call navigate --session work --args '{"url":"https://example.com","newTab":true}'
open-webbridge call snapshot --session work

# Or run a local stdio MCP server pointing at the remote daemon:
open-webbridge mcp --session work --trace
```

You can also pass per-call flags (which take precedence over environment
variables):

```bash
open-webbridge status --daemon http://<remote-host>:9234 --token <token>
open-webbridge call snapshot --session work \
  --daemon http://<remote-host>:9234 --token <token>
```

**Good to know for remote mode:**

- **Precedence:** `--daemon` > `OWB_DAEMON` > local default; `--token` >
  `OWB_TOKEN` (applied only when `--daemon` or `OWB_DAEMON` is set) > local config.
- **Health check:** `open-webbridge status` natively queries `GET /status` on
  the remote daemon (never reads local `daemon.pid`). If unreachable, it prints
  `{"running":false,"remote":true,"error":"..."}` (exit 0); HTTP 401/non-200
  prints an error and exits non-zero.
- **File paths:** `screenshot`, `save_as_pdf`, and `annotations {"op":"screenshot"}`
  send `X-OWB-Return-File: 1` so the remote daemon returns base64 inline and the
  caller saves decoded files to **caller's local** `~/.open-webbridge/files/`
  (returning a local `path` without leaving files on the remote daemon). `upload`
  still reads paths on the **browser host**.
- **Security:** the `/ws` control channel between the service and the browser
  always stays loopback-only, so a remote party can never attach as the browser.
  Remote `/command` traffic is authenticated by token but **unencrypted** — use
  it only on a trusted LAN, or keep `bind local` and forward the port over an
  SSH tunnel (`ssh -L 9234:127.0.0.1:9234 <user>@<remote-host>`, then
  `OWB_DAEMON=http://127.0.0.1:9234 OWB_TOKEN=<token> open-webbridge status`).

See [`open-webbridge-skill/references/operations.md`](open-webbridge-skill/references/operations.md)
for details.

## 11. Configuration and file locations

All data is stored under `~/.open-webbridge/`:

```
~/.open-webbridge/
├── bin/open-webbridge      the service / command-line program
├── config.json             configuration (permissions 0600)
├── daemon.pid              process id of the running service
├── logs/daemon.log         activity log
├── files/                  saved screenshots and PDFs (local & remote-returned)
└── traces/                 client-side trace state.json & <session>.jsonl (0700/0600)
```

`config.json` contains:

| Field | Default | Meaning |
|-------|---------|---------|
| `host` | `127.0.0.1` | Network binding for the instruction endpoint. |
| `port` | `9234` | TCP port. |
| `token` | generated | Access token required for every instruction. |
| `auto_update` | `true` for new installations | Automatically installs newer releases on macOS and Linux. Windows reports availability in the log. |
| `rate_limits` | empty | Optional per-domain navigation rate limits managed via `open-webbridge ratelimit`. |
| `domain_tab_limits` | empty | Optional per-domain concurrent tab caps managed via `open-webbridge tablimit`. |

Edit the file while the service is stopped, then `open-webbridge start`.

## 12. Updating

On macOS and Linux:

```bash
open-webbridge update --check     # report whether a newer version is available
open-webbridge update             # install the latest version and restart
```

The service checks for updates once a day. On Windows, run
`open-webbridge update --check` to check on demand. To update, download the new
`.exe` for your architecture, run `open-webbridge stop`, replace
`%USERPROFILE%\.open-webbridge\bin\open-webbridge.exe`, then run
`open-webbridge start`. The browser extension updates through the Chrome Web Store.

The daemon and the extension are versioned **independently** — they ship on
separate channels (GitHub Releases and the Chrome Web Store) and their release
numbers need not match. Compatibility is governed by a small **protocol version**
that the two exchange on connect; it changes only when the message format changes
incompatibly. So a routine daemon update never forces an extension update (or
vice versa). If the protocol versions ever differ, the connection is refused with
a message telling you which side to update.

## 13. Security and privacy

- The extension connects to the local companion program, which checks GitHub for software updates.
- It contains no analytics or usage reporting of any kind.
- Every instruction requires the access token from your configuration file,
  which is readable only by your user account. This prevents other local programs
  or web pages from controlling your browser.
- The channel between the service and the browser is restricted to the local
  machine even when remote instructions are enabled.
- `open-webbridge logs` records the activity performed.

Because actions run in your real browser profile, an agent you authorise can act
with your logged-in sessions. Grant access only to agents you trust, and stop the
service (`open-webbridge stop`) when it is not needed.

See the full [Privacy Policy](PRIVACY.md).

## 14. Troubleshooting

| Symptom | Resolution |
|---------|------------|
| Command unavailable | Check the full binary path and your `PATH` using the [installation instructions](#51-install-the-background-service) for your OS. |
| `status` shows `"running": false` | Start it: `open-webbridge start`. |
| `status` shows `"extension_connected": false` | Open your browser and ensure the extension is installed and connected (see [5.3](#53-connect-the-extension)). |
| A call returns `no browser extension connected` | Same as above — connect the extension. |
| A call returns `invalid or missing token` | The link in the extension popup is out of date. Re-run `open-webbridge url` and paste the new link. |
| A call returns `unknown element ref …` | The page changed since the last snapshot. Take a fresh `snapshot` and use the new references. |
| `start` reports the address is in use | Another program holds the port. Change `port` in `config.json` and restart, or free the port. |
| The extension card shows an error after loading | Rebuild it (`npm run build`) and reload it in `chrome://extensions`. |
| Tool calls time out | Inspect recent activity with `open-webbridge logs -n 100`; a page that never finishes loading can stall navigation. |
| macOS: `killed: 9` / "cannot be opened" | The binary lost its signature (e.g. downloaded via a browser, which quarantines it). Re-run the installer, or fix it manually: `xattr -dr com.apple.quarantine ~/.open-webbridge/bin/open-webbridge && codesign --force --sign - ~/.open-webbridge/bin/open-webbridge`. |

## 15. Uninstalling

1. Stop the service: `open-webbridge stop`.
2. Remove the extension from `chrome://extensions`.
3. Delete the `.open-webbridge` directory in your home directory.
4. Remove the agent skill directory if it was installed (for example,
   `~/.claude/skills/open-webbridge`).

## 16. License

Copyright (C) 2026 zhizuzhefu (https://github.com/zhizuzhefu).

Open WebBridge is free software, licensed under the **GNU Affero General Public
License v3.0 or later (AGPL-3.0-or-later)**. You may use, study, share, and
modify it under the terms of that license. In particular, if you run a modified
version to provide a service over a network, you must make the modified source
available to that service's users. See [LICENSE](LICENSE) for the full text.

The copyright holders may also offer the software under separate commercial terms;
contact them if AGPL does not suit your use.

---
name: open-webbridge
description: |
  Open WebBridge lets AI drive the user's real browser — navigate, click, type, read, wait, inspect console/network, mock requests, manage cookies/storage, screenshot, snapshot, run JS, and save PDFs using the user's actual login sessions, via a local or remote daemon (natively supports cross-host OWB_DAEMON / OWB_TOKEN) or stdio MCP server. Telemetry-free, open source. Use whenever the user wants to interact with websites, automate browser tasks, scrape web content, log into and operate a site, or anything needing a real browser. Also use when the user mentions "browser", "webpage", "open URL", "screenshot", or asks to read/interact with any website.
---

# Open WebBridge

Drive the user's real browser (with their logins) through a local or remote,
telemetry-free daemon. You call tools with the `open-webbridge` CLI — or attach
an MCP client via `open-webbridge mcp` — and it handles the auth token, HTTP
transport, tracing, and writing screenshots/PDFs to your local disk.

Use `open-webbridge` from PATH or call it by its full path. On macOS and Linux,
the binary is `~/.open-webbridge/bin/open-webbridge`. On Windows, use
`%USERPROFILE%\.open-webbridge\bin\open-webbridge.exe`.

## Health check (always do this first)

`open-webbridge status` works in **both local and remote modes** (respecting
`--daemon`/`--token` and `OWB_DAEMON`/`OWB_TOKEN`):

- **Remote mode (`OWB_DAEMON` set or `--daemon` passed):**

  ```bash
  open-webbridge status
  # or explicitly:
  open-webbridge status --daemon http://<remote-host>:9234 --token <token>
  ```

  - HTTP 200 prints the remote daemon JSON; `"running":true` and `"extension_connected":true` means ready.
  - If the remote daemon is unreachable, `status` outputs `{"running":false,"remote":true,"error":"..."}` (exit 0) without reading local `daemon.pid`.
  - If the remote daemon returns HTTP 401 or another non-200 status, `status` prints the error and exits non-zero.
  - **Do not** run `open-webbridge start` locally when targeting a remote daemon.

- **Local mode (`OWB_DAEMON` is unset and no `--daemon`):**

  ```bash
  open-webbridge status
  ```

  Then act on the result:

  - **`"running":true` and `"extension_connected":true`** — healthy. Proceed.
  - **Anything else** — read `references/operations.md` for the install / start /
    connect routing table. Don't guess fixes.

## Calling tools & CLI commands

Every browser action is one CLI call:

```bash
open-webbridge call <action> --session <name> --args '<json>'
```

- `<action>` — one of the tools below (or `trace` for local trace control).
- `--session <name>` — groups tabs; use a distinct name per site so parallel
  tasks stay isolated. Defaults to `default`.
- `--args '<json>'` — the tool arguments as a compact JSON object. You may also
  pass the JSON positionally: `open-webbridge call navigate '{"url":"..."}'`.
- `--daemon <url>` / `--token <token>` — optional overrides to target a remote
  daemon (also settable via `OWB_DAEMON` and `OWB_TOKEN`).
- `--trace` — record this call to `~/.open-webbridge/traces/` and capture a
  failure screenshot automatically (also settable via `OWB_TRACE=1` or `true`).

The command prints a JSON line `{"ok":true,"data":{...}}` (or `{"ok":false,
"error":"..."}`) and exits non-zero on failure.

Other CLI commands: `start`, `stop`, `restart`, `bind`, `status`, `url`, `token`,
`logs`, `trace`, `mcp`, `ratelimit` (`rl`), `tablimit` (`tl`), `update`,
`version`, `help` (see `references/operations.md`).

Example — open a page, wait until ready, and read it:

```bash
open-webbridge call navigate --session research --args '{"url":"https://example.com","newTab":true}'
open-webbridge call wait_for --session research --args '{"selector":"main","state":"visible"}'
open-webbridge call snapshot --session research
```

## Remote host (cross-host direct mode)

`open-webbridge` natively supports driving Chrome on another machine directly
over HTTP — **no SSH command wrapper is needed** on a trusted network.

```bash
# Configure once via environment variables (recommended: inject via your secret/env manager)
export OWB_DAEMON="http://<remote-host>:9234"
export OWB_TOKEN="<token>"

# Check remote daemon & extension health directly:
open-webbridge status

# Then run standard commands unchanged:
open-webbridge call navigate --session work --args '{"url":"https://example.com","newTab":true}'
```

Or pass per-call flags (which take precedence over env vars):

```bash
open-webbridge call snapshot --session work --daemon http://<remote-host>:9234 --token <token>
```

Notes for remote mode:

- **Precedence:** `--daemon` > `OWB_DAEMON` > local default; `--token` >
  `OWB_TOKEN` (applied only when `--daemon` or `OWB_DAEMON` is set) > local config.
- **Health check:** `open-webbridge status` queries `GET /status` on the remote
  target directly (never reads local `daemon.pid`).
- **Files:** `screenshot`, `save_as_pdf`, and `annotations {"op":"screenshot"}`
  send `X-OWB-Return-File: 1` so the remote daemon returns base64 inline and the
  caller writes the file to **caller's local** `~/.open-webbridge/files/`
  (returning a local `path`; gracefully passes through if talking to an older
  daemon). `upload` still expects file paths on the **remote browser host**.
- **Setup & security:** see `references/operations.md` for `open-webbridge bind remote`
  on the browser host and SSH port forwarding on untrusted networks.

## Tools

| Action | Args | Returns |
|--------|------|---------|
| `navigate` | `url`, `newTab`(bool), `group_title` | `{url, tabId, title}` — use `newTab:true` on the first call of a session |
| `find_tab` | `url` (URL or domain), `active`(bool) | `{url, tabId}` — reuse an already-open tab; `active:true` picks the one the user is viewing |
| `go_back` | `timeoutMs`(opt, default 30000) | `{success, url, tabId, title}` — back one history entry (errors if none) |
| `go_forward` | `timeoutMs`(opt, default 30000) | `{success, url, tabId, title}` — forward one history entry (errors if none) |
| `reload` | `ignoreCache`(bool), `timeoutMs`(opt) | `{success, url, tabId, title}` — reload active tab (`ignoreCache:true` bypasses cache) |
| `snapshot` | `selector`(opt, CSS or `@e<N>`), `interactiveOnly`(bool), `frame`(opt) | `{url, title, frame, refCount, tree}` — indented accessibility outline with `@e<N>` refs & ARIA states; **use this to read pages and target elements** |
| `wait_for` | `selector`, `state`(`visible`\|`attached`\|`hidden`\|`detached`\|`networkidle`), `text`, `url`, `condition`, `networkIdle`(bool), `idleMs`(500), `timeout`(30000), `interval`(100), `frame` | `{success, waitedMs, matched, frame}` — wait for element, text, URL, JS condition, or network idle |
| `click` | `selector` (`@e<N>` or CSS), `button`(`left`\|`right`\|`middle`), `clickCount`(opt), `doubleClick`/`dblclick`(bool), `modifiers`(opt), `frame`(opt) | `{success, method, button, clickCount, tag, text}` |
| `fill` | `selector`, `value` | `{mode, tag}` — clears then inserts; works on input/textarea AND contenteditable |
| `hover` | `selector` OR `x`,`y`, `frame`(opt) | `{success}` |
| `scroll` | `selector` OR `x`/`y`/`deltaX`/`deltaY`/`top`/`left`, `wheel`(bool)/`mode`(`element`\|`window`\|`container`\|`wheel`), `atX`/`atY`, `modifiers` | `{success, mode, ...}` — element into view, window, container (`scrollLeft`/`scrollTop`/…), or `mouseWheel` |
| `press_key` | `key` (e.g. `Enter`, `Control+A`, `Meta+Shift+Z`, `Control++`, `F5`), `selector`(opt), `modifiers`(opt), `frame`(opt) | `{success, key, modifiers?}` |
| `select_option` | `selector`, `value` or `label` | `{value}` |
| `drag` | `from`+`to` (selectors) OR `fromX/fromY`+`toX/toY` | `{from, to}` — real mouse drag |
| `tap` | `selector` OR `x`,`y` | `{point, mode}` — touch tap |
| `evaluate` | `code` (string; supports await), `frame`(opt) | `{type, value}` |
| `screenshot` | `format`(`png`\|`jpeg`), `quality`(0-100), `selector`(opt), `fullPage`(bool) | `{path, format, sizeBytes, fullPage}` — **saved to caller's local disk; returns a path, not base64** |
| `save_as_pdf` | `paper_format`, `landscape`, `scale`, `print_background`, `file_name` | `{path, sizeBytes}` — saved to caller's local disk |
| `network` | `cmd`(`start`\|`stop`\|`list`\|`detail`\|`route`\|`mock`\|`abort`\|`unroute`\|`routes`), `filter`, `requestId`, `urlPattern`, `method`, `resourceType`, `action`(`fulfill`\|`abort`\|`continue`), `status`, `headers`/`responseHeaders`, `body`, `contentType`, `errorReason`, `id` | traffic summaries/details (headers, POST body, timing, failure info) or Fetch interception rule status |
| `console` | `cmd`(`start`\|`stop`\|`list`\|`clear`), `level`(str\|str[]), `source`(`console`\|`exception`\|`log`), `filter`, `limit`(200, max 500), `clear`(bool), `frame`(opt) | `{count, capturing, entries}` or `{success, ...}` |
| `cookies` | `cmd`(`get`\|`all`\|`set`\|`delete`\|`clear`), `domain`, `urls`, `name`, `value`, `url`, `path`, `secure`, `httpOnly`, `sameSite`, `expires`, `all`(bool for `clear`) | `{count, cookies, header}` or `{success, ...}` — **reads HttpOnly cookies**; `clear` is tab/domain-scoped unless `all:true` |
| `storage` | `type`(`local`\|`session`), `cmd`(`get`\|`set`\|`delete`\|`remove`\|`clear`\|`list`), `key`, `value`, `prefix`, `filter`, `frame`(opt) | `get`→`{type,key,exists,value}`; `list`→`{type,count,items:[{key,value}]}`; write/clear→`{success,type,...}` |
| `upload` | `selector`, `files`(string[] absolute paths on browser host) | `{fileCount}` |
| `frames` | — | `{frames:[{targetId,type,url,title}]}` — list iframes; pass a `targetId` as `frame` to other tools |
| `emulate` | `device`{width,height,deviceScaleFactor,mobile} / `userAgent` / `geolocation`{latitude,longitude,accuracy} / `clear`(bool) | `{applied}` — device/UA/geo emulation |
| `download` | `cmd`(start\|list\|cancel), `url`(for start), `id`(for cancel), `limit` | `{downloads:[{id,url,filename,state,bytesReceived,totalBytes}]}` — native download mgmt |
| `dialog` | `action`(accept\|dismiss), `promptText`(opt), or `cmd:"list"` | `{policy}` / `{dialogs}` — handle native alert/confirm/prompt |
| `list_tabs` | — | `{tabs:[{tabId,url,title,active,groupTitle}]}` |
| `list_sessions` | — | `{sessions:[{session,groupId,color,tabCount,orphaned}]}` — every tab group in the browser, incl. **orphaned** ones left by a reload/update |
| `activate_tab` | `tabId`(opt) | `{tabId}` — bring a tab to the foreground |
| `close_tab` | — | `{closed}` — close the session's active tab |
| `annotate` | `mode`(start\|stop\|toggle\|status\|locate), `tabId`(opt), `target`("active"), `id`(for locate) | `{mode, tabId, url, annotations_on_page}` — let the **human** mark elements on the page |
| `annotations` | `op`(list\|get\|clear\|resolve\|reopen\|note\|screenshot\|stats), `status`, `url`, `ids`/`id`, `since`, `wait_ms`, `note`, `verbose` | `{count, annotations:[…], cursor}` — read/close out the notes a human left |
| `close_session` | `groupId`(opt) | `{closed}` — close all the session's tabs (recovers orphans matching the name); pass `groupId` to close one orphan group; **call at task end** |

In addition to browser actions, `open-webbridge call trace --args '{"cmd":"..."}'`
(and the MCP server) exposes `trace` (`start`/`stop`/`status`/`list`/`clear`)
and `status` (in MCP).

Most element tools (`snapshot`, `wait_for`, `click`, `fill`, `hover`, `scroll`,
`press_key`, `select_option`, `evaluate`, `upload`, `drag`, `tap`, `console`,
`storage`) accept an optional `frame` arg — a `targetId` from `frames` — to act
inside a cross-origin iframe. Take the `snapshot` and use its `@e` refs **with
the same `frame`** for click/fill/upload/wait_for.

Native dialogs (alert/confirm/prompt) are auto-**dismissed** by default so
automation never hangs; call `dialog {"action":"accept"}` first if a flow needs
to accept one, and `dialog {"cmd":"list"}` to see what appeared.

## Prefer snapshot refs, ARIA states & partial subtrees

`snapshot` returns interactive elements as `@e<N>` refs keyed to the accessibility
tree. Pass them straight to `click`/`fill`/`wait_for`/etc. They survive CSS
class-hash churn that breaks hand-written selectors. Take a fresh `snapshot`
after the page changes — refs are invalidated by navigation.

New `snapshot` options and output:

- **ARIA state tags:** nodes include `[disabled]`, `[checked]` / `[checked=mixed]`,
  `[expanded]`, `[selected]`, `[focused]`, `[required]`, and `[invalid]` /
  `[invalid=grammar|spelling]` when active.
- **Partial subtree (`selector`):** pass CSS selector or `@e<N>` to capture only
  that container's subtree (even when the container is `generic`/`none`).
- **Compact interactive view (`interactiveOnly: true`):** emits only interactive
  elements with valid `@e<N>` refs.

```bash
open-webbridge call snapshot --session work --args '{"selector":"form#checkout","interactiveOnly":true}'
```

## Waiting reliably (`wait_for`)

Use `wait_for` instead of fixed sleeps. Multiple conditions in one call are
AND-combined:

- `selector` (CSS or `@e<N>`) + `state`: `"visible"` (default), `"attached"`,
  `"hidden"`, `"detached"`.
- `text`: substring in the matched element (if `selector` is set) or `document.body`.
- `url`: substring, `*` wildcard, or `/regex/flags`.
- `condition`: JS expression (supports `await`) returning truthy when ready;
  survives transient navigation context destruction.
- `networkIdle: true` (or `state: "networkidle"`): waits until no in-flight HTTP
  requests remain for `idleMs` (default `500` ms; ignores `WebSocket`/`EventSource`).
- `timeout` (default `30000` ms), `interval` (default `100` ms), `frame`.

```bash
open-webbridge call wait_for --session work --args '{"url":"*/dashboard*","text":"Overview","networkIdle":true}'
```

## Screenshots & PDFs return a local path

`screenshot` and `save_as_pdf` are written to `~/.open-webbridge/files/` on the
caller's machine (even in remote mode); the result carries `path` (no base64
floods your context). Pass `{"fullPage":true}` to `screenshot` to capture the
entire scrollable page beyond the viewport. Use the Read tool on `path` to view
an image.

## Interaction details (`click`, `press_key`, `scroll`)

- **`click`:** `button` (`"left"` default, `"right"`, `"middle"`), `clickCount`
  (or `doubleClick: true` / `dblclick: true`), and `modifiers` (`Alt`, `Control`,
  `Meta`, `Shift` as string or array).
- **`press_key`:** supports key combos such as `"Control+A"`, `"Meta+C"`,
  `"Control+Shift+Z"`, `"Control++"`, plus extra `modifiers` and optional
  `selector` to focus first.
- **`scroll`:**
  - `selector` only → `scrollIntoView` (`mode: "element"`).
  - `selector` + `x`/`y`/`deltaX`/`deltaY`/`top`/`left` → scroll inside container (`mode: "container"`, returns `scrollLeft`, `scrollTop`, `scrollWidth`, `scrollHeight`).
  - `wheel: true` or `mode: "wheel"` (with optional `selector` or `atX`/`atY`, plus `deltaX`/`deltaY`) → real CDP `mouseWheel` event (`mode: "wheel"`).
  - No `selector` → `window.scrollBy` (`mode: "window"`).

## evaluate tips

- Use compact `JSON.stringify(x)` — never pretty-print; large indented blobs can
  truncate in transit.
- Each `evaluate` shares the page realm. Re-declaring the same `const`/`let`
  across two calls throws. Wrap in an IIFE for a fresh scope:
  `(() => { const x = 1; return x; })()`.

## Text input — use `fill`

`fill` is clear-and-insert: it replaces existing content. To append, read the
current value with `evaluate`, concatenate, then `fill` the result.

## Console capture (`console`)

Capture browser `console.*` calls, uncaught exceptions (`source: "exception"`),
and CDP `Log` entries (`source: "log"`), with a 500-entry ring buffer per target
and `"warning"` normalized to `"warn"`:

```bash
open-webbridge call console --session work --args '{"cmd":"start"}'
open-webbridge call console --session work --args '{"cmd":"list","level":["warn","error"],"limit":50}'
open-webbridge call console --session work --args '{"cmd":"clear"}'
open-webbridge call console --session work --args '{"cmd":"stop"}'
```

## Network inspection & Fetch mocking (`network`)

- **Capture & detail:** `start` → `list` (compact summary with `durationMs`,
  `encodedDataLength`, `failed`, `errorText`, `hasPostData`) → `detail`
  (includes `requestHeaders`, `responseHeaders`, `requestBody`/`postData`,
  `timing`, and failure details without crashing on missing response bodies).
- **Intercept / Mock / Abort:** `route`, `mock`, `abort`, `unroute`, `routes`
  drive CDP `Fetch` (UTF-8 Chinese/Unicode mock bodies are encoded safely;
  `unroute` with no remaining rules calls `Fetch.disable`):

```bash
open-webbridge call network --session work --args '{"cmd":"mock","urlPattern":"*/api/profile*","status":200,"body":{"name":"Demo"}}'
open-webbridge call network --session work --args '{"cmd":"abort","urlPattern":"*.png","errorReason":"BlockedByClient"}'
open-webbridge call network --session work --args '{"cmd":"routes"}'
open-webbridge call network --session work --args '{"cmd":"unroute"}'
```

## Cookies & Web Storage (`cookies`, `storage`)

### Cookies (including HttpOnly)

`cookies` reads and manages the browser's real cookie jar via CDP (`HttpOnly`
cookies included, which `document.cookie` hides):

```bash
# active tab cookies (default cmd:"get")
open-webbridge call cookies --session work

# all cookies for one domain across the profile
open-webbridge call cookies --session work --args '{"cmd":"all","domain":"example.com"}'

# set / delete (defaults to active tab URL if url & domain are omitted)
open-webbridge call cookies --session work --args '{"cmd":"set","name":"theme","value":"dark","path":"/"}'
open-webbridge call cookies --session work --args '{"cmd":"delete","name":"theme"}'

# clear scoped to active tab or domain (NEVER clears whole browser unless all:true)
open-webbridge call cookies --session work --args '{"cmd":"clear","domain":"example.com"}'
```

- `cmd:"clear"` defaults to clearing only the active tab's URL (or `domain`/`urls`).
  It calls `Network.clearBrowserCookies` **only when `all: true` is explicitly passed**.

### Web Storage (`localStorage` / `sessionStorage`)

```bash
open-webbridge call storage --session work --args '{"type":"local","cmd":"set","key":"flag","value":"1"}'
open-webbridge call storage --session work --args '{"type":"local","cmd":"get","key":"flag"}'
open-webbridge call storage --session work --args '{"type":"session","cmd":"list","prefix":"auth_"}'
open-webbridge call storage --session work --args '{"type":"local","cmd":"delete","key":"flag"}'
open-webbridge call storage --session work --args '{"type":"local","cmd":"clear","prefix":"tmp_"}'
```

- `cmd:"list"` (or `cmd:"get"` without `key`) returns `{ type, count, items: [{ key, value }] }`.

## Lightweight trace & failure screenshots (`trace`, `--trace`)

Trace logs record per-session tool calls under `~/.open-webbridge/traces/`
(0700 dir, 0600 JSONL files; sensitive keys like `token`/`password`/`secret`/`authorization`
are redacted) and automatically capture a 10s-timeout PNG failure screenshot
when a browser call fails (saved to your local `~/.open-webbridge/files/`, even
in remote mode):

```bash
open-webbridge trace start --session work
open-webbridge call click --session work --args '{"selector":"#missing"}'
# stderr prints: [trace] failure screenshot: ~/.open-webbridge/files/...
open-webbridge trace list --session work --limit 20
open-webbridge trace stop --session work
open-webbridge trace clear --session work

# Or enable per-call / via env / via `call trace`:
open-webbridge call snapshot --session work --trace
OWB_TRACE=1 open-webbridge call click --session work --args '{"selector":"@e1"}'
open-webbridge call trace --session work --args '{"cmd":"status"}'
```

## MCP Server (`open-webbridge mcp`)

Expose all browser tools plus `status` and `trace` over newline-delimited
JSON-RPC 2.0 stdio (logs go to `stderr` only, never `stdout`):

```bash
open-webbridge mcp --session work
# Or pointing at a remote daemon with tracing enabled:
open-webbridge mcp --daemon http://<remote-host>:9234 --token <token> --session work --trace
```

Every MCP tool accepts an optional `session` argument to override `--session`.

## Per-domain rate limiting (avoid hammering a site)

When the user wants to throttle how often a site is hit — e.g. "search a site
at most once every 5s" — set a **per-domain navigation limit**. It is generic
(keyed purely by domain) and lives in the daemon, so it holds across separate
CLI calls.

```bash
open-webbridge ratelimit set example.com --per 5
open-webbridge ratelimit set sub.example.com --per 10 --max 1
open-webbridge ratelimit list
open-webbridge ratelimit clear sub.example.com
open-webbridge ratelimit clear --all
```

- `--per <seconds>` is the window; `--max N` (default 1) is how many navigations
  are allowed within it.
- The domain matches the URL host **and its subdomains**; the most specific rule wins.
- **Only `navigate` is throttled** — reading or interacting with already-open pages
  is never blocked. `navigate` blocks until a slot frees (or returns a retry-in
  error if the wait exceeds ~90s).
- Rate limit and per-domain tab limit changes are **hot reloaded** without
  restarting the daemon. `open-webbridge status` reports `rate_limits`,
  `rate_limit_status`, and `domain_tab_limits`.

## Per-domain tab count limits (avoid too many tabs for one site)

```bash
open-webbridge tablimit set example.com --max 2
open-webbridge tablimit list
open-webbridge tablimit clear example.com
open-webbridge tablimit clear --all
```

- Enforced before creating, navigating, or binding a managed tab for a matching host.
- Reusing an existing session tab for that domain is allowed.

## Human annotations (the user points at elements, you read them)

When the user says "this button is broken", "the layout here is wrong", or
"let me show you what I mean", stop guessing from prose — have them **annotate
the page**. They click elements directly; you read structured notes back, each
carrying a resolvable selector and (usually) a screenshot of that element.

**Turn it on** (or tell them to press `Alt+Shift+A`, or use the extension popup):

```bash
open-webbridge call annotate --args '{"mode":"start"}'
```

The page enters annotation mode: hovering highlights elements, a click opens a
comment box (⌘/Ctrl+Enter saves, `⌥↑` selects the parent element, Esc exits).
Existing notes appear as numbered pins. Pass `{"target":"active"}` or
`{"tabId":N}` to target a specific tab.

**Wait for them to finish, then read:**

```bash
open-webbridge call annotations --args '{"op":"list","wait_ms":90000,"since":0}'
open-webbridge call annotations --args '{"op":"list"}'
```

Use it like this:

- `element.selector` is directly usable with `click`/`fill`.
- Confirm the element is still there: `annotate {"mode":"locate","id":"a3"}`.
- `annotations {"op":"screenshot","id":"a3"}` returns `{path}` written to
  caller's local `~/.open-webbridge/files/`.
- `verbose:true` adds fallback selectors (xpath, css path), attributes, and ancestors.

**Close the loop:**

```bash
open-webbridge call annotations --args '{"op":"resolve","ids":["a3"],"note":"Fixed: the submit handler was bailing on an empty coupon field."}'
open-webbridge call annotations --args '{"op":"clear"}'
open-webbridge call annotations --args '{"op":"clear","status":"resolved"}'
```

Notes:

- Stored in the browser profile; survives reloads, daemon restarts, and navigation.
- `annotations` is session-independent — a long `wait_ms` poll does not block
  other tool calls on the same session.
- Annotation mode swallows clicks on the page, so turn it off (`{"mode":"stop"}`)
  before driving that tab yourself.

## Known limitations

- Sites that strictly check `event.isTrusted` (some banking portals, captchas)
  may reject synthetic `click`/`fill` — `click` dispatches real CDP mouse
  events at the element's coordinates, which clears more checks than `.click()`.
- Operations default to the top frame. For a cross-origin iframe, use `frames`
  to get its `targetId` and pass it as `frame` to the tool (or `navigate` to the
  iframe's URL directly).

## Versions

Daemon and extension release versions are independent and do not need to match.
Compatibility is governed by the daemon-extension protocol version (`2`). Use
`open-webbridge status`: `version` is the daemon version, `extension_version` is
the connected extension version, and `extension_compatible` tells you whether
tool calls are allowed.

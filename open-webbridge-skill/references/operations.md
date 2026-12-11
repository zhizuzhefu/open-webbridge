# Operations: install, lifecycle, connect, diagnose

Read this when `open-webbridge status` is not fully healthy, or when the user
asks to install, start, stop, restart, trace, expose MCP, or troubleshoot Open WebBridge.

## Path convention

The binary lives at `~/.open-webbridge/bin/open-webbridge` on macOS and Linux,
or `%USERPROFILE%\.open-webbridge\bin\open-webbridge.exe` on Windows. Config,
pidfile, logs, traces, and saved files live under `.open-webbridge` in your home directory:

```
~/.open-webbridge/
├── bin/open-webbridge      the daemon + CLI
├── config.json             { host, port, token, auto_update, ... } (0600)
├── daemon.pid              local daemon PID
├── logs/daemon.log         daemon activity log
├── files/                  screenshots & PDFs land here (even in remote mode)
└── traces/                 client-side trace state.json & <session>.jsonl (0700/0600)
```

## Routing table (what to do based on status)

`open-webbridge status` natively supports both **local** and **remote** modes
(`--daemon`/`--token` or `OWB_DAEMON`/`OWB_TOKEN`):

```bash
open-webbridge status
# or target a specific remote daemon:
open-webbridge status --daemon http://<remote-host>:9234 --token <token>
```

> **Remote mode (`OWB_DAEMON` set or `--daemon` passed):** `status` queries
> `GET /status` on the remote daemon directly (never reads local `daemon.pid`).
> Do **not** run `open-webbridge start` locally when targeting a remote daemon.

| Observed | Action |
|---|---|
| Command unavailable | Try the full binary path above. If it is missing, follow the [installation instructions](https://github.com/zhizuzhefu/open-webbridge#51-install-the-background-service) for your OS. |
| `{"running":false}` (local) | Local daemon not running. Run: `open-webbridge start` |
| `{"running":false,"remote":true,"error":"..."}` | Remote daemon unreachable (exits 0). Check host/port, `bind remote`, firewall, or SSH tunnel on machine A. |
| Non-zero exit with `HTTP 401` / auth error | Remote token rejected. Check `--token` or `OWB_TOKEN` against `open-webbridge token` on machine A. |
| `running:true`, `extension_connected:false` | Extension not connected. See **Connecting the extension** below. |
| `running:true`, `extension_connected:true` | Healthy. Return to `SKILL.md` and call tools. |

## Connecting the extension (one-time)

1. Install the Open WebBridge extension from the Chrome Web Store.
2. Get the connection URL (it embeds the auth token):
   ```bash
   open-webbridge url
   # ws://127.0.0.1:9234/ws?token=<hex>
   ```
3. Click the Open WebBridge toolbar icon, paste that URL into the popup, and
   click **Connect**. The dot turns green.
4. Verify: `open-webbridge status` now shows `"extension_connected":true`.

The extension remembers the URL and reconnects automatically afterward.

## Daily operations & CLI commands

| Command | Purpose |
|---|---|
| `start [--host H] [--port N]` | Start the local daemon (`--host`/`--port` persist in `config.json`) |
| `stop` | Stop the local daemon |
| `restart` | Stop then start the local daemon |
| `bind <host> [--port N]` | Bind `/command` to `local` (`127.0.0.1`) or `remote` (`0.0.0.0`) and restart |
| `status [--daemon URL] [--token TOKEN]` | Print JSON health status (local or remote; Env: `OWB_DAEMON`, `OWB_TOKEN`) |
| `url` | Print the loopback WebSocket URL for the extension |
| `token` | Print the auth token from `config.json` |
| `logs [-n N] [-f]` | Tail the daemon log |
| `call <action> [--session S] [--args '<json>'] [--daemon URL] [--token TOKEN] [--trace] [json]` | Invoke a browser tool (or `trace`) |
| `trace start\|stop\|status\|list\|clear [--session S] [--limit N]` | Manage client-side JSONL trace logs and failure screenshots |
| `mcp [--daemon URL] [--token TOKEN] [--session S] [--trace]` | Run stdio JSON-RPC 2.0 MCP server (logs on `stderr` only) |
| `ratelimit` (`rl`) `list\|set <domain> --per <sec> [--max N]\|clear` | Throttle navigations per domain (hot-reloaded) |
| `tablimit` (`tl`) `list\|set <domain> --max N\|clear` | Cap concurrent managed tabs per domain (hot-reloaded) |
| `update [--check] [--force]` | Check or install daemon updates from GitHub Releases |
| `version` (`-v`, `--version`) | Print daemon version and license info |
| `help` (`-h`, `--help`) | Print CLI usage |

## Remote automation (drive a Chrome that runs on another machine)

The browser and the daemon are **always on the same machine** — the daemon
talks to its local Chrome over a loopback-only `/ws` channel that can never be
reached from another host. What you expose for remote use is the **`/command`
(and `/status`) HTTP surface**, so a user/AI elsewhere can send tool calls to that machine.

```
              machine A (the one with Chrome)
        ┌───────────────────────────────────────┐
 you ──▶│  /command (0.0.0.0:9234, token) ─▶ daemon ──127.0.0.1/ws──▶ extension ─▶ Chrome │
(machine B)                                 └───────────────────────────────────────┘
```

On machine A (where Chrome runs):

```bash
open-webbridge bind remote          # expose /command on 0.0.0.0 (restarts daemon)
open-webbridge token                # note the token
open-webbridge bind local           # revert to local-only when done
```

From machine B (driving it), `open-webbridge` natively talks to machine A
over HTTP — **no SSH command wrapper is needed** on a trusted LAN:

```bash
# Recommended: set env vars once (or inject via your secret/env manager so the token stays out of prompts)
export OWB_DAEMON="http://<remote-host>:9234"
export OWB_TOKEN="<token>"

# Health check (queries GET /status on machine A)
open-webbridge status

# Run normal commands unchanged:
open-webbridge call navigate --session work --args '{"url":"https://example.com","newTab":true}'

# Or override per call with flags (flags take precedence over env vars):
open-webbridge call snapshot --session work \
  --daemon http://<remote-host>:9234 --token <token>
```

Notes for remote calls:

- **Precedence:** `--daemon` > `OWB_DAEMON` > local default; `--token` >
  `OWB_TOKEN` (applied only when `--daemon` or `OWB_DAEMON` is set) > local config.
- **Health check:** `open-webbridge status` checks the remote daemon and its
  connected extension directly.
- **Files:** `screenshot`, `save_as_pdf`, and `annotations {"op":"screenshot"}`
  send `X-OWB-Return-File: 1` so the remote daemon returns base64 inline and
  writes the decoded file to `~/.open-webbridge/files/` on **machine B (the
  caller's local machine)** — returning a local `path` directly usable on machine B
  (with graceful pass-through if talking to an older remote daemon). `upload`
  still expects file paths on **machine A** (the browser host).

**Security for remote `/command`:**

- The token is the *only* gate and HTTP traffic is **unencrypted**. Use only on
  a trusted LAN.
- For untrusted networks, keep the bind local and use an **SSH tunnel**:
  on machine B run `ssh -L 9234:127.0.0.1:9234 <user>@<remote-host>`, then
  `OWB_DAEMON=http://127.0.0.1:9234 OWB_TOKEN=<token> open-webbridge status`.
  Encrypted end-to-end, no `bind remote` needed.

## Trace logging & failure screenshots

Trace logs live on the **caller machine** under `~/.open-webbridge/traces/`
(0700 directory, 0600 files). Top-level `token`, `password`, `secret`, and
`authorization` keys in logged args are replaced with `[REDACTED]` and
truncated to 512 bytes.

```bash
open-webbridge trace start --session work   # enable for session "work" (omit --session for global)
open-webbridge trace status --session work
open-webbridge trace list --session work --limit 20
open-webbridge trace stop --session work
open-webbridge trace clear --session work
```

- Or enable per invocation with `open-webbridge call <action> --trace`,
  `OWB_TRACE=1`, or `open-webbridge mcp --trace`.
- When tracing is enabled and a browser action fails (excluding non-capturable
  calls like `screenshot`, `save_as_pdf`, `trace`, `status`, `list_tabs`,
  `list_sessions`, `close_tab`, `close_session`, or no-tab/disconnected/auth
  errors), the caller captures one 10s-timeout PNG screenshot (stored locally
  even in remote mode), records `screenshot_path` in the JSONL entry, and
  prints `[trace] failure screenshot: <path>` on `stderr` without altering
  `call`'s `stdout` JSON.

## MCP stdio server

Run a zero-dependency newline-delimited JSON-RPC 2.0 MCP server (logs strictly
to `stderr`, never `stdout`):

```bash
open-webbridge mcp --session work
# Remote + tracing:
open-webbridge mcp --daemon http://<remote-host>:9234 --token <token> --session work --trace
```

- Supports `initialize`, `notifications/initialized`, `ping`, `tools/list`, and `tools/call`.
- Exposes all 34 browser tools plus `status` and `trace`. Every tool accepts an optional `session` override.

## Browser action index

- **Tabs & history:** `navigate`, `find_tab`, `list_tabs`, `list_sessions`, `activate_tab`, `close_tab`, `close_session`, `go_back`, `go_forward`, `reload`.
- **Reading & waiting:** `snapshot` (`selector`, `interactiveOnly`, `frame`, ARIA states), `wait_for` (`selector`, `state`, `text`, `url`, `condition`, `networkIdle`, `idleMs`, `timeout`, `interval`, `frame`), `evaluate`, `frames`.
- **Interaction:** `click` (`button`, `clickCount`, `doubleClick`/`dblclick`, `modifiers`), `fill`, `hover`, `scroll` (element, window, container, `wheel`), `press_key` (combos & `modifiers`), `select_option`, `upload`, `drag`, `tap`.
- **Capture & annotations:** `screenshot` (`fullPage`, `format`, `quality`, `selector`), `save_as_pdf`, `annotate`, `annotations`.
- **Inspect, mock & state:** `network` (`start`/`stop`/`list`/`detail`/`route`/`mock`/`abort`/`unroute`/`routes`), `console` (`start`/`stop`/`list`/`clear`), `cookies` (`get`/`all`/`set`/`delete`/`clear` with `all:true` guard), `storage` (`local`/`session`: `get`/`set`/`delete`/`remove`/`clear`/`list` returning `items: [{key, value}]`), `emulate`, `download`, `dialog`.

## Security model

- Default bind is **127.0.0.1 only**. The `/ws` browser-control channel is
  **always** loopback-only, even when `/command` is exposed remotely — a remote
  party can never attach as the extension.
- `/command`, `/status`, and `/ws` require the token from `config.json` (readable only by
  your user). This stops other local processes or web pages from driving your
  browser. The `open-webbridge` CLI injects the token for you.
- **No telemetry.** There is no analytics SDK and no remote endpoint anywhere in
  the daemon or extension. Verify with `open-webbridge logs` (only local activity)
  or by inspecting the source.

## Diagnosing common failures

| Symptom | Action |
|---|---|
| `start` fails: "address already in use" | Another process holds the port. `lsof -i :9234`; or change `port` in `~/.open-webbridge/config.json` and `restart`. |
| `call` returns `"no browser extension connected"` | The extension isn't connected — do **Connecting the extension** above; make sure the browser is open. |
| `call` returns `"invalid or missing token"` | The popup URL is stale (or remote `OWB_TOKEN` mismatches). Re-run `open-webbridge url` and paste the fresh URL. |
| Tool calls time out | `open-webbridge logs -n 100` for `[error]`/`panic`. A page that never finishes loading can stall `navigate`. |
| "debugger attach failed: ... another debugger" | DevTools is open on that tab, or another automation is attached. Close DevTools and retry. |
| Element ref errors ("unknown element ref") | The page changed since the last `snapshot`. Take a fresh `snapshot`. |
| `go_back` / `go_forward` errors "no previous/forward history entry" | The active tab has reached the start or end of its navigation history. |
| `annotate` returns "cannot annotate a browser-internal page" | The target is a `chrome://` / extension / Web Store page, where extensions may not run. Ask the user to switch to a normal page, or pass the right `tabId`. |
| `annotations {"op":"list"}` is empty after the user says they annotated | They may have annotated a different tab, or the notes are already resolved. Check `annotations {"op":"stats"}` and `annotate {"mode":"status"}` (which tabs are in annotation mode), then list with `"status":"all"`. |
| Clicks do nothing on a page the user was annotating | Annotation mode swallows page clicks by design. Turn it off first: `annotate {"mode":"stop"}` (or `{"mode":"stop","all":true}`). |
| `annotations {"op":"screenshot"}` says there is no screenshot | Only the most recent ~30 element screenshots are kept, and capture is skipped when the tab was not in the foreground. The comment and selector are still there. |

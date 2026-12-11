# Open WebBridge · 免费开源的 Chrome AI 浏览器自动化扩展

[English](README.md) | **中文**

Open WebBridge 让可以运行命令的 AI 助手操作你已经在用的桌面 Chrome 浏览器。
它可以使用现有登录会话读取网页、点击、填写表单、下载文件、截图或导出 PDF。
Chrome 扩展和配套程序均免费开源，在 macOS、Linux 和 Windows 上本地运行，无遥测。

**[从 Chrome 应用商店安装](https://chromewebstore.google.com/detail/open-webbridge/hioldppfhhbhgnnopkemdndhbmpfdgdj)** ·
**[下载配套程序](https://github.com/zhizuzhefu/open-webbridge/releases/latest)** ·
**[中文安装指南](https://apps.zhizuzhefu.com/open-webbridge/?lang=zh)**

本手册涵盖安装、配置、命令行接口、完整的动作列表、常见工作流、远程操作与故障排查。

---

## 目录

1. [概述](#1-概述)
2. [核心能力](#2-核心能力)
3. [典型使用场景](#3-典型使用场景)
4. [系统要求](#4-系统要求)
5. [安装](#5-安装)
6. [核心概念](#6-核心概念)
7. [命令行参考](#7-命令行参考)
8. [动作参考](#8-动作参考)
9. [示例与工作流](#9-示例与工作流)
10. [远程操作](#10-远程操作)
11. [配置与文件位置](#11-配置与文件位置)
12. [更新](#12-更新)
13. [安全与隐私](#13-安全与隐私)
14. [故障排查](#14-故障排查)
15. [卸载](#15-卸载)
16. [许可证](#16-许可证)

---

## 1. 概述

Open WebBridge 由三个部分组成,只需安装一次:

- **后台服务**(一个小型命令行程序):运行在你的电脑上,接收指令。
- **浏览器扩展**:在你的 Chrome 中执行这些指令。
- **可选的 Agent Skill**:教会兼容的 AI 助手如何下达指令。

你——或你的 AI 助手——通过一条命令 `open-webbridge call <action>` 下达指令。
每条指令都在你自己的浏览器中执行,因此 AI 看到的页面和你看到的一样,且已登录。

扩展通过本地回环地址把你请求的页面数据交给配套程序。你选择的 AI 助手决定如何处理工具返回的数据。

## 2. 核心能力

- **操作已登录的站点。** 操作在你真实的浏览器配置档中进行,因此 AI 能访问你已
  登录的一切——内部仪表盘、SaaS 应用、管理后台、网页邮箱——无需重新登录或 API 密钥。
- **可靠地读取与等待页面。** AI 收到的是页面的结构化、带标签的清晰大纲（基于
  无障碍结构，支持无障碍状态标签、局部子树 `selector` 与 `interactiveOnly` 精简
  过滤），并可通过 `wait_for` 等待元素可见/隐藏/附着/移除、文本、URL 模式、JS 条件
  或 `networkIdle`。
- **像人一样交互。** 点击（支持左键/右键/中键、双击/连击与修饰键）、在输入框与富文本
  编辑器中输入、选择下拉项、悬停、滚动（元素、窗口、容器内部滚动或 `mouseWheel`
  滚轮事件）、组合按键、拖拽、轻触、上传文件。
- **运行 JavaScript**：在页面上下文中执行，读取值或实现自定义逻辑。
- **捕获输出。** 保存视口、单个元素或整页截图（`fullPage`），导出页面为 PDF。文件
  写入调用端本机磁盘并以路径返回（远程模式下亦回传到调用端本地）。
- **在页面上手工标注。** 直接点击真实页面上的元素并写下评论；AI 读回这些标注时，
  能拿到可用的选择器和该元素的截图，并逐条标记为已处理——让“这里有问题”精确落到
  某个元素上，而不只是一段描述。
- **检查、拦截与状态管理。** 捕获控制台日志与未捕获异常；查看完整网络请求/响应头、
  请求体、耗时与失败原因；通过 CDP `Fetch` 拦截/Mock/中止请求；读写删 Cookie
  （包含 `HttpOnly`）与 `localStorage`/`sessionStorage`；模拟设备屏幕尺寸、
  User-Agent 与地理位置。
- **CLI 与 MCP 双入口。** 通过 `open-webbridge call` 下达单步指令，或通过
  `open-webbridge mcp` 启动标准 stdio MCP 服务，并支持轻量 `trace` 日志与失败自动
  截图留证。
- **管理文件与弹窗。** 启动、列出、取消下载;自动处理浏览器原生对话框
  (alert / confirm / prompt),使任务不会卡死。
- **跨框架工作。** 可在嵌入式(含跨域)iframe 内操作,而不仅限于顶层页面。
- **并行执行任务。** 各任务在独立的标签分组(“会话”)中隔离,互不干扰。
- **操作远程浏览器。** 可在服务器或备用机器上运行服务,从你的笔记本或 CI 流水线
  向它下达指令。

## 3. 典型使用场景

- 需要使用实时、已登录网页的 AI 助手——API 无法完成的调研与操作类任务。
- 自动化没有可用 API 的内部门户与 SaaS 界面。
- 从需要登录或依赖 JavaScript 渲染的站点提取数据。
- 周期性网页杂务,如生成并下载报表、填写记录。
- 为留档与审阅生成网页截图或 PDF 副本。
- 检查 Web 应用的网络行为。
- 通过设备与地理位置模拟,验证移动端或特定地区的行为。

## 4. 系统要求

- **操作系统:** macOS、Linux 或 Windows（x64 和 ARM64）。
- **浏览器:** 基于 Chromium 的浏览器(Google Chrome 或 Microsoft Edge)。
- **从源码构建(可选):** 服务需要 Go 1.24 及以上;扩展需要 Node.js 18 及以上。

提供预编译的服务二进制,因此大多数用户无需构建工具链。

## 5. 安装

安装分三步:安装后台服务、添加浏览器扩展、将二者连接。

### 5.1 安装后台服务

#### macOS 和 Linux

运行安装脚本,它会下载适配你平台的预编译二进制并启动服务:

```bash
curl -fsSL https://raw.githubusercontent.com/zhizuzhefu/open-webbridge/main/scripts/install.sh | bash
```

如需安装指定版本,设置 `OWB_VERSION`(例如 `OWB_VERSION=v1.0.2`)。
若想从源码构建,克隆仓库后运行 `./scripts/dev-install.sh`。

程序会安装到 `~/.open-webbridge/bin/open-webbridge`。为方便使用,将其加入 `PATH`:

```bash
export PATH="$PATH:$HOME/.open-webbridge/bin"
```

#### Windows

从 [GitHub Releases](https://github.com/zhizuzhefu/open-webbridge/releases/latest) 下载对应架构的文件。
x64 选择 `open-webbridge-windows-amd64.exe`，ARM64 选择 `open-webbridge-windows-arm64.exe`。
在 PowerShell 中将下载的文件复制到程序目录并启动。按实际下载位置和架构调整文件名。

```powershell
$bin = Join-Path $HOME '.open-webbridge\bin'
New-Item -ItemType Directory -Path $bin -Force | Out-Null
Copy-Item "$HOME\Downloads\open-webbridge-windows-amd64.exe" (Join-Path $bin 'open-webbridge.exe')
$env:Path += ";$bin"
open-webbridge start
```

如需在新开的终端中直接运行 `open-webbridge`，在 Windows 设置中将
`%USERPROFILE%\.open-webbridge\bin` 加入用户 `Path`。

### 5.2 安装浏览器扩展

任选其一:

- **Chrome 应用商店**（推荐，自动更新）：[安装 Open WebBridge](https://chromewebstore.google.com/detail/open-webbridge/hioldppfhhbhgnnopkemdndhbmpfdgdj)。
- **手动安装:** 构建扩展并以「加载已解压」方式载入。

  ```bash
  cd open-webbridge-extension
  npm install
  npm run build          # 生成 dist/ 目录
  ```

  然后打开 `chrome://extensions`,开启**开发者模式**,点击**加载已解压的扩展程序**,
  选择 `dist/` 目录。

### 5.3 连接扩展

1. 打印连接链接(其中包含你机器的访问令牌):

   ```bash
   open-webbridge url
   # ws://127.0.0.1:9234/ws?token=…
   ```

2. 点击浏览器工具栏的 Open WebBridge 图标,将链接粘贴到输入框并点击 **Connect**。
   状态指示点变绿即成功。

此后扩展会记住链接并自动重连。

### 5.4 验证安装

```bash
open-webbridge status
```

正常结果应显示 `"running": true` 与 `"extension_connected": true`。

## 6. 核心概念

**会话(Session)。** 每条指令都归属于一个会话,通过 `--session` 命名。每个会话对应
浏览器中一组独立的标签页,从而隔离并行任务。若省略 `--session`,则使用 `default` 会话。

**元素引用(Element references)。** `snapshot` 动作返回页面的文本大纲,其中可交互元素
被标注为 `@e1`、`@e2` 等。将这些标签传给 `click`、`fill` 等动作。由于这些标签来自页面
的无障碍结构而非 CSS,它们在站点外观变动后仍然有效。页面变化后请重新 `snapshot`。

**捕获的文件。** 截图与 PDF 写入**调用端本机**的 `~/.open-webbridge/files/`
（即便操控远程守护进程也会回传落盘在调用端本机），动作返回本地文件路径，从而不会内联返回庞大的图像数据。

**访问令牌(Access token)。** 首次运行时生成、保存在配置文件中的密钥令牌,是每条指令
的必备凭据。命令行工具会自动附带它。这可防止你机器上的其它程序或网页驱动你的浏览器。

## 7. 命令行参考

通用形式:

```bash
open-webbridge <command> [options]
```

| 命令 | 说明 |
|------|------|
| `start [--host H] [--port N]` | 启动后台服务。`--host` 与 `--port` 会写入配置。 |
| `stop` | 停止服务。 |
| `restart` | 重启服务。 |
| `status [--daemon URL] [--token TOKEN]` | 以 JSON 打印服务与连接状态（同时支持本机与远程服务；环境变量：`OWB_DAEMON`、`OWB_TOKEN`）。 |
| `url` | 打印供扩展使用的连接链接(含令牌)。 |
| `token` | 打印访问令牌。 |
| `logs [-n N] [-f]` | 显示最近 `N` 行日志;`-f` 实时跟随。 |
| `update [--check] [--force]` | 更新服务到最新发布版本。`--check` 仅检查是否有更新。 |
| `bind <host> [--port N]` | 设置网络绑定(`local`/`127.0.0.1` 或 `remote`/`0.0.0.0`)并重启。见[远程操作](#10-远程操作)。 |
| `call <action> [options]` | 执行一个浏览器动作（或本地 `trace` 动作，见下）。 |
| `trace start\|stop\|status\|list\|clear [--session S] [--limit N]` | 管理调用端 JSONL 操作追踪日志与失败自动截图留证。 |
| `mcp [--daemon URL] [--token TOKEN] [--session S] [--trace]` | 启动 stdio JSON-RPC 2.0 MCP 服务（日志仅写 `stderr`）。 |
| `ratelimit`（`rl`）`list \| set <domain> --per <sec> [--max N] \| clear <domain> \| --all` | 按域名限制导航频率（热加载生效，无需重启服务）。 |
| `tablimit`（`tl`）`list \| set <domain> --max N \| clear <domain> \| --all` | 限制单个域名的并发标签页数量（热加载生效，无需重启服务）。 |
| `version`（`-v`、`--version`） | 打印版本。 |
| `help`（`-h`、`--help`） | 显示用法。 |

### `call` 命令

```bash
open-webbridge call <action> [--session NAME] [--args '<json>'] [json] \
                             [--daemon URL] [--token TOKEN] [--trace]
```

| 选项 | 说明 |
|------|------|
| `<action>` | 要执行的动作(见[动作参考](#8-动作参考))，或 `trace`。 |
| `--session NAME` | 操作所在的会话(标签分组)。默认 `default`。 |
| `--args '<json>'` | 动作参数,JSON 对象。也可作为末尾的 JSON 字符串给出。 |
| `--daemon URL` | 将指令发往远程服务而非本地服务。也可用环境变量 `OWB_DAEMON` 设置。 |
| `--token TOKEN` | 远程服务的访问令牌。也可用环境变量 `OWB_TOKEN`（指定 `--daemon` 或 `OWB_DAEMON` 时生效）设置。 |
| `--trace` | 为本次调用记录追踪日志并在失败时自动截图。也可用环境变量 `OWB_TRACE=1` 或 `true` 开启。 |

命令打印形如 `{"ok": true, "data": …}` 或 `{"ok": false, "error": "…"}` 的 JSON 结果,
失败时以非零状态码退出。若 `--trace`（或持续追踪）触发了失败自动截图，路径会通过
`stderr` 打印为 `[trace] failure screenshot: <path>`，不破坏 `stdout` 的纯 JSON 格式。

### `trace` 命令

```bash
open-webbridge trace start|stop|status|list|clear [--session S] [--limit N]
```

追踪开关状态（`state.json`）与按会话分片的 JSONL 日志（`<session>.jsonl`）存放在调用端
本机的 `~/.open-webbridge/traces/`（目录权限 `0700`，文件权限 `0600`）。顶层敏感字段
（`token`、`password`、`secret`、`authorization`）会自动脱敏为 `"[REDACTED]"`，参数摘要
截断至 512 字节。开启追踪后（按会话开启、全局 `trace start`，或通过 `--trace` / `OWB_TRACE=1`），
当浏览器调用失败时会自动触发一次带 10 秒超时的 PNG 截图（远程模式下也会回传保存在调用端本机），
但排除不可截图操作（`screenshot`、`save_as_pdf`、`trace`、`status`、`list_tabs`、
`list_sessions`、`close_tab`、`close_session`）及无标签页、扩展未连接或令牌错误等场景。
也可通过 `open-webbridge call trace --args '{"cmd":"list"}'` 调用。

### `mcp` 命令

```bash
open-webbridge mcp [--daemon URL] [--token TOKEN] [--session S] [--trace]
```

启动零第三方依赖、换行分隔的 JSON-RPC 2.0 stdio MCP 服务，支持 `initialize`、
`notifications/initialized`、`ping`、`tools/list` 与 `tools/call`。所有日志仅输出到
`stderr`，绝不污染 `stdout`。服务暴露全部 34 个浏览器工具以及 `status` 与 `trace`，每个工具
均支持传入可选 `session` 覆盖默认会话。MCP 客户端配置示例：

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

连接**远程**浏览器宿主时的 MCP 客户端配置示例：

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

### `status` 结果字段

| 字段 | 含义 |
|------|------|
| `running` | 服务正在监听（远程不可达时返回 `false` 并附带 `"remote": true`）。 |
| `host`、`port` | 服务绑定的地址。 |
| `remote` | 指令端点是否暴露到回环地址之外（或表示远程目标不可达）。 |
| `version` | 服务版本。 |
| `extension_connected` | 浏览器扩展是否已连接。 |
| `extension_version` | 扩展上报的版本。 |
| `extension_compatible` | 扩展的协议版本是否与守护进程一致。 |
| `uptime_seconds` | 服务运行时长。 |
| `rate_limits`、`rate_limit_status`、`domain_tab_limits` | 已配置的按域名限流/标签上限及实时限流计数（存在配置时返回）。 |

## 8. 动作参考

所有动作均通过 `open-webbridge call` 调用,参数以 JSON 对象经 `--args` 传入。许多元素类
动作还接受可选的 `frame` 参数(由 `frames` 获得的框架标识),用于在嵌入式 iframe 内操作。

### 导航与标签

| 动作 | 参数 | 返回 |
|------|------|------|
| `navigate` | `url`(字符串,必填);`newTab`(布尔);`group_title`(字符串) | `{ url, tabId, title }` |
| `find_tab` | `url`(字符串,URL 或域名,必填);`active`(布尔) | `{ url, tabId }` |
| `list_tabs` | — | `{ tabs: [ { tabId, url, title, active, groupTitle } ] }` |
| `list_sessions` | — | `{ sessions: [ { session, groupId, color, tabCount, orphaned } ] }` |
| `activate_tab` | `tabId`(数字,可选) | `{ tabId }` |
| `close_tab` | — | `{ closed }` |
| `close_session` | `groupId`(数字,可选) | `{ closed }` |
| `go_back` | `timeoutMs`(数字,可选,默认 `30000`) | `{ success, url, tabId, title }` |
| `go_forward` | `timeoutMs`(数字,可选,默认 `30000`) | `{ success, url, tabId, title }` |
| `reload` | `ignoreCache`(布尔,可选);`timeoutMs`(数字,可选) | `{ success, url, tabId, title }` |

会话的第一次 `navigate` 请用 `newTab: true`。任务结束时调用 `close_session`。`go_back`、
`go_forward` 与 `reload` 会等待页面加载或 bfcache 恢复完成（到达历史首尾时 `go_back`/
`go_forward` 会明确报错）。

会话状态只存在于浏览器的标签分组里(分组标题即会话名),因此 service worker
重载、扩展更新或守护进程重启都可能留下“无主”的遗留分组。现在在
`navigate`/`list_tabs`/`close_session` 之前,扩展会先把会话与 Chrome 中实际存活的
分组进行对账(reconcile),从而按名字重新接管遗留分组,而不会再新建重复分组。用
`list_sessions` 可列出全部分组(无主分组会标记 `orphaned: true`),用带 `groupId`
的 `close_session` 可精确关闭某一个分组。

### 读取与等待页面

| 动作 | 参数 | 返回 |
|------|------|------|
| `snapshot` | `selector`(CSS 或 `@eN`,可选);`interactiveOnly`(布尔,可选);`frame`(字符串,可选) | `{ url, title, frame, refCount, tree }` |
| `wait_for` | `selector`;`state`(`visible` \| `attached` \| `hidden` \| `detached` \| `networkidle`);`text`;`url`(子串、`*` 通配或 `/regex/flags`);`condition`(支持 `await` 的 JS 表达式);`networkIdle`(布尔);`idleMs`(默认 `500`);`timeout`(默认 `30000`);`interval`(默认 `100`);`frame` | `{ success, waitedMs, matched, frame }` |
| `evaluate` | `code`(字符串,必填);`frame`(字符串,可选) | `{ type, value }` |
| `frames` | — | `{ tabId, count, frames: [ { targetId, type, url, title, attached } ] }` |

`snapshot` 是读取页面与定位元素的首选。存在活跃状态时会自动输出无障碍状态标签
（`[disabled]`、`[checked]`/`[checked=mixed]`、`[expanded]`、`[selected]`、
`[focused]`、`[required]`、`[invalid]`/`[invalid=grammar|spelling]`）；传入
`selector` 可仅抓取局部容器子树，传入 `interactiveOnly: true` 可仅输出可交互节点并
保留有效 `@eN` 引用。`wait_for` 将传入的多项条件以“与”语义组合，并会在页面导航上下文
重建时自动重试。`evaluate` 运行 JavaScript 并返回其(可 JSON 序列化的)结果,支持 `await`。

### 交互

| 动作 | 参数 | 返回 |
|------|------|------|
| `click` | `selector`(`@eN` 引用或 CSS,必填);`button`(`left` \| `right` \| `middle`);`clickCount`;`doubleClick`/`dblclick`(布尔);`modifiers`(Alt/Control/Meta/Shift);`frame` | `{ success, method, button, clickCount, tag, text }` |
| `fill` | `selector`(必填);`value`(字符串);`frame` | `{ mode, tag }` |
| `hover` | `selector`,或 `x` 与 `y`;`frame` | `{ success }` |
| `scroll` | `selector`、`x`、`y`、`deltaX`、`deltaY`、`top`、`left`、`atX`、`atY`、`wheel`(布尔)、`mode`(`element` \| `window` \| `container` \| `wheel`)、`modifiers`、`frame` | `{ success, mode, ... }` |
| `press_key` | `key`(如 `Enter`、`Control+A`、`Meta+Shift+Z`、`Control++`、`F5`);`selector`(可选);`modifiers`(可选);`frame` | `{ success, key, modifiers? }` |
| `select_option` | `selector`(必填);`value` 或 `label`;`frame` | `{ value }` |
| `drag` | `from` 与 `to`(选择器),或 `fromX`/`fromY` 与 `toX`/`toY`;`frame` | `{ from, to }` |
| `tap` | `selector`,或 `x` 与 `y`;`frame` | `{ point, mode }` |
| `upload` | `selector`(必填);`files`(浏览器所在主机上的绝对路径数组,必填);`frame` | `{ fileCount }` |

`fill` 会替换已有内容。若要追加,请先用 `evaluate` 读取当前值、拼接后再 `fill`。
对于 `scroll`，传入 `selector` 与 `x`/`y`/`deltaX`/`deltaY`/`top`/`left` 时会在内部
滚动容器内滚动（`mode: "container"`，返回 `scrollLeft`、`scrollTop`、`scrollWidth`、
`scrollHeight`）；传入 `wheel: true` 或 `mode: "wheel"` 则派发 CDP `mouseWheel` 事件。

### 捕获

| 动作 | 参数 | 返回 |
|------|------|------|
| `screenshot` | `format`(`png` 或 `jpeg`);`quality`(0–100,JPEG 用);`selector`(可选,捕获单个元素);`fullPage`(布尔,捕获整页可滚动内容) | `{ path, format, sizeBytes, fullPage }` |
| `save_as_pdf` | `paper_format`(`letter`/`a4`/`legal`/`a3`/`tabloid`);`landscape`(布尔);`scale`(0.1–2.0);`print_background`(布尔);`file_name`(字符串) | `{ path, sizeBytes }` |

### 检查、拦截与状态管理

| 动作 | 参数 | 返回 |
|------|------|------|
| `network` | `cmd`(`start` / `stop` / `list` / `detail` / `route` / `mock` / `abort` / `unroute` / `routes`);`filter`、`requestId`;`urlPattern`、`method`、`resourceType`、`action`(`fulfill` / `abort` / `continue`)、`status`、`headers`/`responseHeaders`、`body`、`contentType`、`errorReason`、`id` | 请求/响应详情或 Fetch 路由规则状态 |
| `console` | `cmd`(`start` / `stop` / `list` / `clear`,默认 `list`);`level`(字符串或数组);`source`(`console` / `exception` / `log`);`filter`;`limit`(默认 `200`,最大 `500`);`clear`(布尔);`frame` | `{ count, capturing, entries }` 或 `{ success, ... }` |
| `cookies` | `cmd`(`get` / `all` / `set` / `delete` / `clear`,默认 `get`);`domain`;`urls`;`name`、`value`、`url`、`path`、`secure`、`httpOnly`、`sameSite`、`expires`;`all`(布尔,用于 `clear`) | `{ count, cookies, header }` 或 `{ success, ... }`——包含 **HttpOnly** Cookie |
| `storage` | `type`(`local` / `session`,默认 `local`);`cmd`(`get` / `list` / `set` / `delete` / `remove` / `clear`,默认 `get`);`key`、`value`、`prefix`、`filter`、`frame` | `get` → `{ type, key, exists, value }`;`list` → `{ type, count, items: [{ key, value }] }`;写/删/清 → `{ success, type, ... }` |
| `emulate` | `device` `{ width, height, deviceScaleFactor, mobile }`;`userAgent`(字符串);`geolocation` `{ latitude, longitude, accuracy }`;`clear`(布尔) | `{ applied }` |

对于 `network`,先 `start`,执行活动,再 `list`(摘要含 `durationMs`、`encodedDataLength`、
`failed`、`errorText`、`hasPostData`)并用 `detail` 查看完整请求/响应头、`requestBody`/
`postData`、`timing` 及失败字段（失败无响应体时不会崩溃）。使用 `route` / `mock` /
`abort` / `unroute` / `routes` 可通过 CDP `Fetch` 拦截并篡改请求（支持含中文的 UTF-8
Mock 响应体；`unroute` 清空规则后自动调用 `Fetch.disable`）。

对于 `console`，`"warning"` 会规范化为 `"warn"`，每个目标保留最近 500 条环形缓冲，单条
消息上限 2000 字符。

`cookies` 通过 DevTools 协议读取和修改浏览器真实的 Cookie jar,因此能拿到 **HttpOnly**
Cookie。`cmd: "set"` 与 `cmd: "delete"` 在未传 `url` 和 `domain` 时默认使用当前活动
标签页 URL。**安全守卫：**`cmd: "clear"` 默认仅清理当前活动标签页或指定 `domain`/`urls`
范围的 Cookie，**仅在显式传入 `all: true` 时才调用 `Network.clearBrowserCookies`**。

对于 `storage`，`cmd: "list"`（或省略 `key` 的 `cmd: "get"`）返回
`{ type, count, items: [{ key, value }] }`；传入 `frame` 可操作跨域 iframe 内的存储。
对于 `emulate` 的地理位置,站点需已被授予地理位置权限,覆盖才会生效。

### 标注(在页面上手工标记)

标注是**你**在真实页面上留在具体元素上的评论,随后由 AI 读回。它的意义在于:
把“这个按钮坏了”变成挂在那个按钮上的一条记录——带着 AI 可以直接使用的选择器,
以及该元素的截图——而不是一大段文字描述。

| 动作 | 参数 | 返回 |
|------|------|------|
| `annotate` | `mode`(`start` / `stop` / `toggle` / `status` / `locate`);`tabId`(可选);`target`(`"active"` 表示用你正在看的标签页);`all`(布尔,配合 `stop`);`id`(用于 `locate`) | `{ mode, tabId, url, annotations_on_page }` |
| `annotations` | `op`(`list` / `get` / `clear` / `delete` / `resolve` / `reopen` / `note` / `screenshot` / `stats`);`status`(`open` / `resolved` / `all`);`url`、`ids`、`id`、`since`、`limit`;`wait_ms`;`note`;`verbose` | `{ count, annotations, cursor }` |

**开始标注。** 按 `Alt+Shift+A`、在扩展弹窗里点 **Start annotating**,或让 AI 调用
`annotate {"mode":"start"}`。页面随即进入标注模式:悬停会高亮元素,点击某个元素弹出
评论框(⌘/Ctrl+Enter 保存,`⌥↑` 向上选中父元素,Esc 退出)。已有的标注以带编号的
标记点显示,可重新打开、标记解决或删除。

**AI 拿到什么。** 每条标注包含评论、页面 URL,以及一份元素指纹:当前最稳定的
选择器(testid → id → name → aria-label → 结构化路径),外加 XPath、属性、祖先链和
几何位置作为兜底。系统会自动截取该元素的裁剪截图,按需用
`annotations {"op":"screenshot","id":…}` 取回——它会把 JPEG 写入
`~/.open-webbridge/files/` 并返回路径。

**闭环。** `annotations {"op":"resolve","ids":["a3"],"note":"…"}` 把标注标记为已处理
并附上 AI 的回复——页面上的标记点会变绿并显示这条回复,你不用离开浏览器就能看到哪些
问题被处理了。`annotations {"op":"clear"}` 清空全部标注。

标注保存在浏览器配置档中,而不在 daemon 里:页面刷新、跳转、daemon 重启,甚至完全没有
启动 daemon,标注都不会丢,也不会发送到任何地方。
`annotate {"mode":"locate","id":"a3"}` 会在当前页面上重新查找被标注的元素,并报告哪个
选择器仍然命中——页面改版后尤其有用。

### 文件与对话框

| 动作 | 参数 | 返回 |
|------|------|------|
| `download` | `cmd`(`start` / `list` / `cancel`);`url`(用于 `start`);`filename`(可选);`id`(用于 `cancel`);`limit`(用于 `list`) | `{ id }` 或 `{ downloads: [ … ] }` |
| `dialog` | `action`(`accept` / `dismiss`);`promptText`(可选);或 `cmd: "list"` | `{ policy }` 或 `{ dialogs: [ … ] }` |

原生对话框默认自动 dismiss,使自动化不会卡死。若某流程需要接受对话框,先用
`{"action":"accept"}` 调用 `dialog`;用 `{"cmd":"list"}` 查看出现过的对话框。

完整参考(含注意事项与边界情况)见
[`open-webbridge-skill/SKILL.md`](open-webbridge-skill/SKILL.md)。

## 9. 示例与工作流

**读取页面并提取标题:**

```bash
open-webbridge call navigate --session demo --args '{"url":"https://example.com","newTab":true}'
open-webbridge call snapshot --session demo
open-webbridge call evaluate --session demo --args '{"code":"document.title"}'
open-webbridge call close_session --session demo
```

**填写并提交表单**(使用快照中的元素引用):

```bash
open-webbridge call navigate --session form --args '{"url":"https://example.com/login","newTab":true}'
open-webbridge call snapshot --session form          # 找到字段/按钮的引用
open-webbridge call fill  --session form --args '{"selector":"@e3","value":"my-user"}'
open-webbridge call fill  --session form --args '{"selector":"@e4","value":"secret"}'
open-webbridge call click --session form --args '{"selector":"@e5"}'
```

**将页面导出为 PDF:**

```bash
open-webbridge call navigate    --session cap --args '{"url":"https://example.com/report","newTab":true}'
open-webbridge call save_as_pdf --session cap --args '{"paper_format":"a4","file_name":"report"}'
```

**记录网络活动:**

```bash
open-webbridge call network --session net --args '{"cmd":"start"}'
open-webbridge call navigate --session net --args '{"url":"https://example.com"}'
open-webbridge call network --session net --args '{"cmd":"list","filter":"api"}'
```

**直接指着问题,而不是描述问题:**

```bash
# 1. 打开标注模式,然后在页面上点击元素、写下评论
open-webbridge call annotate --args '{"mode":"start"}'

# 2. AI 等待你的标注(不会阻塞它在同一会话上的其他调用)
open-webbridge call annotations --args '{"op":"list","wait_ms":120000,"since":0}'

# 3. 它挑一条,确认元素还在,并读取那张截图
open-webbridge call annotate    --args '{"mode":"locate","id":"a1"}'
open-webbridge call annotations --args '{"op":"screenshot","id":"a1"}'

# 4. 它把结论写回标注本身,你会看到页面上的标记点变绿
open-webbridge call annotations --args '{"op":"resolve","ids":["a1"],"note":"已修复"}'
open-webbridge call annotations --args '{"op":"clear"}'
```

**等待页面就绪、捕获控制台日志并 Mock 接口响应:**

```bash
open-webbridge call console --session net --args '{"cmd":"start"}'
open-webbridge call network --session net --args '{"cmd":"mock","urlPattern":"*/api/user*","status":200,"body":{"name":"示例用户"}}'
open-webbridge call navigate --session net --args '{"url":"https://example.com","newTab":true}'
open-webbridge call wait_for --session net --args '{"selector":"main","state":"visible","networkIdle":true}'
open-webbridge call console --session net --args '{"cmd":"list","level":["warn","error"]}'
open-webbridge call network --session net --args '{"cmd":"unroute"}'
```

**管理 Cookie、Web Storage 与失败追踪留证:**

```bash
open-webbridge trace start --session qa
open-webbridge call cookies --session qa --args '{"cmd":"set","name":"preview","value":"1","path":"/"}'
open-webbridge call storage --session qa --args '{"type":"local","cmd":"set","key":"theme","value":"dark"}'
open-webbridge call storage --session qa --args '{"type":"local","cmd":"list"}'
open-webbridge call screenshot --session qa --args '{"fullPage":true}'
open-webbridge trace list --session qa --limit 20
open-webbridge trace stop --session qa
```

**并行执行两个任务**,使用不同的会话名:

```bash
open-webbridge call navigate --session research --args '{"url":"https://news.example","newTab":true}'
open-webbridge call navigate --session filing   --args '{"url":"https://admin.example","newTab":true}'
```

## 10. 远程操作

Open WebBridge **原生支持跨主机直连**——在可信局域网内无需任何 SSH 套壳。浏览器与服务始终运行在同一台机器上，若要从另一台机器操控该浏览器，只需在运行 Chrome 的机器上暴露 `/command`（与 `/status`）HTTP 端点：

```bash
# 在运行 Chrome 的机器上:
open-webbridge bind remote      # 将 /command 绑定到 0.0.0.0（自动重启服务）
open-webbridge token            # 记下访问令牌
open-webbridge bind local       # 用完后恢复为仅本机 127.0.0.1
```

在调用端机器上，通过 `OWB_DAEMON` 和 `OWB_TOKEN` 环境变量一次性配置（在 AI 智能体或 CI 场景中，推荐通过环境变量 / 密钥管理工具注入，避免令牌以明文进入提示词），之后直接像本地一样执行 `open-webbridge` 命令即可：

```bash
export OWB_DAEMON="http://<remote-host>:9234"
export OWB_TOKEN="<token>"

# 健康探活（直接请求远程守护进程的 GET /status）
open-webbridge status

# 像本地一样直接执行浏览器动作：
open-webbridge call navigate --session work --args '{"url":"https://example.com","newTab":true}'
open-webbridge call snapshot --session work

# 或在本机启动指向远程守护进程的 stdio MCP 服务：
open-webbridge mcp --session work --trace
```

也可以在单次调用时通过参数覆盖（命令行参数优先级高于环境变量）：

```bash
open-webbridge status --daemon http://<remote-host>:9234 --token <token>
open-webbridge call snapshot --session work \
  --daemon http://<remote-host>:9234 --token <token>
```

**远程模式注意事项：**

- **优先级：** `--daemon` > `OWB_DAEMON` > 本地默认地址；`--token` > `OWB_TOKEN`（仅在指定 `--daemon` 或 `OWB_DAEMON` 时生效）> 本地配置令牌。
- **健康探活：** `open-webbridge status` 已原生支持远程查询（不读取本机 `daemon.pid`）。远程不可达时输出 `{"running":false,"remote":true,"error":"..."}`（exit 0）；遇到 HTTP 401 等非 200 状态码时报错并以非零退出。
- **文件路径：** `screenshot`、`save_as_pdf` 及 `annotations {"op":"screenshot"}` 会自动携带 `X-OWB-Return-File: 1`，由远程服务内联返回 base64 并写入**调用端本机**的 `~/.open-webbridge/files/`，返回调用端本机路径且不在远端残留文件（`upload` 仍读取浏览器所在远程主机上的路径）。
- **安全性：** 服务与浏览器之间的 `/ws` 控制通道始终仅限本机回环地址，远程调用方无法冒充浏览器接入。远程 `/command` 流量以令牌鉴权但**未加密**——请仅在可信局域网内直连；在不可信网络中请保持 `bind local` 并通过 SSH 隧道转发（`ssh -L 9234:127.0.0.1:9234 <user>@<remote-host>`，然后 `OWB_DAEMON=http://127.0.0.1:9234 OWB_TOKEN=<token> open-webbridge status`）。

详见 [`open-webbridge-skill/references/operations.md`](open-webbridge-skill/references/operations.md)。

## 11. 配置与文件位置

所有数据存放于 `~/.open-webbridge/`:

```
~/.open-webbridge/
├── bin/open-webbridge      服务 / 命令行程序
├── config.json             配置(权限 0600)
├── daemon.pid              运行中服务的进程号
├── logs/daemon.log         活动日志
├── files/                  保存的截图与 PDF（本地与远程回传均落于此）
└── traces/                 调用端操作追踪 state.json 与 <session>.jsonl（0700/0600）
```

`config.json` 字段:

| 字段 | 默认值 | 含义 |
|------|--------|------|
| `host` | `127.0.0.1` | 指令端点的网络绑定。 |
| `port` | `9234` | TCP 端口。 |
| `token` | 自动生成 | 每条指令所需的访问令牌。 |
| `auto_update` | 新安装默认为 `true` | macOS 和 Linux 自动安装新版本。Windows 在日志中提示有可用更新。 |
| `rate_limits` | 空 | 可选的按域名导航频率限制（由 `open-webbridge ratelimit` 管理）。 |
| `domain_tab_limits` | 空 | 可选的按域名并发标签页上限（由 `open-webbridge tablimit` 管理）。 |

请在服务停止时编辑该文件,然后 `open-webbridge start`。

## 12. 更新

macOS 和 Linux：

```bash
open-webbridge update --check     # 检查是否有更新
open-webbridge update             # 安装最新版本并重启
```

服务每天检查更新。Windows 可运行 `open-webbridge update --check` 主动检查。
更新时，下载对应架构的新 `.exe`，运行 `open-webbridge stop`，替换
`%USERPROFILE%\.open-webbridge\bin\open-webbridge.exe`，再运行 `open-webbridge start`。
浏览器扩展通过 Chrome 应用商店更新。

守护进程与扩展**各自独立发版**——分别走 GitHub Releases 和 Chrome 应用商店,版本号
无需一致。兼容性由两者连接时交换的一个小小的**协议版本**决定,只有在消息格式发生
不兼容变更时才会改动。因此**日常更新守护进程不会强制更新扩展**(反之亦然)。一旦协议
版本不一致,连接会被拒绝,并提示你该升级哪一侧。

## 13. 安全与隐私

- 扩展连接本地配套程序，配套程序会向 GitHub 检查软件更新。
- 代码中不含任何形式的分析或使用情况上报。
- 每条指令都需要配置文件中的访问令牌,而该文件仅你的账户可读。这可防止本机其它程序
  或网页控制你的浏览器。
- 即便启用了远程指令,服务与浏览器之间的通道仍仅限本机。
- `open-webbridge logs` 会记录其执行过的操作。

由于动作在你真实的浏览器配置档中执行,你授权的 AI 助手会以你已登录的会话身份行事。
只把权限授予你信任的助手,不需要时请停止服务(`open-webbridge stop`)。

完整隐私政策见 [Privacy Policy](PRIVACY.md)。

## 14. 故障排查

| 现象 | 解决 |
|------|------|
| 找不到命令 | 按对应系统的[安装说明](#51-安装后台服务)检查程序的完整路径和 `PATH`。 |
| `status` 显示 `"running": false` | 启动它:`open-webbridge start`。 |
| `status` 显示 `"extension_connected": false` | 打开浏览器,确认扩展已安装并已连接(见 [5.3](#53-连接扩展))。 |
| 调用返回 `no browser extension connected` | 同上——连接扩展。 |
| 调用返回 `invalid or missing token` | 扩展弹窗中的链接已过期。重新运行 `open-webbridge url` 并粘贴新链接。 |
| 调用返回 `unknown element ref …` | 自上次快照后页面已变化。重新 `snapshot` 并使用新引用。 |
| `start` 报告端口被占用 | 端口被其它程序占用。修改 `config.json` 中的 `port` 后重启,或释放该端口。 |
| 加载后扩展卡片显示错误 | 重新构建(`npm run build`)并在 `chrome://extensions` 中重载。 |
| 调用超时 | 用 `open-webbridge logs -n 100` 查看近期活动;无法加载完成的页面会阻塞导航。 |
| macOS:`killed: 9` / 「无法打开」 | 二进制丢了签名(例如用浏览器下载会被加隔离属性)。重跑安装脚本,或手动修复:`xattr -dr com.apple.quarantine ~/.open-webbridge/bin/open-webbridge && codesign --force --sign - ~/.open-webbridge/bin/open-webbridge`。 |

## 15. 卸载

1. 停止服务:`open-webbridge stop`。
2. 在 `chrome://extensions` 中移除扩展。
3. 删除用户主目录下的 `.open-webbridge` 目录。
4. 如曾安装 Agent Skill,删除其目录(例如 `~/.claude/skills/open-webbridge`)。

## 16. 许可证

版权所有 (C) 2026 zhizuzhefu (https://github.com/zhizuzhefu)。

Open WebBridge 是自由软件,依据 **GNU Affero 通用公共许可证 v3.0 或更新版本
(AGPL-3.0-or-later)** 授权。你可以在该许可证条款下使用、研究、分享与修改本软件。
特别地,**若你运行修改后的版本以通过网络提供服务,你必须向该服务的用户提供修改后的
源代码**。完整条款见 [LICENSE](LICENSE)。

版权方亦可另行以商业条款授权本软件;若 AGPL 不适合你的用途,请与版权方联系。

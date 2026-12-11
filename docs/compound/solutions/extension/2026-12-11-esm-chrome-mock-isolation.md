---
title: Extension ESM 单测须先挂载 chrome mock 再动态导入并按 tabId 隔离
date: 2026-12-11
tags: [extension, node-test, esm, chrome-mock, cdp]
files: ["open-webbridge-extension/src/**"]
applies_when: ["新增或修改 open-webbridge-extension 源码模块或编写 node --test 单元测试"]
rules: [R-d807]
---
## 原以为 → 实际
- 原以为在工具模块顶层为 `chrome.*` 加上 `typeof chrome !== "undefined"` 保护后即可无 mock 直接导入测试；实际 `open-webbridge-extension/src/cdp.js` 顶层直接调用了 `chrome.debugger.onDetach.addListener`，任何间接依赖 `cdp.js` 的模块在未设置 `globalThis.chrome` 时都会在模块求值阶段直接抛错。
- 原以为在单测中给 `sessions.js` 与被测工具文件追加相同的 `?tag=...` query 参数可以按用例生成独立模块实例；实际 Node ESM 仅按静态 specifier URL 解析子依赖，工具模块内部仍导入不带 query 的 `../sessions.js` 缓存实例，导致 `bindTab` 写入与工具读取落在两份不同的 `sessions.js` 模块状态中。

## 做法
1. 在源码层（`open-webbridge-extension/src/tools/*.js` 等）新增或修改顶层 `chrome.*` 监听器/调用时，必须以 `typeof chrome !== "undefined"` 保护。
2. 在 `node --test` 单测文件中，先构造并赋值 `globalThis.chrome` mock（包含 `runtime`、`debugger.onEvent`/`onDetach`/`sendCommand` 等所需字段），再使用顶层 `await import(...)` 加载 `../sessions.js` 与被测工具模块。
3. 各测试用例通过分配独立的 `tabId` 和 `session` 名称（并配合 `cleanupTab(tabId)`）实现状态隔离，共享同一套 ESM 模块缓存。

## 没走通的路
- 为每次 `import()` 拼接 `?case=...` query 参数尝试重置模块单例：父测试文件拿到的 `sessions.js?case=...` 与工具内部导入的 `sessions.js` 并非同一缓存条目，导致会话绑定无法命中。
- 仅在工具文件内保护 `typeof chrome !== "undefined"` 并使用静态 `import`：受 `src/cdp.js` 顶层未受保护的 `chrome.debugger.onDetach.addListener` 影响，静态 `import` 会先于测试文件的 mock 初始化执行并报错。

## 证据
- `open-webbridge-extension/src/cdp.js` 第 123 行顶层调用 `chrome.debugger.onDetach.addListener(...)`。
- `open-webbridge-extension/src/tools/wait_for.test.js`、`open-webbridge-extension/src/tools/console.test.js`、`open-webbridge-extension/src/tools/network.test.js` 均采用先安装 `globalThis.chrome` mock 再动态 `await import(...)` 并按独立 `tabId`/`session` 隔离的写法。
- `.dev-ce-sdd/automation-capabilities-upgrade/task-4-report.md`、`.dev-ce-sdd/automation-capabilities-upgrade/task-5-report.md`。

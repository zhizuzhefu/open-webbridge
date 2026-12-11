# 项目规则（dev-ce-sdd 沉淀）
> 写 spec、实现、审查时都会读这份文件。违反任何一条按 Important 处理。保持精简，越多越没人读。

## Extension
- R-d807 在 `open-webbridge-extension` 中，源码顶层 `chrome.*` 调用须用 `typeof chrome !== "undefined"` 保护；`node --test` 单测须先挂载 `globalThis.chrome` mock 再动态 `await import(...)`，并以独立 `tabId`/`session` 隔离用例，禁止依赖静态导入或 `?query` 动态导入做用例隔离。来源：solutions/extension/2026-12-11-esm-chrome-mock-isolation.md · 2026-12-11

## Go 构建
- R-9427 在仓库根目录构建或验证 Go daemon 时须使用 `go build ./...` 或显式指定 `-o <path>`，禁止运行不带 `-o` 的 `go build ./open-webbridge-daemon`。来源：59c934f · 2026-12-11

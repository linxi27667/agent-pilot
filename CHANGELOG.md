# 更新日志

## 0.12.0 — 2027-01-01

全栈统一诊断引擎与结构化执行轨迹/零 CDN HTML 回放检查器版本。

### 新增与增强
- **全栈统一健康与会话诊断引擎（`lib/automation/doctor.js` + `doctor --deep --json` + MCP `pilot_doctor`）**：
  - 单次结构化 JSON 调用同时体检四大核心层面：① 桌面桥接状态（`agent-desktop` 版本、可访问性权限、Win32 桌面隔离检测、WinRT OCR 与 Ego HUD）；② 浏览器 CDP 环回端点存活探测与专用场景实例/标签页计数；③ 站点适配器离线契约与安全合规检查（`site doctor` 集成）；④ 锁目录与临时文件卫生（区分存活租约与死 PID/过期残留锁，默认严格只读，显式 `--write doctor --deep --prune-stale` 才安全清理死锁与旧临时文件）。
  - 统一输出 `ok`、`status`（`healthy | degraded | unhealthy`）、结构化 `checks[]` 与可执行 `recommendations[]`。
- **结构化执行轨迹录制与零 CDN HTML 回放检查器（`lib/trace.js` + `--trace-out` + `trace-report` + MCP `trace_report`）**：
  - 全局 CLI 参数 `--trace-out <file.jsonl>` 支持任意 `cli/agent.cjs` 命令与 `run --file` 多步工作流，自动落盘 Schema 化 JSONL（`agent-pilot.trace/v1`），完整采集时间戳、目标标签页/窗口/站点、耗时、HTTP/CDP 状态、人工抢占事件（`user_preempted`）与错误重试处置（`disposition`）。
  - 内置深度脱敏引擎（`redactValue` / `redactString` / `redactArgv`），落盘及渲染前自动遮蔽 Cookie、Bearer/Basic 鉴权头、密码、URL 凭据、查询串敏感参数、GitHub/API Token 与敏感输入参数。
  - 新增 `node cli/agent.cjs trace-report <trace.jsonl> --out report.html` 与只读优先 MCP 工具 `trace_report`（MCP 总工具数增至 24 个），输出 100% 零 CDN、防 XSS 转义的交互式瀑布时间轴与单步 JSON 检视器。
- **文档与测试**：同步升级 `docs/index.html`、`README.md` 与 `tests/trace-and-doctor.test.cjs` 覆盖脱敏、抢占、深度体检、清理门禁与零 CDN HTML 渲染。

## 0.11.0 — 2027-01-01

站点适配器契约体检、通用公开注册表/多源聚合助手与零 CDN 架构总览站版本。

### 新增与增强
- **站点适配器契约检验框架（`lib/sites/conformance.js`）与 `site doctor`**：
  - 新增 `auditAdapterContract`、`runConformanceSuite`、`verifyAdapterRuntimeContract` 与 `doctorSites`，离线校验全部内置与用户适配器的 Schema 规范、URL 路由对称性（`canHandle`/`handleUrl`）、只读默认策略、源码凭据/内网字面量安全扫描、标准 JSON 信封、HTTP 429 限流（`RATE_LIMITED` + `disposition.retry='unsafe'`）以及 SSRF 环回拦截。
  - CLI 新增 `node cli/agent.cjs site doctor [site] [--sites-dir DIR] [--strict]`，MCP Server 新增只读工具 `site_doctor`（共 22 个 MCP 工具）。
- **通用公开注册表与多源 Feed 聚合助手（`lib/sites/publicRegistry.js` + `lib/sites/adapters/registry.js`）**：
  - 零额外依赖实现 `fetchPublicRegistry`（点路径提取、受限多页翻页 `maxPages`、同源 SSRF 校验、内存 TTL 缓存、429 诚实透传）与 `fetchFeedsBatch`（RSS 2.0 / Atom 1.0 / JSON Feed 1.1 并发拉取、URL 去重、按时间倒序与部分失败透明上报）。
  - 新增内置 `registry` 适配器（`query` / `crates` / `pypi` / `feeds`）并为 `feed` 适配器新增 `batch` 命令。
- **脚手架升级（`site scaffold`）**：新增 `public-registry` 模板预设，且 `--with-test` 自动生成调用 `auditAdapterContract` 的契约单测。
- **零 CDN GitHub Pages 总览页（`docs/index.html` + `docs/.nojekyll`）**：单文件内联 SVG 架构图与交互式命令卡，直观展示 CDP、Rust UIA、Ego HUD、站点适配器与 MCP 统一架构。
- **版本与仓库卫生**：`package.json` 与 `lib/sites/http.js` UA 版本统一对齐至 `0.11.0`，`.gitignore` 补充 `.cursor/` 与 `tmp_*.sql`。

## 0.10.1 — 2026-12-18

Windows OCR 语言包兼容性、焦点重试加固、原生 Ego HUD 与可插拔站点适配层（Wave 1 + Wave 2）上线版本。

## 0.10.0 — 2026-12-16

后台零打扰操作与标签页被控视觉标识版本。

### 新增与增强
- **标签页被控视觉标识（`lib/cdp/tabIndicator.js`）**：AI 接管业务页签时自动在浏览器标签栏注入高辨识度绿色 SVG `AI` 徽章（保留并暂存原站点 `<link rel="icon">`）、在标题前追加 `[AI] `（人工接管验证时切换为琥珀色 `[AI待验证] `），并在页面顶部绘制 `2px` 指示线 `#__abb_tab_edge`；`MutationObserver` 自动抵御 SPA 标题/图标覆盖，跨页导航通过 `Page.addScriptToEvaluateOnNewDocument` 保活，释放或超时（`autoExpireMs`）自动无损还原。`snapshot`、`evaluatePageText` 与证据截图自动剥离前缀并隐藏顶部指示线，不污染业务数据与截图。
- **CLI 手动/单步标识控制**：`cli/agent.cjs` 新增 `browser mark` / `browser unmark`（支持 `--label`、`--tone ok|warn|busy|info`、`--hold-ms`）、全局 `--no-tab-indicator`、`browser tabs` 输出 `cleanTitle` / `controlled` 字段，单步 CLI 命令默认短驻留 `15s`（`BROWSER_BRIDGE_TAB_INDICATOR_HOLD_MS`）；`cli/abb.cjs` 同步支持 `--no-tab-indicator`。
- **后台独立窗口与零抢焦模式**：
  - `lib/cdp/interaction.js` 收紧 `on-demand` 语义动作的焦点策略：`fillNative`（非模态框）、`typeKeysSafe`（非模态框）、`hover`、`hoverAndClick`（CSS 伪类）与 `pressKey` 均不再触发 `Target.activateTarget`，自动启用 `Emulation.setFocusEmulationEnabled(true)`。
  - `lib/cdp/page.js`（`saveScreenshot`）与 `lib/cdp/auth.js`（`capturePagePng`/`captureUniquePng`）遵守 `activateMode === 'never'` 与 `_backgroundCooperative`，并在后台同窗口静默截图超时时给出明确诊断提示。
  - `lib/automation/browser.js` 将 `exclusive` 模式默认激活策略由 `'always'` 收紧为 `'on-demand'`，并新增 `--no-activate`（`policy.noActivate`）支持在 `exclusive` 模式下以 `activate: 'never', background: true` 在独立后台非最小化窗口零跳页截图/坐标点击；`cli/agent.cjs browser open` 新增 `--new-window`，`cli/abb.cjs` 新增 `--background` / `--no-activate`。
- **防遮挡/防休眠启动旗标**：`lib/profile/launch-profiles.json` 默认追加 `--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling,msEdgeSleepingTabs`，保证独立后台窗口被遮挡时仍稳定出帧、截图不超时。
- **共享清单健壮性**：`scripts/sync-shared.cjs` 在缺失 `.gitignore` 私有文件（如 `lib/cdp/element-ui.js`）时安全跳过，恢复全新克隆 `shared-sync.test.cjs` 通过。

## 0.9.0 — 2026-12-10

单端口多页并发、启动守卫与静态可见性等待版本。

### 新增与修复
- 新增 `runConcurrentTabs` 与 `listActiveLeases`，支持单条浏览器级 CDP WebSocket 平铺 `sessionId` 多路复用（跨站并行、同源串行、只读 `allowSameOriginParallel`）；`cli/agent.cjs` 新增 `browser open` / `browser locks`。
- 移植 `DesktopLaunchGuard.ps1`、`LaunchProfileSpec.ps1`、`Setup-DebugShortcuts.ps1` 与 `launch-profiles.json`，在隔离桌面/受限作业拦截不可见幽灵浏览器启动（`ERR_HIDDEN_DESKTOP_LAUNCH`）。
- 修复 `verifyPort` 与 `withDedicatedTab`/`withLeasedTarget` 默认 `on-demand` 附着抢焦点问题，补齐 `CDP_COMMAND_TIMEOUT` 与 `auth.js` `checkVisibility()` / `readyTimeoutMs` 静默等待。

## 0.8.0 — 2026-11-15

浏览器与桌面工作流统一入口，保留现有 Node.js/CDP 引擎并适配 agent-desktop 1.3.1。

### 行为变化
- `desktop.ad*` 改为异步 Promise，调用必须 `await`；默认只读、合作模式。
- 物理输入、前台聚焦、剪贴板写入与应用生命周期操作需要显式 exclusive 和允许写入。`adRaw` 同样经过命令与参数检查。
- `npm test` 默认跳过会占用前台的两个旧 GUI 测试；显式 `npm run test:desktop` 才启用它们。

### 新增与修复
- `cli/agent.cjs` 提供 doctor、route、desktop 与可信工作流 run，支持仓外机器配置和固定桌面版本。
- 桌面子进程使用异步无 shell 调用，支持超时、取消、输出上限、独立状态目录和 stdin 文本；不自动重试未知投递。
- `step` 必须独立验收后才能继续，独占任务用跨进程锁串行，未等待步骤结束前不释放锁。
- 修复原型可用性恒真、launch/close 参数与错误回显输入问题；版本预检不接收业务输入。
- 修复共享清单引用未发布私有辅助文件导致全新克隆回归失败的问题；`sync:shared -- --manifest-only` 仅重建本仓指纹，不声称同步公司仓。
- `npm run smoke:workflow` 验证隔离 about:blank → 文件 → 原生 UIA 文本框流程，使用合作模式、无物理输入。

旧四个 PowerShell API 与旧 runScript 仍是可信底层接口，不属于新入口的策略隔离；完整迁移和边界见 `docs/automation.md`。

## 0.7.1 — 2026-11-09

多 Agent 并发、证据截图与金蝶只读操作的硬化版本。

### 行为变化（升级前请留意）
- `withDedicatedTab`：同站点标签页都被其他任务占用时，**默认排队等待**（`onLeased: 'wait'`，`leaseWaitMs` 默认 60000），不再另开第二个标签页并行操作同一站点。需要旧行为传 `onLeased: 'newTab'`；需要立即失败传 `onLeased: 'fail'`。
- 被其他存活进程租用的标签页，`attachTarget` 和直连 `/devtools/page/<id>` 都会抛 `CDP_TARGET_LEASED`。

### 新增
- 只读模式：`withDedicatedTab({ readOnly: true })` / `page.readOnly = true` 时，点击“保存/提交/审核/删除/下推/业务关闭…”等按钮会抛 `READ_ONLY_BLOCKED`，按钮收不到点击（可用 `{ denyText: [...] }` 自定义）。只拦本库发出的点击。
- 外部调试器检测：标签页已被本库之外的程序（其他自动化工具或 F12）连着时默认打印警告，`meta.foreignAttached = true`；`onForeignAttach: 'wait' | 'skip' | 'fail' | 'ignore'` 可调整（`'wait'` 排队等它断开，受 `leaseWaitMs` 限制）。注意：只能在进入标签页前检测，进入后其他工具再连上来无法感知。
- `clickByBox(..., { parkPointer: true })`：点击后把鼠标移开，避免悬停弹出下拉菜单。
- 证据截图（`capturePagePng` / `captureUniquePng` / `saveScreenshot`）自动隐藏桥接 HUD；`page.captureIncludeHud = true` 可保留。
- 页面异常保留具体原因：`Page evaluation failed ...: Input must be unique`，`error.code = 'PAGE_EVAL_FAILED'`，`error.pageReason`。
- 金蝶只读工具 `learnings/k3cloud/tools/k3-actions.cjs` 与 `open-bill`：菜单搜索、快捷过滤字段切换（含 `elementFromPoint` 顶层命中检测 + `aria-owns` 下拉项 `scrollIntoView` 防裁剪）、等网格稳定（防首次加载覆盖、防旧列表误判）、修改模式识别、序列号查询、掉线识别（`K3_SESSION_LOST`）。
- 回归：`tests/hardening.test.cjs`（9 项，两仓共用）、`cli/smoke-k3.cjs`（隔离页面里模拟金蝶 4 类时序/DOM 陷阱的真实浏览器冒烟）、`tests/shared-sync.test.cjs`（两仓共享文件指纹校验，源头 `AgentBrowserBridge-CrossBrowser/scripts/sync-shared.cjs`）。

### 修复
- `clickNative` 纳入 UI 互斥锁，与坐标点击串行。


# 浏览器自动化速度与 Token 三层分流指南

本文档汇总 `agent-pilot` 通用浏览器自动化的分层路由原则、速度与 Token 控制策略、登录与人机验证防误报交接机制，以及隔离桌面防幽灵启动规范。所有命令与路径均指向本仓通用底座，不绑定特定站点或业务系统。

## 1. 四层路线决策树（L1–L4）

```text
任务来了
  ├─ 陌生公开页面 / 步骤未知 ──────────────► L1 轻量探索（agent-browser 或隔离子代理）
  ├─ 需要已有登录态 / 站点存在风控 ────────► L2 原生 CDP 接管专用 Debug Profile
  ├─ 同类半固定任务需要反复执行 ───────────► L3 封装可插拔站点适配器（lib/sites）或 Skill
  └─ 流程完全稳定、需要长期高频执行 ───────► L4 固化为脚本（原生 CDP 优先，0 截图 Token）
```

## 2. 速度与 Token 三层分流策略

在决定调用哪种浏览器入口前，先判断两件事：**是否需要复用已有登录态 / 专用 Profile**，以及**页面步骤是否已经明确**。按执行速度与主对话上下文成本分三层分流：

| 层级 | 适用场景 | 推荐入口 | 典型耗时与上下文成本 | 硬性边界 |
| :--- | :--- | :--- | :--- | :--- |
| **第一层：单脚本直取（首选）** | 调试端口在线且目标明确、可调用页内接口或读取 DOM 提纯结构化 JSON，或涉及已登录 / 风控站点 | `lib/sites` 适配器或 `lib/cdp` 单脚本（页内 `fetch` / `snapshotText` / `evalChecked`） | 约 5–30 秒；零截图 Token，仅回传提纯 JSON | 先核实目标页签身份与上下文守卫；只返回任务所需字段，明细与截图落盘本地 |
| **第二层：短确定交互（≤5 步）** | 已知页面结构、明确点击/输入/读取几步即可完成的短任务 | `node cli/agent.cjs [--write] --scene <name> browser ...` 或 `agent-browser --session <name> --cdp <port> --pin-tab` | 数秒到十余秒；仅读局部无障碍树或快照差分 | 严禁在主对话用交互式 CLI 对陌生复杂页面盲探多轮试错，以免撑爆高价主模型上下文；共享端口时必须绑定 `--target` 或 `--pin-tab` |
| **第三层：隔离探索子代理** | 一次性陌生公开多步 UI（免登录、步骤未知、确实需要看图探索） | 客户端内置 `browser` 子代理（默认轻量模型隔离主上下文） | 按步骤数决定；主对话只接收精简结论 | 多个独立公开站点应拆为并行子代理，并明确限定“查到目标字段即停” |

## 3. 登录与验证防误报及原页签续跑

为避免加载延迟、隐藏节点或正文关键词触发无效打扰，通用底座（[lib/cdp/auth.js](../lib/cdp/auth.js)）遵循以下原则：

1. **先核业务就绪，再判可见阻断**：复用正确账号和专用 Profile 中的已有页签。先检查身份守卫与 `readySelector`，若业务视图已就绪且无可见登录/挑战阻断，则直接继续执行。
2. **只认已核实的可见阻断元素**：`inspectAuth` 仅统计 `isConnected`、不在 `[hidden]` / `[inert]` / `[aria-hidden="true"]` 祖先内、尺寸 `>= 8x8` 且 CSS 可见的匹配元素；隐藏节点、微尺寸占位节点、正文关键词和加载慢超时各自按未显示或 `USER_AUTH_NOT_READY` 处理，不误报人工介入。
3. **按控件用途分类处置**：
   - **普通业务控件**：页面提示、表单校验及普通业务操作按既有授权直接执行；业务写入仍遵守相应确认规则。
   - **身份验证码**：优先使用原站或浏览器官方自动填充（如来源绑定的 WebOTP）；缺少官方填充时交由用户在原页签输入，Agent 只回读业务页结果。
   - **真实人机挑战**：用于限制自动访问的图形验证码、滑块或拼图，必须请用户在可见原页签完成。严禁识别/拖动脚本绕过挑战、隐藏挑战元素、送交第三方打码服务或复用挑战票据。
   - **自有系统隔离测试**：仅在负责人可控的隔离测试环境中，使用供应商官方测试密钥或合成测试码验证流程，并与生产账号、域名、密钥严格隔离。
4. **单次提示、原页签验证后续跑**：`waitForUserAuth` 在等待 `readyTimeoutMs` 期间保持静默；仅在首次检测到真实 `blocked` 状态时提示一次（并可将 `readyTimeoutMs` 延长至完整 `timeoutMs`，同时通过 HUD 与页签指示条标出待验证状态），验证完成后在原页签回读 `ready && !blocked` 并继续未完成步骤。超时未就绪且无阻断抛 `USER_AUTH_NOT_READY`，仍有阻断抛 `USER_AUTH_REQUIRED`。

## 4. 专用 Debug Profile、单一启动规格与并发路由

### 4.1 统一启动规格（单一权威源：`lib/profile/launch-profiles.json`）

`Start-DebugBrowser.ps1`、`Start-DebugChrome.ps1` 与 `Setup-DebugShortcuts.ps1` 均通过 `LaunchProfileSpec.ps1` 读取 `lib/profile/launch-profiles.json`，默认隔离目录位于 `%LOCALAPPDATA%\AgentBrowserBridge\profiles\<Browser>-<Scene>`（仓库外，拒绝接管系统日常浏览器 `User Data`）：

| 分组 | 核心参数 | 作用 |
| :--- | :--- | :--- |
| 安全与隔离 | `--remote-debugging-address=127.0.0.1` | 强制仅监听本机回环，防止局域网暴露调试口 |
| 安全与隔离 | `--remote-debugging-port=<port>` | 默认 Edge `9224`、Chrome `9222`，多场景可显式指定独立端口 |
| 安全与隔离 | `--user-data-dir="<profileDir>"` | 独立专用目录，不复制日常浏览器 Cookie |
| 源限制与去干扰 | `--remote-allow-origins=http://agent-browser-bridge.invalid`、`--no-first-run`、`--no-default-browser-check` | 收敛 CDP 连接源并屏蔽首次欢迎与默认浏览器弹窗 |
| 反后台节流与防遮挡 | `--disable-background-timer-throttling`、`--disable-backgrounding-occluded-windows`、`--disable-renderer-backgrounding`、`--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling,msEdgeSleepingTabs` | 防止切窗或遮挡后定时器与渲染帧被 Chromium 降频 |

严禁默认加入以下高风险或改写会话策略的参数：`--disable-web-security`、`--ignore-certificate-errors`、`--disable-extensions`、`--disable-background-networking`、`--disable-blink-features=AutomationControlled`、`--headless`、`--proxy-server`。

### 4.2 隔离桌面与幽灵进程守卫流程

Agent 子进程常运行在隔离隐藏桌面（如 `WinSta0\exebox-*`）或 `KILL_ON_JOB_CLOSE` 作业对象中。若在此环境下直接拉起 Chromium，窗口会落入不可见桌面并通过单实例锁占用 Profile，导致用户双击快捷方式也无响应且终端退出即被终止。

1. 接管前先执行只读预检：

   ```powershell
   pwsh -NoProfile -File lib\profile\Start-DebugBrowser.ps1 -Browser Edge -CheckOnly -Json
   # 或 Chrome 快捷入口：
   pwsh -NoProfile -File lib\profile\Start-DebugChrome.ps1 -CheckOnly -Json
   ```

2. 若已有健康且非幽灵实例在运行，直接复用（传 `-Url` 时经 `Target.createTarget` 新开页签，可选 `-Background` 不抢焦点）。
3. 若未运行且快捷方式缺失或参数漂移（`shortcutExists: false` / `shortcutMatchesSpec: false`），先运行 `Setup-DebugShortcuts.ps1`（漂移时加 `-Force`；仅写 `.lnk` 不启浏览器，在隔离终端下也可安全执行）：

   ```powershell
   pwsh -NoProfile -File lib\profile\Setup-DebugShortcuts.ps1 -Browser Edge
   # 检查并修复 Chrome 快捷方式：
   pwsh -NoProfile -File lib\profile\Setup-DebugShortcuts.ps1 -Browser Chrome -Force
   ```

   核验逻辑自动忽略 Windows 附加的良性遥测参数（如 `--source-shortcut-location=taskbar`），但会拦截缺失的核心参数以及任意禁用旗标。
4. 若处于非 `WinSta0\Default` 隔离桌面，严禁强行用 `Start-Process`、后台守护或 `-AllowHiddenDesktop` 静默落入隐藏桌面；请用户在真实交互桌面双击对应的 `EdgeDebug.lnk` / `ChromeDebug.lnk` 后再接管。
5. 若检出 `ERR_CDP_GHOST_PROCESS`，先报告幽灵主进程 PID，经确认清理后再在真实桌面重建可见窗口。

### 4.3 单端口多任务并发路由（S1–S4）

| 场景 | 策略 |
| :--- | :--- |
| **S1：同站点同账号写入** | 严格业务串行（同浏览器多标签页共享 Cookie 与 LocalStorage） |
| **S2：不同站点只读 / 等待** | 共享同一调试端口，使用 `withDedicatedTab` 绑定独立 `targetId`，可并行执行 |
| **S3：不同站点含点击 / 输入 / 截图** | 共享端口，使用 `withDedicatedTab` + `withUiLock`（默认 `page.autoUiLock = true`）串行前台临界区 |
| **S4：高频长任务 / 多账号隔离** | 使用独立 `-Scene`、`-Port` 与 `-ProfileRoot` 拆分浏览器进程 |

## 5. 常用工具对比

| 维度 | `agent-browser` | `playwright-cli` | 原生 CDP（`lib/cdp`） |
| :--- | :--- | :--- | :--- |
| 形态 | Rust CLI | Node CLI | 轻量 Node 库（仅依赖 `ws`） |
| Token 成本 | 低（无障碍树） | 低（按需读快照） | 0（固化脚本后无模型交互） |
| 接管已登录会话 | 支持（`--cdp` + `--pin-tab`） | 支持持久化目录 | 最佳（直连专用 Debug 端口并带租约） |
| 抗 DOM 微调 | 中（元素引用） | 中（选择器） | 高（页内 JS 与语义定位器） |
| 跨引擎 | Chromium 系 | 多引擎 | Chromium 系 |
| 最佳场景 | 短步探索与轻量交互 | 复杂回归测试与脚本生成 | 已登录/风控接管与长期固化 |

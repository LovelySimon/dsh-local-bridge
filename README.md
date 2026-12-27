# DSH 本机会话桥接（dsh-local-bridge）

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

通过**仅限本机回环地址、带 Bearer 令牌保护**的 HTTP API，让本机外部助手（如 Antigravity、脚本或其他本地 Agent）把任务直接下发到 **DeepSeek Harness（DSH）桌面端当前已打开的会话**。任务以普通用户消息进入原会话，**不新建会话**；DSH 原生的聊天流会把每一步工具调用、工具结果与助手回答实时显示在桌面端界面上。

> 独立插件包 `@local/dsh-local-bridge`，零第三方 npm 依赖，无需构建步骤。

## 目录

- [功能特性](#功能特性)
- [工作原理](#工作原理)
- [环境要求](#环境要求)
- [仓库结构](#仓库结构)
- [安装](#安装)
- [配置](#配置)
- [使用步骤](#使用步骤)
- [CLI 使用](#cli-使用)
- [HTTP API 摘要](#http-api-摘要)
- [与外部助手联动（如 Antigravity）](#与外部助手联动如-antigravity)
- [安全说明](#安全说明)
- [限制与注意事项](#限制与注意事项)
- [常见故障排查](#常见故障排查)
- [开发与测试](#开发与测试)
- [验证记录](#验证记录)
- [贡献与许可](#贡献与许可)

## 功能特性

- **复用已打开的会话**：宿主端只调用现有在线 Agent 的 `followup()`，不使用 `agents.create()` / `agents.resume()`；对话历史、工作目录、模型选择、工具与权限策略全部沿用原会话。
- **原生实时可见**：任务作为一条普通用户消息进入会话，之后由 DSH 自己渲染整个执行过程；面板同时展示该会话的任务状态。
- **显式路由，绝不乱投**：提交任务必须携带 `sessionId`（具体在线会话 ID，或 `"current"` 明确表示当前可见会话）；省略即返回 400。
- **每会话串行队列**：同一会话内等前一个任务的回合结束才提交下一个，不会多个回合抢状态；不同会话互不阻塞。
- **可等待、可幂等**：支持 `idempotencyKey` 去重以及长轮询等待（`waitMs` / `/wait`）。
- **重启可恢复**：任务台账持久化到本地，插件重载或 DSH 重启后继续跟踪已提交的任务；未提交的任务回到队列，等对应会话重新打开后自动提交。
- **桌面面板**：每个会话输入框下方有一个可折叠的「本机会话桥接」面板，展示 API 地址、令牌（默认隐藏）、监听状态与最近任务。
- **零外部依赖、零安装脚本**：所需服务全部在 DSH 宿主进程内使用 Node 标准库实现。

## 工作原理

```
外部本地助手（Antigravity、脚本等）
        │  HTTP + Bearer token，仅限 127.0.0.1
        ▼
dsh-local-bridge HTTP API（默认 http://127.0.0.1:48761/v1）
        │  每个会话一条串行队列
        ▼
DSH 在线 Agent.followup({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', … }] })
        │  普通用户消息 → 原会话的新回合
        ▼
DSH 桌面端对应会话的聊天流（工具调用、结果、回答实时出现）
        │  监听 DSH 的 session/event、agent/inbox/* 等事件
        ▼
任务状态 / 步骤 / 结果（供外部助手查询与等待）
```

1. **只发给在线会话**：会话必须已经在 DSH 进程中打开；未打开的会话返回 `404 session_not_live`。子 Agent 会话（`subagent` / `side`）不会列入可投递目标。
2. **会话日志是事实来源**：任务状态跟随 DSH 的 `turn/start`、`user/message`、`tool/call`、`tool/result`、`assistant/message`、`turn/end` 等事件推进；`data/tasks.json` 仅作为任务台账与重启恢复的辅助。
3. **面板走 DSH 自有鉴权**：桌面面板通过 DSH 所有者会话内的同源路由 `/local-bridge/*` 读取状态与令牌；外部 HTTP API 只认它自己的 Bearer 令牌，拿不到你的 DSH 桌面登录态。

## 环境要求

| 项目 | 要求 |
|---|---|
| DeepSeek Harness（DSH） | **Desktop `0.4.0-rc.1`**（已实测）；`package.json` 声明 `engines.dsh: ^0.4.0-rc.1`（即 `>=0.4.0-rc.1 <0.5.0`）。其他版本未必兼容 Agent 事件与插件接口，升级 DSH 后如遇问题请先核对版本。 |
| 操作系统 | Windows 已实测（DSH Desktop）；macOS / Linux 理论上可用但尚未验证。 |
| Node.js | **18 及以上**（推荐 22 / 24 LTS），仅运行随包的 `scripts/local-bridge.mjs` CLI 与测试时需要。DSH 自带运行时，插件本身不额外依赖系统 Node。 |
| 包管理器 | 无。插件没有第三方 npm 依赖，也没有安装/构建脚本；安装动作由 DSH 插件管理器完成。 |
| Git | 用于克隆仓库与更新。 |
| 外部助手 | 任意能访问本机回环 HTTP 或能执行本机命令的本地助手，例如 Antigravity、本地脚本、其他编码 Agent。 |

> 重要：本插件面向 DSH 桌面端里**当前打开的普通会话**；不要用它给未打开的会话“后台新建/拉起任务”。

## 仓库结构

```
dsh-local-bridge/
├── package.json             # 插件清单、engines.dsh、dsh.bundle/dsh.client 声明
├── cordis.patch.yml         # 向 DSH profile 插入 local-bridge 行，默认端口 48761
├── index.js                 # Host 插件入口（Cordis apply）
├── client.js                # Client 面板（懒加载工厂，注册到 conversation.composer.dock）
├── src/
│   ├── bridge.js            # 任务台账、串行队列、会话事件跟踪、重启恢复
│   ├── api-server.js        # 仅本机的受令牌保护 HTTP API
│   ├── owner-routes.js      # 桌面面板使用的同源所有者路由
│   ├── task-utils.js        # 事件→步骤转换、会话日志回放
│   ├── http-utils.js        # 有界 JSON 读取与统一响应
│   ├── constants.js         # 默认端口、长度上限等
│   └── errors.js            # 带 HTTP 状态码的错误类型
├── scripts/local-bridge.mjs # 零依赖 CLI 客户端
├── test/                    # node:test 自动化测试（内存 Fake DSH 替身 + 真实回环 HTTP）
├── docs/
│   ├── API.md               # 完整 HTTP API 参考
│   ├── openapi.json         # OpenAPI 3.1 描述，可导入工具
│   └── VALIDATION.md        # 验证记录
├── locale/en.json, zh.json  # 插件显示名称与描述
├── icon.svg                 # 插件图标
├── LICENSE                  # MIT
└── .gitignore               # 忽略 data/、.install-backup/、node_modules/ 等本地内容
```

## 安装

### 1. 获取代码

```powershell
git clone https://github.com/LovelySimon/dsh-local-bridge.git
cd dsh-local-bridge
```

把仓库放在任意独立目录即可，路径不要包含会破坏插件管理器解析的特殊字符。下文用 `<插件目录>` 指代这个目录的绝对路径。

### 2. 安装到 DSH（三选一）

#### 方式 A：DSH 桌面端插件面板（推荐）

1. 打开 DSH 桌面端，进入 **插件（Plugins）**。
2. 点击 **添加插件（Add plugin）**，选择刚克隆下来的本地目录（目录内应有 `package.json` 和 `cordis.patch.yml`）。
3. 在插件列表确认出现 **「本机会话桥接 / Local session bridge」**，版本 `0.1.0`，并且开关处于启用状态。
4. 如果列表或面板没有立即刷新，刷新一次桌面页面或重启 DSH；然后打开任意一个已有会话。

> 插件通过 DSH 的所有者鉴权面板读取令牌，插件自身不需要任何 DSH 账号外的凭据。

#### 方式 B：通过 DSH Agent 的 `plugin_manager` 安装

在任意 DSH 会话中对 Agent 说：

```text
请调用 plugin_manager，action 为 install_bundle，target 为 <插件目录绝对路径>，安装本地插件 dsh-local-bridge。
```

Agent 会调用 `plugin_manager` 的 `install_bundle`。成功的判据是返回结果中 `application` 为 `"applied"`（而不是只看日志或进程状态）。随后确认插件列表与本会话输入框下方的面板出现。

#### 方式 C：本地开发 / 排障用链接安装（高级）

适用于修改源码、或插件管理器暂不可用的情况。请先备份 DSH profile 的 `package.json` 和锁文件，再使用 DSH 自带或与 profile 匹配的 pnpm：

```powershell
$pluginDir = (Resolve-Path 'C:\path\to\dsh-local-bridge').Path
pnpm --dir "<DSH profile 目录>" add "link:$($pluginDir -replace '\\','/')"
```

然后由 DSH Agent 调用 `plugin_manager`：

```json
{ "action": "set_bundle", "target": "@local/dsh-local-bridge", "enabled": true }
```

返回 `application: applied` 后刷新桌面页面。若 pnpm 报既有的其他插件安装脚本未批准（`ERR_PNPM_IGNORED_BUILDS`）但本插件已在 `dependencies` 中出现，继续用 `set_bundle` 启用即可；**不要为本插件批准任何构建脚本**——它没有。

### 3. 确认安装生效

安装完成后可用以下任意方式确认：

- **插件列表**：出现「本机会话桥接 / Local session bridge」且已启用。
- **插件配置注册**：通过 `cordis_inspect` 查询 Host `Config.listConfigs`（按名称 `@local/dsh-local-bridge` 过滤），应看到 entry `include:local-bridge`、patchId `local-bridge`。
- **桌面端面板**：打开一个普通会话，输入框下方出现可折叠摘要栏，初始显示「就绪 · 当前会话可接收本机任务」（或任务忙碌时的数量提示）。展开后可见 API 地址 `http://127.0.0.1:48761/v1`、默认隐藏的访问令牌、显示/复制按钮与最近任务列表。
- **HTTP 健康检查**：带令牌请求 `GET http://127.0.0.1:48761/v1/health` 返回 HTTP 200；不带令牌返回 HTTP 401（说明服务已监听且鉴权生效）。
- **Client 槽位**（调试用）：`cordis_inspect` Client `Slots.listSubTree(root: "conversation.composer.dock")` 的 occupants 中应包含 `{ "id": "local-bridge", "order": 12, "active": true }`。

### 4. 停用、重载与卸载

- **重载/启用**：在插件面板关闭再打开开关；或调用 `plugin_manager` `action: set_plugin`、`target: include:local-bridge`、`enabled: true`。
- **停用**：关闭插件开关，立即停止本机 HTTP API 并移除面板；已有会话记录与本地任务台账保留。
- **卸载**：在插件面板移除本机插件即可。

## 配置

默认使用插件自带 `cordis.patch.yml` 声明的端口 `48761`。需要修改时，在 DSH profile 的 `cordis.patch.yml`（例如 `%USERPROFILE%\.dsh\profiles\desktop\cordis.patch.yml`；其他安装以实际 profile 目录为准）添加或编辑 `id: local-bridge` 行：

```yaml
- id: local-bridge
  config:
    port: 48762          # 1–65535；默认 48761
    dataDir: data        # 可选；相对插件目录或绝对路径；默认 <插件目录>/data
```

保存后重载插件（或重启 DSH）。解析优先级：

| 配置项 | 优先级（高 → 低） | 说明 |
|---|---|---|
| 端口 | `config.port` → 环境变量 `DSH_LOCAL_BRIDGE_PORT` → `48761` | 插件自带补丁默认设置了 `config.port: 48761`，因此想用环境变量覆盖时，需在 profile 的 `local-bridge` 行中移除 `port` 字段（或仅在行中配置 `dataDir`）。 |
| 数据目录 | `config.dataDir` → 环境变量 `DSH_LOCAL_BRIDGE_DATA` → `<插件目录>/data` | `dataDir` 相对路径按插件目录解析；建议使用绝对路径。 |

数据目录内容：

| 文件 | 说明 |
|---|---|
| `data/token` | 首次启动自动生成的随机 Bearer 令牌（Base64URL，约 43 字符）。POSIX 下权限尝试设为 `0600`；Windows 下依赖用户目录 ACL。 |
| `data/tasks.json` | 任务台账：提示词、来源、步骤摘要、结果、状态等；每个会话最多保留 200 条终态任务。 |

> `data/`、`.install-backup/`、`node_modules/`、`*.log` 等已在 `.gitignore` 中忽略。**不要提交、上传或分享 `data/`**：其中的令牌等同于向 DSH 当前打开会话发送消息的权限，任务台账还包含你的提示词与结果。

### 更换或重置令牌

1. 停用插件（或退出 DSH）。
2. 删除 `<插件目录>/data/token`。
3. 重新启用插件 / 启动 DSH；会生成新令牌。所有外部助手需更新令牌。

要清空任务历史，可在停用插件后删除 `data/tasks.json`；注意这会同时丢失尚未执行的排队任务台账，重新启用后不会恢复。

## 使用步骤

### 1. 在 DSH 桌面端打开目标会话

打开你希望外部助手接着干的普通对话会话。只有**已打开且在线**的会话可以被投递；每个任务都必须显式给出 `sessionId`：

- **固定会话**：先调用 `GET /v1/sessions` 或 `node scripts/local-bridge.mjs sessions` 得到目标会话的 `id`（形如 `session-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`），之后每次提交都传这个 ID。即使你切到其他桌面会话，任务仍只会进入这个 ID 对应的会话。
- **跟随当前可见会话**：把 `sessionId` 写成字面量 `"current"`。只有一个真正可见的面板才会登记「当前会话」，所以你在桌面端切到哪个会话就发给哪个；没有可见会话时返回 `409 no_active_session`，不会乱投。
- **省略 `sessionId`、传 `null`、空字符串或空白**：一律返回 `400 invalid_session_id`，不会猜测或回退到其他会话。

### 2. 获取 API 地址与 Bearer 令牌

- **API 地址**：展开「本机会话桥接」面板第一行「API 地址」，默认 `http://127.0.0.1:48761/v1`。如果改过端口，以面板显示为准。
- **令牌**：点击「访问令牌」右侧的 **显示** 查看，或点击 **复制**。也可以在插件目录读取 `data/token`，例如 PowerShell：

```powershell
$base  = 'http://127.0.0.1:48761/v1'
$token = (Get-Content '<插件目录>\data\token' -Raw).Trim()
$headers = @{ Authorization = "Bearer $token" }
```

> 不要把令牌写进脚本、截图、Issue 或聊天记录；把它放在环境变量或你的本地密钥存储中。下文示例使用 `$env:DSH_LOCAL_BRIDGE_TOKEN`（当前 PowerShell 进程）、`$DSH_LOCAL_BRIDGE_TOKEN`（bash）或从 `data/token` 读取。

检查连通性（PowerShell）：

```powershell
Invoke-RestMethod -Uri "$base/health" -Headers $headers
# 期望: ok=True service=dsh-local-bridge version=0.1.0 port=48761 ...
```

### 3. 查询在线会话

```powershell
$sessions = Invoke-RestMethod -Uri "$base/sessions" -Headers $headers
$sessions | ConvertTo-Json -Depth 4
```

返回示例（`id` 与 `title` 会因你的会话而异）：

```json
{
  "activeSessionId": "session-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
  "focusedSessionId": "session-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
  "activeSessionAvailable": true,
  "sessions": [
    {
      "id": "session-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
      "title": "我的项目会话",
      "cwd": "C:\\workspace\\my-project",
      "status": "idle",
      "active": true,
      "createdAt": "2026-01-01T00:00:00.000Z"
    }
  ]
}
```

- `activeSessionId` 是当前面板登记且仍在线的可见会话，也是 `sessionId: "current"` 会解析到的目标（会话被关闭后会变为 `null`）。
- `sessions[].id` 是你要传给固定路由的在线会话 ID。列表不包含子 Agent 会话。

### 4. 提交任务

HTTP 请求体字段：`prompt`（必填，非空，最长 60000 字符）、`sessionId`（**必填**，具体在线会话 ID 或 `"current"`）、`source`（可选，调用方名称，默认 `external`）、`idempotencyKey`（可选，1–200 字符）、`waitMs`（可选，0–300000，默认 0）。

PowerShell 示例（固定 `sessionId`；使用 `UTF-8` 字节避免中文乱码）：

```powershell
$sid = $sessions.sessions[0].id   # 换成你要的目标会话 ID；或使用 $sid = 'current'
$payload = @{
  sessionId      = $sid
  source         = 'antigravity'
  idempotencyKey = 'review-my-project-2026-01-01-001'
  prompt         = '请查看当前项目，运行测试并总结最近一次失败的原因。'
  waitMs         = 0
}
$json  = $payload | ConvertTo-Json -Depth 4
$bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
$resp  = Invoke-RestMethod -Uri "$base/tasks" -Method Post -Headers $headers -ContentType 'application/json; charset=utf-8' -Body $bytes
$resp.task | Format-List id, status, sessionId, source, queuePosition
```

- `waitMs` 为 0 时，任务通常立即返回 `202 Accepted`、`task.status` 为 `submitted`（当前会话正空闲）或 `queued`（同会话前一个任务还在跑）。
- 核对返回的 `task.sessionId` 是否就是你传入的 ID；若传 `"current"`，它告诉你任务实际落到了哪个当前可见会话。
- 想单次同步拿结果：设 `waitMs = 60000`（最长 300000）。等待期内任务完成 → HTTP 200 且 `done: true`，`task` 内含 `result` 与 `steps`；超时 → HTTP 202、`timedOut: true`，任务仍在继续，之后可用 `GET /v1/tasks/{taskId}` 或 `/wait` 查询。

bash / curl 示例：

```bash
export DSH_LOCAL_BRIDGE_TOKEN='<你的令牌>'   # 建议从本地密钥存储注入，不要写进脚本
curl -sS http://127.0.0.1:48761/v1/tasks \
  -H "Authorization: Bearer $DSH_LOCAL_BRIDGE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"sessionId":"<在线会话ID>","source":"antigravity","prompt":"Please review the current changes and run the tests.","idempotencyKey":"review-2026-01-01-001","waitMs":0}'
```

Windows 下用 `curl.exe` 时，建议提交 ASCII 提示词或把 UTF-8 JSON 写入文件再 `--data-binary "@payload.json"`，避免命令行代码页把中文转坏：

```powershell
curl.exe -sS -X POST "$base/tasks" `
  -H "Authorization: Bearer $token" `
  -H "Content-Type: application/json" `
  --data-binary '{"sessionId":"<在线会话ID>","source":"antigravity","prompt":"Run tests and summarize failures.","waitMs":0}'
```

查询结果：

```powershell
$taskId = $resp.task.id
# 立即查看一次（含 steps 与 result）
Invoke-RestMethod -Uri "$base/tasks/$taskId" -Headers $headers | ConvertTo-Json -Depth 6
# 长轮询等待终态（最长 300000 ms；超时返回 done=false、timedOut=true）
$waited = Invoke-RestMethod -Uri "$base/tasks/$taskId/wait?timeoutMs=120000" -Headers $headers -TimeoutSec 140
$waited.task | Format-List status, result, error
```

### 5. 在桌面端实时观看

任务被提交后，目标会话里会出现一条形如以下的用户消息，格式为：

```text
[dsh-local-bridge] 来自「antigravity」的本机外部任务 · task-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx

<你的 prompt 原文>
```

随后该会话由 DSH 自己执行并增量渲染：工具调用、工具结果、思考、助手回答都像你亲自发送的消息一样实时出现。**请在桌面端切到目标会话观看**（用固定 `sessionId` 时即使你当前看着别的会话，任务也只进目标会话）。面板的「本会话任务」最多显示该会话最近 12 条任务的状态：

| 状态 | 含义 |
|---|---|
| `queued` | 已入队；等待同一会话中前一个任务结束，或等待对应会话重新打开 |
| `submitted` | 已通过 `followup()` 交给 DSH；等待该用户消息进入会话日志 / 回合开始 |
| `running` | 会话已记录该用户消息，正在执行回合 |
| `completed` | `turn/end` 原因为 `completed`；`result` 为本次回合最后一条非空助手正文 |
| `failed` | 模型/回合错误、提交失败、会话/Agent 在任务执行期间被关闭等；`error.code` 给出原因 |
| `cancelled` | 回合以 `aborted` 结束（你在界面手动停止、hook 中止等）、任务被分叉，或在待处理队列中被丢弃 |

`steps` 是精简执行轨迹（`assistant` 正文、`tool_call` 工具名与参数、`tool_result` 输出）；逐字流式输出与完整未截断内容请直接看 DSH 原会话。

## CLI 使用

`scripts/local-bridge.mjs` 是零第三方依赖的 Node.js 18+ 客户端，适合外部助手直接执行本机命令，或不想手写 HTTP 时使用。

它默认：

- API 基址：`http://127.0.0.1:48761/v1`，可用环境变量 `DSH_LOCAL_BRIDGE_URL` 覆盖；
- 令牌：环境变量 `DSH_LOCAL_BRIDGE_TOKEN`，否则读取 `<data 目录>/token`（默认 `<插件目录>/data/token`，可用 `DSH_LOCAL_BRIDGE_DATA` 指定数据目录）。令牌不会打印在输出中。

```powershell
# 在仓库目录运行；其他目录请用脚本的完整路径
node scripts/local-bridge.mjs health
node scripts/local-bridge.mjs sessions
node scripts/local-bridge.mjs tasks --limit 10
node scripts/local-bridge.mjs tasks --session <在线会话ID> --status completed --steps

# 下发到固定会话；--session current 则发给当前可见会话（--session 必填）
node scripts/local-bridge.mjs send --session <在线会话ID> --source antigravity --prompt "请审查当前仓库的改动并运行测试"
node scripts/local-bridge.mjs send --session current --source antigravity --wait 180000 --prompt "请总结当前会话并给出下一步建议"

# 异步任务：先拿 taskId，再查询/等待
node scripts/local-bridge.mjs send --session <在线会话ID> --idempotency-key review-2026-01-01-001 --prompt "继续刚才的重构"
node scripts/local-bridge.mjs status task-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
node scripts/local-bridge.mjs wait task-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx --timeout 300000

# 任意子命令末尾可加 --json 获取原始 JSON，便于程序解析
node scripts/local-bridge.mjs status task-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx --json
```

要点：

- `send` 必须带 `--session <sessionId|current>` 和 `--prompt <text>`；`--source`、`--idempotency-key`、`--wait <0–300000>` 可选。
- `wait` 的 `--timeout` 最大 `300000` ms；`--wait` 超时只返回当前状态（`done=false`），任务不会取消，需继续轮询。
- 用 `--json` 输出完整字段，不要把令牌作为命令行参数传给进程（环境变量或令牌文件即可）。

## HTTP API 摘要

完整字段、错误码与语义见 [`docs/API.md`](docs/API.md) 与 [`docs/openapi.json`](docs/openapi.json)（可导入支持 OpenAPI 3.1 的工具）。

所有 `/v1/*` 请求：

- 连接必须来自本机回环地址；`Host` 头必须是 `127.0.0.1:<端口>` 或 `localhost:<端口>`。
- 必须带 `Authorization: Bearer <token>`。
- 带请求体时必须 `Content-Type: application/json`，请求体上限 512 KiB。
- 响应均为 JSON，附带 `Cache-Control: no-store`。

| 方法与路径 | 说明 |
|---|---|
| `GET /v1/health` | 存活检查，返回版本、端口与当前时间 |
| `GET /v1/sessions` | 列出可投递的在线会话；`activeSessionId` 为 `"current"` 的解析目标，`sessions[].id` 用于固定路由 |
| `POST /v1/tasks` | 提交任务；`prompt` 与 `sessionId` 必填，`source` / `idempotencyKey` / `waitMs` 可选 |
| `GET /v1/tasks` | 查询任务；`sessionId`、`status` 过滤，`limit` 1–100，`steps=1` 附带步骤 |
| `GET /v1/tasks/{taskId}` | 读取单个任务详情（始终包含 `steps` 与 `stepsOmitted`） |
| `GET /v1/tasks/{taskId}/wait?timeoutMs=…` | 长轮询（0–300000，默认 30000）等待任务进入终态或超时 |

提交任务请求字段：

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `prompt` | string | 是 | 任务正文；去空白后非空，最长 60000 字符 |
| `sessionId` | string | **是** | 在线会话 ID，或 `"current"`；省略/`null`/空串/空白返回 400 `invalid_session_id` |
| `source` | string | 否 | 调用方名称，默认 `external`；去控制字符后最长 80 字符 |
| `idempotencyKey` | string | 否 | 1–200 字符；相同键且相同 `prompt`/`source`/会话时返回同一个任务（HTTP 200、`deduplicated: true`）；冲突返回 409 `idempotency_conflict` |
| `waitMs` | integer | 否 | 0–300000，默认 0；大于 0 时保持响应直到任务终态或超时 |

主要错误：`400 invalid_json` / `invalid_prompt` / `prompt_too_long` / `invalid_source` / `invalid_session_id` / `invalid_idempotency_key` / `invalid_wait`；`401 unauthorized`；`403 forbidden_host`；`404 session_not_live` / `task_not_found`；`409 no_active_session`（仅 `"current"`）/ `idempotency_conflict`；`413 payload_too_large`；`415 unsupported_media_type`。错误体统一为 `{ "error": { "code": "...", "message": "..." } }`。

任务对象核心字段：`id`、`status`、`sessionId`、`sessionTitle`、`source`、`prompt`、`queuePosition`、`createdAt`/`updatedAt`/`submittedAt`/`startedAt`/`finishedAt`、`turn`、`result`、`resultTruncated`、`error`、`steps`、`stepsOmitted`。步骤上限 200 项；`result` 截断到 100000 字符；`assistant` / `tool_result` 文本截断到 12000 字符，`tool_call` 参数截断到 8000 字符。完整字段定义与截断规则见 API 文档。

## 与外部助手联动（如 Antigravity）

本插件不绑定任何特定外部助手。只要它能发送本机 HTTP 请求或执行本机命令，就可以对接；例如：

- 让 Antigravity 调用你配置好的 HTTP 工具（把 [`docs/openapi.json`](docs/openapi.json) 导入为工具描述），或
- 让 Antigravity 在终端里运行 `node <插件目录>/scripts/local-bridge.mjs ...`，或
- 在本地脚本中使用任意 HTTP 客户端调用。

推荐的对接流程：

1. **先确定目标会话**：`GET /v1/sessions` 列出在线会话 → 选择固定 `sessionId`（推荐，结果可预期）；只有明确想跟随用户桌面当前可见会话时才用 `"current"`。
2. **带幂等键提交**：`POST /v1/tasks`，为一次逻辑任务生成稳定 `idempotencyKey`（如 `antigravity-<项目>-<日期>-<序号>`）；先用 `waitMs: 0` 拿 `task.id` 并核对 `task.sessionId`。
3. **等待或轮询**：`GET /v1/tasks/{taskId}/wait?timeoutMs=...`（一次最多 300 秒）或定时 `GET /v1/tasks/{taskId}`；不要重复 POST，除非确实要发起新的用户消息。
4. **读取结果**：`completed` 时读取 `task.result` 摘要；完整工具参数、过程与流式细节提醒用户在 DSH 桌面端对应会话查看。
5. **网络/超时失败时先查询再决定**：超时 ≠ 任务未执行。用同一个 `idempotencyKey` 重试 POST 是安全的（会返回已有任务）；用新幂等键重试会真的再发一条消息。
6. **不要把 DSH 登录态给外部助手**：只给它桥接 Bearer 令牌，并放在它自己的本地密钥存储或环境变量里。

可放入外部助手系统提示或自定义工具说明的模板：

```text
你可以通过本机 DSH 桥接向用户已打开的 DeepSeek Harness 桌面会话下发任务。
API 基址：http://127.0.0.1:48761/v1（除非用户另有说明）；令牌从环境变量 DSH_LOCAL_BRIDGE_TOKEN 读取。
- 先 GET /sessions 获取在线会话；优先使用用户明确给出的 sessionId，只有用户要求“当前会话”时才用 "current"。
- POST /tasks 提交，必须带 sessionId、prompt、source；每个逻辑任务带稳定 idempotencyKey。提交后核对返回的 task.sessionId。
- 任务在用户的 DSH 原会话中执行并实时可见；用 GET /tasks/{id}/wait 或 GET /tasks/{id} 跟踪。超时不要换幂等键重发。
- 不要索要或传输用户的 DSH 登录凭据；不要打印令牌；不要把令牌写进代码或回复。
```

实践经验：

- **任务会留在原会话里**，并消耗该会话的模型上下文与配额；不要把大量互不相关的一次性自动化都塞进同一个长期会话。
- **任务串行**：同一会话同时只执行一个桥接任务，其余 `queued`；如果希望并行，请分别发往不同的已打开会话，或另行安排工作流。
- **长时间任务**：桌面端保持 DSH 运行并保持目标会话打开；外部助手应先返回 `task.id` 或在前端显示进度，再轮询，而不是无限期阻塞一次 HTTP 调用。
- **重试**：始终复用 `idempotencyKey`；不同提示词/不同会话复用同一个键会得到 409，需改用新键。
- **提示词**：外部助手提交的是你在原会话里的一条新用户消息，遵循该会话的模型、工具、沙箱与权限策略；可在 prompt 内明确要求只回复、不要调用工具等约束（例如验证任务）。

## 安全说明

- **仅本机监听**：HTTP 服务固定绑定 `127.0.0.1`，不监听局域网/公网网卡；同时校验 `Host` 头为 `127.0.0.1:<端口>` 或 `localhost:<端口>`，并校验对端地址为回环地址，降低 DNS 重绑定等误用风险。**不要**通过反向代理、隧道或端口转发把它暴露给不可信网络。
- **Bearer 令牌**：所有 `/v1/*` 请求（包括 `/v1/health`）都校验 Bearer 令牌（常量时间比较）。令牌在首次启动时用密码学随机数生成，存放在 `data/token`，面板默认遮蔽显示。
- **只读令牌与 DSH 登录态隔离**：外部 API 看不到 `/local-bridge/*` 面板接口；面板接口只在 DSH 自身所有者鉴权的同源会话内可读，并拒绝跨站请求（`Sec-Fetch-Site: cross-site`）与非所有者。
- **请求约束**：写请求必须为 `application/json`，请求体上限 512 KiB，`prompt` 上限 60000 字符；所有响应带 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`。
- **数据落盘**：`data/tasks.json` 保存完整提示词、步骤摘要与结果，`data/token` 保存令牌；两者所在 `data/` 已在 `.gitignore` 中忽略。不要把 `data/` 打包、提交或发给他人。写入会话的内容本来就会进入该会话的对话记录，请按普通对话对待。
- **权限等于当前会话**：任务进入会话后，模型可以调用该会话当前允许的工具（包括读写文件、执行命令等，取决于你在该会话中的权限/审批设置）。只把桥接令牌交给可信的本机助手；不要在会话权限过高时把令牌暴露给不可信脚本。
- **令牌轮换**：删除 `data/token` 并重载插件即可生成新令牌；旧令牌立即失效。怀疑泄露时请先轮换，再检查 `data/tasks.json` 中有无可疑任务。

## 限制与注意事项

- **仅投递在线会话**：未在 DSH 中打开的会话会得到 404；子 Agent 会话不可投递。插件不会替你打开或新建会话。
- **桌面端停止按钮**：你在桌面端停止当前回合，会让正在执行的任务以 `cancelled` 结束（包括 `error.code: "aborted"`）；队列中该会话的下一个任务之后仍会自动提交。如果不想它继续执行，请避免提前排队后续任务。
- **与手动消息交错**：桥接任务就是普通 `followup` 用户消息；你在同一会话手动发送的消息、DSH 自身的输入队列规则照常生效。
- **默认跟随面板焦点**：`"current"` 依赖面板当前可见会话。若你同时打开/切换多个会话，需要确定的投递目标时请使用具体 `sessionId`。
- **不保证崩溃时零重复**：极端进程崩溃窗口下，已提交但台账未及时持久化的任务在重启后可能重新提交一次（至少一次语义）；使用 `idempotencyKey` 可让重复 POST 被去重，但极端重放仍可能重复进入会话。请以会话实际内容为准。
- **插件重载/停用**：立即停止本机 HTTP API 并移除面板；已经发送到会话的消息和 `data/tasks.json` 台账保留。
- **事件接口依赖 DSH 版本**：本版本针对 DSH `0.4.0-rc.1` 实现与验证；DSH 后续若改动 Agent/会话事件名或插件槽位，需要同步适配升级。
- **测试范围**：Windows + DSH Desktop `0.4.0-rc.1` 已实测；其他系统与 DSH 版本未验证。深色主题下已核对面板外观，浅色主题与窄屏尚未逐像素验证。

## 常见故障排查

| 现象 / 错误 | 可能原因与处理 |
|---|---|
| 输入框下方看不到「本机会话桥接」 | 确认插件已启用且安装后在插件列表；刷新桌面页面或重启 DSH；确认 DSH 版本为 `0.4.0-rc.1` 附近且客户端槽位 `conversation.composer.dock` 含 `local-bridge`。若刚修改了 `client.js`，需重载插件并刷新页面。 |
| HTTP 请求返回 `401 unauthorized` | 没有带 `Authorization: Bearer <token>` 或令牌错误。重新从面板复制/显示令牌，检查多余空白；确保外部助手使用的不是已轮换的旧令牌。不要用 DSH 登录 Cookie 代替 Bearer。 |
| `400 invalid_session_id` | 没传 `sessionId`、传了空值/空白或格式不对。先 `GET /v1/sessions` 取 `sessions[].id`；想跟随当前可见会话必须显式传 `"current"`。 |
| `404 session_not_live` | 目标会话未在 DSH 中打开，或已关闭，或它是子 Agent 会话。先在桌面端打开目标会话，或换一个当前在线的 `sessionId`。 |
| `409 no_active_session` | 用了 `sessionId: "current"`，但此刻没有可见的普通会话（面板未挂载、窗口隐藏或会话刚被关闭）。在桌面端打开并切到目标会话，或改用具体 `sessionId`。 |
| `409 idempotency_conflict` | 同一个 `idempotencyKey` 之前被用于不同 `prompt`、不同 `source` 或不同会话。为新任务生成新键；不要复用旧键来“改发”任务。 |
| 任务一直 `submitted` / `running` 或结果迟迟不出现 | 目标会话当前回合可能仍在进行，DSH 会把它作为下一条用户消息排队；等待当前回合结束（或查看桌面端对应会话）。`submitted` 也可能表示消息尚未被 DSH 取走执行。不要重复用新键提交；可用 `/v1/tasks/{taskId}/wait` 轮询。若会话被关闭/销毁，任务会变为 `failed`。 |
| `500 internal_error` 或 HTTP API 连不上 | 看 DSH 日志里 `[dsh-local-bridge]` 前缀的报错；用 `Get-NetTCPConnection -LocalPort 48761 -State Listen`（PowerShell）确认监听。若面板提示「端口未监听」，见下一行。 |
| 面板显示“端口未监听 / `EADDRINUSE`” | 端口 `48761` 被其他进程占用。修改 profile 配置里的 `local-bridge.config.port` 为新端口并重载插件，外部助手同步改用新地址。若选了新端口仍被占用，换一个空闲端口。 |
| 安装时 `plugin_manager install_bundle` 报找不到 `pnpm.mjs`（如 `...runtime/primary-runtime/dependencies/pnpm/bin/pnpm.mjs`） | DSH 桌面端自带的插件安装运行时缺失或为空（这是 DSH 安装包/运行时问题，不是本插件依赖问题）。先确认 DSH 安装完整或重新安装官方桌面端；也可尝试桌面端插件面板。仍不行时可由有经验的用户在备份 profile 后使用上面的“方式 C”链接安装，或向 DSH 反馈。请勿把本机绝对路径硬编码进仓库里。 |
| `install_bundle` 返回 `incompatible-version` 并回滚 | profile 中已有其他插件（例如旧版 `dsh-remote`）不支持当前 DSH 版本，导致整个 profile 包操作被拒绝。升级/移除该不兼容插件后再安装；**不要**在未理解风险时给不兼容插件授予版本豁免，也不要为绕过检查手改 DSH 内部状态。 |
| 安装过程中 pnpm 报 `ERR_PNPM_IGNORED_BUILDS` | 其他已有插件有未批准的安装脚本。本插件没有依赖与脚本，不需要批准任何构建；确认本插件已写入 profile 后用 `set_bundle` 启用。不要盲目运行 `pnpm approve-builds`。 |
| 提交中文后对话里出现乱码 | Windows PowerShell 5.1 或 curl 按系统代码页编码。改用 `[System.Text.Encoding]::UTF8.GetBytes($json)` 并以 `application/json; charset=utf-8` 发送（如上方示例），或使用 `scripts/local-bridge.mjs`（内部按 UTF-8 JSON 发送），或改用 PowerShell 7（`pwsh`）。 |
| 提交返回 `415 unsupported_media_type` / `413 payload_too_large` / `400 invalid_json` | 写请求必须带 `Content-Type: application/json`；请求体不能超过 512 KiB；JSON 必须有效且为对象。`prompt` 超过 60000 字符请拆分或改为在会话里引用文件。 |
| CLI 报 `Token file not found` 或 `send requires --session` | 确认从克隆目录运行（默认令牌路径为 `<插件目录>/data/token`），或设置 `DSH_LOCAL_BRIDGE_DATA` / `DSH_LOCAL_BRIDGE_TOKEN`；`send` 必须显式给 `--session`。远程/自定义端口请设置 `DSH_LOCAL_BRIDGE_URL`。 |
| 修改配置后不生效 | profile 的 `cordis.patch.yml` 保存后需要重载插件或重启 DSH。改端口后同步更新调用方与 CLI 的 `DSH_LOCAL_BRIDGE_URL`。 |

## 开发与测试

需要 Node.js 18+（推荐 22/24）。仓库无第三方依赖，不需要 `npm install`：

```powershell
npm run check        # node --check 语法检查（入口、客户端、服务端、CLI）
npm test             # node:test，15 项自动化测试（真实回环 HTTP + 内存 Fake DSH 替身）
```

测试覆盖：任务工具函数、会话日志回放、Bearer 令牌与 `Host` 校验、JSON 强制、必填 `sessionId` 校验、固定会话路由、`"current"` 按面板焦点解析、未知/子 Agent 会话拒绝、同会话串行队列、幂等键去重与冲突、长轮询完成/超时/断开、同步 `waitMs`、`cancelled`/`failed`/Agent 销毁/待处理队列丢弃等终态、任务列表过滤与历史截断、重启恢复不重复提交、面板所有者路由拒绝非所有者与跨站请求、端口占用降级。

贡献代码时请保持零第三方运行时依赖，并同步更新文档中的行为描述与测试。

## 验证记录

详细记录见 [`docs/VALIDATION.md`](docs/VALIDATION.md)。摘要：

- DSH Desktop `0.4.0-rc.1` / Windows 环境下验证；
- `npm run check` 通过，`npm test` 15 项全部通过；
- 真实回环端口验证：健康检查 200、无令牌 401、缺少 `sessionId` 400、显式 `sessionId` 正确投递并在原会话桌面 UI 中显示、幂等重复提交 200 且 `deduplicated: true`。

## 贡献与许可

- 欢迎提交 Issue 与 Pull Request（请先确认你使用的是 DSH `0.4.0-rc.1` 附近版本，并在报告中隐去令牌、真实会话 ID、本机绝对路径与个人提示词）。
- 安全问题请通过 GitHub 仓库的私密安全报告渠道反馈，不要在公开 Issue 中贴出令牌或利用细节。
- 本项目采用 [MIT License](LICENSE) 开源。

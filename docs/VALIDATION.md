# 验证记录（dsh-local-bridge 0.1.0）

本文件是公开的验证摘要。为避免泄露隐私，文中仅使用通用占位符，不包含真实令牌、真实会话/任务 ID、本机用户名或绝对路径。

## 1. 验证环境

| 项目 | 值 |
|---|---|
| 宿主 | DeepSeek Harness Desktop `0.4.0-rc.1`（通过 Host Runtime `getVersion` 核对） |
| 操作系统 | Windows（已实测；macOS / Linux 尚未验证） |
| 插件 | `@local/dsh-local-bridge@0.1.0`，`engines.dsh: ^0.4.0-rc.1`，无第三方 npm 依赖、无构建步骤 |
| Node.js | 18+（仅 CLI 与测试需要；DSH 自身使用内置运行时） |
| 插件路径 | `<插件目录>`（任意本地独立目录，例如 `C:\path\to\dsh-local-bridge`） |

## 2. 自动化检查

在 `<插件目录>` 下执行：

- `npm run check`（对入口、客户端、服务端、CLI 执行 `node --check`）：通过。
- `npm test`（`node:test`，使用内存中的 Fake DSH `agents` 服务与真实回环 HTTP 请求，共 15 项）：**15 通过 / 0 失败 / 0 跳过**。

覆盖范围：

- 任务工具函数（截断、回合结束原因到任务终态的映射）；
- `scanSessionForMessage` 会话日志回放；
- Bearer 令牌校验、`Host` 校验、跨站与所有者权限拒绝、写请求必须为 JSON；
- 缺少 `sessionId` 被拒绝（400 `invalid_session_id`）；显式会话 ID 固定路由；`"current"` 按当前可见面板会话解析；未知会话与子 Agent 会话被拒绝；
- 同一会话串行队列（前一个任务 `turn/end` 后才提交下一个）；
- `idempotencyKey` 去重与冲突（409）；
- 长轮询等待完成、超时、断开连接；同步 `waitMs`；
- `completed` / `cancelled` / `failed` 等终态，包括手动或 hook 中止、Agent 销毁、待处理队列丢弃；
- 任务列表过滤与历史记录截断；
- 插件重启后按会话日志恢复任务、不重复提交；会话未打开时任务回到队列，会话重新出现后自动提交；
- HTTP 端口被占用时降级为“面板可诊断、不监听”状态。

## 3. 真实运行验证（维护者本机）

> 以下为验证事实的通用描述；真实会话 ID、任务 ID 与绝对路径已替换为占位符。

### 3.1 宿主注册与桌面面板

- Host 配置注册中存在 `@local/dsh-local-bridge`（entry `include:local-bridge`，patchId `local-bridge`）。
- Client 槽位 `conversation.composer.dock` 的 occupants 中包含 `{ "id": "local-bridge", "order": 12, "active": true }`，与宿主已有条目并存。
- 在 DSH 桌面窗口（仅用窗口无障碍树与截图，未接管系统鼠标键盘）中观察到：
  - 会话输入框下方出现可折叠的「本机会话桥接」摘要栏，深色主题下与宿主控件协调；
  - 初始显示「就绪 · 当前会话可接收本机任务」；
  - 展开后显示说明、API 地址 `http://127.0.0.1:48761/v1`、默认隐藏的访问令牌（含「显示」「复制」按钮）、当前会话状态与最近任务列表；
  - 提交测试任务后摘要栏提示有任务处理中，任务列表显示来源、提示词预览与「已提交」状态；
  - DSH 原会话的待处理区出现了 `[dsh-local-bridge] 来自「<source>」的本机外部任务 · task-xxxxxxxx-…` 形式的用户消息。

### 3.2 HTTP 接口（真实进程、真实回环端口）

| 检查 | 结果 |
|---|---|
| 监听地址 | `127.0.0.1:48761`（仅回环地址） |
| `GET /v1/health`（带 Bearer） | HTTP 200，`ok: true`、`service: "dsh-local-bridge"`、`version: "0.1.0"`、`port: 48761` |
| 无令牌 / 错误令牌 | HTTP 401 |
| `GET /v1/sessions` | HTTP 200；仅列出在线普通会话；`activeSessionId` 为当前可见面板登记的会话 |
| `POST /v1/tasks` 缺少 `sessionId` | HTTP 400（约定错误码 `invalid_session_id`） |
| `POST /v1/tasks` 显式 `sessionId: "<在线会话ID>"` | HTTP 202；`status: "submitted"`；响应 `task.sessionId` 与请求一致 |
| 相同 `idempotencyKey` 重复提交 | HTTP 200；返回同一任务；`deduplicated: true` |
| CLI `sessions` / `tasks --limit 5` | 正常列出会话与任务，且不打印令牌 |
| CLI `send --prompt x`（未带 `--session`） | 退出码 1，提示必须提供 `--session` |

### 3.3 端到端投递与原会话展示

- 显式传入在线会话 ID 提交测试任务，返回 `task.status: "submitted"`，`task.sessionId` 与请求一致。该任务随后出现在对应 DSH 会话的消息队列中，并在该会话内执行、回复，没有创建新会话。
- 当目标会话正在执行当前回合时，新任务处于 DSH 原生排队状态：桥接先显示 `submitted`（等待消息进入回合）或 `queued`；当前回合以 `turn/end` 结束后，DSH 会自动运行下一回合，桥接将任务推进为 `completed` 并记录 `result` 与 `steps`。这一点同时由自动化测试覆盖。
- 一次停止当前回合（`aborted`）时，桥接把该任务标记为 `cancelled` 并保留已采集的步骤；后续队列中的任务仍会按设计继续提交。

### 3.4 安装说明

- 标准安装路径是 DSH 桌面端「插件」面板的添加本地目录，或通过 DSH Agent 调用 `plugin_manager` 的 `install_bundle`（判断成功以返回的 `application` 为 `applied` 为准）。
- 维护者环境曾遇到两类宿主/环境问题，均与插件代码无关：
  1. DSH 安装目录中的内置 pnpm 入口缺失，导致 `install_bundle` 无法启动包管理器；这是 DSH 打包运行时问题，需要修复或重装 DSH 运行时。
  2. profile 中已有的其他插件与当前 DSH 版本不兼容，导致 `install_bundle` 被拒绝并回滚；此时应升级或移除那个不兼容插件，不应为绕过版本检查盲目授予风险豁免。
- 维护者最终通过 DSH 自带的 pnpm 将本插件以 `link:` 加入 profile，并由插件管理器 `set_bundle` 启用成功（`application: applied`）。这只是一种本地开发安装方式，普通用户优先使用桌面端插件面板。
- 验证过程中没有为其他插件授予版本豁免，也没有改动或停用与本插件无关的现有插件。

## 4. 已知未覆盖或注意事项

- 面板仅在深色主题下实际截图核对；浅色主题、窄屏（约 390px）与多窗口并排的视觉呈现未做真机复核。
- 仅验证了 Windows + DSH Desktop `0.4.0-rc.1`；macOS、Linux 及其他 DSH 版本未验证。
- 任务会作为普通用户消息留在目标会话历史中，并消耗该会话的模型上下文与配额；`result` 只保留本次回合最后一条非空助手正文（有截断上限）。
- 极端进程崩溃窗口下可能重复投递（至少一次语义）；调用方应使用稳定的 `idempotencyKey`，并在超时后先查询任务状态而不是换新键重发。
- 本插件通过 DSH 的 Agent/会话 API 与 Client 槽位实现；若未来 DSH 版本改动这些接口，需要同步适配升级。

## 5. 隐私检查

- 公开的 README、docs 与源代码中不包含真实 Bearer 令牌、真实会话/任务 ID、本机用户名、个人绝对路径或私有验证日志。
- `data/`（含 `token`、`tasks.json`）与 `.install-backup/` 在 `.gitignore` 中被忽略；提交与推送前已用 `git ls-files` 与敏感词扫描确认未进入版本库。

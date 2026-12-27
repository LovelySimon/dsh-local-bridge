# HTTP API 参考（v1）

基础地址：`http://127.0.0.1:48761/v1`（端口可在插件 `config.port` 中更改；以桌面面板显示为准）。

所有请求：

- 必须带 `Authorization: Bearer <token>`，令牌见桌面面板「本机会话桥接」或 `data/token`。
- 请求的 `Host` 必须是 `127.0.0.1:<port>` 或 `localhost:<port>`，且连接必须来自本机回环地址。
- 带请求体的请求必须 `Content-Type: application/json`，请求体上限 512 KiB。
- 响应均为 JSON，带 `Cache-Control: no-store`。

错误统一格式：

```json
{ "error": { "code": "no_active_session", "message": "……" } }
```

## GET /v1/health

无需请求体。返回：

```json
{ "ok": true, "service": "dsh-local-bridge", "version": "0.1.0", "port": 48761, "now": "2026-12-27T12:00:00.000Z" }
```

## GET /v1/sessions

列出当前 DSH 进程中可投递的在线会话（排除 `subagent`、`side` 类型的会话）。

```json
{
  "activeSessionId": "session-…",
  "focusedSessionId": "session-…",
  "activeSessionAvailable": true,
  "sessions": [
    {
      "id": "session-…",
      "title": "会话标题或 null",
      "cwd": "C:\\workspace\\my-project",
      "status": "idle",
      "active": true,
      "createdAt": "2026-12-27T10:00:00.000Z"
    }
  ]
}
```

`activeSessionId` 是面板当前登记、且仍在线可用的可见会话，也是 `sessionId: "current"` 解析出的目标；`focusedSessionId` 是面板最近登记过的会话 ID。会话被关闭后 `activeSessionId` 会变为 `null`。提交任务时不会隐式使用它们，必须显式传 `sessionId`。

## POST /v1/tasks

提交一个任务。请求体：

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `prompt` | string | 是 | 任务正文，去除首尾空白后不能为空；最长 60000 字符。按原样附加在桥接来源头之后发送 |
| `source` | string | 否 | 调用方名称，默认 `external`；去除控制字符后最长 80 字符 |
| `sessionId` | string | **是** | 目标在线会话 ID（`GET /v1/sessions` 返回的 `id`），固定只发往这个会话；或显式写 `"current"`，表示提交瞬间面板登记的当前可见会话。省略、`null`、空字符串或其他格式均返回 400 `invalid_session_id` |
| `idempotencyKey` | string | 否 | 1–200 字符。带同一键、相同 `prompt`/`source` 的重复请求返回已有任务（HTTP 200，`deduplicated: true`）；内容不同或会话不同返回 409 `idempotency_conflict` |
| `waitMs` | integer | 否 | 0–300000，默认 0。大于 0 时保持 HTTP 响应直到任务进入终态或超时 |

实际提交到会话的用户消息形如：

```text
[dsh-local-bridge] 来自「antigravity」的本机外部任务 · task-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx

<你的 prompt 原文>
```

响应（`waitMs` 为 0 时通常为 202）：

```json
{
  "task": { "id": "task-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx", "status": "submitted", "sessionId": "session-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx", "…": "…" },
  "done": false,
  "deduplicated": false
}
```

- 任务已入队但尚未到它执行 → `status: "queued"`，`queuePosition` 为 1 起始的队列位置。
- 已调用 `followup()`、等待会话记录用户消息 → `status: "submitted"`。
- 若 `waitMs > 0` 且任务在等待期内进入终态 → HTTP 200，`done: true`，`task` 附带完整的 `result` 与 `steps`。
- 若等待超时 → HTTP 202，`timedOut: true`，`done: false`，任务继续执行。

可能错误：

| HTTP | code | 触发条件 |
|---|---|---|
| 400 | `invalid_json` / `invalid_prompt` / `prompt_too_long` / `invalid_source` / `invalid_session_id` / `invalid_idempotency_key` / `invalid_wait` | 参数校验失败；缺少 `sessionId` 即 `invalid_session_id` |
| 401 | `unauthorized` | 缺少或错误令牌 |
| 403 | `forbidden_host` | `Host` 头不是本机地址 |
| 404 | `session_not_live` | 目标会话未在 DSH 中打开，或为子会话 |
| 409 | `no_active_session` | `sessionId` 为 `"current"`，但桌面端当前没有可见会话（例如面板尚未挂载、窗口在后台隐藏或会话刚被关闭）。传具体会话 ID 不受此限 |
| 409 | `idempotency_conflict` | 幂等键被用于不同内容或不同会话 |
| 413 | `payload_too_large` | 请求体超过 512 KiB |
| 415 | `unsupported_media_type` | 写请求不是 `application/json` |

## GET /v1/tasks

查询参数：

- `sessionId`：只返回该会话的任务。
- `status`：`queued` / `submitted` / `running` / `completed` / `failed` / `cancelled`。
- `limit`：1–100，默认 50。
- `steps=1`：在每条任务上附带 `steps` 与 `stepsOmitted`。默认不附带步骤。

返回 `{ "tasks": [...], "count": n }`，按 `createdAt` 降序。任务列表不包含 `messageId`、`idempotencyKey` 等内部字段。

## GET /v1/tasks/{taskId}

返回 `{ "task": {…} }`，始终包含 `steps` 与 `stepsOmitted`。任务不存在返回 404 `task_not_found`。

任务对象字段：

| 字段 | 说明 |
|---|---|
| `id` | `task-<uuid>` |
| `status` | 见上 |
| `sessionId` / `sessionTitle` | 目标会话 |
| `source` | 调用方名称 |
| `prompt` | 原始任务文本（本接口包含） |
| `queuePosition` | 仅 `queued` 时为队列位置，否则 `null` |
| `createdAt` / `updatedAt` / `submittedAt` / `startedAt` / `finishedAt` | ISO 8601 时间；未发生的事件为 `null` |
| `turn` | DSH 回合编号（可用后） |
| `result` | 本回合最后一条非空助手正文，最长 100000 字符；`resultTruncated` 指示是否截断 |
| `error` | `null` 或 `{ code, message }` |
| `steps` | 执行步骤数组，最多 200 项；超过部分计入 `stepsOmitted` |

步骤的 `kind`：

- `assistant`：`{ kind, seq, time, text }`，正文截断到 12000 字符，截断时带 `truncated: true`。
- `tool_call`：`{ kind, seq, time, callId, name, arguments }`，`arguments` 是 DSH 记录的工具参数 JSON 字符串，截断到 8000 字符。
- `tool_result`：`{ kind, seq, time, callId, name, output, isError }`，`output` 为工具结果文本（图片/文件以占位符显示），截断到 12000 字符；`name` 取自同一 `callId` 的工具调用。

注意：`assistant` 步骤按 DSH 提交的 `assistant/message` 事件粒度记录（每个含正文的提交项一条），`result` 取最后一条非空正文。要观看逐 token 的实时流与完整工具参数/输出，请直接看 DSH 桌面端原会话。

### 终态判定

- `turn/end` 的 `reason.kind`：
  - `completed` → `completed`
  - `aborted`（`reason.reason.kind` 为 `user` / `disposed` / `hook` / `parent`）→ `cancelled`，`error.code = "aborted"`
  - `error` → `failed`，`error.code` 取模型错误的 code
  - `max-tokens` / `blocked` / `interrupted` → `failed`
  - `forked` → `cancelled`
- 会话/Agent 在任务执行期间被关闭 → `failed`，`error.code` 为 `agent_disposed` 或 `session_disposed`。
- 任务在 `submitted` 阶段从 DSH 待处理队列中被丢弃（`agent/inbox/discarded`）→ `cancelled`，`error.code = "inbox_discarded"`。
- 极端情况下任务在运行时没有看到 `turn/end`（例如进程崩溃）：重启后按会话日志回放；若日志里该用户消息所在回合已结束，则直接按上述规则结案。

## GET /v1/tasks/{taskId}/wait

长轮询等待任务进入终态。

查询参数 `timeoutMs`：0–300000，默认 30000。`0` 表示立即返回当前快照。

返回：

```json
{ "task": {…}, "done": true, "timedOut": false }
```

- 任务结束（`completed`/`failed`/`cancelled`）→ `done: true`。
- 超时 → `done: false, timedOut: true`，HTTP 200。
- 客户端断开连接 → 服务端停止等待，任务继续执行。
- `taskId` 不存在 → 404 `task_not_found`；`timeoutMs` 非法 → 400 `invalid_timeout`。
- 插件正在卸载 → 503 `bridge_disposed`；请稍后重试查询。

## 桌面面板专用路由（非外部 API）

以下路由挂在 DSH 自己的 Web 服务器上（`/local-bridge/*`），只能由 DSH 桌面会话内的同源请求、且 `principal.kind === "owner"` 时访问，**不需要也不接受桥接 Bearer 令牌**。外部助手不应调用它们。

| 方法与路径 | 说明 |
|---|---|
| `GET /local-bridge/state?sessionId=…` | 面板状态：监听状态、当前会话、计数与最近 12 条任务摘要（不含完整提示词/步骤） |
| `GET /local-bridge/connection` | 仅在 DSH 所有者会话内返回 API 地址与桥接令牌 |
| `POST /local-bridge/focus` `{ sessionId, focusId }` | 登记当前可见会话 |
| `POST /local-bridge/unfocus` `{ focusId }` | 释放仍然属于该 `focusId` 的登记 |

请求需通过 DSH 自身的登录态（会话 Cookie）；跨站 `Sec-Fetch-Site: cross-site` 会被拒绝。

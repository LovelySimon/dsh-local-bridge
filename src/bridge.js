import { randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  API_HOST,
  DEFAULT_PORT,
  HISTORY_LIMIT,
  MAX_PROMPT_CHARS,
  MAX_WAIT_MS,
  PLUGIN_VERSION,
  TASK_STATUSES,
} from './constants.js';
import { createApiServer } from './api-server.js';
import { BridgeError } from './errors.js';
import {
  inboxHasMessage,
  isTerminal,
  outcomeFromTurnEnd,
  pushStep,
  scanSessionForMessage,
  taskEventUpdate,
  truncateText,
} from './task-utils.js';

const TASK_FILE_VERSION = 1;
const SOURCE_MAX = 80;
const IDEMPOTENCY_KEY_MAX = 200;
const SESSION_ID_MAX = 128;

export function resolvePort(value) {
  const text = String(value ?? DEFAULT_PORT).trim();
  if (!/^\d{1,5}$/.test(text)) throw new Error('dsh-local-bridge port must be an integer from 1 to 65535');
  const port = Number(text);
  if (port < 1 || port > 65535) throw new Error('dsh-local-bridge port must be an integer from 1 to 65535');
  return port;
}

function compactControl(value) {
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
}

function isoNow(nowMs = Date.now()) {
  return new Date(nowMs).toISOString();
}

function isUserFacing(agent) {
  const origin = agent?.session?.header?.origin;
  return origin !== 'subagent' && origin !== 'side';
}

function findPendingTaskAtHead(queue, tasks) {
  if (!queue?.length) return null;
  const task = tasks.get(queue[0]);
  return task && !isTerminal(task.status) ? task : null;
}

export class LocalBridge {
  constructor({
    agents,
    port = DEFAULT_PORT,
    dataDir,
    titleOf = () => null,
    logger = console,
    version = PLUGIN_VERSION,
    historyLimit = HISTORY_LIMIT,
    now = () => Date.now(),
  }) {
    if (!agents || typeof agents.get !== 'function' || typeof agents.list !== 'function') {
      throw new Error('dsh-local-bridge requires the DSH agents service');
    }
    if (typeof dataDir !== 'string' || !dataDir) throw new Error('dsh-local-bridge requires a data directory');
    this.agents = agents;
    this.port = resolvePort(port);
    this.dataDir = dataDir;
    this.titleOf = titleOf;
    this.logger = logger;
    this.version = version;
    this.historyLimit = Number.isInteger(historyLimit) && historyLimit > 0 ? historyLimit : HISTORY_LIMIT;
    this.now = now;
    this.tasks = new Map();
    this.queues = new Map();
    this.waiters = new Map();
    this.activeFocus = null;
    this.token = null;
    this.tokenFile = join(this.dataDir, 'token');
    this.tasksFile = join(this.dataDir, 'tasks.json');
    this.apiServer = null;
    this.listening = false;
    this.listenError = null;
    this.persistTimer = null;
    this.resuming = false;
    this.disposed = false;
  }

  // ---------------------------------------------------------------- lifecycle

  async start() {
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    try { chmodSync(this.dataDir, 0o700); } catch { /* Windows ACLs are not POSIX modes. */ }
    this.token = this.loadOrCreateToken();
    this.loadTasks();
    this.reconcileOnStart();
    this.flushNow();
    await this.startServer();
  }

  async startServer() {
    this.apiServer = createApiServer(this);
    try {
      await this.apiServer.listen();
      this.listening = true;
      this.listenError = null;
      this.logger?.info?.(
        `[dsh-local-bridge] HTTP API listening on http://${API_HOST}:${this.port}/v1 ; token file: ${this.tokenFile}`,
      );
    } catch (error) {
      this.listening = false;
      this.listenError = error instanceof Error ? error.message : String(error);
      this.logger?.error?.(
        `[dsh-local-bridge] cannot listen on ${API_HOST}:${this.port}: ${this.listenError}. ` +
        'The desktop panel stays available; change the port in the plugin configuration.',
      );
      const failed = this.apiServer;
      this.apiServer = null;
      try { await failed.close(); } catch { /* the failed listen may not own a server handle */ }
    }
  }

  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    for (const set of this.waiters.values()) {
      for (const settle of [...set]) {
        const task = settle.task;
        settle.done({ task: this.safeView(task, true), done: false, timedOut: false, disposed: true });
      }
    }
    this.waiters.clear();
    const server = this.apiServer;
    this.apiServer = null;
    this.listening = false;
    if (server) {
      try { await server.close(); } catch (error) { this.logger?.warn?.('[dsh-local-bridge] server close failed:', error); }
    }
    this.flushNow();
  }

  // ------------------------------------------------------------- persistence

  loadOrCreateToken() {
    try {
      if (existsSync(this.tokenFile)) {
        const existing = readFileSync(this.tokenFile, 'utf8').trim();
        if (/^[A-Za-z0-9_-]{32,}$/.test(existing)) {
          try { chmodSync(this.tokenFile, 0o600); } catch { /* best effort on Windows */ }
          return existing;
        }
        this.logger?.warn?.('[dsh-local-bridge] token file was invalid; generating a new token.');
      }
    } catch (error) {
      this.logger?.warn?.('[dsh-local-bridge] cannot read token file; generating a new token.', error);
    }
    const token = randomBytes(32).toString('base64url');
    writeFileSync(this.tokenFile, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
    try { chmodSync(this.tokenFile, 0o600); } catch { /* best effort on Windows */ }
    return token;
  }

  loadTasks() {
    this.tasks.clear();
    if (!existsSync(this.tasksFile)) return;
    try {
      const data = JSON.parse(readFileSync(this.tasksFile, 'utf8'));
      if (!data || data.version !== TASK_FILE_VERSION || !Array.isArray(data.tasks)) {
        throw new Error('unsupported tasks file format');
      }
      for (const raw of data.tasks) {
        const task = this.sanitizeLoadedTask(raw);
        if (task) this.tasks.set(task.id, task);
      }
    } catch (error) {
      this.logger?.error?.('[dsh-local-bridge] tasks file is unreadable; starting a fresh task ledger.', error);
      try {
        if (existsSync(this.tasksFile)) renameSync(this.tasksFile, `${this.tasksFile}.corrupt-${Date.now()}`);
      } catch { /* preserve the original file when possible, otherwise continue with memory only */ }
      this.tasks.clear();
    }
  }

  sanitizeLoadedTask(raw) {
    if (!raw || typeof raw !== 'object') return null;
    if (typeof raw.id !== 'string' || typeof raw.sessionId !== 'string' || typeof raw.messageId !== 'string') return null;
    if (typeof raw.prompt !== 'string' || !TASK_STATUSES.includes(raw.status)) return null;
    return {
      ...raw,
      source: typeof raw.source === 'string' ? raw.source : 'external',
      steps: Array.isArray(raw.steps) ? raw.steps : [],
      result: typeof raw.result === 'string' ? raw.result : null,
      error: raw.error && typeof raw.error === 'object' ? raw.error : null,
      createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : isoNow(this.now()),
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : isoNow(this.now()),
    };
  }

  schedulePersist() {
    if (this.disposed || this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      try { this.flushNow(); } catch (error) { this.logger?.error?.('[dsh-local-bridge] cannot persist tasks:', error); }
    }, 120);
    this.persistTimer.unref?.();
  }

  flushNow() {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const temporary = `${this.tasksFile}.tmp`;
    const body = JSON.stringify({ version: TASK_FILE_VERSION, tasks: [...this.tasks.values()] });
    writeFileSync(temporary, body, { encoding: 'utf8', mode: 0o600 });
    renameSync(temporary, this.tasksFile);
  }

  pruneHistory() {
    const terminal = [...this.tasks.values()]
      .filter(task => isTerminal(task.status))
      .sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt)));
    while (terminal.length > this.historyLimit) {
      const oldest = terminal.shift();
      this.tasks.delete(oldest.id);
    }
  }

  // ---------------------------------------------------------------- startup

  reconcileOnStart() {
    this.queues.clear();
    this.resuming = true;
    const pending = [...this.tasks.values()].filter(task => !isTerminal(task.status))
      .sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt)));
    for (const task of pending) {
      const agent = this.agents.get(task.sessionId);
      if (!agent) {
        this.resetForResume(task);
        continue;
      }
      const state = this.inspectAgentTask(agent, task);
      if (state.kind === 'ended' || state.kind === 'running') {
        this.applyScan(task, state.scan, { advance: false });
      } else if (state.kind === 'pending') {
        task.status = 'submitted';
        task.submittedAt ??= isoNow(this.now());
        delete task.startedAt;
        task.error = null;
        task.updatedAt = isoNow(this.now());
      } else {
        this.resetForResume(task);
      }
    }
    this.resuming = false;
    for (const task of [...this.tasks.values()].filter(item => !isTerminal(item.status))
      .sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt)))) {
      const queue = this.queues.get(task.sessionId) ?? [];
      queue.push(task.id);
      this.queues.set(task.sessionId, queue);
    }
    this.pruneHistory();
    for (const sessionId of this.queues.keys()) this.pump(sessionId);
  }

  resetForResume(task) {
    task.status = 'queued';
    task.steps = [];
    delete task.stepsOmitted;
    delete task.stepsTruncated;
    delete task.submittedAt;
    delete task.startedAt;
    task.error = null;
    task.result = null;
    task.turn = null;
    task.updatedAt = isoNow(this.now());
  }

  inspectAgentTask(agent, task) {
    const scan = scanSessionForMessage(agent.session, task.messageId);
    if (scan.found) return { kind: scan.ended ? 'ended' : 'running', scan };
    if (inboxHasMessage(agent, task.messageId)) return { kind: 'pending' };
    return { kind: 'absent' };
  }

  applyScan(task, scan, { advance = true } = {}) {
    task.status = scan.ended ? task.status : 'running';
    task.turn = scan.turn ?? null;
    task.startedAt = isoNow(scan.startedAt ?? this.now());
    task.steps = Array.isArray(scan.steps) ? scan.steps : [];
    if (scan.stepsOmitted) task.stepsOmitted = scan.stepsOmitted;
    else delete task.stepsOmitted;
    task.result = scan.result ?? null;
    if (scan.resultTruncated) task.resultTruncated = true;
    else delete task.resultTruncated;
    if (scan.ended) {
      const outcome = outcomeFromTurnEnd(scan.reason);
      this.finishTask(task, outcome, scan.finishedAt ?? this.now(), { advance });
    } else {
      task.updatedAt = isoNow(this.now());
      this.schedulePersist();
    }
  }

  // ------------------------------------------------------------------ queue

  pump(sessionId) {
    const queue = this.queues.get(sessionId);
    if (!queue || queue.length === 0) return;
    const task = this.tasks.get(queue[0]);
    if (!task) {
      queue.shift();
      this.pump(sessionId);
      return;
    }
    if (isTerminal(task.status)) {
      queue.shift();
      this.pump(sessionId);
      return;
    }
    const agent = this.agents.get(sessionId);
    if (!agent || !isUserFacing(agent)) return;
    if (task.status !== 'queued') return;

    const state = this.inspectAgentTask(agent, task);
    if (state.kind === 'ended' || state.kind === 'running') {
      this.applyScan(task, state.scan);
      return;
    }
    if (state.kind === 'pending') {
      task.status = 'submitted';
      task.submittedAt ??= isoNow(this.now());
      task.updatedAt = isoNow(this.now());
      this.schedulePersist();
      return;
    }
    this.injectFollowup(agent, task);
  }

  injectFollowup(agent, task) {
    const at = isoNow(this.now());
    task.status = 'submitted';
    task.submittedAt = at;
    task.updatedAt = at;
    task.error = null;
    this.schedulePersist();
    const message = {
      id: task.messageId,
      role: 'user',
      content: [{ type: 'text', text: this.buildPrompt(task) }],
      source: { kind: 'user' },
    };
    try {
      agent.followup(message);
    } catch (error) {
      this.finishTask(task, {
        status: 'failed',
        error: { code: 'submit_failed', message: `无法向当前会话提交任务：${error instanceof Error ? error.message : String(error)}` },
      });
    }
  }

  buildPrompt(task) {
    return `[dsh-local-bridge] 来自「${task.source}」的本机外部任务 · ${task.id}\n\n${task.prompt}`;
  }

  findInflight(sessionId) {
    const head = findPendingTaskAtHead(this.queues.get(sessionId), this.tasks);
    if (!head) return null;
    return head.status === 'submitted' || head.status === 'running' ? head : null;
  }

  advanceSession(sessionId, completedId) {
    const queue = this.queues.get(sessionId);
    if (!queue) return;
    const index = queue.indexOf(completedId);
    if (index >= 0) queue.splice(index, 1);
    if (queue.length === 0) this.queues.delete(sessionId);
    this.pump(sessionId);
  }

  finishTask(task, outcome, finishedAtMs = this.now(), { advance = true } = {}) {
    if (isTerminal(task.status)) return;
    task.status = outcome.status;
    if (outcome.error) task.error = { code: outcome.error.code, message: outcome.error.message };
    else task.error = null;
    task.finishedAt = isoNow(finishedAtMs);
    task.updatedAt = isoNow(this.now());
    if (task.result === undefined) task.result = null;
    this.schedulePersist();
    this.notifyWaiters(task);
    this.pruneHistory();
    if (advance && !this.resuming) this.advanceSession(task.sessionId, task.id);
  }

  notifyWaiters(task) {
    const set = this.waiters.get(task.id);
    if (!set) return;
    this.waiters.delete(task.id);
    for (const settle of [...set]) {
      settle.done({ task: this.safeView(task, true), done: true, timedOut: false });
    }
  }

  safeView(task, includeSteps) {
    try { return this.serializeTask(task, { includeSteps }); }
    catch { return null; }
  }

  // ------------------------------------------------------------- DSH events

  onAgentCreated(payload) {
    const sessionId = payload?.agent?.id;
    if (typeof sessionId === 'string') this.pump(sessionId);
  }

  onSessionEvent(session, event) {
    if (!session || !event) return;
    const task = this.findInflight(session.id);
    if (!task) return;
    if (task.status === 'submitted') {
      if (event.type === 'user/message' && event.data?.id === task.messageId) {
        task.status = 'running';
        task.startedAt = isoNow(event.time ?? this.now());
        task.updatedAt = isoNow(this.now());
        task.turn = this.turnAt(session, event.seq);
        this.schedulePersist();
      }
      return;
    }
    if (event.type === 'turn/end') {
      if (event.data?.turn !== undefined) task.turn = event.data.turn;
      this.finishTask(task, outcomeFromTurnEnd(event.data?.reason), event.time ?? this.now());
      return;
    }
    const update = taskEventUpdate(event, task.steps);
    if (!update) return;
    if (update.result !== undefined) {
      task.result = update.result;
      if (update.resultTruncated) task.resultTruncated = true;
      else delete task.resultTruncated;
    }
    if (update.step) pushStep(task, update.step);
    task.updatedAt = isoNow(this.now());
    this.schedulePersist();
  }

  turnAt(session, seq) {
    try {
      let turn = null;
      for (const event of session.snapshotEvents()) {
        if (event.seq > seq) break;
        if (event.type === 'turn/start') turn = event.data?.turn ?? turn;
      }
      return turn;
    } catch {
      return null;
    }
  }

  onInboxDiscarded(payload) {
    const agent = payload?.agent;
    const message = payload?.message;
    const task = this.findInflight(agent?.id);
    if (!task || task.messageId !== message?.id || task.status !== 'submitted') return;
    this.finishTask(task, {
      status: 'cancelled',
      error: { code: 'inbox_discarded', message: '任务在开始执行前被取消或从待处理队列移除。' },
    });
  }

  onAgentDisposed(payload) {
    this.failInflight(payload?.agent?.id, 'agent_disposed', '会话在任务完成前被关闭。');
  }

  onSessionDisposed(session) {
    this.failInflight(session?.id, 'session_disposed', '会话在任务完成前被关闭。');
  }

  failInflight(sessionId, code, message) {
    if (typeof sessionId !== 'string') return;
    const task = this.findInflight(sessionId);
    if (!task) return;
    this.finishTask(task, { status: 'failed', error: { code, message } });
  }

  // ------------------------------------------------------------- public API

  submitTask(input = {}) {
    const prompt = input.prompt;
    if (typeof prompt !== 'string' || prompt.trim().length === 0) {
      throw new BridgeError(400, 'invalid_prompt', 'prompt 必须是非空字符串。');
    }
    if (prompt.length > MAX_PROMPT_CHARS) {
      throw new BridgeError(400, 'prompt_too_long', `prompt 不能超过 ${MAX_PROMPT_CHARS} 个字符。`);
    }

    let source = 'external';
    if (input.source !== undefined && input.source !== null) {
      if (typeof input.source !== 'string') throw new BridgeError(400, 'invalid_source', 'source 必须是字符串。');
      source = compactControl(input.source).slice(0, SOURCE_MAX) || 'external';
    }

    let idempotencyKey = null;
    if (input.idempotencyKey !== undefined && input.idempotencyKey !== null) {
      if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0 || input.idempotencyKey.length > IDEMPOTENCY_KEY_MAX) {
        throw new BridgeError(400, 'invalid_idempotency_key', `idempotencyKey 必须是 1–${IDEMPOTENCY_KEY_MAX} 个字符的字符串。`);
      }
      idempotencyKey = input.idempotencyKey;
    }

    // sessionId is required on every submission. Pass a concrete live session
    // id to pin the target, or the literal "current" to resolve the visible
    // desktop session at submit time. There is no implicit fallback.
    const rawSession = input.sessionId;
    if (rawSession === undefined || rawSession === null || rawSession === '') {
      throw new BridgeError(
        400,
        'invalid_session_id',
        '必须显式提供 sessionId。请先调用 GET /v1/sessions 获取在线会话 ID，或传 "current" 表示当前打开的会话。',
      );
    }
    if (typeof rawSession !== 'string' || rawSession.length > SESSION_ID_MAX || /[\u0000-\u001f\u007f]/.test(rawSession)) {
      throw new BridgeError(400, 'invalid_session_id', 'sessionId 必须是目标在线会话 ID，或 "current"。');
    }
    if (rawSession.trim().length === 0) {
      throw new BridgeError(400, 'invalid_session_id', 'sessionId 不能为空白；请传入在线会话 ID 或 "current"。');
    }
    const requestedSession = rawSession === 'current' ? null : rawSession;

    if (idempotencyKey !== null) {
      const existing = [...this.tasks.values()].find(task => task.idempotencyKey === idempotencyKey);
      if (existing) {
        if (existing.prompt !== prompt || existing.source !== source) {
          throw new BridgeError(409, 'idempotency_conflict', '该 idempotencyKey 已用于内容不同的任务。');
        }
        if (requestedSession !== null && requestedSession !== existing.sessionId) {
          throw new BridgeError(409, 'idempotency_conflict', '该 idempotencyKey 已用于其他会话。');
        }
        return { task: existing, deduplicated: true };
      }
    }

    let targetId = requestedSession;
    if (targetId === null) {
      const focus = this.activeFocus;
      const focused = focus ? this.agents.get(focus.sessionId) : undefined;
      if (!focused || !isUserFacing(focused)) {
        throw new BridgeError(
          409,
          'no_active_session',
          '当前没有可见的桌面端会话。请先在 DSH 打开目标会话，或传入具体的 sessionId。',
        );
      }
      targetId = focus.sessionId;
    }
    const target = this.agents.get(targetId);
    if (!target || !isUserFacing(target)) {
      throw new BridgeError(
        404,
        'session_not_live',
        '目标会话当前未在 DSH 中打开或不可用于外部任务。请先在桌面端打开该会话，或核对 sessionId。',
      );
    }

    const stamp = this.now();
    const task = {
      id: `task-${randomUUID()}`,
      messageId: randomUUID(),
      sessionId: targetId,
      sessionTitle: this.safeTitle(target.session),
      prompt,
      source,
      idempotencyKey,
      status: 'queued',
      createdAt: isoNow(stamp),
      updatedAt: isoNow(stamp),
      submittedAt: null,
      startedAt: null,
      finishedAt: null,
      turn: null,
      result: null,
      resultTruncated: false,
      error: null,
      steps: [],
    };
    this.tasks.set(task.id, task);
    const queue = this.queues.get(targetId) ?? [];
    queue.push(task.id);
    this.queues.set(targetId, queue);
    this.pruneHistory();
    this.schedulePersist();
    this.pump(targetId);
    return { task, deduplicated: false };
  }

  getTask(id) {
    return typeof id === 'string' ? this.tasks.get(id) : undefined;
  }

  listTasks({ sessionId, status, limit = 50 } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new BridgeError(400, 'invalid_limit', 'limit 必须是 1–100 的整数。');
    }
    if (status !== undefined && !TASK_STATUSES.includes(status)) {
      throw new BridgeError(400, 'invalid_status', `status 必须是：${TASK_STATUSES.join('、')}。`);
    }
    return [...this.tasks.values()]
      .filter(task => sessionId === undefined || task.sessionId === sessionId)
      .filter(task => status === undefined || task.status === status)
      .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)))
      .slice(0, limit);
  }

  queuePosition(task) {
    if (task.status !== 'queued') return null;
    const queue = this.queues.get(task.sessionId);
    if (!queue) return null;
    const index = queue.indexOf(task.id);
    return index < 0 ? null : index + 1;
  }

  serializeTask(task, { includeSteps = true, includePrompt = true } = {}) {
    const view = {
      id: task.id,
      status: task.status,
      sessionId: task.sessionId,
      sessionTitle: task.sessionTitle ?? null,
      source: task.source,
      prompt: includePrompt ? task.prompt : undefined,
      queuePosition: this.queuePosition(task),
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      submittedAt: task.submittedAt ?? null,
      startedAt: task.startedAt ?? null,
      finishedAt: task.finishedAt ?? null,
      turn: task.turn ?? null,
      result: task.result ?? null,
      resultTruncated: task.resultTruncated === true,
      error: task.error ? { code: task.error.code ?? 'error', message: task.error.message ?? '' } : null,
    };
    if (!includePrompt) delete view.prompt;
    if (includeSteps) {
      view.steps = Array.isArray(task.steps) ? task.steps : [];
      view.stepsOmitted = task.stepsOmitted ?? 0;
    }
    return view;
  }

  waitForTerminal(taskId, timeoutMs, signal) {
    const task = this.tasks.get(taskId);
    return new Promise(resolve => {
      if (!task) {
        resolve({ task: null, done: false, timedOut: false });
        return;
      }
      if (isTerminal(task.status)) {
        resolve({ task: this.serializeTask(task, { includeSteps: true }), done: true, timedOut: false });
        return;
      }
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        resolve({ task: this.serializeTask(task, { includeSteps: true }), done: false, timedOut: true });
        return;
      }
      let timer = null;
      let settled = false;
      const set = this.waiters.get(taskId) ?? new Set();
      this.waiters.set(taskId, set);
      const settle = {
        task,
        done: result => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          set.delete(settle);
          if (set.size === 0) this.waiters.delete(taskId);
          signal?.removeEventListener('abort', onAbort);
          resolve(result);
        },
      };
      const onAbort = () => settle.done({
        task: this.safeView(task, true),
        done: false,
        timedOut: false,
        aborted: true,
      });
      set.add(settle);
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => {
        settle.done({
          task: this.safeView(task, true) ?? { id: taskId, status: task.status },
          done: false,
          timedOut: true,
        });
      }, Math.min(timeoutMs, MAX_WAIT_MS));
      timer.unref?.();
    });
  }

  // --------------------------------------------------------------- owner UI

  setFocus(sessionId, focusId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > SESSION_ID_MAX) {
      throw new BridgeError(400, 'invalid_session_id', '无效的会话 ID。');
    }
    if (typeof focusId !== 'string' || focusId.length === 0 || focusId.length > 128) {
      throw new BridgeError(400, 'invalid_focus_id', '无效的焦点 ID。');
    }
    const agent = this.agents.get(sessionId);
    if (!agent || !isUserFacing(agent)) {
      throw new BridgeError(404, 'session_not_live', '该会话当前未打开，无法设为当前会话。');
    }
    this.activeFocus = { sessionId, focusId, updatedAt: isoNow(this.now()) };
    return this.activeFocus;
  }

  clearFocus(focusId) {
    if (this.activeFocus && this.activeFocus.focusId === focusId) this.activeFocus = null;
  }

  resolveActiveSessionId() {
    const focus = this.activeFocus;
    if (!focus) return null;
    const agent = this.agents.get(focus.sessionId);
    return agent && isUserFacing(agent) ? focus.sessionId : null;
  }

  safeTitle(session) {
    try {
      const title = this.titleOf(session);
      return typeof title === 'string' && title.trim() ? title.trim() : null;
    } catch {
      return null;
    }
  }

  listSessionsView() {
    const activeSessionId = this.resolveActiveSessionId();
    const sessions = [];
    for (const agent of this.agents.list()) {
      if (!agent || !isUserFacing(agent)) continue;
      const header = agent.session?.header;
      sessions.push({
        id: agent.id,
        title: this.safeTitle(agent.session),
        cwd: typeof header?.cwd === 'string' ? header.cwd : null,
        status: typeof agent.status === 'string' ? agent.status : null,
        active: agent.id === activeSessionId,
        createdAt: Number.isFinite(header?.createdAt) ? isoNow(header.createdAt) : null,
      });
    }
    return {
      activeSessionId,
      focusedSessionId: this.activeFocus?.sessionId ?? null,
      activeSessionAvailable: activeSessionId !== null,
      sessions,
    };
  }

  ownerState(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > SESSION_ID_MAX) {
      throw new BridgeError(400, 'invalid_session_id', '缺少或无效的 sessionId。');
    }
    const sessions = this.listSessionsView();
    const all = [...this.tasks.values()].filter(task => task.sessionId === sessionId);
    const counts = {
      queued: 0, submitted: 0, running: 0, completed: 0, failed: 0, cancelled: 0, total: all.length,
    };
    for (const task of all) counts[task.status] = (counts[task.status] ?? 0) + 1;
    const tasks = all
      .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)))
      .slice(0, 12)
      .map(task => {
        const view = this.serializeTask(task, { includeSteps: false, includePrompt: false });
        view.promptPreview = truncateText(task.prompt, 120).text;
        return view;
      });
    return {
      ok: true,
      listening: this.listening,
      listenError: this.listenError,
      port: this.port,
      host: API_HOST,
      apiBase: `http://${API_HOST}:${this.port}/v1`,
      activeSessionId: sessions.activeSessionId,
      focusedSessionId: sessions.focusedSessionId,
      activeSessionAvailable: sessions.activeSessionAvailable,
      isCurrent: sessions.activeSessionId === sessionId,
      sessionLive: !!this.agents.get(sessionId),
      sessionId,
      counts,
      tasks,
    };
  }

  connectionInfo() {
    return {
      apiBase: `http://${API_HOST}:${this.port}/v1`,
      token: this.token,
      tokenFile: this.tokenFile,
      host: API_HOST,
      port: this.port,
      listening: this.listening,
      listenError: this.listenError,
    };
  }
}

export function createLocalBridge(options) {
  return new LocalBridge(options);
}

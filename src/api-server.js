import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import {
  API_HOST,
  API_PREFIX,
  MAX_BODY_BYTES,
  MAX_WAIT_MS,
  SERVICE,
} from './constants.js';
import { BridgeError } from './errors.js';
import { readJsonBody, sendError, sendJson } from './http-utils.js';
import { isTerminal } from './task-utils.js';

function tokenMatches(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || expected.length === 0) return false;
  const left = Buffer.from(provided, 'utf8');
  const right = Buffer.from(expected, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

function authorized(request, bridge) {
  const header = request.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  return tokenMatches(header.slice('Bearer '.length).trim(), bridge.token);
}

function hostAllowed(request, port) {
  const host = request.headers.host;
  if (typeof host !== 'string') return false;
  return host.toLowerCase() === `${API_HOST}:${port}` || host.toLowerCase() === `localhost:${port}`;
}

function remoteIsLoopback(request) {
  const address = request.socket?.remoteAddress ?? '';
  return address === '127.0.0.1' || address === '::ffff:127.0.0.1' || address === '::1';
}

function parseWait(value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value < 0 || value > MAX_WAIT_MS) {
    throw new BridgeError(400, 'invalid_wait', `waitMs 必须是 0–${MAX_WAIT_MS} 之间的整数。`);
  }
  return value;
}

function parseTimeoutQuery(parameters) {
  const raw = parameters.get('timeoutMs');
  if (raw === null) return 30_000;
  if (!/^\d+$/.test(raw)) {
    throw new BridgeError(400, 'invalid_timeout', `timeoutMs 必须是 0–${MAX_WAIT_MS} 之间的整数。`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value > MAX_WAIT_MS) {
    throw new BridgeError(400, 'invalid_timeout', `timeoutMs 必须是 0–${MAX_WAIT_MS} 之间的整数。`);
  }
  return value;
}

function waitAbortSignal(response) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  response.once('close', abort);
  return {
    signal: controller.signal,
    dispose: () => response.off('close', abort),
  };
}

async function waitWithoutClosedResponse(bridge, taskId, timeoutMs, response) {
  const waiter = waitAbortSignal(response);
  try {
    const result = await bridge.waitForTerminal(taskId, timeoutMs, waiter.signal);
    if (waiter.signal.aborted || response.destroyed || response.writableEnded) return null;
    return result;
  } finally {
    waiter.dispose();
  }
}

async function handle(request, response, bridge) {
  if (!remoteIsLoopback(request) || !hostAllowed(request, bridge.port)) {
    sendError(response, 403, 'forbidden_host', '此接口只接受 127.0.0.1 或 localhost 的本机请求。');
    return;
  }
  if (!authorized(request, bridge)) {
    response.setHeader('www-authenticate', 'Bearer realm="dsh-local-bridge"');
    sendError(response, 401, 'unauthorized', '缺少或无效的 Bearer 令牌。请从 DSH 桌面端「本机会话桥接」面板或插件 data/token 文件获取令牌。');
    return;
  }

  const url = new URL(request.url ?? '/', `http://${request.headers.host}`);
  const pathname = url.pathname;
  const method = request.method ?? 'GET';

  if (method === 'GET' && pathname === `${API_PREFIX}/health`) {
    sendJson(response, 200, {
      ok: true,
      service: SERVICE,
      version: bridge.version,
      port: bridge.port,
      now: new Date().toISOString(),
    });
    return;
  }

  if (method === 'GET' && pathname === `${API_PREFIX}/sessions`) {
    sendJson(response, 200, bridge.listSessionsView());
    return;
  }

  if (method === 'GET' && pathname === `${API_PREFIX}/tasks`) {
    const limitRaw = url.searchParams.get('limit');
    if (limitRaw !== null && !/^\d+$/.test(limitRaw)) {
      throw new BridgeError(400, 'invalid_limit', 'limit 必须是 1–100 的整数。');
    }
    const includeSteps = url.searchParams.get('steps') === '1';
    const tasks = bridge.listTasks({
      sessionId: url.searchParams.get('sessionId') ?? undefined,
      status: url.searchParams.get('status') ?? undefined,
      limit: limitRaw === null ? 50 : Number(limitRaw),
    }).map(task => bridge.serializeTask(task, { includeSteps }));
    sendJson(response, 200, { tasks, count: tasks.length });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/tasks`) {
    const body = await readJsonBody(request, MAX_BODY_BYTES);
    const waitMs = parseWait(body.waitMs, 0);
    const { task, deduplicated } = bridge.submitTask(body);
    if (waitMs > 0) {
      const result = await waitWithoutClosedResponse(bridge, task.id, waitMs, response);
      if (result === null) return;
      if (result.disposed) {
        sendError(response, 503, 'bridge_disposed', '本地桥接正在停止，请稍后重新提交或查询任务。');
        return;
      }
      sendJson(response, result.done ? 200 : 202, {
        task: result.task,
        done: result.done,
        timedOut: result.timedOut,
        deduplicated,
      });
      return;
    }
    sendJson(response, deduplicated ? 200 : 202, {
      task: bridge.serializeTask(task, { includeSteps: true }),
      done: isTerminal(task.status),
      deduplicated,
    });
    return;
  }

  const waitMatch = /^\/v1\/tasks\/([A-Za-z0-9_-]+)\/wait$/.exec(pathname);
  if (method === 'GET' && waitMatch) {
    const task = bridge.getTask(waitMatch[1]);
    if (!task) throw new BridgeError(404, 'task_not_found', '找不到该任务。');
    const timeoutMs = parseTimeoutQuery(url.searchParams);
    const result = await waitWithoutClosedResponse(bridge, task.id, timeoutMs, response);
    if (result === null) return;
    if (result.disposed) {
      sendError(response, 503, 'bridge_disposed', '本地桥接正在停止，请稍后重试。');
      return;
    }
    sendJson(response, 200, result);
    return;
  }

  const taskMatch = /^\/v1\/tasks\/([A-Za-z0-9_-]+)$/.exec(pathname);
  if (method === 'GET' && taskMatch) {
    const task = bridge.getTask(taskMatch[1]);
    if (!task) throw new BridgeError(404, 'task_not_found', '找不到该任务。');
    sendJson(response, 200, { task: bridge.serializeTask(task, { includeSteps: true }) });
    return;
  }

  throw new BridgeError(404, 'not_found', '接口不存在。请查阅插件 README 或 docs/openapi.json。');
}

/**
 * Create the token-protected loopback HTTP server. Binding is always
 * 127.0.0.1; the token is compared in constant time and never logged.
 */
export function createApiServer(bridge) {
  const server = createServer((request, response) => {
    handle(request, response, bridge).catch(error => {
      if (error instanceof BridgeError) {
        sendError(response, error.status, error.code, error.message);
        return;
      }
      bridge.logger?.error?.('[dsh-local-bridge] HTTP API request failed:', error);
      sendError(response, 500, 'internal_error', '本地桥接服务内部错误。');
    });
  });
  // Long-poll wait requests can legitimately stay open for minutes.
  server.requestTimeout = 0;
  server.headersTimeout = 20_000;
  server.keepAliveTimeout = 5_000;

  return {
    server,
    listen() {
      return new Promise((resolve, reject) => {
        const onError = error => {
          server.off('listening', onListening);
          reject(error);
        };
        const onListening = () => {
          server.off('error', onError);
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(bridge.port, API_HOST);
      });
    },
    close() {
      return new Promise(resolve => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => resolve());
        // Open keep-alive and long-poll sockets must not stall plugin unload.
        server.closeAllConnections?.();
      });
    },
  };
}

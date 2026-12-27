import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalBridge } from '../src/bridge.js';

/** Minimal in-memory stand-in for the DSH agents service. */
export class FakeAgents {
  constructor() {
    this.map = new Map();
  }
  add(agent) {
    this.map.set(agent.id, agent);
    return agent;
  }
  remove(id) {
    const agent = this.map.get(id);
    this.map.delete(id);
    return agent;
  }
  get(id) {
    return this.map.get(id);
  }
  list() {
    return [...this.map.values()];
  }
}

export function createAgent(id, { title = 'Test session', origin, cwd = 'C:/work/demo' } = {}) {
  const session = {
    id,
    header: { id, createdAt: Date.now() - 1000, cwd, ...(origin ? { origin } : {}) },
    events: [],
    snapshotEvents() { return this.events; },
    append(type, data) {
      const event = { type, data, seq: this.events.length + 1, time: Date.now() };
      this.events.push(event);
      return event;
    },
  };
  const agent = {
    id,
    status: 'idle',
    session,
    inbox: { nextTurn: [], nextStep: [] },
    followups: [],
    followup(message) {
      this.followups.push(message);
      this.inbox.nextTurn.push(message);
    },
    cancel() {},
  };
  return agent;
}

/** Create a bridge on an ephemeral loopback port with a temp data dir. */
export async function makeBridge({ agents = new FakeAgents(), port = 0, dataDir, titleOf, now, historyLimit } = {}) {
  const dir = dataDir ?? mkdtempSync(join(tmpdir(), 'dsh-local-bridge-test-'));
  // The bridge rejects port 0 by design; pick a free port first.
  if (!port) port = await freePort();
  const bridge = new LocalBridge({
    agents,
    port,
    dataDir: dir,
    titleOf: titleOf ?? (session => `Title ${session.id}`),
    logger: { info() {}, warn() {}, error() {} },
    ...(now ? { now } : {}),
    ...(historyLimit ? { historyLimit } : {}),
  });
  bridge.ownsDir = !dataDir;
  await bridge.start();
  return bridge;
}

export function freePort() {
  return import('node:net').then(({ createServer }) => new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  }));
}

export async function cleanupBridge(bridge) {
  await bridge.dispose();
  if (bridge.ownsDir) rmSync(bridge.dataDir, { recursive: true, force: true });
}

/**
 * Simulate DSH committing a user message for the last followup, then a full
 * turn: optional tool call/result and a final assistant message.
 */
export function simulateTurn(bridge, agent, {
  text = 'All done.',
  tool = null,
  endReason = { kind: 'completed' },
} = {}) {
  const session = agent.session;
  const message = agent.inbox.nextTurn.shift();
  if (!message) throw new Error('no pending followup message to simulate');
  const turn = session.events.filter(event => event.type === 'turn/start').length + 1;
  emit(bridge, session, 'turn/start', { turn });
  emit(bridge, session, 'step/start', { turn, step: 1 });
  agent.status = 'running';
  emit(bridge, session, 'user/message', message, { surfaceOp: 'append' });
  if (tool) {
    emit(bridge, session, 'tool/call', {
      turn, step: 1, callId: tool.callId ?? 'call-1', name: tool.name ?? 'read_file', arguments: JSON.stringify(tool.arguments ?? { path: 'README.md' }),
    });
    emit(bridge, session, 'tool/result', {
      turn, step: 1,
      message: {
        id: 'tool-msg-1', role: 'tool', source: { kind: 'tool', callId: tool.callId ?? 'call-1' },
        content: [{ type: 'text', text: tool.output ?? 'file contents' }],
        ...(tool.error ? { isError: true } : {}),
      },
    });
  }
  emit(bridge, session, 'assistant/message', {
    turn, step: 1,
    message: { id: `assistant-${turn}`, role: 'assistant', source: { provider: 'test', model: 'test-model', kind: 'model' }, content: [{ type: 'text', text }] },
    stream: [],
  }, { surfaceOp: 'append' });
  emit(bridge, session, 'turn/end', { turn, reason: endReason });
  agent.status = 'idle';
  return message;
}

export function emit(bridge, session, type, data, extra) {
  const event = { type, data, seq: session.events.length + 1, time: Date.now(), ...(extra ?? {}) };
  session.events.push(event);
  bridge.onSessionEvent(session, event);
  return event;
}

export async function api(bridge, path, {
  method = 'GET', body, token = bridge.token, headers = {}, host,
} = {}) {
  const requestHeaders = {
    accept: 'application/json',
    ...(token !== null ? { authorization: `Bearer ${token}` } : {}),
    ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    ...(host ? { host } : {}),
    ...headers,
  };
  const response = await fetch(`http://127.0.0.1:${bridge.port}${path}`, {
    method,
    headers: requestHeaders,
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
  let data = null;
  const text = await response.text();
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: response.status, headers: response.headers, data };
}

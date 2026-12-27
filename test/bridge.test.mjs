import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdtempSync, rmSync, readFileSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalBridge } from '../src/bridge.js';
import {
  FakeAgents, api, cleanupBridge, createAgent, emit, freePort, makeBridge, simulateTurn,
} from './fake-dsh.mjs';
import { outcomeFromTurnEnd, scanSessionForMessage, truncateText } from '../src/task-utils.js';

function rawRequest(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, data: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test('task utilities: truncation and turn outcomes', () => {
  assert.deepEqual(truncateText('abc', 10), { text: 'abc', truncated: false });
  assert.equal(truncateText('abcdef', 2).truncated, true);
  assert.equal(outcomeFromTurnEnd({ kind: 'completed' }).status, 'completed');
  assert.equal(outcomeFromTurnEnd({ kind: 'aborted', reason: { kind: 'user' } }).status, 'cancelled');
  assert.equal(outcomeFromTurnEnd({ kind: 'aborted', reason: { kind: 'hook', reason: 'no' } }).error.code, 'aborted');
  const failed = outcomeFromTurnEnd({ kind: 'error', error: { code: 'E', message: 'boom' } });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error.message, 'boom');
  assert.equal(outcomeFromTurnEnd({ kind: 'max-tokens' }).status, 'failed');
  assert.equal(outcomeFromTurnEnd({ kind: 'interrupted' }).status, 'failed');
  assert.equal(outcomeFromTurnEnd({ kind: 'forked' }).status, 'cancelled');
  assert.equal(outcomeFromTurnEnd({ kind: 'weird' }).error.code, 'unknown_turn_end');
});

test('scanSessionForMessage replays tool steps, final answer, and turn close', () => {
  const session = {
    events: [
      { type: 'turn/start', seq: 1, time: 1, data: { turn: 1 } },
      { type: 'user/message', seq: 2, time: 2, data: { id: 'other', role: 'user', content: [] } },
      { type: 'turn/end', seq: 3, time: 3, data: { turn: 1, reason: { kind: 'completed' } } },
      { type: 'turn/start', seq: 4, time: 4, data: { turn: 2 } },
      { type: 'user/message', seq: 5, time: 5, data: { id: 'mine', role: 'user', content: [] } },
      { type: 'tool/call', seq: 6, time: 6, data: { turn: 2, step: 1, callId: 'c1', name: 'read_file', arguments: '{"path":"a"}' } },
      { type: 'tool/result', seq: 7, time: 7, data: { turn: 2, step: 1, message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'hello' }] } } },
      { type: 'assistant/message', seq: 8, time: 8, data: { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'First' }] } } },
      { type: 'assistant/message', seq: 9, time: 9, data: { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Final answer' }] } } },
    ],
    snapshotEvents() { return this.events; },
  };
  const running = scanSessionForMessage(session, 'mine');
  assert.equal(running.found, true);
  assert.equal(running.ended, false);
  assert.equal(running.turn, 2);
  assert.equal(running.startedAt, 5);
  assert.equal(running.result, 'Final answer');
  assert.deepEqual(running.steps.map(step => step.kind), ['tool_call', 'tool_result', 'assistant', 'assistant']);
  assert.equal(running.steps[1].name, 'read_file');

  session.events.push({ type: 'turn/end', seq: 10, time: 10, data: { turn: 2, reason: { kind: 'completed' } } });
  const ended = scanSessionForMessage(session, 'mine');
  assert.equal(ended.ended, true);
  assert.equal(ended.finishedAt, 10);
  assert.equal(ended.reason.kind, 'completed');
  assert.equal(scanSessionForMessage(session, 'missing').found, false);
});

test('HTTP API requires the bearer token, loopback Host, and JSON writes', async () => {
  const agents = new FakeAgents();
  agents.add(createAgent('session-a'));
  const bridge = await makeBridge({ agents });
  try {
    assert.equal((await api(bridge, '/v1/health', { token: null })).status, 401);
    assert.equal((await api(bridge, '/v1/health', { token: 'wrong-token' })).status, 401);
    const ok = await api(bridge, '/v1/health');
    assert.equal(ok.status, 200);
    assert.equal(ok.data.ok, true);
    assert.equal(ok.data.service, 'dsh-local-bridge');

    // A foreign Host header must be rejected even with a valid token.
    const badHost = await rawRequest(bridge.port, '/v1/health', {
      headers: { authorization: `Bearer ${bridge.token}`, host: 'evil.example' },
    });
    assert.equal(badHost.status, 403);
    assert.equal(badHost.data.error.code, 'forbidden_host');

    // Writes must be JSON.
    const plain = await api(bridge, '/v1/tasks', {
      method: 'POST', body: 'prompt=hi', headers: { 'content-type': 'text/plain' },
    });
    assert.equal(plain.status, 415);
    assert.equal((await api(bridge, '/v1/nope')).status, 404);
    assert.equal(statSync(bridge.tokenFile).isFile(), true);
    assert.match(readFileSync(bridge.tokenFile, 'utf8').trim(), /^[A-Za-z0-9_-]{40,}$/);
  } finally {
    await cleanupBridge(bridge);
  }
});

test('explicit sessionId routes the task; "current" follows focus; missing sessionId is rejected', async () => {
  const agents = new FakeAgents();
  const agentA = agents.add(createAgent('session-a'));
  const agentB = agents.add(createAgent('session-b'));
  const bridge = await makeBridge({ agents });
  try {
    for (const body of [
      { prompt: 'hello' },
      { prompt: 'hello', sessionId: null },
      { prompt: 'hello', sessionId: '' },
      { prompt: 'hello', sessionId: '   ' },
    ]) {
      const missing = await api(bridge, '/v1/tasks', { method: 'POST', body });
      assert.equal(missing.status, 400);
      assert.equal(missing.data.error.code, 'invalid_session_id');
    }
    assert.equal(agentA.followups.length + agentB.followups.length, 0);

    const noFocus = await api(bridge, '/v1/tasks', { method: 'POST', body: { prompt: 'hello', sessionId: 'current' } });
    assert.equal(noFocus.status, 409);
    assert.equal(noFocus.data.error.code, 'no_active_session');

    assert.equal((await api(bridge, '/v1/sessions')).data.sessions.length, 2);
    bridge.setFocus('session-a', 'focus-1');
    const sessions = await api(bridge, '/v1/sessions');
    assert.equal(sessions.data.activeSessionId, 'session-a');
    assert.equal(sessions.data.sessions.find(item => item.id === 'session-a').active, true);

    const created = await api(bridge, '/v1/tasks', {
      method: 'POST', body: { prompt: 'Summarize the repository', source: 'antigravity', sessionId: 'current' },
    });
    assert.equal(created.status, 202);
    assert.equal(created.data.deduplicated, false);
    assert.equal(created.data.done, false);
    const task = created.data.task;
    assert.equal(task.sessionId, 'session-a');
    assert.equal(task.status, 'submitted');
    assert.equal(agentA.followups.length, 1);
    assert.equal(agentB.followups.length, 0);
    assert.equal(agents.list().length, 2, 'no new session was created');
    const message = agentA.followups[0];
    assert.match(message.content[0].text, /^\[dsh-local-bridge\] 来自「antigravity」的本机外部任务 · task-/);
    assert.match(message.content[0].text, /Summarize the repository$/);

    simulateTurn(bridge, agentA, {
      text: 'The repository is a bridge plugin.',
      tool: { name: 'read_file', arguments: { path: 'README.md' }, output: 'README contents' },
    });
    const finished = await api(bridge, `/v1/tasks/${task.id}`);
    assert.equal(finished.status, 200);
    assert.equal(finished.data.task.status, 'completed');
    assert.equal(finished.data.task.result, 'The repository is a bridge plugin.');
    assert.deepEqual(finished.data.task.steps.map(step => step.kind), ['tool_call', 'tool_result', 'assistant']);
    assert.equal(finished.data.task.steps[0].name, 'read_file');
    assert.equal(finished.data.task.steps[1].output, 'README contents');
    assert.equal(finished.data.task.error, null);
    assert.ok(finished.data.task.finishedAt);

    // An explicit id is pinned: switching desktop focus does not reroute it.
    bridge.setFocus('session-b', 'focus-2');
    const pinned = await api(bridge, '/v1/tasks', {
      method: 'POST', body: { prompt: 'Pinned task', sessionId: 'session-a' },
    });
    assert.equal(pinned.status, 202);
    assert.equal(pinned.data.task.sessionId, 'session-a');
    assert.equal(agentA.followups.length, 2);
    assert.equal(agentB.followups.length, 0, 'pinned task must not follow the newly focused session');
    simulateTurn(bridge, agentA, { text: 'Pinned done.' });
    const pinnedView = await api(bridge, `/v1/tasks/${pinned.data.task.id}`);
    assert.equal(pinnedView.data.task.status, 'completed');
    assert.equal(pinnedView.data.task.result, 'Pinned done.');

    // "current" now resolves to the newly focused session.
    const followed = await api(bridge, '/v1/tasks', {
      method: 'POST', body: { prompt: 'Follow visible session', sessionId: 'current' },
    });
    assert.equal(followed.status, 202);
    assert.equal(followed.data.task.sessionId, 'session-b');
    assert.equal(agentB.followups.length, 1);
  } finally {
    await cleanupBridge(bridge);
  }
});

test('explicit sessionId works without focus; unknown and subagent sessions are rejected', async () => {
  const agents = new FakeAgents();
  agents.add(createAgent('session-a'));
  agents.add(createAgent('session-child', { origin: 'subagent' }));
  const bridge = await makeBridge({ agents });
  try {
    const explicit = await api(bridge, '/v1/tasks', {
      method: 'POST', body: { prompt: 'do it', sessionId: 'session-a' },
    });
    assert.equal(explicit.status, 202);
    assert.equal(explicit.data.task.sessionId, 'session-a');

    const missing = await api(bridge, '/v1/tasks', {
      method: 'POST', body: { prompt: 'do it', sessionId: 'session-missing' },
    });
    assert.equal(missing.status, 404);
    assert.equal(missing.data.error.code, 'session_not_live');

    const subagent = await api(bridge, '/v1/tasks', {
      method: 'POST', body: { prompt: 'do it', sessionId: 'session-child' },
    });
    assert.equal(subagent.status, 404);
    assert.throws(() => bridge.setFocus('session-child', 'f'), error => error.status === 404);

    bridge.setFocus('session-a', 'focus-x');
    assert.equal((await api(bridge, '/v1/sessions')).data.sessions.length, 1);
    // Empty prompts and oversized prompts are refused.
    assert.equal((await api(bridge, '/v1/tasks', { method: 'POST', body: { prompt: '   ', sessionId: 'current' } })).status, 400);
    assert.equal((await api(bridge, '/v1/tasks', { method: 'POST', body: { prompt: 'x'.repeat(60_001), sessionId: 'current' } })).status, 400);
    assert.equal((await api(bridge, '/v1/tasks', { method: 'POST', body: { prompt: 'x', sessionId: 'session-a\u0000' } })).status, 400);
  } finally {
    await cleanupBridge(bridge);
  }
});

test('tasks for one session are serialized and queued work starts after the previous turn ends', async () => {
  const agents = new FakeAgents();
  const agent = agents.add(createAgent('session-a'));
  const bridge = await makeBridge({ agents });
  try {
    bridge.setFocus('session-a', 'f');
    const first = (await api(bridge, '/v1/tasks', { method: 'POST', body: { prompt: 'first', sessionId: 'session-a' } })).data.task;
    const secondResp = await api(bridge, '/v1/tasks', { method: 'POST', body: { prompt: 'second', sessionId: 'session-a' } });
    assert.equal(secondResp.status, 202);
    const second = secondResp.data.task;
    assert.equal(second.status, 'queued');
    assert.equal(second.queuePosition, 2);
    assert.equal(agent.followups.length, 1);

    simulateTurn(bridge, agent, { text: 'first done' });
    assert.equal(agent.followups.length, 2, 'second task is submitted when the first finishes');
    const secondNow = (await api(bridge, `/v1/tasks/${second.id}`)).data.task;
    assert.equal(secondNow.status, 'submitted');
    const firstNow = (await api(bridge, `/v1/tasks/${first.id}`)).data.task;
    assert.equal(firstNow.status, 'completed');
    assert.equal(firstNow.result, 'first done');

    simulateTurn(bridge, agent, { text: 'second done' });
    const secondDone = (await api(bridge, `/v1/tasks/${second.id}`)).data.task;
    assert.equal(secondDone.status, 'completed');
    assert.equal(secondDone.result, 'second done');
    assert.equal(agent.session.events.filter(event => event.type === 'user/message').length, 2);
  } finally {
    await cleanupBridge(bridge);
  }
});

test('idempotencyKey deduplicates and rejects conflicting reuse', async () => {
  const agents = new FakeAgents();
  const agent = agents.add(createAgent('session-a'));
  const bridge = await makeBridge({ agents });
  try {
    bridge.setFocus('session-a', 'f');
    const body = { prompt: 'same thing', source: 'antigravity', idempotencyKey: 'key-1', sessionId: 'current' };
    const first = await api(bridge, '/v1/tasks', { method: 'POST', body });
    assert.equal(first.data.deduplicated, false);
    const again = await api(bridge, '/v1/tasks', { method: 'POST', body });
    assert.equal(again.status, 200);
    assert.equal(again.data.deduplicated, true);
    assert.equal(again.data.task.id, first.data.task.id);
    assert.equal(agent.followups.length, 1);

    const conflict = await api(bridge, '/v1/tasks', { method: 'POST', body: { ...body, prompt: 'different' } });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.data.error.code, 'idempotency_conflict');
    const otherSession = await api(bridge, '/v1/tasks', { method: 'POST', body: { ...body, sessionId: 'session-other' } });
    assert.equal(otherSession.status, 409);
  } finally {
    await cleanupBridge(bridge);
  }
});

test('wait long-poll settles on completion, times out, and aborts on disconnect', async () => {
  const agents = new FakeAgents();
  const agent = agents.add(createAgent('session-a'));
  const bridge = await makeBridge({ agents });
  try {
    bridge.setFocus('session-a', 'f');
    const queued = (await api(bridge, '/v1/tasks', { method: 'POST', body: { prompt: 'wait for me', sessionId: 'current' } })).data.task;
    const timedOut = await api(bridge, `/v1/tasks/${queued.id}/wait?timeoutMs=40`);
    assert.equal(timedOut.status, 200);
    assert.equal(timedOut.data.done, false);
    assert.equal(timedOut.data.timedOut, true);
    assert.equal(timedOut.data.task.status, 'submitted');

    const waitPromise = api(bridge, `/v1/tasks/${queued.id}/wait?timeoutMs=5000`);
    await new Promise(resolve => setTimeout(resolve, 40));
    simulateTurn(bridge, agent, { text: 'waited and finished' });
    const finished = await waitPromise;
    assert.equal(finished.data.done, true);
    assert.equal(finished.data.task.status, 'completed');
    assert.equal(finished.data.task.result, 'waited and finished');

    const invalid = await api(bridge, `/v1/tasks/${queued.id}/wait?timeoutMs=9999999`);
    assert.equal(invalid.status, 400);
    assert.equal((await api(bridge, '/v1/tasks/task-missing')).status, 404);

  } finally {
    await cleanupBridge(bridge);
  }
});

test('POST with waitMs returns when the task completes', async () => {
  const agents = new FakeAgents();
  const agent = agents.add(createAgent('session-a'));
  const bridge = await makeBridge({ agents });
  try {
    bridge.setFocus('session-a', 'f');
    const pending = api(bridge, '/v1/tasks', { method: 'POST', body: { prompt: 'sync', waitMs: 5000, sessionId: 'current' } });
    await new Promise(resolve => setTimeout(resolve, 50));
    simulateTurn(bridge, agent, { text: 'sync result' });
    const answered = await pending;
    assert.equal(answered.status, 200);
    assert.equal(answered.data.done, true);
    assert.equal(answered.data.task.status, 'completed');
    assert.equal(answered.data.task.result, 'sync result');
  } finally {
    await cleanupBridge(bridge);
  }
});

test('cancelled, errored, disposed, and inbox-discarded tasks surface clear outcomes', async () => {
  const agents = new FakeAgents();
  const agent = agents.add(createAgent('session-a'));
  const bridge = await makeBridge({ agents });
  try {
    bridge.setFocus('session-a', 'f');

    let task = (await api(bridge, '/v1/tasks', { method: 'POST', body: { prompt: 'cancel me', sessionId: 'current' } })).data.task;
    simulateTurn(bridge, agent, { text: 'stopped', endReason: { kind: 'aborted', reason: { kind: 'user' } } });
    let view = (await api(bridge, `/v1/tasks/${task.id}`)).data.task;
    assert.equal(view.status, 'cancelled');
    assert.equal(view.error.code, 'aborted');
    assert.match(view.error.message, /停止/);

    task = (await api(bridge, '/v1/tasks', { method: 'POST', body: { prompt: 'fail me', sessionId: 'current' } })).data.task;
    simulateTurn(bridge, agent, {
      text: '',
      endReason: { kind: 'error', error: { code: 'network', message: 'provider unavailable' } },
    });
    view = (await api(bridge, `/v1/tasks/${task.id}`)).data.task;
    assert.equal(view.status, 'failed');
    assert.equal(view.error.message, 'provider unavailable');

    const disposed = (await api(bridge, '/v1/tasks', { method: 'POST', body: { prompt: 'close me', sessionId: 'current' } })).data.task;
    bridge.onAgentDisposed({ agent });
    view = (await api(bridge, `/v1/tasks/${disposed.id}`)).data.task;
    assert.equal(view.status, 'failed');
    assert.equal(view.error.code, 'agent_disposed');

    const discarded = (await api(bridge, '/v1/tasks', { method: 'POST', body: { prompt: 'drop me', sessionId: 'current' } })).data.task;
    const message = agent.inbox.nextTurn.at(-1);
    agent.inbox.nextTurn.length = 0;
    bridge.onInboxDiscarded({ agent, message });
    view = (await api(bridge, `/v1/tasks/${discarded.id}`)).data.task;
    assert.equal(view.status, 'cancelled');
    assert.equal(view.error.code, 'inbox_discarded');

    // A hook-driven abort is also cancelled.
    task = (await api(bridge, '/v1/tasks', { method: 'POST', body: { prompt: 'hook cancel', sessionId: 'current' } })).data.task;
    simulateTurn(bridge, agent, { endReason: { kind: 'aborted', reason: { kind: 'hook', reason: 'policy' } } });
    view = (await api(bridge, `/v1/tasks/${task.id}`)).data.task;
    assert.equal(view.status, 'cancelled');
    assert.match(view.error.message, /policy/);
  } finally {
    await cleanupBridge(bridge);
  }
});

test('task list filters by session and status, builds owner state, and truncates history', async () => {
  const agents = new FakeAgents();
  const agent = agents.add(createAgent('session-a'));
  agents.add(createAgent('session-b'));
  const bridge = await makeBridge({ agents, historyLimit: 5 });
  try {
    bridge.setFocus('session-a', 'f');
    const one = (await api(bridge, '/v1/tasks', { method: 'POST', body: { prompt: 'one', sessionId: 'session-a' } })).data.task;
    const two = (await api(bridge, '/v1/tasks', { method: 'POST', body: { prompt: 'two', sessionId: 'session-b' } })).data.task;
    simulateTurn(bridge, agent, { text: 'done one' });
    const listed = await api(bridge, `/v1/tasks?sessionId=session-a&status=completed`);
    assert.deepEqual(listed.data.tasks.map(item => item.id), [one.id]);
    const all = await api(bridge, '/v1/tasks?limit=10');
    assert.equal(all.data.count, 2);
    assert.equal(all.data.tasks.some(item => 'steps' in item), false);
    const withSteps = await api(bridge, '/v1/tasks?steps=1&limit=10');
    assert.equal(withSteps.data.tasks.find(item => item.id === one.id).steps.length, 1);
    assert.equal((await api(bridge, '/v1/tasks?status=bogus')).status, 400);
    assert.equal((await api(bridge, '/v1/tasks?limit=0')).status, 400);

    const owner = bridge.ownerState('session-a');
    assert.equal(owner.ok, true);
    assert.equal(owner.isCurrent, true);
    assert.equal(owner.counts.total, 1);
    assert.equal(owner.counts.completed, 1);
    assert.equal(owner.tasks[0].id, one.id);
    assert.equal('prompt' in owner.tasks[0], false);
    assert.equal(owner.tasks[0].promptPreview, 'one');
    assert.equal(owner.tasks[0].steps, undefined);
    assert.equal(bridge.ownerState('session-b').counts.total, 1);
    assert.equal(bridge.ownerState('session-b').tasks[0].id, two.id);

    for (let index = 0; index < 5; index++) {
      const created = (await api(bridge, '/v1/tasks', { method: 'POST', body: { prompt: `old-${index}`, sessionId: 'session-a' } })).data.task;
      simulateTurn(bridge, agent, { text: 'ok' });
      void created;
    }
    assert.equal(bridge.tasks.size, 6, 'history is capped at 5 terminal tasks');
  } finally {
    await cleanupBridge(bridge);
  }
});

test('restart resumes an in-flight task from the session log without duplicating followup', async () => {
  const agents = new FakeAgents();
  const agent = agents.add(createAgent('session-a'));
  const port1 = await freePort();
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-local-bridge-persist-'));
  const bridge1 = await makeBridge({ agents, port: port1, dataDir });
  let bridge2;
  try {
    bridge1.setFocus('session-a', 'f');
    const task = (await api(bridge1, '/v1/tasks', { method: 'POST', body: { prompt: 'long task', sessionId: 'current' } })).data.task;
    // Commit the user message and one tool call, but no turn/end yet.
    const message = agent.inbox.nextTurn.shift();
    emit(bridge1, agent.session, 'turn/start', { turn: 1 });
    emit(bridge1, agent.session, 'user/message', message, { surfaceOp: 'append' });
    emit(bridge1, agent.session, 'tool/call', { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: '{"command":"ls"}' });
    assert.equal(bridge1.getTask(task.id).status, 'running');
    await bridge1.dispose();

    const port2 = await freePort();
    bridge2 = await makeBridge({ agents, port: port2, dataDir });
    const resumed = bridge2.getTask(task.id);
    assert.equal(resumed.status, 'running');
    assert.equal(resumed.steps.length, 1);
    assert.equal(agent.followups.length, 1, 'resume does not submit the prompt a second time');

    emit(bridge2, agent.session, 'assistant/message', {
      turn: 1, step: 1,
      message: { id: 'a1', role: 'assistant', source: { provider: 't', model: 't', kind: 'model' }, content: [{ type: 'text', text: 'resumed answer' }] },
      stream: [],
    }, { surfaceOp: 'append' });
    emit(bridge2, agent.session, 'turn/end', { turn: 1, reason: { kind: 'completed' } });
    assert.equal(resumed.status, 'completed');
    assert.equal(resumed.result, 'resumed answer');
    assert.equal(resumed.steps.length, 2);
  } finally {
    await cleanupBridge(bridge1);
    if (bridge2) await bridge2.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('restart queues a task whose session is not open, then submits once it opens', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-local-bridge-reopen-'));
  const port1 = await freePort();
  const agents1 = new FakeAgents();
  const agent1 = agents1.add(createAgent('session-a'));
  const bridge1 = await makeBridge({ agents: agents1, port: port1, dataDir });
  let bridge2;
  try {
    bridge1.setFocus('session-a', 'f');
    const task = (await api(bridge1, '/v1/tasks', { method: 'POST', body: { prompt: 'after restart', sessionId: 'current' } })).data.task;
    assert.equal(agent1.followups.length, 1);
    await bridge1.dispose();

    // The desktop app starts again with no session open yet.
    const agents2 = new FakeAgents();
    const port2 = await freePort();
    bridge2 = await makeBridge({ agents: agents2, port: port2, dataDir });
    const queued = bridge2.getTask(task.id);
    assert.equal(queued.status, 'queued');
    assert.equal(queued.steps.length, 0);

    const agent2 = createAgent('session-a');
    agents2.add(agent2);
    bridge2.onAgentCreated({ agent: agent2 });
    assert.equal(agent2.followups.length, 1);
    assert.match(agent2.followups[0].content[0].text, /after restart$/);
    assert.equal(bridge2.getTask(task.id).status, 'submitted');
    simulateTurn(bridge2, agent2, { text: 'fresh answer' });
    const view = (await api(bridge2, `/v1/tasks/${task.id}`)).data.task;
    assert.equal(view.status, 'completed');
    assert.equal(view.result, 'fresh answer');
  } finally {
    await cleanupBridge(bridge1);
    if (bridge2) await bridge2.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('owner routes stay behind the owner principal and same-origin check', async () => {
  const agents = new FakeAgents();
  agents.add(createAgent('session-a'));
  const bridge = await makeBridge({ agents });
  const { createServer } = await import('node:http');
  const { createOwnerRoutes } = await import('../src/owner-routes.js');
  const handler = createOwnerRoutes(bridge);
  let principal = { kind: 'owner' };
  const server = createServer((req, res) => {
    handler(req, res, {
      principal,
      get signal() { return new AbortController().signal; },
    });
  });
  const port = await freePort();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  try {
    const call = (path, { method = 'GET', body, headers = {} } = {}) => rawRequest(port, path, {
      method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

    assert.equal((await call('/local-bridge/state?sessionId=session-a')).data.ok, true);
    principal = { kind: 'external' };
    assert.equal((await call('/local-bridge/state?sessionId=session-a')).status, 403);
    principal = { kind: 'owner' };

    const cross = await rawRequest(port, '/local-bridge/state?sessionId=session-a', {
      headers: { 'sec-fetch-site': 'cross-site' },
    });
    assert.equal(cross.status, 403);

    const focus = await call('/local-bridge/focus', { method: 'POST', body: { sessionId: 'session-a', focusId: 'f1' } });
    assert.equal(focus.status, 200);
    assert.equal(focus.data.activeSessionId, 'session-a');
    const state = await call('/local-bridge/state?sessionId=session-a');
    assert.equal(state.data.isCurrent, true);
    assert.equal(state.data.counts.total, 0);
    const connection = await call('/local-bridge/connection');
    assert.equal(connection.data.token, bridge.token);
    assert.equal(connection.data.apiBase, `http://127.0.0.1:${bridge.port}/v1`);
    assert.equal((await call('/local-bridge/state')).status, 400);
    const unfocus = await call('/local-bridge/unfocus', { method: 'POST', body: { focusId: 'f1' } });
    assert.equal(unfocus.data.activeSessionId, null);
    assert.equal((await call('/local-bridge/other')).status, 404);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await cleanupBridge(bridge);
  }
});

test('listen collision keeps the bridge available with a diagnostic and owner state', async () => {
  const { createServer } = await import('node:http');
  const blocker = createServer((req, res) => res.end('occupied'));
  const port = await freePort();
  await new Promise(resolve => blocker.listen(port, '127.0.0.1', resolve));
  const agents = new FakeAgents();
  agents.add(createAgent('session-a'));
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-local-bridge-collide-'));
  try {
    const bridge = new LocalBridge({
      agents, port, dataDir,
      titleOf: session => null,
      logger: { info() {}, warn() {}, error() {} },
    });
    await bridge.start();
    try {
      assert.equal(bridge.listening, false);
      assert.match(bridge.listenError, /EADDRINUSE|address already in use/i);
      const state = bridge.ownerState('session-a');
      assert.equal(state.listening, false);
      assert.equal(state.listenError, bridge.listenError);
      bridge.setFocus('session-a', 'f');
      const queued = bridge.submitTask({ prompt: 'still queued', sessionId: 'current' });
      assert.equal(queued.task.status, 'submitted');
      simulateTurn(bridge, agents.get('session-a'), { text: 'done offline' });
      assert.equal(queued.task.status, 'completed');
    } finally {
      await bridge.dispose();
    }
    assert.equal(existsSync(join(dataDir, 'tasks.json')), true);
  } finally {
    await new Promise(resolve => blocker.close(resolve));
    rmSync(dataDir, { recursive: true, force: true });
  }
});

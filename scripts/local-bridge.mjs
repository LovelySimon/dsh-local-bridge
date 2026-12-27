#!/usr/bin/env node
/**
 * Small zero-dependency client for an external local assistant (for example
 * Antigravity). It only talks to the token-protected loopback API; it never
 * imports DSH internals and never needs a DSH desktop sign-in.
 *
 *   node scripts/local-bridge.mjs health
 *   node scripts/local-bridge.mjs sessions
 *   node scripts/local-bridge.mjs send --session <sessionId> --source antigravity --wait 180000 --prompt "请总结当前项目"
 *   node scripts/local-bridge.mjs send --session current --prompt "继续当前打开会话里的工作"
 *   node scripts/local-bridge.mjs status <taskId>
 *   node scripts/local-bridge.mjs wait <taskId> --timeout 180000
 *   node scripts/local-bridge.mjs tasks --limit 10
 */
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_API = 'http://127.0.0.1:48761/v1';
const MAX_WAIT_MS = 300_000;

function usage() {
  console.log([
    'Usage: node scripts/local-bridge.mjs <command> [options]',
    '',
    'Commands:',
    '  health',
    '  sessions',
    '  send --session <sessionId|current> --prompt <text> [--source <name>] [--idempotency-key <key>] [--wait <ms>]',
    '  status <taskId>',
    '  wait <taskId> [--timeout <ms>]',
    '  tasks [--session <id>] [--status <status>] [--limit <n>] [--steps]',
    '',
    'Environment:',
    '  DSH_LOCAL_BRIDGE_URL    API base URL (default http://127.0.0.1:48761/v1)',
    '  DSH_LOCAL_BRIDGE_TOKEN  Bearer token (default: read from data/token beside this package)',
    '  DSH_LOCAL_BRIDGE_DATA   Directory containing the token file',
    '  Output: human-readable by default; set --json for raw JSON.',
  ].join('\n'));
}

function parseArgs(argv) {
  const positional = [];
  const options = {};
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--json') options.json = true;
    else if (arg === '--steps') options.steps = true;
    else if (arg === '-h' || arg === '--help') options.help = true;
    else if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for --${key}`);
      options[key] = value;
      index++;
    } else positional.push(arg);
  }
  return { positional, options };
}

function readToken() {
  const fromEnv = process.env.DSH_LOCAL_BRIDGE_TOKEN;
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  const dataDir = process.env.DSH_LOCAL_BRIDGE_DATA
    ? resolve(process.env.DSH_LOCAL_BRIDGE_DATA)
    : join(PACKAGE_DIR, 'data');
  const tokenFile = join(dataDir, 'token');
  if (!existsSync(tokenFile)) {
    throw new Error(`Token file not found: ${tokenFile}. Open the DSH desktop panel「本机会话桥接」or set DSH_LOCAL_BRIDGE_TOKEN.`);
  }
  const token = readFileSync(tokenFile, 'utf8').trim();
  if (!token) throw new Error(`Token file is empty: ${tokenFile}`);
  return token;
}

function integer(value, name, min, max) {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(String(value))) throw new Error(`--${name} must be an integer from ${min} to ${max}`);
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    throw new Error(`--${name} must be an integer from ${min} to ${max}`);
  }
  return number;
}

async function call(method, path, body, timeoutMs = 15_000) {
  const base = (process.env.DSH_LOCAL_BRIDGE_URL || DEFAULT_API).replace(/\/+$/, '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${readToken()}`,
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    let data = null;
    try { data = await response.json(); } catch { /* reported below */ }
    if (!response.ok) {
      const message = data?.error?.message || data?.detail || response.statusText || 'request failed';
      const error = new Error(`HTTP ${response.status}: ${message}`);
      error.status = response.status;
      error.code = data?.error?.code;
      throw error;
    }
    return data;
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw new Error(`Request timed out after ${timeoutMs} ms. The task may still be running; check its status before retrying.`);
    }
    if (error?.cause?.code === 'ECONNREFUSED') {
      throw new Error(`Cannot reach ${base}. Is the DSH desktop app open with the Local session bridge enabled?`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function printTask(task, { showSteps = false } = {}) {
  if (!task) { console.log('(no task)'); return; }
  console.log(`task ${task.id}`);
  console.log(`status   ${task.status}${task.queuePosition ? ` (queue #${task.queuePosition})` : ''}`);
  console.log(`session  ${task.sessionId}${task.sessionTitle ? ` — ${task.sessionTitle}` : ''}`);
  console.log(`source   ${task.source}`);
  if (task.prompt) console.log(`prompt   ${task.prompt.length > 200 ? `${task.prompt.slice(0, 200)}…` : task.prompt}`);
  if (task.error?.message) console.log(`error    ${task.error.code}: ${task.error.message}`);
  if (showSteps && Array.isArray(task.steps)) {
    console.log(`steps    ${task.steps.length}${task.stepsOmitted ? ` (+${task.stepsOmitted} omitted)` : ''}`);
    for (const [index, step] of task.steps.entries()) {
      if (step.kind === 'assistant') console.log(`  ${index + 1}. assistant: ${String(step.text).slice(0, 300).replace(/\s+/g, ' ')}`);
      else if (step.kind === 'tool_call') console.log(`  ${index + 1}. tool call ${step.name}: ${String(step.arguments).slice(0, 200).replace(/\s+/g, ' ')}`);
      else if (step.kind === 'tool_result') console.log(`  ${index + 1}. tool result ${step.name}${step.isError ? ' (error)' : ''}: ${String(step.output).slice(0, 200).replace(/\s+/g, ' ')}`);
    }
  }
  if (task.result) {
    console.log('--- result ---');
    console.log(task.result);
    if (task.resultTruncated) console.log('… [truncated]');
  }
}

async function main() {
  const { positional, options } = parseArgs(process.argv.slice(2));
  const command = positional[0] || 'help';
  if (options.help || command === 'help') { usage(); return; }

  if (command === 'health') {
    const data = await call('GET', '/health');
    if (options.json) return console.log(JSON.stringify(data, null, 2));
    console.log(`ok ${data.ok} · ${data.service} ${data.version} · ${data.now}`);
    return;
  }

  if (command === 'sessions') {
    const data = await call('GET', '/sessions');
    if (options.json) return console.log(JSON.stringify(data, null, 2));
    if (!data.sessions?.length) { console.log('No live desktop sessions.'); return; }
    for (const session of data.sessions) {
      console.log(`${session.id}${session.active ? '  ← current bridge target' : ''}`);
      if (session.title) console.log(`  title: ${session.title}`);
      if (session.cwd) console.log(`  cwd:   ${session.cwd}`);
    }
    return;
  }

  if (command === 'send') {
    if (!options.prompt) throw new Error('send requires --prompt <text>');
    if (!options.session) {
      throw new Error('send requires --session <sessionId|current>. Run `sessions` to list live session ids.');
    }
    const waitMs = integer(options.wait, 'wait', 0, MAX_WAIT_MS);
    const body = { prompt: options.prompt, source: options.source || 'external', sessionId: options.session };
    if (options['idempotency-key']) body.idempotencyKey = options['idempotency-key'];
    if (waitMs !== undefined) body.waitMs = waitMs;
    const timeout = waitMs ? waitMs + 15_000 : 20_000;
    const data = await call('POST', '/tasks', body, timeout);
    if (options.json) return console.log(JSON.stringify(data, null, 2));
    if (data.deduplicated) console.log('(deduplicated: reused existing task with the same idempotency key)');
    if (waitMs && data.done) return printTask(data.task, { showSteps: true });
    if (waitMs && !data.done) {
      console.log('Task is still running after the wait; it continues in the DSH session.');
      return printTask(data.task, { showSteps: true });
    }
    console.log('Task queued. Use `wait`/`status` to follow it, or watch the DSH conversation.');
    return printTask(data.task, { showSteps: options.steps });
  }

  if (command === 'status') {
    const taskId = positional[1];
    if (!taskId) throw new Error('status requires a taskId');
    const data = await call('GET', `/tasks/${encodeURIComponent(taskId)}`);
    if (options.json) return console.log(JSON.stringify(data, null, 2));
    return printTask(data.task, { showSteps: true });
  }

  if (command === 'wait') {
    const taskId = positional[1];
    if (!taskId) throw new Error('wait requires a taskId');
    const timeoutMs = integer(options.timeout, 'timeout', 0, MAX_WAIT_MS) ?? 180_000;
    const data = await call('GET', `/tasks/${encodeURIComponent(taskId)}/wait?timeoutMs=${timeoutMs}`, undefined, timeoutMs + 15_000);
    if (options.json) return console.log(JSON.stringify(data, null, 2));
    printTask(data.task, { showSteps: true });
    if (!data.done) console.log('(not finished yet; poll status/wait again)');
    return;
  }

  if (command === 'tasks') {
    const query = new URLSearchParams();
    if (options.session) query.set('sessionId', options.session);
    if (options.status) query.set('status', options.status);
    const limit = integer(options.limit, 'limit', 1, 100);
    if (limit !== undefined) query.set('limit', String(limit));
    if (options.steps) query.set('steps', '1');
    const data = await call('GET', `/tasks${query.size ? `?${query}` : ''}`);
    if (options.json) return console.log(JSON.stringify(data, null, 2));
    if (!data.tasks?.length) { console.log('No matching tasks.'); return; }
    for (const task of data.tasks) {
      console.log(`${task.id}  ${task.status.padEnd(9)}  ${task.source.padEnd(12)}  ${task.createdAt}  ${task.prompt ? task.prompt.replace(/\s+/g, ' ').slice(0, 60) : ''}`);
    }
    return;
  }

  throw new Error(`Unknown command: ${command}. Run with --help for usage.`);
}

main().catch(error => {
  console.error(error?.message || String(error));
  process.exitCode = 1;
});

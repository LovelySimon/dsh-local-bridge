import {
  ARGUMENTS_CHARS,
  MAX_STEPS,
  RESULT_CHARS,
  STEP_TEXT_CHARS,
  TERMINAL_STATUSES,
} from './constants.js';

export function isTerminal(status) {
  return TERMINAL_STATUSES.has(status);
}

export function truncateText(value, max) {
  const text = String(value ?? '');
  if (text.length <= max) return { text, truncated: false };
  return { text: `${text.slice(0, max)}\n… [truncated]`, truncated: true };
}

function textBlocks(content, { placeholders = false } = {}) {
  if (!Array.isArray(content)) return '';
  const pieces = [];
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') pieces.push(block.text);
    else if (placeholders && block?.type === 'image') pieces.push('[image]');
    else if (placeholders && block?.type === 'file') pieces.push(`[file: ${block.attachment?.name ?? 'attachment'}]`);
  }
  return pieces.join('\n');
}

export function assistantText(content) {
  return textBlocks(content).trim();
}

export function toolResultText(content) {
  return textBlocks(content, { placeholders: true }).trim();
}

/**
 * Convert one durable session event into a compact public step. Returns the
 * latest full assistant text separately so callers can keep a final answer.
 */
export function taskEventUpdate(event, steps) {
  if (!event || typeof event !== 'object') return null;
  if (event.type === 'assistant/message') {
    const full = assistantText(event.data?.message?.content);
    if (!full) return null;
    const stepText = truncateText(full, STEP_TEXT_CHARS);
    const result = truncateText(full, RESULT_CHARS);
    return {
      step: {
        kind: 'assistant',
        seq: event.seq,
        time: event.time,
        text: stepText.text,
        ...(stepText.truncated ? { truncated: true } : {}),
      },
      result: result.text,
      ...(result.truncated ? { resultTruncated: true } : {}),
    };
  }
  if (event.type === 'tool/call') {
    const args = truncateText(String(event.data?.arguments ?? ''), ARGUMENTS_CHARS);
    return {
      step: {
        kind: 'tool_call',
        seq: event.seq,
        time: event.time,
        callId: event.data?.callId ?? null,
        name: event.data?.name ?? 'tool',
        arguments: args.text,
        ...(args.truncated ? { truncated: true } : {}),
      },
    };
  }
  if (event.type === 'tool/result') {
    const callId = event.data?.message?.toolCallId ?? null;
    const prior = callId === null ? undefined : [...steps].reverse().find(step => step.kind === 'tool_call' && step.callId === callId);
    const output = truncateText(toolResultText(event.data?.message?.content), STEP_TEXT_CHARS);
    const isError = event.data?.message?.isError === true || event.data?.error != null;
    return {
      step: {
        kind: 'tool_result',
        seq: event.seq,
        time: event.time,
        callId,
        name: prior?.name ?? 'tool',
        output: output.text,
        isError,
        ...(output.truncated ? { truncated: true } : {}),
      },
    };
  }
  return null;
}

export function pushStep(task, step) {
  if (!Array.isArray(task.steps)) task.steps = [];
  if (task.steps.length >= MAX_STEPS) {
    task.stepsOmitted = (task.stepsOmitted ?? 0) + 1;
    return false;
  }
  task.steps.push(step);
  return true;
}

export function outcomeFromTurnEnd(reason) {
  switch (reason?.kind) {
    case 'completed':
      return { status: 'completed' };
    case 'aborted': {
      const cause = reason.reason?.kind === 'user'
        ? '用户停止了任务。'
        : reason.reason?.kind === 'disposed'
          ? '会话在任务执行期间被关闭。'
          : reason.reason?.kind === 'hook'
            ? `扩展中止了任务${reason.reason?.reason ? `：${reason.reason.reason}` : '。'}`
            : '任务被中止。';
      return { status: 'cancelled', error: { code: 'aborted', message: cause } };
    }
    case 'error':
      return {
        status: 'failed',
        error: {
          code: String(reason.error?.code ?? 'model_error'),
          message: String(reason.error?.message ?? '模型请求失败。'),
        },
      };
    case 'max-tokens':
      return { status: 'failed', error: { code: 'max_tokens', message: '模型达到输出上限，任务未完整结束。' } };
    case 'blocked':
      return { status: 'failed', error: { code: 'blocked', message: '任务被停止策略阻止。' } };
    case 'interrupted':
      return { status: 'failed', error: { code: 'interrupted', message: '任务被中断。' } };
    case 'forked':
      return { status: 'cancelled', error: { code: 'forked', message: '任务所在回合被分叉，未在本会话完成。' } };
    default:
      return {
        status: 'failed',
        error: { code: 'unknown_turn_end', message: `任务以未知原因结束：${String(reason?.kind ?? 'unknown')}` },
      };
  }
}

export function inboxHasMessage(agent, messageId) {
  try {
    const inbox = agent?.inbox;
    if (!inbox) return false;
    return [...(inbox.nextTurn ?? []), ...(inbox.nextStep ?? [])].some(message => message?.id === messageId);
  } catch {
    return false;
  }
}

/**
 * Replay a live session log for one bridge message. The bridge's followup is
 * the sole ordinary message of its turn, so the first turn/end after the
 * matching user/message closes this task.
 */
export function scanSessionForMessage(session, messageId) {
  let events;
  try {
    events = session?.snapshotEvents?.() ?? [];
  } catch {
    return { found: false, pending: false };
  }
  let openTurn = null;
  let startIndex = -1;
  for (let index = 0; index < events.length; index++) {
    const event = events[index];
    if (event.type === 'turn/start') openTurn = event.data?.turn ?? openTurn;
    if (event.type === 'user/message' && event.data?.id === messageId) {
      startIndex = index;
      break;
    }
  }
  if (startIndex < 0) return { found: false, pending: false };

  const startEvent = events[startIndex];
  const taskTurn = openTurn;
  let result = null;
  let resultTruncated = false;
  let stepsOmitted = 0;
  const steps = [];
  let ended = false;
  let finishedAt = null;
  let finalTurn = taskTurn;
  let reason = null;

  for (let index = startIndex + 1; index < events.length; index++) {
    const event = events[index];
    if (event.type === 'turn/start') finalTurn = event.data?.turn ?? finalTurn;
    if (event.type === 'turn/end') {
      if (taskTurn === null || event.data?.turn === taskTurn || event.data?.turn === finalTurn) {
        ended = true;
        finishedAt = event.time;
        finalTurn = event.data?.turn ?? finalTurn;
        reason = event.data?.reason ?? null;
        break;
      }
      continue;
    }
    const update = taskEventUpdate(event, steps);
    if (!update) continue;
    if (update.result !== undefined) {
      result = update.result;
      resultTruncated = update.resultTruncated === true;
    }
    if (!update.step) continue;
    if (steps.length >= MAX_STEPS) {
      stepsOmitted++;
      continue;
    }
    steps.push(update.step);
  }

  return {
    found: true,
    pending: false,
    turn: finalTurn,
    startedAt: startEvent.time,
    steps,
    stepsOmitted,
    result,
    resultTruncated,
    ended,
    finishedAt,
    reason,
  };
}

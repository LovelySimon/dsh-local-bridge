import { BridgeError } from './errors.js';

const BASE_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

export function sendJson(response, status, payload) {
  if (response.destroyed || response.writableEnded) return;
  const body = Buffer.from(JSON.stringify(payload));
  response.writeHead(status, {
    ...BASE_HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
  });
  response.end(body);
}

export function sendError(response, status, code, message) {
  sendJson(response, status, { error: { code, message } });
}

/** Read a bounded JSON object request body. Rejects non-JSON writes. */
export async function readJsonBody(request, limit) {
  const contentType = request.headers['content-type'];
  if (typeof contentType !== 'string' || !/^application\/json(?:\s*;|$)/i.test(contentType)) {
    throw new BridgeError(415, 'unsupported_media_type', '请求必须使用 Content-Type: application/json。');
  }
  const declared = Number(request.headers['content-length']);
  if (Number.isFinite(declared) && declared > limit) {
    throw new BridgeError(413, 'payload_too_large', `请求体不能超过 ${limit} 字节。`);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new BridgeError(413, 'payload_too_large', `请求体不能超过 ${limit} 字节。`);
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks, size).toString('utf8').trim();
  if (!text) throw new BridgeError(400, 'invalid_json', '请求体必须是 JSON 对象。');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new BridgeError(400, 'invalid_json', '请求体不是有效的 JSON。');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new BridgeError(400, 'invalid_json', '请求体必须是 JSON 对象。');
  }
  return parsed;
}

export function isJsonContentType(request) {
  const value = request.headers['content-type'];
  return typeof value === 'string' && /^application\/json(?:\s*;|$)/i.test(value);
}

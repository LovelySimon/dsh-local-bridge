import { API_HOST, MAX_BODY_BYTES, OWNER_ROUTE_PREFIX } from './constants.js';
import { BridgeError } from './errors.js';
import { readJsonBody, sendError, sendJson } from './http-utils.js';

function parseRawRequest(request) {
  const rawUrl = request.url ?? '/';
  const question = rawUrl.indexOf('?');
  const pathname = question < 0 ? rawUrl : rawUrl.slice(0, question);
  const search = question < 0 ? '' : rawUrl.slice(question + 1);
  return { pathname, parameters: new URLSearchParams(search) };
}

function isLoopback(request) {
  const address = request.socket?.remoteAddress ?? '';
  return address === '127.0.0.1' || address === '::ffff:127.0.0.1' || address === '::1';
}

function isCrossSite(request) {
  return String(request.headers['sec-fetch-site'] ?? '').toLowerCase() === 'cross-site';
}

async function handle(request, response, bridge) {
  // This half of the plugin serves the desktop page, not external assistants.
  // It stays behind DSH's own authenticated Web server and owner principal.
  if (!isLoopback(request) || isCrossSite(request)) {
    sendError(response, 403, 'forbidden', '此桌面端接口只允许 DSH 本机所有者访问。');
    return;
  }

  const { pathname, parameters } = parseRawRequest(request);
  const prefix = `${OWNER_ROUTE_PREFIX}/`;
  if (!pathname.startsWith(prefix)) {
    sendError(response, 404, 'not_found', '接口不存在。');
    return;
  }
  const route = pathname.slice(prefix.length);
  const method = request.method ?? 'GET';

  if (method === 'GET' && route === 'state') {
    const sessionId = parameters.get('sessionId');
    if (!sessionId) throw new BridgeError(400, 'invalid_session_id', '缺少 sessionId。');
    sendJson(response, 200, bridge.ownerState(sessionId));
    return;
  }

  if (method === 'GET' && route === 'connection') {
    sendJson(response, 200, bridge.connectionInfo());
    return;
  }

  if (method === 'POST' && route === 'focus') {
    const body = await readJsonBody(request, MAX_BODY_BYTES);
    const focus = bridge.setFocus(body.sessionId, body.focusId);
    sendJson(response, 200, { ok: true, activeSessionId: focus.sessionId });
    return;
  }

  if (method === 'POST' && route === 'unfocus') {
    const body = await readJsonBody(request, MAX_BODY_BYTES);
    if (typeof body.focusId !== 'string') throw new BridgeError(400, 'invalid_focus_id', '缺少 focusId。');
    bridge.clearFocus(body.focusId);
    sendJson(response, 200, { ok: true, activeSessionId: bridge.resolveActiveSessionId() });
    return;
  }

  sendError(response, 404, 'not_found', '接口不存在。');
}

/**
 * Same-origin routes consumed only by the plugin's own DSH Client panel.
 * `auth: 'required'` on the route plus DSH's peer parameter limits reads of
 * task status and the bridge token to the authenticated DSH owner.
 */
export function createOwnerRoutes(bridge) {
  return (request, response, peer) => {
    if (peer?.principal?.kind !== 'owner') {
      sendError(response, 403, 'forbidden', '此桌面端接口只允许 DSH 本机所有者访问。');
      return;
    }
    handle(request, response, bridge).catch(error => {
      if (error instanceof BridgeError) {
        sendError(response, error.status, error.code, error.message);
        return;
      }
      bridge.logger?.error?.('[dsh-local-bridge] owner UI request failed:', error);
      sendError(response, 500, 'internal_error', '本地桥接服务内部错误。');
    });
  };
}

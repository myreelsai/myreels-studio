import { CODES, canvasError, diag } from '../core/errors.js';

/**
 * Socket.IO realtime client for /realtime/canvas (the ONLY module importing socket.io-client).
 *
 * Protocol (verified against backend CanvasRealtimeService.ts):
 *   handshake: auth { apiKey, token, clientId }  (prod gateway host: apiKey='' -> nginx injects X-API-Key)
 *   C->S: canvas:join { canvas_id, supports_snapshot_ack:true, client_id, name }
 *         canvas:snapshot_request / canvas:snapshot_ack { canvas_id }
 *         canvas:op { canvas_id, client_seq, op }
 *         canvas:flush { canvas_id }
 *   S->C: canvas:joined { canvas_id, members, revision, snapshot_required, permission, collaboration_mode, watermark }
 *         canvas:snapshot { canvas_id, revision, canvas_data, source, watermark }
 *         canvas:op { canvas_id, client_id, connection_id, user_id, client_seq, server_seq, op }
 *         canvas:flushed { canvas_id, revision }   (async platform job broadcasts to whole room)
 *         canvas:error { code, message }
 *
 * A connection is short-lived: join -> (snapshot+ack) -> op -> wait own echo -> flush -> wait flushed(rev>base) -> disconnect.
 * The caller must REST-read back to verify persistence after this returns.
 */

const RW = { UNAVAILABLE: 'realtime_unavailable' };

export function mapRealtimeCode(code, message = '') {
  const c = String(code || '').trim();
  const m = String(message || '');
  const mk = (codeNum, msg, reason, extra = {}) => {
    const e = canvasError(codeNum, msg, { stage: 'realtime', reason, diagnostics: [diag(c ? `canvas:error ${c}${m ? `: ${m}` : ''}` : m)] });
    e.realtimeCode = c;
    Object.assign(e, extra);
    return e;
  };
  switch (c) {
    case 'REALTIME_DISABLED':
      return mk(CODES.BLOCKED, '实时协作被租户关闭（REALTIME_DISABLED）', 'realtime_disabled', { fallbackAllowed: true });
    case 'FORBIDDEN':
      return mk(CODES.BLOCKED, '实时房间为只读或无权限（FORBIDDEN）', 'realtime_forbidden');
    case 'SUBACCOUNT_CANVAS_PROJECT_READONLY':
      return mk(CODES.BLOCKED, '子账号对该画布只读（SUBACCOUNT_CANVAS_PROJECT_READONLY）', 'subaccount_readonly');
    case 'SUBACCOUNT_CANVAS_PROJECT_FORBIDDEN':
      return mk(CODES.BLOCKED, '子账号无权访问该画布（SUBACCOUNT_CANVAS_PROJECT_FORBIDDEN）', 'subaccount_canvas_forbidden');
    case 'SUBACCOUNT_SESSION_REVOKED':
      return mk(CODES.NEEDS_LOGIN, '子账号会话已失效（SUBACCOUNT_SESSION_REVOKED）', 'subaccount_session_revoked');
    case 'ROOM_FULL':
      return mk(CODES.BLOCKED, '画布实时房间已满（ROOM_FULL，最多 15 人）', 'realtime_room_full');
    case 'RATE_LIMITED':
      return mk(CODES.BLOCKED, '实时 op 超限流（RATE_LIMITED）', 'realtime_rate_limited');
    case 'UNAUTHORIZED':
    case 'INVALID_API_KEY':
    case 'INVALID_OAUTH_TOKEN':
    case 'OAUTH_VALIDATION_FAILED':
    case 'AUTHENTICATION_ERROR':
      return mk(CODES.BLOCKED, `实时鉴权失败（${c || 'UNAUTHORIZED'}）`, 'realtime_unauthorized');
    case 'SNAPSHOT_REQUIRED_BEFORE_REMOVE':
      return mk(CODES.BLOCKED, '未完成初始快照同步就发送了 remove（SNAPSHOT_REQUIRED_BEFORE_REMOVE）', 'realtime_snapshot_required');
    case 'SNAPSHOT_FAILED':
      return mk(CODES.UNKNOWN, '服务端下发初始快照失败（SNAPSHOT_FAILED）', 'realtime_snapshot_failed');
    case 'FLUSH_FAILED':
      return mk(CODES.UNKNOWN, '服务端 flush 失败（FLUSH_FAILED）', 'realtime_flush_failed');
    case 'JOIN_FAILED':
    case 'OP_HANDLER_ERROR':
      return mk(CODES.UNKNOWN, `实时处理失败（${c}）${m ? `: ${m}` : ''}`, RW.UNAVAILABLE);
    case 'NOT_JOINED':
    case 'INVALID_CANVAS_ID':
    case 'INVALID_OP':
      return mk(CODES.INVALID_INPUT, `实时请求无效（${c}）${m ? `: ${m}` : ''}`, 'realtime_invalid');
    default:
      return mk(CODES.UNKNOWN, `实时错误（${c || 'unknown'}）${m ? `: ${m}` : ''}`, RW.UNAVAILABLE);
  }
}

function mapConnectError(err) {
  const msg = String(err?.message || err || 'connect_error');
  const codeMatch = msg.match(/^(UNAUTHORIZED|INVALID_API_KEY|INVALID_OAUTH_TOKEN|OAUTH_VALIDATION_FAILED|REALTIME_DISABLED|AUTHENTICATION_ERROR)\b/);
  if (codeMatch) return mapRealtimeCode(codeMatch[1], msg);
  return canvasError(CODES.UNKNOWN, `实时连接失败：${msg}`, { stage: 'realtime', reason: RW.UNAVAILABLE, diagnostics: [diag(msg)] });
}

const defaultTimeouts = {
  joinTimeoutMs: 8000,
  snapshotTimeoutMs: 8000,
  opEchoTimeoutMs: 5000,
  flushTimeoutMs: 30000,
  connectTimeoutMs: 10000,
};

function makeWaiters(socket) {
  function waitFor(event, { predicate = () => true, timeoutMs = 8000, label = event, reason = 'realtime_timeout' } = {}) {
    return new Promise((resolve, reject) => {
      let timer = null;
      const onEvt = (payload) => {
        let ok = false;
        try { ok = predicate(payload); } catch { ok = false; }
        if (!ok) return;
        cleanup();
        resolve(payload);
      };
      const onErr = (payload) => {
        cleanup();
        reject(mapRealtimeCode(payload?.code, payload?.message));
      };
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        socket.off(event, onEvt);
        socket.off('canvas:error', onErr);
      };
      timer = setTimeout(() => {
        cleanup();
        reject(canvasError(CODES.UNKNOWN, `实时 ${label} 超时（${timeoutMs}ms）`, { stage: 'realtime', reason }));
      }, timeoutMs);
      socket.on(event, onEvt);
      socket.on('canvas:error', onErr);
    });
  }
  return waitFor;
}

/**
 * @param {object} p
 * @param {string} p.base realtime base URL (https://api.myreels.tv / https://ws.myreels.ai or custom)
 * @param {string} p.token OAuth access token
 * @param {string} p.apiKey publicApiKey (sent only when not a gateway host)
 * @param {boolean} p.gatewayHost true for api.myreels.tv / ws.myreels.ai (nginx injects X-API-Key)
 */
export async function runRealtimeWrite({
  base, token, apiKey = '', gatewayHost = false, canvasId, ops, clientId, name = 'myreels-agent',
  timeouts = {}, logger = () => {},
}) {
  const t = { ...defaultTimeouts, ...(timeouts || {}) };
  if (typeof ops === 'undefined' || ops === null) {
    return { delivery: 'realtime', live: true, flushed: false, noChange: true, revision: 0 };
  }
  let io;
  try {
    ({ io } = await import('socket.io-client'));
  } catch (error) {
    throw canvasError(CODES.UNKNOWN, '实时客户端不可用：未安装 socket.io-client', {
      stage: 'realtime',
      reason: RW.UNAVAILABLE,
      diagnostics: [diag(String(error?.message || error), '在插件目录执行 npm install socket.io-client 后重试')],
    });
  }
  const cid = String(clientId || `myreels-agent-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`);
  const socket = io(base, {
    path: '/realtime/canvas',
    transports: ['websocket'],
    reconnection: false,
    timeout: t.connectTimeoutMs,
    forceNew: true,
    auth: (cb) => cb({ apiKey: gatewayHost ? '' : String(apiKey || ''), token: String(token || ''), clientId: cid }),
  });

  const waitFor = makeWaiters(socket);
  const started = Date.now();
  try {
    // 1. connect
    await new Promise((resolve, reject) => {
      let timer = null;
      const onConnect = () => { cleanup(); resolve(); };
      const onErr = (err) => { cleanup(); reject(mapConnectError(err)); };
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        socket.off('connect', onConnect);
        socket.off('connect_error', onErr);
      };
      timer = setTimeout(() => { cleanup(); reject(canvasError(CODES.UNKNOWN, `实时连接超时（${t.connectTimeoutMs}ms）`, { stage: 'realtime', reason: RW.UNAVAILABLE })); }, t.connectTimeoutMs);
      socket.on('connect', onConnect);
      socket.on('connect_error', onErr);
    });

    // 2. join
    const joinedP = waitFor('canvas:joined', {
      predicate: (p) => Number(p?.canvas_id) === Number(canvasId),
      timeoutMs: t.joinTimeoutMs,
      label: 'join 响应',
    });
    socket.emit('canvas:join', { canvas_id: Number(canvasId), supports_snapshot_ack: true, client_id: cid, name });
    const joined = await joinedP;
    if (joined?.permission !== 'edit') {
      throw canvasError(CODES.BLOCKED, `实时房间权限为 ${joined?.permission || 'read'}（只读），不能写入`, { stage: 'realtime', reason: 'realtime_readonly' });
    }
    if (joined?.collaboration_mode === 'degraded') {
      throw canvasError(CODES.BLOCKED, '实时协作处于降级模式（degraded）：op 只广播不落库，已拒绝写入', {
        stage: 'realtime', reason: 'realtime_degraded',
        diagnostics: [diag('服务端 Redis 不可用或未启用；不写入以免产生假成功', '等实时恢复，或显式 allowRestFallback:true 走 REST')],
      });
    }
    let baseRevision = Number(joined?.revision) || 0;

    // 3. snapshot (only when required)
    if (joined?.snapshot_required === true) {
      const snapP = waitFor('canvas:snapshot', {
        predicate: (p) => Number(p?.canvas_id) === Number(canvasId),
        timeoutMs: t.snapshotTimeoutMs,
        label: '初始快照',
      });
      socket.emit('canvas:snapshot_request', { canvas_id: Number(canvasId) });
      const snap = await snapP;
      baseRevision = Number(snap?.revision) || baseRevision;
      socket.emit('canvas:snapshot_ack', { canvas_id: Number(canvasId) });
    }

    // 4. send op and wait for own echo (server broadcasts to whole room incl. sender)
    const clientSeq = 1;
    const echoP = waitFor('canvas:op', {
      predicate: (p) => Number(p?.canvas_id) === Number(canvasId) && p?.client_id === cid && p?.connection_id === socket.id && Number(p?.client_seq) === clientSeq,
      timeoutMs: t.opEchoTimeoutMs,
      label: 'op 回显',
    });
    socket.emit('canvas:op', { canvas_id: Number(canvasId), client_seq: clientSeq, op: ops });
    const echo = await echoP;

    // 5. flush and wait for canvas:flushed with revision advancing beyond baseline
    const flushP = waitFor('canvas:flushed', {
      predicate: (p) => Number(p?.canvas_id) === Number(canvasId) && Number(p?.revision) > baseRevision,
      timeoutMs: t.flushTimeoutMs,
      label: 'flush 落库确认',
      reason: 'realtime_flush_timeout',
    });
    socket.emit('canvas:flush', { canvas_id: Number(canvasId) });
    const flushed = await flushP;

    logger({ phase: 'realtime', serverSeq: echo?.server_seq, revision: flushed?.revision, durationMs: Date.now() - started });
    return {
      delivery: 'realtime',
      live: true,
      flushed: true,
      degraded: false,
      revision: Number(flushed?.revision) || baseRevision,
      serverSeq: Number(echo?.server_seq) || 0,
      baseRevision,
      othersOnline: Array.isArray(joined?.members) ? Math.max(0, joined.members.filter((m) => m && m.client_id !== cid).length) : 0,
      permission: joined?.permission || 'edit',
      durationMs: Date.now() - started,
    };
  } finally {
    try { socket.removeAllListeners(); } catch { /* ignore */ }
    try { socket.disconnect(); } catch { /* ignore */ }
  }
}

/** Whether base URL points at a production gateway host where nginx injects X-API-Key. */
export function isGatewayHost(baseUrl) {
  try {
    const host = new URL(String(baseUrl || '')).hostname.toLowerCase();
    return host === 'api.myreels.tv' || host === 'ws.myreels.ai' || host.endsWith('.myreels.tv') || host.endsWith('.myreels.ai');
  } catch {
    return false;
  }
}

/**
 * Best-effort, read-only observation of WebUI presence hints (no ops / no snapshot / no writes).
 * WebUI already broadcasts `canvas:cursor` (pointer moves) and `canvas:select` (selection) to the
 * room, so the plugin can anchor new nodes near what the user is actually looking at without any
 * WebUI change. Resolves to null when no other client is online or nothing arrives within timeout.
 */
export async function observeRealtimeHints({
  base, token, apiKey = '', gatewayHost = false, canvasId,
  timeoutMs = 800, connectTimeoutMs = 3000, joinTimeoutMs = 3000, name = 'myreels-agent-hint',
} = {}) {
  const numericCanvas = Number(canvasId);
  if (!Number.isFinite(numericCanvas) || numericCanvas <= 0) return null;
  let io;
  try {
    ({ io } = await import('socket.io-client'));
  } catch {
    return null;
  }
  const cid = `myreels-agent-hint-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const socket = io(base, {
    path: '/realtime/canvas',
    transports: ['websocket'],
    reconnection: false,
    timeout: Math.max(500, Number(connectTimeoutMs) || 3000),
    forceNew: true,
    auth: (cb) => cb({ apiKey: gatewayHost ? '' : String(apiKey || ''), token: String(token || ''), clientId: cid }),
  });
  const waitMs = Math.max(100, Math.min(5000, Number(timeoutMs) || 800));
  return await new Promise((resolve) => {
    let done = false;
    let listenTimer = null;
    const result = { cursor: null, selectionElementIds: [], otherMembers: 0 };
    const safetyTimer = setTimeout(() => finish(), waitMs + Math.max(500, Number(joinTimeoutMs) || 3000) + 500);
    function finish() {
      if (done) return;
      done = true;
      clearTimeout(safetyTimer);
      if (listenTimer) clearTimeout(listenTimer);
      try { socket.removeAllListeners(); } catch { /* ignore */ }
      try { socket.disconnect(); } catch { /* ignore */ }
      const hasHint = Boolean(result.cursor || (result.selectionElementIds && result.selectionElementIds.length));
      resolve(hasHint ? result : null);
    }
    const startListening = () => {
      if (listenTimer || done) return;
      listenTimer = setTimeout(finish, waitMs);
    };
    socket.on('connect_error', finish);
    socket.on('connect_timeout', finish);
    socket.on('disconnect', finish);
    socket.on('canvas:error', finish);
    socket.on('canvas:joined', (p) => {
      if (Number(p?.canvas_id) !== numericCanvas) return;
      const others = Array.isArray(p?.members) ? p.members.filter((m) => m && String(m.client_id || '') !== cid) : [];
      result.otherMembers = others.length;
      if (!others.length) { finish(); return; }
      // Only listen when the WebUI (or another human client) is actually online in this canvas room.
      startListening();
    });
    socket.on('canvas:cursor', (p) => {
      if (Number(p?.canvas_id) !== numericCanvas) return;
      if (String(p?.client_id || '') === cid) return;
      const x = Number(p?.x);
      const y = Number(p?.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      result.cursor = { x, y, clientId: String(p.client_id || ''), name: String(p.name || '') };
      finish();
    });
    socket.on('canvas:select', (p) => {
      if (Number(p?.canvas_id) !== numericCanvas) return;
      if (String(p?.client_id || '') === cid) return;
      const ids = Array.isArray(p?.element_ids) ? p.element_ids.map((v) => String(v || '').trim()).filter(Boolean) : [];
      if (!ids.length) return;
      result.selectionElementIds = ids;
      result.selectionClientId = String(p.client_id || '');
      finish();
    });
    socket.on('connect', () => {
      socket.emit('canvas:join', { canvas_id: numericCanvas, supports_snapshot_ack: true, client_id: cid, name });
    });
  });
}

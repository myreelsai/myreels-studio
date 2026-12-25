import { createCanvasApi } from '../client/canvas-api.js';
import { createToolApi } from '../client/tool-api.js';
import { createTaskApi } from '../client/task-api.js';
import { createUserFilesApi } from '../client/user-files-api.js';
import { CODES, canvasError, diag } from '../core/errors.js';
import { applyMutations, deepClone } from '../core/document.js';
import { resolveSubaccountPermission, parseMetadata } from '../core/permission.js';
import { writeCanvasWithMutations, verifyMutationsApplied } from '../core/revision.js';
import { runRealtimeWrite, isGatewayHost } from '../client/realtime-client.js';
import { mutationsToRealtimeOps } from '../client/realtime-ops.js';
import { writeBackup } from '../store/backup-store.js';
import { appendAudit } from '../store/audit-log.js';
export { resolvePlacementWithHints } from './placement-hints.js';
import { fetchJsonOnce } from '../client/http.js';

export async function buildClients(ctx) {
  const { deps } = ctx;
  const token = await deps.getAuthToken();
  if (!token) {
    throw canvasError(CODES.NEEDS_LOGIN, '需要先登录 MyReels（OAuth token 为空）', {
      stage: 'auth',
      diagnostics: [diag('插件未登录或登录态已失效', '先在 MyReels 面板/SSO 登录后再调用画布工具')],
    });
  }
  const base = deps.getApiBase();
  const cfg = deps.getConfig();
  const apiKey = deps.getPublicApiKey();
  const timeout = cfg.requestTimeoutMs || 20000;
  return {
    canvas: createCanvasApi({ base, token, apiKey, timeout }),
    tools: createToolApi({ base, token, apiKey, timeout }),
    task: createTaskApi({ base, token, apiKey, timeout }),
    files: createUserFilesApi({ base, token, apiKey, timeout }),
    base,
    token,
  };
}

/**
 * Single-shot platform REST call bound to the current operator's token (no retries: ambiguous
 * write responses must be reconciled by the caller, never resent blindly).
 * Shared by actions that talk to platform endpoints outside the canvas document API
 * (ensure / default_canvas → story-projects, project-group-bindings, story-canvas-bindings).
 */
export async function createRestCall(ctx) {
  const deps = ctx.deps;
  const token = await deps.getAuthToken();
  if (!token) {
    throw canvasError(CODES.NEEDS_LOGIN, '需要先登录 MyReels（OAuth token 为空）', {
      stage: 'auth',
      diagnostics: [diag('插件未登录或登录态已失效', '先在 MyReels 面板/SSO 登录后再调用画布工具')],
    });
  }
  const base = deps.getApiBase();
  const apiKey = deps.getPublicApiKey();
  const timeout = deps.getConfig().requestTimeoutMs || 20000;
  const call = (method, path, body) => fetchJsonOnce(`${base}/api/v1${path}`, { method, token, apiKey, body, timeout });
  return { call, token, base };
}

/** Map a failed story-project read to a CanvasError (shared by ensure / default_canvas). */
export function mapStoryProjectError(res, projectId, { action = '画布操作' } = {}) {
  const status = res?.status;
  if (status === 401) return canvasError(CODES.NEEDS_LOGIN, `${action}：需要登录（401）`, { stage: 'auth', httpStatus: 401 });
  if (status === 403) return canvasError(CODES.BLOCKED, `${action}：无权访问故事项目 ${projectId}（403）`, { stage: 'permission', httpStatus: 403 });
  if (status === 404) return canvasError(CODES.NOT_FOUND, `故事项目不存在：${projectId}`, { stage: 'validate', httpStatus: 404 });
  if (status === 'ERR') return canvasError(CODES.UNKNOWN, '读取故事项目超时/网络异常，未做任何修改', { stage: 'fetch' });
  return canvasError(CODES.INTERNAL, `读取故事项目失败：${res?.json?.message || res?.text || `HTTP ${status}`}`, {
    stage: 'fetch', httpStatus: typeof status === 'number' ? status : undefined,
  });
}

export function isSubaccountOperator(ctx) {
  const auth = ctx.deps.getAuthStatus() || {};
  return !!auth.isSubaccount || String(auth.operatorType || '') === 'subaccount';
}

export function extractSubaccountMetadata(meJson, subaccountId) {
  const data = meJson?.data;
  let sub = null;
  if (Array.isArray(data)) {
    sub = data.find((x) => String(x?.id ?? '') === String(subaccountId ?? '')) || (data.length === 1 ? data[0] : null);
  } else if (data && typeof data === 'object') {
    sub = data.subaccount || data.item || data;
    if (Array.isArray(data.items)) {
      sub = data.items.find((x) => String(x?.id ?? '') === String(subaccountId ?? '')) || sub;
    }
  }
  const metadata = sub?.metadata ?? sub?.canvasProjectGroups ?? meJson?.metadata ?? null;
  return metadata ? parseMetadata(metadata) : {};
}

export function targetCanvasId(ctx, params = {}) {
  const direct = Number(params.canvasId ?? ctx.canvasId ?? 0);
  if (Number.isInteger(direct) && direct > 0) return direct;
  const runId = String(params.runId || ctx.runId || '').trim();
  if (runId && ctx.runContext && ctx.runContext.canvasProjectId > 0) return ctx.runContext.canvasProjectId;
  throw canvasError(CODES.NOT_FOUND, '缺少 canvasId：请传 canvasId，或传一个已关联画布的 runId', {
    stage: 'resolve',
    diagnostics: [diag('canvasId 为空且 run 未记录 canvasProjectId', '先 resolve runId 查看上下文，或传 canvasId')],
  });
}

/**
 * Resolve operator permission for a canvas.
 * Parent account -> edit. Subaccount -> parse metadata from /subaccounts/me and resolve by group/canvas.
 */
export async function operatorPermission(ctx, clients, { canvasId = 0, groupId = 0 } = {}) {
  const auth = ctx.deps.getAuthStatus() || {};
  const isSub = isSubaccountOperator(ctx);
  if (!isSub) {
    return { isSubaccount: false, permission: 'edit', canEdit: true, groupId: Number(groupId) || 0 };
  }
  let gid = Number(groupId) || 0;
  if (canvasId) {
    // the canvas's own binding is authoritative: never resolve a subaccount's permission against
    // a run/params group that may belong to a different canvas
    try {
      const resolved = await clients.canvas.resolveGroupIdForCanvas(canvasId);
      if (resolved > 0) gid = resolved;
    } catch { /* best effort */ }
  }
  let metadata = {};
  try {
    const me = await clients.canvas.getSubaccountMe();
    metadata = extractSubaccountMetadata(me, auth.operatorSubaccountId);
  } catch (error) {
    throw canvasError(CODES.BLOCKED, '无法读取子账号画布权限（/subaccounts/me 失败），已按不可写处理', {
      stage: 'permission',
      reason: 'subaccount_permission_unavailable',
      diagnostics: [diag(String(error?.message || error))],
    });
  }
  const permission = resolveSubaccountPermission(metadata, gid, canvasId);
  return { isSubaccount: true, permission, canEdit: permission === 'edit', groupId: gid, metadata };
}

export function assertWritable(ctx) {
  const cfg = ctx.deps.getConfig();
  if (!cfg.writeEnabled) {
    throw canvasError(CODES.BLOCKED, '画布写入未启用（canvas.writeEnabled=false）；只读 action 可用', {
      stage: 'permission',
      reason: 'write_disabled',
      diagnostics: [diag('写入已在配置里关闭（canvas.writeEnabled=false）', '在插件配置/面板里把 canvas.writeEnabled 设为 true 后再试')],
    });
  }
}

export async function assertCanWriteCanvas(ctx, clients, { canvasId, groupId = 0 }) {
  assertWritable(ctx);
  const perm = await operatorPermission(ctx, clients, { canvasId, groupId });
  if (perm.permission !== 'edit') {
    const reason = perm.isSubaccount ? (perm.permission === 'read' ? 'subaccount_readonly' : 'subaccount_canvas_forbidden') : 'forbidden';
    throw canvasError(CODES.BLOCKED, `当前身份对该画布没有写权限（permission=${perm.permission}）`, {
      stage: 'permission',
      reason,
      extra: { canvasId, permission: perm.permission, isSubaccount: perm.isSubaccount },
    });
  }
  return perm;
}

export async function loadDoc(clients, canvasId) {
  return clients.canvas.getCanvas(canvasId);
}

export function audit(ctx, canvasId, patch) {
  try {
    appendAudit(ctx.deps.getCanvasRoot(), canvasId, {
      ts: ctx.deps.now(),
      invocationId: ctx.invocationId,
      action: ctx.action,
      canvasId: canvasId || undefined,
      ok: true,
      ...patch,
    });
  } catch { /* audit must never break the action */ }
}

/** In-process per-canvas write lock: serializes all writes (REST and, later, realtime) for one canvasId. */
const writeChains = new Map();
export function withCanvasLock(key, fn) {
  const k = String(key);
  const prev = writeChains.get(k) || Promise.resolve();
  const run = prev.then(() => fn());
  const settled = run.then(() => undefined, () => undefined);
  writeChains.set(k, settled);
  settled.finally(() => {
    if (writeChains.get(k) === settled) writeChains.delete(k);
  });
  return run;
}

/**
 * Unified write engine (realtime first, controlled REST fallback):
 *   realtime: ops → own echo → flush → canvas:flushed rev > base → REST readback verify
 *   REST fallback (only when realtime is disabled / explicitly allowed): GET latest doc →
 *     apply mutations (replay ≤ lockRetries on 409) → backup → PUT → readback verify
 * Serialized per canvasId by withCanvasLock.
 */
export async function executeRestWrite(ctx, { clients, canvasId, mutations, dryRun = false, extra = {} }) {
  const action = ctx.action;
  if (!Array.isArray(mutations) || mutations.length === 0) {
    throw canvasError(CODES.INVALID_INPUT, '没有可执行的变更（mutations 为空）', { stage: 'validate' });
  }
  if (dryRun) {
    return { canvasId, dryRun: true, delivery: 'rest', live: false, mutations, ...extra };
  }
  return withCanvasLock(canvasId, async () => {
    const groupId = Number(ctx.runContext?.groupId || 0) || 0;
    await assertCanWriteCanvas(ctx, clients, { canvasId, groupId });
    const cfg = ctx.deps.getConfig();
    const root = ctx.deps.getCanvasRoot();
    const allowRestFallback = ctx.params?.allowRestFallback === true;
    let realtimeFailure = null;

    // ---- realtime first (op -> own echo -> flush -> canvas:flushed rev>base -> REST readback) ----
    if (cfg.realtimeEnabled === true) {
      try {
        const { ops, skippedRuntimeOnly, noChange } = mutationsToRealtimeOps(mutations);
        if (noChange) {
          return { canvasId, delivery: 'realtime', live: true, flushed: false, noChange: true, skippedRuntimeOnly, revision: 0 };
        }
        const startedRt = Date.now();
        const rt = await runRealtimeWrite({
          base: ctx.deps.getRealtimeBaseUrl(),
          token: clients.token,
          apiKey: ctx.deps.getPublicApiKey(),
          gatewayHost: isGatewayHost(ctx.deps.getRealtimeBaseUrl()),
          canvasId,
          ops,
          timeouts: {
            connectTimeoutMs: cfg.connectTimeoutMs,
            joinTimeoutMs: cfg.joinTimeoutMs,
            snapshotTimeoutMs: cfg.snapshotTimeoutMs,
            opEchoTimeoutMs: cfg.opEchoTimeoutMs,
            flushTimeoutMs: cfg.flushTimeoutMs,
          },
        });
        // readback verify: canvas:flushed alone is not proof of persistence
        let fresh;
        try {
          fresh = await clients.canvas.getCanvas(canvasId);
        } catch (readbackError) {
          throw canvasError(CODES.UNKNOWN, `实时写入已 flush（revision=${rt.revision}），但回读校验失败：${readbackError?.message || readbackError}`, {
            stage: 'fetch', reason: 'realtime_readback_failed',
          });
        }
        if (!verifyMutationsApplied(fresh.canvasData, mutations)) {
          throw canvasError(CODES.CONFLICT, '实时写入已 flush，但 REST 回读校验不一致（可能未落库或被并发覆盖），请先 read 核对当前画布', {
            stage: 'conflict', reason: 'readback_mismatch',
          });
        }
        audit(ctx, canvasId, { phase: 'write', delivery: 'realtime', revision: rt.revision, durationMs: Date.now() - startedRt });
        return {
          canvasId,
          ...rt,
          attempts: 1,
          mutationCount: mutations.length,
          skippedRuntimeOnly,
          backup: undefined,
          ...extra,
        };
      } catch (error) {
        realtimeFailure = error;
        if (allowRestFallback !== true && error?.fallbackAllowed !== true) {
          audit(ctx, canvasId, { phase: 'realtime', ok: false, code: error?.code, durationMs: 0 });
          throw error;
        }
        // fall through to REST only for REALTIME_DISABLED or explicit allowRestFallback:true
      }
    }

    // ---- REST fallback path ----
    const started = Date.now();
    let backupPath = '';
    try {
      const res = await writeCanvasWithMutations({
        api: clients.canvas,
        id: canvasId,
        mutate: (doc) => applyMutations(doc, mutations),
        mutations,
        maxAttempts: cfg.lockRetries || 3,
        onBeforePut: async ({ revision, docBefore }) => {
          backupPath = writeBackup(root, canvasId, revision, docBefore);
        },
      });
      audit(ctx, canvasId, { phase: 'write', delivery: 'rest', revision: res.revision, durationMs: Date.now() - started });
      return {
        canvasId,
        delivery: 'rest',
        live: false,
        flushed: false,
        degraded: false,
        revision: res.revision,
        attempts: res.attempts,
        mutationCount: mutations.length,
        backup: backupPath || undefined,
        ...(realtimeFailure ? { realtimeFallback: { reason: realtimeFailure.reason || realtimeFailure.realtimeCode || 'error' } } : {}),
        ...extra,
      };
    } catch (error) {
      audit(ctx, canvasId, { phase: 'write', ok: false, code: error?.code, durationMs: Date.now() - started });
      throw error;
    }
  });
}

export function summarizeCanvasRow(row) {
  const revision = Number(row?.content_revision ?? row?.contentRevision ?? 0) || 0;
  let elements = null;
  const raw = row?.canvas_data;
  if (Array.isArray(raw?.elements)) elements = raw.elements.length;
  else if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed?.elements)) elements = parsed.elements.length;
    } catch { /* ignore */ }
  }
  const out = {
    canvasId: Number(row?.id ?? 0),
    name: String(row?.name ?? ''),
    contentRevision: revision,
    updatedAt: row?.updated_at || row?.updatedAt || undefined,
    thumbnail: row?.thumbnail || undefined,
    canvasPermission: row?.canvasPermission || row?.canvas_permission || undefined,
  };
  // list rows may not include canvas_data; only report elementCount when it is known
  if (elements !== null) out.elementCount = elements;
  return out;
}

export function deepCloneSafe(v) {
  try { return deepClone(v); } catch { return v; }
}

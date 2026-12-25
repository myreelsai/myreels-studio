import { CODES, canvasError } from './errors.js';
import { deepClone, RUNTIME_FIELDS } from './document.js';

export function revisionOfCanvasResponse(json) {
  const d = json?.data;
  if (!d || typeof d !== 'object') return 0;
  const n = Number(d.content_revision ?? d.contentRevision ?? 0);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

export function verifyMutationsApplied(doc, mutations) {
  const els = Array.isArray(doc?.elements) ? doc.elements : [];
  const byId = new Map(els.map((e) => [e.id, e]));
  for (const m of mutations || []) {
    if (!m || typeof m !== 'object') continue;
    const kind = m.kind;
    if (kind === 'batch') {
      if (!verifyMutationsApplied(doc, m.ops)) return false;
      continue;
    }
    if (kind === 'add') {
      if (!byId.has(m.element?.id)) return false;
    } else if (kind === 'remove') {
      if (byId.has(m.elementId)) return false;
    } else if (kind === 'update') {
      const el = byId.get(m.elementId);
      if (!el) return false;
      for (const [k, v] of Object.entries(m.patch || {})) {
        // runtime-only fields are stripped by the realtime server and the REST detail endpoint,
        // so they never appear in readback — do not compare them.
        if (RUNTIME_FIELDS.has(k)) continue;
        if (v === undefined) continue;
        if (v && typeof v === 'object') {
          // deep-check geometry objects (position/size) so move/layout writes are actually verified;
          // other nested structures (imageVersions/fileMetadata/generator) are skipped to avoid
          // false mismatches from server-side normalization.
          if (k === 'position' || k === 'size') {
            for (const [ck, cv] of Object.entries(v)) {
              if (typeof cv === 'number' && Number(el[k]?.[ck]) !== cv) return false;
            }
          }
          continue;
        }
        if (el[k] !== v) return false;
      }
      // verify deletions too (e.g. switching to an older version removes top-level fileId/taskId/...)
      for (const key of Array.isArray(m.deleteKeys) ? m.deleteKeys : []) {
        if (key === 'id' || key === 'type' || RUNTIME_FIELDS.has(key)) continue;
        if (el[key] !== undefined && el[key] !== null) return false;
      }
    }
  }
  return true;
}

/**
 * REST document write with optimistic-lock conflict replay.
 * - optimistic lock may be disabled server-side (default) -> PUT never returns 409;
 *   we still read back after PUT and verify the requested mutations actually landed.
 * - returns { doc, revision, attempts }
 */
export async function writeCanvasWithMutations({ api, id, mutate, mutations = null, maxAttempts = 3, onBeforePut = null }) {
  let lastConflict = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const current = await api.getCanvas(id);
    const docBefore = deepClone(current.canvasData);
    const nextDoc = mutate(docBefore);
    if (!nextDoc || typeof nextDoc !== 'object' || !Array.isArray(nextDoc.elements)) {
      throw canvasError(CODES.INTERNAL, 'mutate 必须返回带 elements 数组的画布文档', { stage: 'validate' });
    }
    if (onBeforePut) await onBeforePut({ attempt, revision: current.revision, docBefore, nextDoc });

    const res = await api.putCanvas({ id, canvasData: nextDoc, baseRevision: current.revision });
    const conflict = res?.status === 409 || res?.json?.errorCode === 'CANVAS_PROJECT_VERSION_CONFLICT';
    if (conflict) {
      lastConflict = canvasError(CODES.CONFLICT, '画布写入冲突（409），将重读重放', { stage: 'conflict', httpStatus: 409 });
      continue;
    }
    if (!res?.ok || res?.json?.success === false) {
      const status = res?.status;
      if (status === 401) throw canvasError(CODES.NEEDS_LOGIN, '保存画布：需要登录（401）', { stage: 'auth', httpStatus: 401 });
      if (status === 403) throw canvasError(CODES.BLOCKED, '保存画布：无权限或策略拒绝（403）', { stage: 'permission', httpStatus: 403 });
      if (status === 'ERR') {
        throw canvasError(CODES.UNKNOWN, '保存画布结果不确定（网络异常），请先 read 核对，不要直接重发写请求', { stage: 'io' });
      }
      throw canvasError(CODES.INTERNAL, `保存画布失败：${res?.json?.message || res?.text || `HTTP ${status}`}`, {
        stage: 'fetch',
        httpStatus: typeof status === 'number' ? status : undefined,
      });
    }
    const newRev = revisionOfCanvasResponse(res.json) || (Number(current.revision) + 1);
    // readback verification (important when optimistic lock is disabled server-side)
    const fresh = await api.getCanvas(id);
    if (Array.isArray(mutations) && mutations.length && !verifyMutationsApplied(fresh.canvasData, mutations)) {
      throw canvasError(CODES.CONFLICT, '保存后回读校验不一致：目标元素未按预期写入，请先 read 核对当前画布', {
        stage: 'conflict',
        reason: 'readback_mismatch',
      });
    }
    return { doc: fresh.canvasData, revision: fresh.revision || newRev, attempts: attempt };
  }
  throw lastConflict || canvasError(CODES.CONFLICT, '画布写入冲突，重放耗尽', { stage: 'conflict' });
}

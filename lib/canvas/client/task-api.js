import { CODES, canvasError } from '../core/errors.js';
import { fetchJsonOnce } from './http.js';

/**
 * Canvas generation task API.
 * - POST /api/v1/tasks with task_type:3 is SINGLE-SHOT (never retried): ambiguous network error -> UNKNOWN(20).
 * - GET /api/v1/tasks/external/:taskId is read-only; result files also tried from GET /tasks/:taskId/files.
 */

function mapHttp(res, what, { ambiguous5xx = false } = {}) {
  const status = res?.status;
  const body = res?.json || {};
  const code = String(body.errorCode || body.code || body.error || '');
  const msg = body.message || body.error || res?.text || `HTTP ${status}`;
  if (status === 401) return canvasError(CODES.NEEDS_LOGIN, `${what}：需要登录（401）`, { stage: 'auth', httpStatus: 401 });
  if (status === 'ERR') return canvasError(CODES.UNKNOWN, `${what}结果不确定（网络异常：${res?.text || 'unknown'}）`, { stage: 'submit' });
  // a gateway 5xx / request timeout on POST may mean the task WAS created server-side: ambiguous, never "failed"
  if (ambiguous5xx && (status === 408 || (typeof status === 'number' && status >= 500))) {
    return canvasError(CODES.UNKNOWN, `${what}结果不确定（HTTP ${status}）：可能已提交成功。不要直接重发；先用 jobs/run_status 核对`, { stage: 'submit', httpStatus: status, reason: 'submit_ambiguous' });
  }
  if (status === 403 || /PERMISSION_DENIED|SUBSCRIPTION/.test(code)) {
    return canvasError(CODES.BLOCKED, `${what}：无权限或需要订阅（${code || '403'}）`, { stage: 'permission', httpStatus: typeof status === 'number' ? status : undefined, reason: 'permission_denied' });
  }
  if (/INSUFFICIENT|POINTS/i.test(code) || status === 402) {
    return canvasError(CODES.NEEDS_CONFIRM, `${what}：点数不足（${code || status}）`, { stage: 'submit', httpStatus: typeof status === 'number' ? status : undefined, reason: 'insufficient_points' });
  }
  if (status === 404) return canvasError(CODES.NOT_FOUND, `${what}：资源不存在（404）`, { stage: 'fetch', httpStatus: 404 });
  if ((status === 429) || /RATE|TOO_MANY|LIMIT/i.test(code)) {
    return canvasError(CODES.BLOCKED, `${what}：限流（${code || status}）`, { stage: 'submit', httpStatus: typeof status === 'number' ? status : undefined, reason: 'rate_limited' });
  }
  return canvasError(CODES.INTERNAL, `${what}失败：${msg}`, { stage: 'submit', httpStatus: typeof status === 'number' ? status : undefined });
}

function pushFiles(files, arr) {
  for (const item of Array.isArray(arr) ? arr : []) {
    if (typeof item === 'string' && item) files.push({ url: item });
    else if (item && typeof item === 'object') {
      const url = String(item.url || item.originalUrl || item.original_url || item.src || '');
      const fileId = Number(item.fileId ?? item.file_id ?? 0) || undefined;
      if (!url && !fileId) continue;
      files.push({
        ...(fileId ? { fileId } : {}),
        ...(url ? { url } : {}),
        ...(item.fileName || item.file_name || item.name ? { fileName: String(item.fileName || item.file_name || item.name) } : {}),
      });
    }
  }
}

function dedupeFiles(files) {
  const out = [];
  const byId = new Map();
  const byUrl = new Map();
  for (const f of files) {
    const existing = (f.fileId && byId.get(f.fileId)) || (f.url && byUrl.get(f.url));
    if (existing) {
      // merge richer fields (e.g. URL-only entry from messageData + fileId entry from /files)
      if (f.fileId && !existing.fileId) existing.fileId = f.fileId;
      if (f.url && !existing.url) existing.url = f.url;
      if (f.fileName && !existing.fileName) existing.fileName = f.fileName;
      if (existing.fileId) byId.set(existing.fileId, existing);
      if (existing.url) byUrl.set(existing.url, existing);
      continue;
    }
    const entry = { ...f };
    out.push(entry);
    if (entry.fileId) byId.set(entry.fileId, entry);
    if (entry.url) byUrl.set(entry.url, entry);
  }
  return out;
}

export function createTaskApi({ base, token, apiKey = '', timeout = 20000, request = fetchJsonOnce }) {
  const b = String(base || '').replace(/\/+$/, '');
  const call = (method, path, body) => request(`${b}/api/v1${path}`, { method, token, apiKey, body, timeout: method === 'GET' ? timeout : Math.max(timeout, 30000) });

  async function createCanvasTask(payload) {
    const body = { ...(payload || {}), task_type: 3 };
    let res;
    try {
      res = await call('POST', '/tasks', body);
    } catch (error) {
      throw canvasError(CODES.UNKNOWN, `提交任务结果不确定（请求异常：${error?.message || error}），不要直接重发；先用 jobs/run_status 核对`, { stage: 'submit' });
    }
    if (!res?.ok || res?.json?.success === false) throw mapHttp(res, '提交画布任务', { ambiguous5xx: true });
    const d = res.json?.data && typeof res.json.data === 'object' ? res.json.data : {};
    const taskId = String(d.taskId || d.external_task_id || res.json?.taskId || '').trim();
    if (!taskId) {
      throw canvasError(CODES.UNKNOWN, '提交任务响应缺少 taskId（结果不确定，先用 jobs/run_status 核对，不要直接重发）', {
        stage: 'submit', reason: 'task_id_missing', httpStatus: res?.status,
      });
    }
    return {
      taskId,
      status: String(d.status || ''),
      progress: Number(d.progress ?? 0) || 0,
      raw: res.json,
    };
  }

  async function getTask(taskId) {
    const id = String(taskId || '').trim();
    if (!id) throw canvasError(CODES.INVALID_INPUT, 'getTask 需要 taskId', { stage: 'validate' });
    const res = await call('GET', `/tasks/external/${encodeURIComponent(id)}`);
    if (!res?.ok || res?.json?.success === false) {
      const status = res?.status;
      if (status === 404) throw canvasError(CODES.NOT_FOUND, `任务不存在：${id}`, { stage: 'poll', httpStatus: 404 });
      if (status === 401) throw canvasError(CODES.NEEDS_LOGIN, '查询任务：需要登录（401）', { stage: 'auth', httpStatus: 401 });
      if (status === 403) throw canvasError(CODES.BLOCKED, '查询任务：无权限（403）', { stage: 'permission', httpStatus: 403 });
      if (status === 'ERR') throw canvasError(CODES.UNKNOWN, `查询任务超时/网络异常：${id}（可稍后重试只读查询）`, { stage: 'poll' });
      throw canvasError(CODES.INTERNAL, `查询任务失败：${res?.json?.message || res?.text || `HTTP ${status}`}`, { stage: 'poll', httpStatus: typeof status === 'number' ? status : undefined });
    }
    const root = res.json || {};
    const d = root.data && typeof root.data === 'object' ? root.data : {};
    const messageData = d.messageData && typeof d.messageData === 'object' ? d.messageData : {};
    const webhookStatus = String(root.webhookStatus || d.webhookStatus || '').toLowerCase();
    const rawStatus = String(d.status || messageData.status || root.status || (root.isCompleted ? 'completed' : '')).toLowerCase();
    const status = webhookStatus === 'webhook_failed' ? 'webhook_failed' : rawStatus;
    const failed = ['failed', 'error', 'cancelled', 'canceled', 'webhook_failed'].includes(status) || !!d.taskFailure;
    const completedFlag = root.isCompleted === true || root.isCompleted === 'true' || d.isCompleted === true || d.isCompleted === 'true';
    const completedStatus = ['completed', 'complete', 'succeeded', 'success', 'done', 'finished'].includes(rawStatus) || webhookStatus === 'webhook_completed';
    const isCompleted = (completedFlag || completedStatus) && !failed;

    const files = [];
    pushFiles(files, messageData.resultUrls);
    pushFiles(files, messageData.artifacts);
    pushFiles(files, d.resultUrls);
    pushFiles(files, d.artifacts);
    pushFiles(files, root.resultUrls);
    if (isCompleted) {
      try {
        const fr = await call('GET', `/tasks/${encodeURIComponent(id)}/files`);
        if (fr?.ok && fr.json) {
          const body = fr.json.data && typeof fr.json.data === 'object' ? fr.json.data : fr.json;
          pushFiles(files, body.fileArtifacts || body.artifacts || body.files || []);
        }
      } catch { /* files endpoint is best effort */ }
    }
    let errorMsg = String(
      d.error_message || d.errorMessage || d.error || messageData.error_message || messageData.errorMessage
      || messageData.error || root.error_message || root.errorMessage || d.taskFailure?.message || '',
    ).trim() || undefined;
    let errorCode = String(d.errorCode || d.error_code || messageData.errorCode || root.errorCode || '').trim() || undefined;
    let estimatedCost = d.estimatedCost ?? messageData.estimatedCost ?? root.estimatedCost;
    let actualCost = d.actualCost ?? messageData.actualCost ?? root.actualCost;
    // /tasks/external/:id intentionally only returns a lightweight status (no errorMessage on some
    // failed tasks, e.g. Suno returns errorMessage/errorCode only from GET /tasks/:id). Fetch the
    // full task detail on failure so run_status / job.error surface the real upstream reason and
    // actual cost instead of a blank error. Detail fetch is best-effort: fall back to external data.
    if (failed) {
      try {
        const detailRes = await call('GET', `/tasks/${encodeURIComponent(id)}`);
        if (detailRes?.ok && detailRes.json) {
          const detail = detailRes.json.data && typeof detailRes.json.data === 'object' ? detailRes.json.data : detailRes.json;
          const detailError = String(
            detail.errorMessage || detail.error_message || detail.error || detail.failReason || detail.fail_reason
            || detail.taskFailure?.message || '',
          ).trim();
          if (detailError) errorMsg = detailError;
          const detailCode = String(detail.errorCode || detail.error_code || '').trim();
          if (detailCode) errorCode = detailCode;
          if (detail.estimatedCost !== undefined) estimatedCost = detail.estimatedCost;
          if (detail.actualCost !== undefined) actualCost = detail.actualCost;
        }
      } catch { /* keep external response fields */ }
    }
    return {
      taskId: id,
      isCompleted,
      failed,
      status: status || (isCompleted ? 'completed' : 'running'),
      progress: Number(d.progress ?? messageData.progress ?? root.progress ?? 0) || 0,
      resultFiles: dedupeFiles(files),
      error: errorMsg,
      ...(errorCode ? { errorCode } : {}),
      ...(estimatedCost !== undefined ? { estimatedCost } : {}),
      ...(actualCost !== undefined ? { actualCost } : {}),
      resultUrls: dedupeFiles(files).map((f) => f.url).filter(Boolean),
    };
  }

  /** Raw task payloads for specialized result metadata (subject/element creation). */
  async function getTaskRaw(taskId) {
    const id = String(taskId || '').trim();
    if (!id) throw canvasError(CODES.INVALID_INPUT, 'getTaskRaw 需要 taskId', { stage: 'validate' });
    const out = { external: null, detail: null };
    const ext = await call('GET', `/tasks/external/${encodeURIComponent(id)}`);
    if (ext?.ok) out.external = ext.json || null;
    try {
      const detail = await call('GET', `/tasks/${encodeURIComponent(id)}`);
      if (detail?.ok) out.detail = detail.json || null;
    } catch { /* detail is best effort */ }
    return out;
  }

  return { createCanvasTask, getTask, getTaskRaw };
}

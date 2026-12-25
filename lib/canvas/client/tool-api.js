import { CODES, canvasError } from '../core/errors.js';
import { fetchJsonOnce } from './http.js';

function pickItems(json) {
  const data = json?.data;
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.items)) return data.items;
  if (Array.isArray(json?.items)) return json.items;
  return [];
}

/** Tool/model catalog + read-only cost estimate (same endpoints as WebUI). */
export function createToolApi({ base, token, apiKey = '', timeout = 20000, request = fetchJsonOnce }) {
  const b = String(base || '').replace(/\/+$/, '');
  const call = (method, path, body) => request(`${b}/api/v1${path}`, { method, token, apiKey, body, timeout });

  async function listTools() {
    const res = await call('GET', '/tools?limit=400');
    if (!res.ok || res.json?.success === false) {
      const status = res?.status;
      if (status === 401) throw canvasError(CODES.NEEDS_LOGIN, '读取工具目录：需要登录（401）', { stage: 'auth', httpStatus: 401 });
      throw canvasError(CODES.INTERNAL, `读取工具目录失败：${res?.json?.message || res?.text || `HTTP ${status}`}`, { stage: 'fetch' });
    }
    return pickItems(res.json);
  }

  async function estimateCost(toolId, userInput) {
    const res = await call('POST', `/tools/${encodeURIComponent(String(toolId))}/estimate-cost`, { userInput: userInput || {} });
    if (!res.ok || res.json?.success === false) {
      const status = res?.status;
      if (status === 401) throw canvasError(CODES.NEEDS_LOGIN, '估价：需要登录（401）', { stage: 'auth', httpStatus: 401 });
      throw canvasError(CODES.INTERNAL, `估价失败：${res?.json?.message || res?.text || `HTTP ${status}`}`, { stage: 'fetch', httpStatus: typeof status === 'number' ? status : undefined });
    }
    const d = res.json?.data || {};
    const estimatedCost = Number(d.estimatedCost ?? d.estimated_cost ?? NaN);
    if (!Number.isFinite(estimatedCost)) throw canvasError(CODES.INTERNAL, '估价响应缺少 estimatedCost', { stage: 'fetch' });
    return {
      estimatedCost,
      originalEstimatedCost: Number.isFinite(Number(d.originalEstimatedCost)) ? Number(d.originalEstimatedCost) : null,
    };
  }

  /**
   * Fetch a single tool/resource detail by UUID or slug (GET /api/v1/tools/:id).
   * Needed for composite utility templates (e.g. pr-7f28d374 实用工具) that are not returned by
   * the general GET /tools listing but are callable via POST /tasks + estimate-cost.
   */
  async function getTool(idOrSlug) {
    const id = String(idOrSlug ?? '').trim();
    if (!id) throw canvasError(CODES.INVALID_INPUT, 'getTool 需要工具 id 或 slug', { stage: 'validate' });
    const res = await call('GET', `/tools/${encodeURIComponent(id)}`);
    if (!res.ok || res.json?.success === false) {
      const status = res?.status;
      if (status === 404) throw canvasError(CODES.NOT_FOUND, `工具不存在：${id}`, { stage: 'resolve', httpStatus: 404 });
      if (status === 401) throw canvasError(CODES.NEEDS_LOGIN, '读取工具详情：需要登录（401）', { stage: 'auth', httpStatus: 401 });
      if (status === 403) throw canvasError(CODES.BLOCKED, '读取工具详情：无权限（403）', { stage: 'permission', httpStatus: 403 });
      throw canvasError(CODES.INTERNAL, `读取工具详情失败：${res?.json?.message || res?.text || `HTTP ${status}`}`, { stage: 'fetch', httpStatus: typeof status === 'number' ? status : undefined });
    }
    const data = res.json?.data;
    if (!data || typeof data !== 'object' || !data.id) throw canvasError(CODES.INTERNAL, `读取工具详情响应缺少 data：${id}`, { stage: 'fetch' });
    return data;
  }

  return { listTools, getTool, estimateCost };
}

import { CODES, canvasError } from '../core/errors.js';
import { parseCanvasData } from '../core/document.js';
import { fetchJsonOnce } from './http.js';

export function extractRevision(canvasOrData) {
  if (!canvasOrData || typeof canvasOrData !== 'object') return 0;
  const v = canvasOrData.content_revision ?? canvasOrData.contentRevision ?? canvasOrData.canvas_data?.contentRevision ?? 0;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

function normalizeList(json) {
  const data = json?.data;
  let items = [];
  if (Array.isArray(data)) items = data;
  else if (Array.isArray(data?.items)) items = data.items;
  else if (Array.isArray(data?.list)) items = data.list;
  else if (Array.isArray(json?.items)) items = json.items;
  const pagination = json?.pagination || data?.pagination || {};
  return { items, pagination };
}

function raiseHttpError(res, what) {
  const status = res?.status;
  const msg = res?.json?.message || res?.json?.error || res?.text || `HTTP ${status}`;
  if (status === 401) throw canvasError(CODES.NEEDS_LOGIN, `${what}：需要登录（401）`, { stage: 'auth', httpStatus: status });
  if (status === 403) throw canvasError(CODES.BLOCKED, `${what}：无权限或策略拒绝（403）`, { stage: 'permission', httpStatus: status, reason: String(res?.json?.error || res?.json?.errorCode || 'forbidden') });
  if (status === 404) throw canvasError(CODES.NOT_FOUND, `${what}：资源不存在（404）`, { stage: 'fetch', httpStatus: status });
  if (status === 'ERR') throw canvasError(CODES.UNKNOWN, `${what}：网络异常（${res?.text || 'unknown'}）`, { stage: 'fetch' });
  throw canvasError(CODES.INTERNAL, `${what} 失败：${msg}`, { stage: 'fetch', httpStatus: typeof status === 'number' ? status : undefined });
}

/**
 * Canvas REST client (canvas_projects endpoints, token-authenticated).
 */
export function createCanvasApi({ base, token, apiKey = '', timeout = 20000, request = fetchJsonOnce }) {
  const b = String(base || '').replace(/\/+$/, '');
  const call = (method, path, body) => request(`${b}/api/v1${path}`, { method, token, apiKey, body, timeout });

  async function listCanvases({ page = 1, limit = 100, name = '' } = {}) {
    const qs = new URLSearchParams({ page: String(page), limit: String(Math.min(100, Math.max(1, Number(limit) || 100))) });
    if (name) qs.set('name', String(name));
    const res = await call('GET', `/canvas/projects?${qs.toString()}`);
    if (!res.ok || res.json?.success === false) raiseHttpError(res, '获取画布列表');
    return normalizeList(res.json);
  }

  async function getCanvas(id) {
    const res = await call('GET', `/canvas/projects/${encodeURIComponent(String(id))}`);
    if (!res.ok || res.json?.success === false) raiseHttpError(res, `读取画布 ${id}`);
    const data = res.json?.data;
    if (!data || typeof data !== 'object') throw canvasError(CODES.INTERNAL, '画布详情响应缺少 data', { stage: 'fetch' });
    const canvasData = parseCanvasData(data.canvas_data);
    const revision = extractRevision(data);
    return { canvas: data, canvasData, revision };
  }

  async function putCanvas({ id, canvasData, baseRevision }) {
    const body = { id: Number(id), canvas_data: canvasData };
    if (baseRevision !== undefined && baseRevision !== null) body.base_content_revision = Number(baseRevision);
    return call('PUT', '/canvas/projects', body);
  }

  async function renameCanvas({ id, name }) {
    return call('PUT', '/canvas/projects', { id: Number(id), name: String(name || '') });
  }

  async function createCanvasProject(payload) {
    const res = await call('POST', '/canvas/projects', payload);
    if (!res?.ok || res?.json?.success === false) raiseHttpError(res, '创建画布');
    return res.json?.data || {};
  }

  async function deleteCanvasProject(id) {
    const res = await call('DELETE', `/canvas/projects/${encodeURIComponent(String(id))}`);
    if (!res?.ok || res?.json?.success === false) raiseHttpError(res, '删除画布');
    return true;
  }

  async function bindCanvasToGroup({ groupId, canvasId, bindingRole = 'member', metadata = {} } = {}) {
    const res = await call('POST', '/canvas/project-group-bindings', {
      canvasProjectGroupId: Number(groupId), canvasProjectId: Number(canvasId), bindingRole, metadata,
    });
    if (!res?.ok || res?.json?.success === false) raiseHttpError(res, '绑定画布到项目组');
    return res.json?.data || {};
  }

  async function getSubaccountMe() {
    const res = await call('GET', '/subaccounts/me');
    if (!res.ok || res.json?.success === false) raiseHttpError(res, '读取子账号信息');
    return res.json;
  }

  /** Best-effort: find the canvas group id of a canvas (needed for subaccount permission resolution). */
  async function resolveGroupIdForCanvas(canvasId) {
    const cid = Number(canvasId);
    if (!Number.isInteger(cid) || cid <= 0) return 0;
    try {
      const m = await resolveGroupMap();
      if (m.get(cid)) return m.get(cid);
    } catch { /* fall through to legacy lookup */ }
    const tryBindings = async () => {
      const res = await call('GET', `/canvas/project-group-bindings?limit=100&page=1`);
      const data = res?.json?.data;
      const items = Array.isArray(data) ? data : Array.isArray(data?.items) ? data.items : [];
      for (const it of items) {
        const bcid = Number(it.canvas_project_id ?? it.canvasProjectId ?? it.canvas_id ?? 0);
        const gid = Number(it.canvas_project_group_id ?? it.canvasProjectGroupId ?? it.group_id ?? 0);
        if (bcid === cid && gid > 0) return gid;
      }
      return 0;
    };
    try {
      const gid = await tryBindings();
      if (gid) return gid;
    } catch { /* best effort */ }
    try {
      const res = await call('GET', '/canvas/project-groups?limit=100&page=1');
      const data = res?.json?.data;
      const groups = Array.isArray(data) ? data : Array.isArray(data?.items) ? data.items : [];
      const visit = (obj, inheritedGid) => {
        if (!obj || typeof obj !== 'object') return 0;
        const gid = Number(obj.id ?? obj.group_id ?? obj.canvas_project_group_id ?? inheritedGid ?? 0);
        const nested = obj.canvases || obj.canvasProjects || obj.bindings || obj.items;
        if (Array.isArray(nested)) {
          for (const c of nested) {
            const ccid = Number(c?.canvas_project_id ?? c?.canvasProjectId ?? c?.canvas_id ?? c?.id ?? 0);
            if (ccid === cid) return gid || inheritedGid || 0;
            const deep = visit(c, gid || inheritedGid);
            if (deep) return deep;
          }
        }
        return 0;
      };
      for (const g of groups) {
        const gid = Number(g?.id ?? 0);
        if (Array.isArray(g?.canvas_ids) && g.canvas_ids.map(Number).includes(cid)) return gid;
        if (Array.isArray(g?.canvasIds) && g.canvasIds.map(Number).includes(cid)) return gid;
        const deep = visit(g, gid);
        if (deep) return deep;
      }
    } catch { /* best effort */ }
    return 0;
  }

  let groupMapCache = null;
  /** Bulk canvasId -> groupId map (one request; cached per client instance). Best effort. */
  async function resolveGroupMap({ limit = 100 } = {}) {
    if (groupMapCache) return groupMapCache;
    const map = new Map();
    const pageSize = Math.min(100, Math.max(1, Number(limit) || 100));
    try {
      // bindings can exceed one page on accounts with many canvases → walk pages (cap 10 × 100)
      for (let page = 1; page <= 10; page += 1) {
        const res = await call('GET', `/canvas/project-group-bindings?limit=${pageSize}&page=${page}`);
        if (!res?.ok || res.json?.success === false) break;
        const data = res?.json?.data;
        const items = Array.isArray(data) ? data : Array.isArray(data?.items) ? data.items : [];
        for (const it of items) {
          const cid = Number(it.canvas_project_id ?? it.canvasProjectId ?? it.canvas_id ?? 0);
          const gid = Number(it.canvas_project_group_id ?? it.canvasProjectGroupId ?? it.group_id ?? 0);
          if (cid > 0 && gid > 0 && !map.has(cid)) map.set(cid, gid);
        }
        if (items.length < pageSize) break;
      }
    } catch { /* best effort */ }
    if (!map.size) {
      try {
        const res = await call('GET', `/canvas/project-groups?limit=${limit}&page=1`);
        const data = res?.json?.data;
        const groups = Array.isArray(data) ? data : Array.isArray(data?.items) ? data.items : [];
        for (const g of groups) {
          const gid = Number(g?.id ?? 0);
          if (!gid) continue;
          const ids = [...(Array.isArray(g?.canvas_ids) ? g.canvas_ids : []), ...(Array.isArray(g?.canvasIds) ? g.canvasIds : [])];
          for (const c of ids) {
            const cid = Number(c);
            if (cid > 0 && !map.has(cid)) map.set(cid, gid);
          }
        }
      } catch { /* best effort */ }
    }
    groupMapCache = map;
    return map;
  }

  return {
    listCanvases, getCanvas, putCanvas, renameCanvas, getSubaccountMe, resolveGroupIdForCanvas, resolveGroupMap,
    createCanvasProject, deleteCanvasProject, bindCanvasToGroup,
  };
}

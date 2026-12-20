import { httpJson } from './http.js';
import { ownerKeyMatches } from './owner.js';

const CACHE_TTL_MS = 30 * 1000;
const cache = new Map();

/**
 * 返回后端项目是否仍然可见。
 *
 * - 200 + status=deleted：已删除，隐藏
 * - 404/403：当前操作者不可见，隐藏
 * - 网络错误/5xx：保持可见，避免临时故障把本地任务全部隐藏
 */
async function backendProjectVisible(base, token, projectId) {
  const key = `${base}|${projectId}`;
  const now = Date.now();
  const cached = cache.get(key);
  if (cached && now - cached.at < CACHE_TTL_MS) return cached.visible;

  const result = await httpJson(`${base}/api/v1/story-projects/${encodeURIComponent(projectId)}`, {
    token,
    timeout: 5000,
  }).catch(() => null);
  const status = Number(result?.status || 0);
  let visible = true;
  if (status === 404 || status === 403) visible = false;
  else if (status === 200) {
    const project = result?.json?.data || {};
    visible = String(project.status || '').toLowerCase() !== 'deleted' && !project.deletedAt;
  }
  cache.set(key, { visible, at: now });
  return visible;
}

export async function filterRunsByBackendProject(base, token, runs) {
  if (!base || !token || !Array.isArray(runs) || !runs.length) return runs;
  const projectIds = [...new Set(runs.map((run) => String(run.projectId || '')).filter(Boolean))];
  const visibility = new Map();
  await Promise.all(projectIds.map(async (projectId) => {
    visibility.set(projectId, await backendProjectVisible(base, token, projectId));
  }));
  return runs.filter((run) => {
    const projectId = String(run.projectId || '');
    return !projectId || visibility.get(projectId) !== false;
  });
}

/**
 * 面板里"可见项目"的判定（纯函数，便于测试）：
 * - 个人账号：平台已按 token 过滤，返回即可见（早期项目 metadata 没有 harnessOwnerKey，不能二次卡 ownerKey）；
 * - 子账号：只隐藏「ownerKey 明确属于别的操作者」的项目。
 *   历史项目没有 ownerKey（早期版本不写归属），换一台客户端就没有本地 run 可兜底，
 *   若继续按"必须有归属才算可见"，会造成新客户端一登录就报「一个项目都看不到」；
 *   平台既然按 token 返回了它，就按可读处理（创作判断交给 Agent，代码不硬拦）。
 */
export function visibleProjectsFor({ isSubaccount = false, ownerKey = '', tenantUserId = '', projects = [], visibleProjectIds = new Set() } = {}) {
  const ids = visibleProjectIds instanceof Set ? visibleProjectIds : new Set(visibleProjectIds || []);
  const session = { isSubaccount: Boolean(isSubaccount), ownerKey: String(ownerKey || ''), userId: String(tenantUserId || '') };
  return (Array.isArray(projects) ? projects : []).filter((project) => {
    if (!isSubaccount) return true;
    if (ids.has(String(project?.projectId || ''))) return true;
    // 历史项目（无 ownerKey）视为可见；同一租户主账号的项目对子账号也可见；
    // 只有「明确属于别的操作者」才隐藏。
    return ownerKeyMatches(session, project?.ownerKey);
  });
}

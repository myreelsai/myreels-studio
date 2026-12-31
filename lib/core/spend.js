/**
 * 花费与预算：提交前先占预算，提交成功立刻记账。
 *
 * 记账不能等出图后再做：中途被预算拦下、超时或报错时，已经提交的任务照样扣点，漏记会让预算形同虚设。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { budgetGuard } from '../decisions.js';
import { httpJson } from './http.js';
import { projectSpentPoints, stateDir, updateRunState } from './state.js';

/**
 * 给 run 记一笔花费，并同步调用方手里的 state 快照。
 * extra 是同时要写的字段；要在原有内容上增删时传函数，拿到的是磁盘上的最新 state，并行调用不会互相覆盖。
 */
export function chargeRun(state, points, extra = {}) {
  if (!state?.runId) return;
  const cost = Number(points) || 0;
  let patch = {};
  const next = updateRunState(state.runId, (fresh) => {
    patch = typeof extra === 'function' ? extra(fresh) : extra;
    return { ...fresh, ...patch, spentPoints: Number(fresh.spentPoints || 0) + cost };
  });
  Object.assign(state, patch, { spentPoints: next ? next.spentPoints : Number(state.spentPoints || 0) + cost });
}

/** 按项目累计花费计算的预算。reserve 同步占用额度，并发提交时不会一起越过上限；没提交成功要 release。 */
export function createBudget(state, budget) {
  let spent = Math.max(Number(state?.spentPoints || 0), projectSpentPoints(state?.projectId));
  return {
    reserve(cost) {
      const guard = budgetGuard({ budget, spent, nextCost: cost });
      if (guard.allow) spent += cost;
      return guard;
    },
    release(cost) { spent -= cost; },
  };
}

/** 平台扣点规则：实际成本 × 100 向上取整。 */
export const pointsOfCost = (actualCost) => Math.ceil((Number(actualCost) || 0) * 100);

/** 同项目所有集里符合条件的 run state（分析任务、资产主图都是跨集共用的）。 */
function projectRuns(projectId, match) {
  let names = [];
  try { names = readdirSync(stateDir()).filter((name) => name.endsWith('.json')); } catch { return []; }
  return names.map((name) => {
    try { return JSON.parse(readFileSync(join(stateDir(), name), 'utf8')); } catch { return null; }
  }).filter((state) => state?.runId && String(state.projectId || '') === String(projectId) && match(state));
}

const analysisCharged = (projectId, taskId) => projectRuns(projectId, (state) => state.analysisCharges?.[taskId] !== undefined).length > 0;

/** 已提交、还没等到结果的主图任务（可能是别的集提交的），取最近一次。 */
export function findPendingMain(projectId, assetId) {
  return projectRuns(projectId, (state) => state.pendingMains?.[assetId])
    .map((state) => state.pendingMains[assetId])
    .sort((a, b) => String(b.submittedAt).localeCompare(String(a.submittedAt)))[0] || null;
}

/** 主图有结果后清掉记录，不管是哪一集提交的。 */
export function clearPendingMain(projectId, assetId) {
  for (const { runId } of projectRuns(projectId, (state) => state.pendingMains?.[assetId])) {
    updateRunState(runId, (fresh) => {
      const { [assetId]: _done, ...rest } = fresh.pendingMains || {};
      return { ...fresh, pendingMains: rest };
    });
  }
}

/** 剧本分析的实际花费记账：多集共用一个分析任务，按任务只记一次；没完成的任务费用未定，不记。 */
export function recordAnalysisCost(state, taskId, task) {
  const points = pointsOfCost(task?.actualCost);
  const finished = ['completed', 'completed_with_errors'].includes(String(task?.status || ''));
  if (!state?.runId || !taskId || !finished || !(points > 0) || analysisCharged(state.projectId, taskId)) return 0;
  chargeRun(state, points, (fresh) => ({ analysisCharges: { ...(fresh.analysisCharges || {}), [taskId]: points } }));
  return points;
}

/** 没等分析结果就直接生成时，在判断预算前补记分析花费。查不到就先跳过，下次再补，不拖慢生成。 */
export async function reconcileAnalysisCost(base, token, state) {
  const taskId = String(state?.taskId || '');
  if (!taskId || analysisCharged(state.projectId, taskId)) return;
  const res = await httpJson(`${base}/api/v1/tasks/${encodeURIComponent(taskId)}`, { token, timeout: 8000 }, 2); // 2 = 不重试
  recordAnalysisCost(state, taskId, res.json?.data);
}

/** 补记分析花费后再开预算：不经过 run_advance 的出图工具用这个。 */
export async function openBudget(base, token, state, budget) {
  await reconcileAnalysisCost(base, token, state);
  return createBudget(state, budget);
}

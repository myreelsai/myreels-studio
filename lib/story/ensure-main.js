import { httpJson, httpJsonPaged } from '../core/http.js';
import { waitTaskStatuses, submitAssetGenerateBatch, ensureCanvas, resolveUserFileIdByUrl, syncGeneratedResult } from './client.js';
import { resolveAssetTemplateForAsset, styleWikiIdFromMetadata, ratioKeyFor, assetNeedsSubjectImage } from './templates.js';
import { assetOptimizePrompt } from './prompt.js';
import { variantHasImage, assetHasMainImage } from './image-state.js';
import { pluginTaskTitle } from './task-title.js';
import { chargeRun, clearPendingMain, findPendingMain } from '../core/spend.js';

// 已提交、还没等到结果的主图任务：最多续查 6 小时（与变体任务一致），超过就当作丢失、允许重新提交。
const MAIN_TASK_RESUME_MS = 6 * 60 * 60 * 1000;
const ENDED_WITHOUT_IMAGE = new Set(['failed', 'cancelled', 'canceled', 'error', 'partial_failed', 'completed_with_errors']);

/** 上次提交后还可能出图的主图任务 id。任务明确结束、平台查无此任务或超过时限时返回空；网络错误时继续等，不重复提交。 */
async function pendingMainTask(base, token, state, assetId) {
  const pending = findPendingMain(state?.projectId, assetId);
  if (!pending?.taskId) return '';
  if (!(Date.now() - Date.parse(pending.submittedAt) < MAIN_TASK_RESUME_MS)) return '';
  const task = await httpJson(`${base}/api/v1/tasks/${encodeURIComponent(pending.taskId)}`, { token });
  return task.status === 404 || ENDED_WITHOUT_IMAGE.has(String(task.json?.data?.status || '')) ? '' : String(pending.taskId);
}

const canvasEnsurePromises = new Map();
async function ensureCanvasForAssetMain(base, token, state, metadata) {
  const known = Number(state?.canvasProjectId || metadata?.canvasProjectId || 0);
  if (known > 0) return known;
  if (!state?.projectId) return 0;
  const key = `${base}|${state.projectId}|${state.groupId || ''}`;
  const pending = canvasEnsurePromises.get(key);
  if (pending) return pending;
  const task = ensureCanvas(base, token, state.projectId, state.groupId, '')
    .then((id) => Number(id || 0) || 0)
    .catch(() => 0)
    .finally(() => { canvasEnsurePromises.delete(key); });
  canvasEnsurePromises.set(key, task);
  return task;
}

/**
 * 主图优先：确保资产有主图，返回可用 URL。
 * 先生成资产级主图；失败时退化为已有变体图，避免变体在无垫图状态下生成。
 *
 * 花钱的动作都在这里完成，各工具不用各写一份：
 * - budget / cost：提交前占预算，提交成功立刻记到 state.runId；reserveAlso 是紧接着还要花的点数，两笔都够才开始；
 * - 提交后没等到结果的任务记在 state.pendingMains，再次调用只续查，不重复提交、不重复扣点。
 * 返回 submitted：本次新提交了任务；overBudget：被预算拦下；userFileId：主图已就绪但暂时只有文件 id。
 */
export async function ensureAssetMainImage({ base, token, asset, metadata, tool, state, budget, cost = 0, reserveAlso = 0 }) {
  if (!asset) return { url: '', taskId: '', fallback: false, blocker: '资产不存在' };
  // 主图已存在（url 或 fileId 任一有值）就绝不再生成；重新生成只能走抽卡
  if (assetHasMainImage(asset)) {
    if (String(asset.referenceImageUrl || '').trim()) return { url: String(asset.referenceImageUrl), taskId: '', fallback: false };
    return { url: '', taskId: '', fallback: false, blocker: '主图已存在（仅有 fileId、无 url）：不重复生成，重新生成请抽卡' };
  }
  if (!tool) return { url: '', taskId: '', fallback: false, blocker: '图片模型不存在' };
  const type = String(asset.assetType || '');
  if (!assetNeedsSubjectImage(type)) return { url: String(asset.referenceImageUrl || ''), taskId: '', fallback: false };
  let template = await resolveAssetTemplateForAsset(base, token, asset, type, metadata);
  if (!template.id) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    template = await resolveAssetTemplateForAsset(base, token, asset, type, metadata);
  }
  if (!template.id) return { url: '', taskId: '', fallback: false, blocker: `${type} 模板未选（重试后仍为空）` };
  const meta = metadata && typeof metadata === 'object' ? metadata : {};
  const body = {
    assetType: type,
    assetIds: [asset.id],
    targetScope: 'selected',
    generationTaskConfig: {
      serviceId: tool.serviceId,
      promptResourceId: tool.id,
      title: pluginTaskTitle('Story asset generation'),
      taskType: 'image',
      promptField: 'prompt',
      userInput: {
        aspect_ratio: String(meta[ratioKeyFor(type)] || state?.settings?.aspect || '9:16'),
        size: '2K',
        n: 1,
        ...(assetOptimizePrompt(type) ? { optimizePrompt: assetOptimizePrompt(type) } : {}),
        ...(styleWikiIdFromMetadata(meta) ? { prompt1WikiIds: [styleWikiIdFromMetadata(meta)] } : {}),
        prompt2WikiIds: [template.id],
      },
      finalParameters: {
        source: 'story_workbench',
        assetType: type,
        outputType: 'image',
        modelId: tool.id,
        model: tool.modelName,
        modelName: tool.modelName,
      },
    },
  };
  const syncAssetMain = async ({ taskId: mainTaskId, url, userFileId = '' }) => {
    if (!state?.projectId || !asset?.id || (!url && !userFileId)) return;
    try {
      const canvasId = await ensureCanvasForAssetMain(base, token, state, metadata);
      let fileId = String(userFileId || '').trim();
      if (!fileId && url) {
        fileId = String(await resolveUserFileIdByUrl(base, token, url, mainTaskId, { storyProjectId: state.projectId }).catch(() => '') || '').trim();
      }
      await syncGeneratedResult(base, token, {
        targetType: 'asset',
        storyProjectId: state.projectId,
        ...(canvasId ? { canvasProjectId: canvasId } : {}),
        ...(state.groupId ? { canvasProjectGroupId: Number(state.groupId) } : {}),
        assetId: asset.id,
        sourceRefType: 'story_asset',
        sourceRefId: String(asset.id),
        outputType: 'image',
        taskId: mainTaskId,
        idempotencyKey: `${state.projectId}:${mainTaskId}:${asset.id}:${fileId || url}`,
        ...(url ? { url } : {}),
        ...(fileId ? { userFileId: fileId } : {}),
      });
    } catch {
      /* 主图结果引用同步失败不影响主图本身；下次可补齐 */
    }
  };
  let taskId = await pendingMainTask(base, token, state, asset.id);
  let submitted = false;
  if (!taskId) {
    const guard = budget ? budget.reserve(cost + reserveAlso) : { allow: true };
    if (!guard.allow) return { url: '', taskId: '', fallback: false, overBudget: true, blocker: guard.reason };
    const r = await submitAssetGenerateBatch(base, token, state.projectId, body);
    taskId = String(r.json?.data?.items?.[0]?.taskId || '');
    budget?.release(taskId ? reserveAlso : cost + reserveAlso);
    if (r.status < 200 || r.status >= 300) {
      return { url: '', taskId: '', fallback: false, blocker: `主图提交失败（${r.status}）` };
    }
    submitted = Boolean(taskId);
    if (submitted) {
      chargeRun(state, cost, (fresh) => ({
        pendingMains: { ...(fresh.pendingMains || {}), [asset.id]: { taskId, submittedAt: new Date().toISOString() } },
      }));
    }
  }
  const statuses = taskId ? await waitTaskStatuses(base, token, [taskId], { intervalMs: 10000, maxRounds: 120 }).catch(() => null) : null;
  const status = String(statuses?.get(taskId) || '');
  const settled = !taskId || status === 'completed' || ENDED_WITHOUT_IMAGE.has(status);
  const fresh = (await httpJson(`${base}/api/v1/story-assets/${asset.id}`, { token })).json?.data || {};
  if (settled || assetHasMainImage(fresh)) clearPendingMain(state?.projectId, asset.id);
  if (String(fresh.referenceImageUrl || '').trim()) {
    await syncAssetMain({ taskId, url: String(fresh.referenceImageUrl), userFileId: fresh.referenceUserFileId || '' });
    return { url: String(fresh.referenceImageUrl), taskId, submitted, fallback: false };
  }
  if (Number(fresh.referenceUserFileId || 0) > 0) {
    return { url: '', userFileId: fresh.referenceUserFileId, taskId, submitted, fallback: false, blocker: '主图已存在（仅有 fileId、无 url）：不重复生成，重新生成请抽卡' };
  }
  // 任务还没有最终结果时不能拿变体图顶替：钱已经花了，主图随后可能就出来。
  if (!settled) return { url: '', taskId, submitted, fallback: false, blocker: '主图任务还没有结果，稍后再次调用会继续等待，不会重复提交' };
  const vs = (await httpJsonPaged(`${base}/api/v1/story-assets/${asset.id}/variants`, { token })).json?.data?.items || [];
  const chosen = vs.find((v) => variantHasImage(v));
  if (chosen) {
    const put = await httpJson(`${base}/api/v1/story-assets/${asset.id}`, {
      method: 'PUT',
      token,
      body: { referenceImageUrl: chosen.imageUrl || null, referenceUserFileId: chosen.userFileId || null },
    });
    if (put.status === 200) {
      await syncAssetMain({ taskId, url: String(chosen.imageUrl || ''), userFileId: chosen.userFileId || '' });
      return { url: String(chosen.imageUrl || ''), taskId, submitted, fallback: true };
    }
  }
  return { url: '', taskId, submitted, fallback: false, blocker: '主图任务没有出图' };
}

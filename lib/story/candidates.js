/**
 * 资产「抽卡」：一次给同一个目标生成 N 张候选图（不改现有图，只进候选列表）。
 *
 * 平台口径（与 WebUI 同源）：
 *  - 候选图 = 目标资产/变体下 variantType 为 asset_candidate / variant_candidate 的变体；
 *  - 一次请求 = candidates[] + groups[]，一个 group 对应一张任务，group.clientKeys 指向候选；
 *  - 选中某张后由 WebUI / myreels_asset_apply 写回目标变体。
 * 这里只负责「拼请求体 / 解析返回」，不含策略。
 */

const MAX_CANDIDATES_PER_DRAW = 10;

export function normalizeDrawCount(value, fallback = 0) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n <= 0) return Math.max(0, Math.floor(Number(fallback) || 0));
  return Math.min(n, MAX_CANDIDATES_PER_DRAW);
}

/**
 * 抽卡意图与张数：`draw=true` 表示抽卡且默认只抽 1 张；显式 candidates=N 才抽 N 张。
 * candidates=0 视为「不抽卡」（走补缺图流程），不丢错。
 */
export function resolveDrawRequest(drawFlag, candidates) {
  const flag = drawFlag === true;
  const provided = candidates !== undefined && candidates !== null && candidates !== '';
  if (!provided) return { requested: flag, count: flag ? 1 : 0, invalid: false };
  const n = normalizeDrawCount(candidates, 0);
  if (n > 0) return { requested: true, count: n, invalid: false };
  // 数字 0 = 明确不抽卡；其它非法值（-1、"abc"）要报错，避免静默走补图。
  if (Number(candidates) === 0) return { requested: false, count: 0, invalid: false };
  return { requested: true, count: 0, invalid: true };
}

function text(value) {
  return String(value || '').trim();
}

/** 候选的客户端键：同一目标多次抽卡必须唯一。 */
export function candidateClientKey(target, index) {
  const kind = target.kind === 'asset' ? 'asset' : 'variant';
  return `${kind}:${target.id}:draw${index}`;
}

/** 主图候选（asset_candidate）。 */
export function buildAssetCandidate({ asset, prompt, modelName, index }) {
  const sourcePrompt = text(prompt) || text(asset?.description) || text(asset?.displayName || asset?.name);
  return {
    clientKey: candidateClientKey({ kind: 'asset', id: asset.id }, index),
    assetId: String(asset.id),
    variant: {
      variantType: 'asset_candidate',
      prompt: sourcePrompt,
      modelName: modelName || null,
      metadata: {
        source: 'story_workbench_asset_candidate',
        displayScope: 'asset_candidate',
        assetType: String(asset.assetType || ''),
        promptScope: 'asset_batch',
        sourcePrompt,
        originalPrompt: sourcePrompt,
        createdFrom: 'asset_batch_generate',
        autoApplyOnComplete: false,
        drawnBy: 'myreels-studio',
        drawAt: new Date().toISOString(),
      },
    },
  };
}

/** 变体候选（variant_candidate），candidateForVariantId 指向目标变体。 */
export function buildVariantCandidate({ asset, variant, prompt, modelName, index }) {
  const sourcePrompt = text(prompt) || text(variant?.prompt) || text(variant?.description) || text(asset?.displayName || asset?.name);
  return {
    clientKey: candidateClientKey({ kind: 'variant', id: variant.id }, index),
    assetId: String(asset.id),
    variant: {
      variantType: 'variant_candidate',
      prompt: sourcePrompt,
      modelName: modelName || null,
      metadata: {
        source: 'story_workbench_variant_candidate',
        displayScope: 'variant_candidate',
        candidateForVariantId: String(variant.id),
        candidateForVariantType: String(variant.variantType || ''),
        assetType: String(asset.assetType || ''),
        promptScope: 'asset_variant_batch',
        sourcePrompt,
        originalPrompt: sourcePrompt,
        createdFrom: 'asset_variant_batch_generate',
        drawnBy: 'myreels-studio',
        drawAt: new Date().toISOString(),
      },
    },
  };
}

/** 一个候选对应一个 group（一张任务）。 */
export function buildCandidateGroup({ candidate, generate }) {
  return { groupKey: candidate.clientKey, clientKeys: [candidate.clientKey], generate };
}

/**
 * 解析 generate-batch 返回：把 group 上的任务与候选对应起来。
 * 返回 [{ clientKey, candidateId, taskId, status }]
 */
export function parseCandidateBatchResult(data) {
  // 平台返回两处 id：candidates[].variant.id 才是候选变体 id；
  // groups[].items[].id 是「批次条目 id」（direct-batch-item-…），不能当候选用。
  const candidateByClientKey = new Map();
  for (const item of Array.isArray(data?.candidates) ? data.candidates : []) {
    const clientKey = text(item?.clientKey || item?.client_key);
    const variantId = text(item?.variant?.id || item?.variantId || item?.variant_id);
    if (clientKey && variantId) candidateByClientKey.set(clientKey, variantId);
  }
  const rows = [];
  for (const group of Array.isArray(data?.groups) ? data.groups : []) {
    const items = Array.isArray(group?.items) ? group.items : [];
    for (const item of items) {
      const clientKey = text(item?.clientKey || item?.client_key) || text(group?.groupKey);
      rows.push({
        clientKey,
        candidateId: candidateByClientKey.get(clientKey) || text(item?.variantId || item?.variant_id || ''),
        taskId: text(item?.taskId || item?.task_id),
        status: text(item?.status) || (group?.success ? 'pending' : 'failed'),
        error: text(group?.errorCode || group?.message),
      });
    }
    if (!items.length && Array.isArray(group?.clientKeys)) {
      for (const clientKey of group.clientKeys) {
        const key = text(clientKey);
        rows.push({ clientKey: key, candidateId: candidateByClientKey.get(key) || '', taskId: '', status: group?.success ? 'pending' : 'failed', error: text(group?.errorCode || group?.message) });
      }
    }
  }
  return rows;
}

/** 候选变体是否已经有可用图（用于应用前校验）。 */
export function variantImageOf(variant) {
  const imageUrl = text(variant?.imageUrl || variant?.image_url);
  const userFileId = Number(variant?.userFileId || variant?.user_file_id || 0) || 0;
  return { imageUrl, userFileId, hasImage: Boolean(imageUrl || userFileId) };
}

/**
 * 落库用的图片地址：去掉签名 query，避免把两三天就过期的 token 写进资产记录。
 */
export function stripMediaQuery(url) {
  return text(url).split('?')[0].split('#')[0];
}
/**
 * 抽卡后自动设图的目标挑选：每个目标只取「最后完成」的那一张。
 * @param {Array} draws 抽卡结果行（需 clientKey/status/url）
 * @param {Map<string, any>} targetByClientKey clientKey → 目标（kind: asset|variant）
 */
export function selectAutoApplyDraws(draws, targetByClientKey) {
  const byTarget = new Map();
  for (const row of Array.isArray(draws) ? draws : []) {
    if (!row || row.status !== 'completed' || !row.url) continue;
    const target = targetByClientKey?.get?.(row.clientKey);
    if (!target) continue;
    const key = target.kind === 'asset' ? `asset:${target.asset?.id}` : `variant:${target.variant?.id}`;
    byTarget.set(key, { row, target });
  }
  return [...byTarget.values()];
}

/** 解析抽卡 clientKey：asset:<assetId>:drawN / variant:<variantId>:drawN */
export function parseDrawClientKey(clientKey) {
  const parts = String(clientKey || '').split(':');
  if (parts.length < 2) return null;
  const kind = parts[0];
  if (kind !== 'asset' && kind !== 'variant') return null;
  return { kind, id: parts[1] };
}

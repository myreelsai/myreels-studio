import { resolveDrawRequest, parseDrawClientKey } from './candidates.js';

/**
 * 抽卡目标解析（纯函数，方便测试）：
 *  - 给了 variantName：只抽这个变体；
 *  - 只给 assetName / assetType：默认只抽资产主图（不连带变体）；
 *  - 只有显式 drawVariants=true（用户明确说“所有变体一起抽”）才连带全部在用变体。
 */
export function planDrawTargets(entries, { sameName, onlyType, onlyName, onlyVariant, drawVariants }) {
  const targets = [];
  for (const { asset, variants } of entries || []) {
    if (!asset) continue;
    if (onlyType && asset.assetType !== onlyType) continue;
    if (onlyName && !sameName(asset.name, onlyName) && !sameName(asset.displayName, onlyName)) continue;
    const active = (variants || []).filter((v) => !['asset_candidate', 'variant_candidate'].includes(String(v.variantType || '')));
    if (onlyVariant) {
      const hit = active.find((v) => sameName(v.name, onlyVariant));
      if (hit) targets.push({ kind: 'variant', asset, variant: hit });
      continue;
    }
    targets.push({ kind: 'asset', asset });
    if (drawVariants === true) {
      for (const variant of active) targets.push({ kind: 'variant', asset, variant });
    }
  }
  return targets;
}
/** 资产提示词审查 / manual 资产提示词确认是否适用：抽卡（draw=true 或 candidates>0）直接生成，不审查。 */
export function appliesAssetPromptReview(stage, args) {
  if (stage !== 'assets') return false;
  const intent = resolveDrawRequest(args?.draw === true, args?.candidates);
  return !intent.requested;
}

/** 抽卡目标键：主图 asset:<assetId>，变体 variant:<variantId>；与 clientKey 前缀一致。 */
export function drawTargetKeyOf(target) {
  if (!target) return '';
  if (target.kind === 'asset') return target.asset?.id ? `asset:${String(target.asset.id)}` : '';
  if (target.kind === 'variant') return target.variant?.id ? `variant:${String(target.variant.id)}` : '';
  return '';
}

/**
 * 找出「同一目标」已有未完成抽卡任务的行。
 * 不同目标（不同资产、主图与变体之间）互不影响，可以并行提交；
 * 只有同一目标重复下单才可能重复扣费。未记录 clientKey 的历史行无法判定目标，返回在 unknown 中由调用方提示，不拦截。
 */
export function inflightDrawConflicts(inflightDraws, targets) {
  const wanted = new Map();
  for (const target of targets || []) {
    const key = drawTargetKeyOf(target);
    if (key) wanted.set(key, target);
  }
  const conflicts = [];
  const unknown = [];
  for (const row of inflightDraws || []) {
    const parsed = parseDrawClientKey(row?.clientKey);
    if (!parsed) { unknown.push(row); continue; }
    const key = `${parsed.kind}:${parsed.id}`;
    if (wanted.has(key)) conflicts.push({ row, key, target: wanted.get(key) });
  }
  return { conflicts, unknown };
}

/** 抽卡目标展示名（用于提示被跳过的目标）。 */
export function drawTargetLabel(target) {
  const assetName = String(target?.asset?.displayName || target?.asset?.name || target?.asset?.id || '');
  if (target?.kind === 'variant') return `${assetName}·${String(target?.variant?.name || target?.variant?.id || '')}`;
  return `${assetName}（主图）`;
}

/**
 * 按「同一目标」已有未完成抽卡任务过滤本次抽卡目标（纯函数）：
 * 冲突目标跳过并返回在 skipped 中，其余目标照常保留；未记录 clientKey 的历史行不参与冲突，只放在 unknown 中提示。
 */
export function filterDrawTargetsByInflight(drawTargets, inflightDraws) {
  const targets = Array.isArray(drawTargets) ? drawTargets : [];
  const { conflicts, unknown } = inflightDrawConflicts(inflightDraws, targets);
  if (!conflicts.length) return { targets: [...targets], conflicts: [], skipped: [], unknown };
  const conflictKeys = new Set(conflicts.map((item) => item.key));
  const skipped = targets.filter((target) => conflictKeys.has(drawTargetKeyOf(target)));
  return {
    targets: targets.filter((target) => !conflictKeys.has(drawTargetKeyOf(target))),
    conflicts,
    skipped,
    unknown,
  };
}

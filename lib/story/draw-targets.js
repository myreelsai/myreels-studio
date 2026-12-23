import { resolveDrawRequest } from './candidates.js';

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

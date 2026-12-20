/** 资产/变体匹配的纯函数，供 myreels_asset_detail 使用，便于单测。 */

export const isVariantContainer = (assetType) => assetType === 'item' || assetType === 'creature';

/** 该资产是否需要为按名字查变体而进入（物品/生物容器总是进入）。 */
export function assetMayContain(asset, assetName = '') {
  const target = String(assetName || '').trim();
  if (!target) return true;
  const name = String(asset?.name || '');
  return name === target || name.includes(target) || isVariantContainer(String(asset?.assetType || ''));
}

/** 判断一个变体是否命中查询条件（variantId 优先，其次 variantName，最后 assetName）。 */
export function matchVariant(variant, { variantId = '', variantName = '', assetName = '', assetType = '' } = {}) {
  const id = String(variantId || '').trim();
  if (id) return String(variant?.id || '') === id;
  const name = String(variant?.name || '');
  const vName = String(variantName || '').trim();
  const aName = String(assetName || '').trim();
  if (vName) {
    if (name === vName || name === `${aName}·${vName}` || name.includes(vName)) return true;
    const metaName = String(variant?.metadata?.displayName || variant?.metadata?.archivedName || '');
    return Boolean(metaName && metaName.includes(vName));
  }
  if (aName) {
    if (isVariantContainer(String(assetType || ''))) {
      return name.includes(aName) || String(variant?.metadata?.originalAssetName || '') === aName;
    }
    return true; // 非容器资产：给了资产名就返回其全部变体
  }
  return false;
}
/** 是否为历史候选快照（抽卡候选 / 旧图快照），默认不参与资产详情展示。 */
export function isCandidateVariant(variant) {
  const type = String(variant?.variantType || '');
  if (type === 'variant_candidate' || type === 'asset_candidate') return true;
  const meta = variant?.metadata;
  if (meta && typeof meta === 'object' && (meta.archivedFromUrl || meta.candidateForVariantId)) return true;
  return false;
}

/** 资产详情用：默认隐藏历史候选快照。 */
export function filterDetailVariants(list, { includeCandidates = false } = {}) {
  const items = Array.isArray(list) ? list : [];
  return includeCandidates ? items.slice() : items.filter((v) => !isCandidateVariant(v));
}

/** 找出指向这些变体的历史候选快照（metadata.candidateForVariantId）。 */
export function candidateSnapshotsFor(items, hits) {
  const ids = new Set((Array.isArray(hits) ? hits : []).map((v) => String(v?.id || '')));
  if (!ids.size) return [];
  return (Array.isArray(items) ? items : []).filter((v) => isCandidateVariant(v)
    && ids.has(String(v?.metadata?.candidateForVariantId || '')));
}

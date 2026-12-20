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
    return name === vName || name === `${aName}·${vName}` || name.includes(vName);
  }
  if (aName) {
    if (isVariantContainer(String(assetType || ''))) {
      return name.includes(aName) || String(variant?.metadata?.originalAssetName || '') === aName;
    }
    return true; // 非容器资产：给了资产名就返回其全部变体
  }
  return false;
}
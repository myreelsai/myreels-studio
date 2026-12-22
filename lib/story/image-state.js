export function variantHasImage(variant) {
  if (!variant || typeof variant !== 'object') return false;
  return Boolean(
    String(variant.imageUrl || '').trim() ||
      String(variant.userFileId || '').trim() ||
      String(variant.thumbnailUrl || '').trim()
  );
}

/** 资产主图是否已存在（url 或 fileId 任一有值）；已有主图就绝不再生成，只能抽卡。 */
export function assetHasMainImage(asset) {
  if (!asset || typeof asset !== 'object') return false;
  return Boolean(
    String(asset.referenceImageUrl || '').trim() ||
      Number(asset.referenceUserFileId || 0) > 0
  );
}

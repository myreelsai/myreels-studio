/**
 * 旧图快照：任何「重新生成并覆盖当前图」的操作，先把被替换掉的旧图登记成一个候选变体。
 *
 * 与抽卡候选同一套数据结构（variantType=variant_candidate / asset_candidate + metadata），
 * 所以在 WebUI 故事台的候选列表里看得到、也能回滚切换回去，而不是被无声覆盖。
 */
import { createStoryVariant, getStoryAsset, resolveUserFileIdByUrl } from './client.js';
import { httpJsonPaged } from '../core/http.js';
import { stripMediaQuery } from './candidates.js';

function text(value) {
  return String(value || '').trim();
}

function stamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/**
 * 旧图是否已在「同一目标」的候选列表里（按文件名比较，忽略签名 query 与相对/绝对前缀）。
 * 只比对同一变体（或主图）的候选，避免同一张图在别的变体上被误判成"已归档"。
 */
export function hasArchivedImage(variants, imageUrl, { variantId = '', targetType = 'variant' } = {}) {
  const target = stripMediaQuery(imageUrl).split('/').pop();
  if (!target) return false;
  return (Array.isArray(variants) ? variants : []).some((v) => {
    const type = String(v?.variantType || '');
    if (!['asset_candidate', 'variant_candidate'].includes(type)) return false;
    const archived = stripMediaQuery(v?.metadata?.archivedFromUrl || '').split('/').pop();
    const current = stripMediaQuery(v?.imageUrl || '').split('/').pop();
    if (archived !== target && current !== target) return false;
    const meta = v?.metadata && typeof v.metadata === 'object' ? v.metadata : {};
    // 主图：asset_candidate 本身就是资产级候选（抽卡候选或旧主图快照），同一张图已在候选列表就算已保留
    if (targetType === 'main') return type === 'asset_candidate' || String(meta.archivedFrom || '') === 'main';
    const scopeId = String(meta.candidateForVariantId || meta.archivedFromVariantId || '');
    return !scopeId || scopeId === String(variantId || '');
  });
}

async function listVariants(base, token, assetId) {
  const res = await httpJsonPaged(`${base}/api/v1/story-assets/${assetId}/variants`, { token });
  return res.json?.data?.items || [];
}

/**
 * 把一张即将被覆盖的旧图登记为候选。
 * @returns {{ok:boolean, skipped?:boolean, reason?:string, candidateId?:string, error?:string}}
 */
export async function archivePreviousImage({
  base,
  token,
  assetId,
  targetType = 'variant',
  variantId = '',
  name = '',
  prompt = '',
  imageUrl = '',
  userFileId = 0,
  thumbnailUrl = '',
  reason = 'regenerate',
}) {
  const storedUrl = stripMediaQuery(imageUrl);
  let fileId = Number(userFileId || 0) || 0;
  if (!assetId || (!storedUrl && !fileId)) return { ok: true, skipped: true, reason: '没有可归档的旧图' };
  // 只拿到 url 的老数据：补一次 userFileId，候选才算完整（解析不到也不影响归档）。
  if (!fileId && storedUrl) {
    fileId = Number(await resolveUserFileIdByUrl(base, token, storedUrl, '', {}).catch(() => '')) || 0;
  }

  // 去重：同一个旧图只归档一次（避免反复重试把同一张图存很多份）。
  const variants = await listVariants(base, token, assetId).catch(() => []);
  const duplicated = hasArchivedImage(variants, storedUrl, { variantId, targetType });
  if (duplicated) return { ok: true, skipped: true, reason: '旧图已在候选列表里' };

  const candidateName = `旧图快照·${name || (targetType === 'main' ? '主图' : '变体')}·${stamp()}`;
  const res = await createStoryVariant(base, token, assetId, {
    variantType: targetType === 'main' ? 'asset_candidate' : 'variant_candidate',
    name: candidateName,
    prompt: text(prompt),
    imageUrl: storedUrl,
    ...(thumbnailUrl ? { thumbnailUrl: stripMediaQuery(thumbnailUrl) } : {}),
    ...(fileId ? { userFileId: fileId } : {}),
    status: 'completed',
    metadata: {
      candidateForVariantId: targetType === 'variant' ? variantId : '',
      displayScope: targetType === 'main' ? 'asset_candidate' : 'variant_candidate',
      // 平台对候选变体会把 name 存成 null，名字放 metadata 里才留得住。
      archivedName: candidateName,
      displayName: candidateName,
      autoArchived: true,
      archivedAt: new Date().toISOString(),
      archivedFrom: targetType,
      archivedFromVariantId: targetType === 'variant' ? variantId : '',
      archivedFromUrl: storedUrl,
      archivedReason: reason,
    },
  }).catch((error) => ({ error }));
  if (res?.error) return { ok: false, error: String(res.error?.message || res.error) };
  if (!(res.status >= 200 && res.status < 300)) {
    return { ok: false, error: `归档旧图失败：HTTP ${res.status} ${String(res.text || '').slice(0, 140)}` };
  }
  return { ok: true, candidateId: String(res.json?.data?.id || '') };
}

/** 归档某个变体当前的图（读取最新状态后归档）。 */
export async function archiveVariantImage({ base, token, assetId, variantId, reason }) {
  const variants = await listVariants(base, token, assetId).catch(() => []);
  const variant = variants.find((v) => String(v.id) === String(variantId));
  if (!variant) return { ok: true, skipped: true, reason: '找不到变体' };
  return archivePreviousImage({
    base,
    token,
    assetId,
    targetType: 'variant',
    variantId,
    name: String(variant.name || ''),
    prompt: String(variant.prompt || ''),
    imageUrl: String(variant.imageUrl || ''),
    userFileId: Number(variant.userFileId || 0) || 0,
    thumbnailUrl: String(variant.thumbnailUrl || ''),
    reason,
  });
}

/** 归档资产主图当前的图。 */
export async function archiveAssetMainImage({ base, token, assetId, reason }) {
  const res = await getStoryAsset(base, token, assetId).catch(() => null);
  const asset = res?.json?.data || {};
  return archivePreviousImage({
    base,
    token,
    assetId,
    targetType: 'main',
    name: String(asset.name || asset.displayName || ''),
    // 带上描述，避免快照变成“空提示词”，也方便以后回溯这张图是按什么生成的
    prompt: String(asset.description || ''),
    imageUrl: String(asset.referenceImageUrl || ''),
    userFileId: Number(asset.referenceUserFileId || 0) || 0,
    reason,
  });
}
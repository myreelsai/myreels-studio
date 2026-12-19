/**
 * 把一张候选图写回目标（变体图或资产主图）。
 *
 * 抽卡工具与 run_advance「生成后自动设为当前图」共用这一份逻辑，避免两套写法漂移：
 *  - 先走平台 generated-results/sync（与 WebUI 选候选同一条路径）；
 *  - 同步没写回目标图时退回直接 PATCH 变体（写 imageUrl/userFileId/selectedCandidate 元数据）；
 *  - 主图走 PUT /story-assets/:id；
 *  - 最后回读校验，不一致就报错，不假装成功。
 */
import { syncGeneratedResult, updateAssetVariant, updateStoryAsset } from './client.js';
import { stripMediaQuery } from './candidates.js';

function num(value) {
  return Number(value || 0) || 0;
}

export async function applyCandidateImage({
  base,
  token,
  storyProjectId,
  assetId,
  targetType = 'variant',
  targetVariantId = '',
  candidateId,
  candidateVariantType = 'variant_candidate',
  imageUrl,
  userFileId = 0,
  taskId = '',
  listVariants,
}) {
  const storedImageUrl = stripMediaQuery(imageUrl);
  if (!storedImageUrl) return { ok: false, blockers: ['候选没有可用图片地址'] };
  const blockers = [];
  let method = '';
  const fileId = num(userFileId);

  if (targetType === 'variant') {
    const sync = await syncGeneratedResult(base, token, {
      targetType: 'asset_variant',
      storyProjectId,
      storyAssetId: assetId,
      variantId: candidateId,
      parentVariantId: targetVariantId,
      variantType: String(candidateVariantType || 'variant_candidate'),
      outputType: 'image',
      url: storedImageUrl,
      ...(fileId ? { userFileId: fileId } : {}),
      ...(taskId ? { taskId } : {}),
    }).catch(() => null);
    if (sync && sync.status >= 200 && sync.status < 300) method = 'sync';

    const afterList = await listVariants(assetId).catch(() => []);
    const after = afterList.find((v) => String(v.id) === String(targetVariantId)) || {};
    const afterImage = String(after.imageUrl || '');
    const targetName = storedImageUrl.split('/').pop();
    const samePath = afterImage ? afterImage.split('?')[0].endsWith(targetName) : false;
    if (!samePath) {
      const patch = await updateAssetVariant(base, token, targetVariantId, {
        imageUrl: storedImageUrl,
        ...(fileId ? { userFileId: fileId } : {}),
        ...(taskId ? { taskId } : {}),
        metadata: {
          selectedCandidateVariantId: candidateId,
          selectedCandidateAt: new Date().toISOString(),
          ...(taskId ? { selectedCandidateTaskId: taskId } : {}),
          ...(fileId ? { selectedUserFileId: fileId } : {}),
        },
      }).catch(() => null);
      if (patch && patch.status >= 200 && patch.status < 300) method = method ? `${method}+patch` : 'patch';
      else blockers.push(`写回变体失败：HTTP ${patch?.status || '?'} ${String(patch?.text || '').slice(0, 140)}`);
    }

    const verifyList = await listVariants(assetId).catch(() => []);
    const applied = verifyList.find((v) => String(v.id) === String(targetVariantId)) || {};
    const nowUrl = String(applied.imageUrl || '');
    const sameVerify = nowUrl ? nowUrl.split('?')[0].endsWith(storedImageUrl.split('/').pop()) : false;
    const sameFile = fileId ? num(applied.userFileId) === fileId : Boolean(nowUrl);
    if (!blockers.length && (!sameVerify || !sameFile)) {
      blockers.push(`写回后校验不一致：期望 ${storedImageUrl.split('/').pop()} / file ${fileId}，实际 ${nowUrl.split('/').pop()} / file ${applied.userFileId}`);
    }
  } else {
    const patch = await updateStoryAsset(base, token, assetId, {
      referenceImageUrl: storedImageUrl,
      ...(fileId ? { referenceUserFileId: fileId } : {}),
      metadata: { selectedCandidateVariantId: candidateId, selectedCandidateAt: new Date().toISOString() },
    }).catch(() => null);
    if (patch && patch.status >= 200 && patch.status < 300) method = 'asset-main';
    else blockers.push(`写回主图失败：HTTP ${patch?.status || '?'} ${String(patch?.text || '').slice(0, 140)}`);
  }

  return {
    ok: !blockers.length,
    method,
    imageUrl: storedImageUrl,
    userFileId: fileId,
    blockers,
  };
}
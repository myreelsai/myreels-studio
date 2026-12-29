/**
 * 把一张候选图写回目标（变体图或资产主图）。
 *
 * 抽卡工具与 run_advance「生成后自动设为当前图」共用这一份逻辑，避免两套写法漂移：
 *  - 先走平台 generated-results/sync（与 WebUI 选候选同一条路径）；
 *  - 同步没写回目标图时退回直接 PATCH 变体（写 imageUrl/userFileId/selectedCandidate 元数据）；
 *  - 主图走 PUT /story-assets/:id；
 *  - 最后回读校验，不一致就报错，不假装成功。
 */
import { syncGeneratedResult, updateAssetVariant, updateStoryAsset, getStoryAsset, resolveUserFileIdByUrl } from './client.js';
import { archivePreviousImage } from './archive.js';
import { stripMediaQuery } from './candidates.js';

function num(value) {
  return Number(value || 0) || 0;
}

export async function applyCandidateImage({
  base,
  token,
  storyProjectId,
  canvasProjectId = 0,
  canvasProjectGroupId = 0,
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
  let fileId = num(userFileId);
  // 候选只带 url 时补一次解析；候选自带 fileId 时不动（按 url 反查并不稳定，不能覆盖原值）
  if (!fileId) {
    fileId = num(await resolveUserFileIdByUrl(base, token, storedImageUrl, '', {}).catch(() => '')) || 0;
  }

  // 覆盖前先记下旧图内容：先归档成候选，归档成功才允许覆盖（读取失败/归档失败都不覆盖，避免丢旧图）。
  let previous = null;
  let previousKnown = true;
  if (targetType === 'variant') {
    // listVariants 失败/被注入实现吞成 [] 时拿不到目标变体：同样按“读不到旧图”处理，绝不贸然覆盖
    const listRes = await listVariants(assetId).catch(() => null);
    previous = Array.isArray(listRes) ? (listRes.find((v) => String(v.id) === String(targetVariantId)) || null) : null;
    if (!previous) previousKnown = false;
  } else {
    const assetRes = await getStoryAsset(base, token, assetId).catch(() => null);
    previous = assetRes && assetRes.status === 200 ? (assetRes.json?.data || null) : null;
    if (!previous) previousKnown = false;
  }
  const previousImageUrl = targetType === 'variant' ? String(previous?.imageUrl || '') : String(previous?.referenceImageUrl || '');
  const previousUserFileId = Number(targetType === 'variant' ? previous?.userFileId : previous?.referenceUserFileId) || 0;
  let archiveNote = '';
  let archivedCandidateId = '';
  const archivePrevious = async () => {
    if (!previousKnown) return { ok: false, error: '读取当前图失败，无法确认旧图已保存' };
    if (!previousImageUrl && !previousUserFileId) return { ok: true, skipped: true };
    // 旧图就是要写回的这张（重复应用同一张）时不归档，避免候选里出现和当前图一样的条目。
    if (previousImageUrl && stripMediaQuery(previousImageUrl).split('/').pop() === stripMediaQuery(storedImageUrl).split('/').pop()) return { ok: true, skipped: true };
    const archived = await archivePreviousImage({
      base,
      token,
      assetId,
      targetType,
      variantId: targetType === 'variant' ? targetVariantId : '',
      name: String(targetType === 'variant' ? previous?.name || '' : previous?.name || previous?.displayName || ''),
      prompt: String(previous?.prompt || ''),
      imageUrl: previousImageUrl,
      userFileId: previousUserFileId,
      thumbnailUrl: String(previous?.thumbnailUrl || ''),
      reason: 'apply-candidate',
    }).catch((error) => ({ ok: false, error: String(error?.message || error) }));
    if (archived && !archived.ok) return { ok: false, error: String(archived.error || '未知原因') };
    if (archived?.candidateId) archivedCandidateId = String(archived.candidateId);
    return { ok: true, skipped: Boolean(archived?.skipped) };
  };

  if (targetType === 'variant') {
    // 旧图必须先落成候选才允许覆盖当前图；归档失败就中止（旧图仍是当前图）
    const archived = await archivePrevious();
    if (!archived.ok) {
      blockers.push(`旧图归档失败，已中止覆盖（旧图仍为当前图）：${archived.error}`);
    } else {
    const sync = await syncGeneratedResult(base, token, {
      targetType: 'asset_variant',
      storyProjectId,
      ...(Number(canvasProjectId) > 0 ? { canvasProjectId: Number(canvasProjectId) } : {}),
      ...(Number(canvasProjectGroupId) > 0 ? { canvasProjectGroupId: Number(canvasProjectGroupId) } : {}),
      storyAssetId: assetId,
      sourceRefType: 'story_asset_variant',
      sourceRefId: String(targetVariantId),
      // 平台 sync 用 variantId 作为“要更新图片的目标变体”；之前误传 candidateId 导致只更新了候选自身、目标变体图没变。
      variantId: targetVariantId,
      parentVariantId: candidateId,
      variantType: String(candidateVariantType || 'variant_candidate'),
      outputType: 'image',
      ...(taskId ? { idempotencyKey: `${storyProjectId}:${taskId}:${targetVariantId}:${fileId || storedImageUrl}` } : {}),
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
        status: 'completed',
        imageUrl: storedImageUrl,
        thumbnailUrl: storedImageUrl,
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
    if (!blockers.length && !sameVerify) {
      blockers.push(`写回后校验不一致：期望 ${storedImageUrl.split('/').pop()}，实际 ${nowUrl.split('/').pop()}`);
    } else if (!blockers.length && !sameFile) {
      // 图片确认写回；fileId 以平台为准（按 url 反查 id 不稳定，不作为失败条件）
      if (!archiveNote) archiveNote = `fileId 与平台不一致（平台 ${applied.userFileId || 0}），已按 url 写回`;
    }
    }
  } else {
    // 旧主图必须先落成候选才允许覆盖；归档失败就中止（旧主图仍是当前主图）
    const archived = await archivePrevious();
    if (!archived.ok) {
      blockers.push(`旧主图归档失败，已中止覆盖（旧主图仍为当前主图）：${archived.error}`);
    } else {
    const sync = await syncGeneratedResult(base, token, {
      targetType: 'asset',
      storyProjectId,
      ...(Number(canvasProjectId) > 0 ? { canvasProjectId: Number(canvasProjectId) } : {}),
      ...(Number(canvasProjectGroupId) > 0 ? { canvasProjectGroupId: Number(canvasProjectGroupId) } : {}),
      storyAssetId: assetId,
      assetId,
      sourceRefType: 'story_asset',
      sourceRefId: String(assetId),
      outputType: 'image',
      ...(taskId ? { idempotencyKey: `${storyProjectId}:${taskId}:${assetId}:${fileId || storedImageUrl}` } : {}),
      url: storedImageUrl,
      ...(fileId ? { userFileId: fileId } : {}),
      ...(taskId ? { taskId } : {}),
    }).catch(() => null);
    if (sync && sync.status >= 200 && sync.status < 300) method = 'sync';
    const patch = await updateStoryAsset(base, token, assetId, {
      referenceImageUrl: storedImageUrl,
      ...(fileId ? { referenceUserFileId: fileId } : {}),
      metadata: { selectedCandidateVariantId: candidateId, selectedCandidateAt: new Date().toISOString() },
    }).catch(() => null);
    if (patch && patch.status >= 200 && patch.status < 300) {
      method = method ? `${method}+asset-main` : 'asset-main';
      const verifyAsset = (await getStoryAsset(base, token, assetId).catch(() => null))?.json?.data || {};
      const nowMain = String(verifyAsset.referenceImageUrl || '');
      const sameMain = nowMain ? nowMain.split('?')[0].endsWith(storedImageUrl.split('/').pop()) : false;
      const sameMainFile = fileId ? num(verifyAsset.referenceUserFileId) === fileId : Boolean(nowMain);
      if (!sameMain) {
        blockers.push(`主图写回后校验不一致：期望 ${storedImageUrl.split('/').pop()}，实际 ${nowMain.split('/').pop()}`);
      } else if (!sameMainFile && !archiveNote) {
        archiveNote = `fileId 与平台不一致（平台 ${verifyAsset.referenceUserFileId || 0}），已按 url 写回`;
      }
    } else blockers.push(`写回主图失败：HTTP ${patch?.status || '?'} ${String(patch?.text || '').slice(0, 140)}`);
    }
  }

  return {
    ok: !blockers.length,
    method,
    imageUrl: storedImageUrl,
    userFileId: fileId,
    ...(archiveNote ? { archiveNote } : {}),
    ...(archivedCandidateId ? { archivedCandidateId } : {}),
    blockers,
  };
}

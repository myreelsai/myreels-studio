import { CODES, canvasError } from '../core/errors.js';
import {
  buildClients, targetCanvasId, loadDoc, executeRestWrite, audit, createRestCall, assertCanWriteCanvas,
} from '../runtime/context.js';

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

export function buildStoryArchiveMetadata({ storyAssetId, variantId } = {}) {
  const sourceRefType = variantId ? 'story_asset_variant' : 'story_asset';
  const sourceRefId = variantId || storyAssetId;
  return {
    sourceRefType, source_ref_type: sourceRefType, sourceRefId, source_ref_id: sourceRefId,
    storyAssetId, story_asset_id: storyAssetId,
    ...(variantId ? { variantId, variant_id: variantId, storyAssetVariantId: variantId, story_asset_variant_id: variantId } : {}),
    storyArchive: variantId ? { storyAssetId, variantId, storyAssetVariantId: variantId } : { storyAssetId },
  };
}

export function buildStoryAssetCandidatePayload({ fileId, url, prompt = '', asset = {}, archivedAt, archiveMeta }) {
  const assetType = String(asset?.assetType || asset?.asset_type || 'character').toLowerCase();
  const sourcePrompt = String(prompt || '').trim();
  return {
    variantType: 'asset_candidate',
    prompt: sourcePrompt || String(asset?.description || ''),
    ...(url ? { imageUrl: url, thumbnailUrl: url } : {}),
    userFileId: String(fileId),
    status: 'completed',
    metadata: {
      source: 'story_workbench_asset_candidate', displayScope: 'asset_candidate', assetDisplayScope: 'asset_candidate',
      assetType, promptScope: 'canvas_element_story_archive', sourcePrompt, originalPrompt: sourcePrompt,
      createdFrom: 'canvas_element_story_archive', referenceImageSource: 'canvas_element_story_archive',
      referenceImageUpdatedAt: archivedAt, canvasElementArchive: archiveMeta,
    },
  };
}

export function buildStoryVariantCandidatePayload({ fileId, url, prompt = '', asset = {}, variant = {}, variantId = '', archivedAt, archiveMeta }) {
  const assetType = String(asset?.assetType || asset?.asset_type || 'character').toLowerCase();
  const variantType = String(variant?.variantType || variant?.variant_type || 'variant');
  const sourcePrompt = String(prompt || '').trim();
  return {
    variantType: 'variant_candidate',
    prompt: sourcePrompt || String(variant?.prompt || ''),
    ...(url ? { imageUrl: url, thumbnailUrl: url } : {}),
    userFileId: String(fileId),
    status: 'completed',
    metadata: {
      source: 'story_workbench_variant_candidate', displayScope: 'variant_candidate', assetDisplayScope: 'variant_candidate',
      candidateForVariantId: variantId || variant?.id || null, candidateForVariantType: variantType, assetType,
      promptScope: 'canvas_element_story_archive', sourcePrompt, originalPrompt: sourcePrompt,
      createdFrom: 'canvas_element_story_archive', referenceImageSource: 'canvas_element_story_archive',
      referenceImageUpdatedAt: archivedAt, canvasElementArchive: archiveMeta,
    },
  };
}

export function buildStoryAssetPatch({ asset = {}, fileId, url, candidateId = '', archivedAt, archiveMeta }) {
  return {
    ...(url ? { referenceImageUrl: url, reference_image_url: url } : {}),
    referenceUserFileId: String(fileId), reference_user_file_id: String(fileId),
    metadata: {
      ...(isObj(asset?.metadata) ? asset.metadata : {}),
      selectedCandidateVariantId: candidateId, selected_candidate_variant_id: candidateId, selectedCandidateAt: archivedAt,
      ...(Number.isFinite(Date.parse(archivedAt)) ? { selectedCandidateSelectionAtMs: Date.parse(archivedAt) } : {}),
      referenceImageSource: 'canvas_element_story_archive', referenceImageUpdatedAt: archivedAt, canvasElementArchive: archiveMeta,
    },
  };
}

export function buildStoryVariantPatch({ variant = {}, fileId, url, candidateId = '', archivedAt, archiveMeta }) {
  return {
    ...(url ? { imageUrl: url, thumbnailUrl: url } : {}),
    userFileId: String(fileId), user_file_id: String(fileId), status: 'completed',
    metadata: {
      ...(isObj(variant?.metadata) ? variant.metadata : {}),
      selectedCandidateVariantId: candidateId, selected_candidate_variant_id: candidateId, selectedCandidateAt: archivedAt,
      ...(Number.isFinite(Date.parse(archivedAt)) ? { selectedCandidateSelectionAtMs: Date.parse(archivedAt) } : {}),
      referenceImageSource: 'canvas_element_story_archive', referenceImageUpdatedAt: archivedAt, canvasElementArchive: archiveMeta,
    },
  };
}

function normalizeMetadata(value) {
  if (isObj(value)) return value;
  if (typeof value === 'string' && value.trim()) { try { const p = JSON.parse(value); return isObj(p) ? p : {}; } catch { return {}; } }
  return {};
}

const STORY_ARCHIVE_METADATA_KEYS = [
  'sourceRefType', 'source_ref_type', 'sourceRefId', 'source_ref_id', 'storyAssetId', 'story_asset_id',
  'variantId', 'variant_id', 'storyAssetVariantId', 'story_asset_variant_id', 'storyArchive', 'storyShotId',
  'story_shot_id', 'storyProjectId', 'storyEpisodeId',
];

export function stripStoryArchiveMetadata(value) {
  const clean = { ...normalizeMetadata(value) };
  for (const key of STORY_ARCHIVE_METADATA_KEYS) delete clean[key];
  return clean;
}

function storyError(res, what) {
  const status = res?.status;
  const msg = res?.json?.error || res?.json?.message || res?.text || `HTTP ${status}`;
  const text = typeof msg === 'object' ? (msg.message || JSON.stringify(msg)) : String(msg);
  if (status === 401) return canvasError(CODES.NEEDS_LOGIN, `${what}：需要登录（401）`, { stage: 'auth', httpStatus: 401 });
  if (status === 403) return canvasError(CODES.BLOCKED, `${what}：无权限（403）${text}`, { stage: 'permission', httpStatus: 403 });
  if (status === 404) return canvasError(CODES.NOT_FOUND, `${what}：资源不存在（404）`, { stage: 'fetch', httpStatus: 404 });
  if (status === 'ERR') return canvasError(CODES.UNKNOWN, `${what}超时/网络异常`, { stage: 'fetch' });
  return canvasError(CODES.INTERNAL, `${what}失败：${text.slice(0, 240)}`, { stage: 'fetch', httpStatus: typeof status === 'number' ? status : undefined });
}

async function callApi(rest, method, path, body, what) {
  const res = await rest.call(method, path, body);
  if (!res?.ok || res?.json?.success === false) throw storyError(res, what);
  return res.json?.data !== undefined ? res.json.data : res.json;
}

function pickFolder(folders, { folderId, folderName, canvasId, fallbackId } = {}) {
  const list = Array.isArray(folders) ? folders : [];
  if (folderId !== undefined && folderId !== null && String(folderId).trim()) {
    const found = list.find((f) => String(f.id) === String(folderId));
    return found || { id: Number.isFinite(Number(folderId)) ? Number(folderId) : folderId, name: '', folder_key: '' };
  }
  if (folderName) {
    const found = list.find((f) => String(f.name || f.folderName || '').trim() === String(folderName).trim());
    if (found) return found;
    return null;
  }
  // WebUI 的故事库入库与未指定子文件夹的普通入库都落到「当前画布根文件夹」（不是文件当前所在的临时目录）。
  const currentCanvasRoot = list.find((f) => Number(f.canvas_project_id ?? f.canvasProjectId) === Number(canvasId)
    && /canvas/i.test(String(f.folder_scope || 'canvas')) && String(f.folder_key ?? f.folderKey ?? '') === 'root');
  if (currentCanvasRoot) return currentCanvasRoot;
  const canvasFolder = list.find((f) => Number(f.canvas_project_id ?? f.canvasProjectId) === Number(canvasId));
  if (canvasFolder) return canvasFolder;
  if (fallbackId !== undefined && fallbackId !== null) {
    const found = list.find((f) => String(f.id) === String(fallbackId));
    if (found) return found;
  }
  return list.find((f) => /asset|资产|素材/i.test(String(f.folder_key || f.folderKey || f.name || '')))
    || list[0] || null;
}

function activeImageVersion(el) {
  return Array.isArray(el.imageVersions)
    ? el.imageVersions.find((v) => v.id === el.activeImageVersionId) || null : null;
}

function elementMedia(el) {
  const active = activeImageVersion(el);
  const fileId = Number(el.fileId) > 0 ? Number(el.fileId) : Number(active?.fileId) > 0 ? Number(active.fileId) : 0;
  const url = String(el.src || active?.src || '').trim();
  return { fileId, url, fileName: el.fileName || active?.fileName || '' };
}

function archiveElementPatch({ el, fileId, fileMetadata }) {
  const active = activeImageVersion(el);
  const versions = Array.isArray(el.imageVersions)
    ? el.imageVersions.map((v) => (active && v.id === active.id ? { ...v, fileId, fileMetadata } : v)) : undefined;
  return {
    fileMetadata,
    ...(Number(fileId) > 0 ? { fileId: Number(fileId) } : {}),
    ...(versions ? { imageVersions: versions } : {}),
  };
}

function requireFolderId(value, what = '入库') {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    throw canvasError(CODES.INVALID_INPUT, `${what}缺少有效的目标文件夹，请传 folderId（可先调用 folders 查看）`, { stage: 'validate' });
  }
  return n;
}

function fileArchiveMetadata({ file, fileId, storyMeta, folderId, canvasId, elementId, archivedAt }) {
  const base = normalizeMetadata(file?.metadata);
  const clean = stripStoryArchiveMetadata(base);
  return {
    ...clean,
    ...storyMeta,
    canvasElementArchive: {
      ...(isObj(base.canvasElementArchive) ? base.canvasElementArchive : {}),
      canvasElementId: elementId, folderId: folderId ?? null, canvasProjectId: canvasId, userFileId: Number(fileId), archivedAt,
    },
  };
}

export async function folders(ctx) {
  const p = ctx.params || {};
  const clients = await buildClients(ctx);
  const canvasId = targetCanvasId(ctx, p);
  const rc = ctx.runContext || {};
  const list = await clients.files.listFolders({ canvasProjectId: canvasId || null, projectGroupId: Number(p.projectGroupId || rc.groupId || 0) || null });
  const rootFolder = list.find((f) => String(f.folder_key ?? f.folderKey ?? '') === 'root' && Number(f.canvas_project_id ?? f.canvasProjectId ?? 0) === Number(canvasId || 0))
    || list.find((f) => String(f.folder_key ?? f.folderKey ?? '') === 'root');
  return {
    canvasId: canvasId || undefined, total: list.length,
    projectAssetsRootFolderId: rootFolder?.id ?? null,
    items: list.map((f) => ({
      id: f.id, name: f.name || f.folderName || '', parentId: f.parent_id ?? f.parentId ?? null,
      canvasProjectId: f.canvas_project_id ?? f.canvasProjectId ?? null,
      storyProjectId: f.story_project_id ?? f.storyProjectId ?? null,
      folderKey: f.folder_key ?? f.folderKey ?? '', source: f.scope || f.source || undefined,
    })),
    note: '传 folderId（或 archive 里的 folderName）作为入库目标。WebUI「项目资产」对应项目默认画布的根目录（folderKey=root，projectAssetsRootFolderId），不是 Library Assets / temp / Scripts 等内部子文件夹；入项目资产请传该根目录或其下自定义文件夹的 folderId',
  };
}

/** Warning when a folder-mode archive targets a canvas-internal folder that WebUI's 项目资产 view hides. */
export function archiveFolderTargetWarning(folder) {
  const key = String(folder?.folder_key ?? folder?.folderKey ?? '').trim().toLowerCase();
  if (!['library', 'temp', 'script'].includes(key)) return '';
  return `目标文件夹是画布内部文件夹（folderKey=${key}）；WebUI「项目资产」对应默认画布根目录（folderKey=root），内部文件夹里的文件可能在该视图看不到。入项目资产请改传根目录 folderId`;
}

export async function archive(ctx) {
  const p = ctx.params || {};
  const clients = await buildClients(ctx);
  const canvasId = targetCanvasId(ctx, p);
  const rc = ctx.runContext || {};
  const mode = String(p.mode || '').trim().toLowerCase();
  if (!['folder', 'asset', 'variant', 'shot'].includes(mode)) {
    throw canvasError(CODES.INVALID_INPUT, 'archive 需要 mode：folder（入库到文件夹）/ asset（入故事资产）/ variant（入故事变体）/ shot（入故事分镜）', { stage: 'validate' });
  }
  const elementId = String(p.elementId || ctx.elementId || '').trim();
  if (!elementId) throw canvasError(CODES.INVALID_INPUT, 'archive 需要 elementId（要入库的画布元素）', { stage: 'validate' });
  const loaded = await loadDoc(clients, canvasId);
  const els = loaded.canvasData?.elements || [];
  const el = els.find((e) => e.id === elementId);
  if (!el) throw canvasError(CODES.NOT_FOUND, `元素不存在：${elementId}`, { stage: 'validate' });
  const media = elementMedia(el);
  const fileId = Number(p.fileId) > 0 ? Number(p.fileId) : media.fileId;
  if (!fileId) throw canvasError(CODES.INVALID_INPUT, '该元素没有可入库的 fileId（请先生成/上传，或显式传 fileId）', { stage: 'validate' });
  let file;
  try { file = await clients.files.getFileById(fileId); } catch (error) { if (error?.code === CODES.NEEDS_LOGIN) throw error; file = { id: fileId, metadata: {}, filename: media.fileName, r2_url: media.url }; }
  const fileUrl = String(media.url || file?.r2_url || file?.r2Url || file?.url || '').trim();
  const prompt = String(el.generator?.inputs?.prompt || el.prompt || '').trim();
  const archivedAt = new Date().toISOString();
  const dryRun = p.dryRun === true;
  // File/story writes happen outside the canvas document. Check canvas write permission first so a
  // read-only operator (or write-disabled module) cannot move files / edit stories before the final
  // canvas element write is rejected.
  if (!dryRun) await assertCanWriteCanvas(ctx, clients, { canvasId, groupId: ctx.runContext?.groupId });

  if (mode === 'folder') {
    let folderList = [];
    try { folderList = await clients.files.listFolders({ canvasProjectId: canvasId, projectGroupId: Number(p.projectGroupId || rc.groupId || 0) || null }); } catch (error) { if (error?.code === CODES.NEEDS_LOGIN) throw error; }
    const folder = pickFolder(folderList, { folderId: p.folderId, folderName: p.folderName, canvasId, fallbackId: file?.folderId ?? file?.folder_id });
    if (!folder || folder.id === undefined || folder.id === null) {
      throw canvasError(CODES.INVALID_INPUT, '找不到可入库的项目文件夹，请传 folderId（可先调用 folders 查看）', { stage: 'validate' });
    }
    const targetFolderId = requireFolderId(folder.id, '入库');
    const targetWarning = archiveFolderTargetWarning(folder);
    const plan = { mode: 'folder', elementId, fileId, folderId: targetFolderId, folderName: folder.name || '', moveBody: { folderId: targetFolderId, canvasProjectId: canvasId, libraryCategory: folder.folder_key ?? folder.folderKey ?? null, storyAssetId: null, storyAssetVariantId: null }, ...(targetWarning ? { warning: targetWarning } : {}) };
    if (dryRun) return { canvasId, dryRun: true, ...plan, note: '仅返回计划，未写入' };
    const moved = await clients.files.moveFile(fileId, targetFolderId, {
      canvasProjectId: canvasId, libraryCategory: folder.folder_key ?? folder.folderKey ?? null, storyAssetId: null, storyAssetVariantId: null,
    });
    let warning = '';
    try {
      const metadata = { ...normalizeMetadata(moved?.metadata ?? file?.metadata), canvasElementArchive: { canvasElementId: elementId, folderId: folder.id, canvasProjectId: canvasId, userFileId: fileId, archivedAt } };
      await clients.files.updateFile(fileId, { metadata });
      try { await executeRestWrite(ctx, { clients, canvasId, mutations: [{ kind: 'update', elementId, patch: { fileMetadata: { ...normalizeMetadata(el.fileMetadata), canvasElementArchive: metadata.canvasElementArchive } } }] }); } catch { /* metadata best effort */ }
    } catch (error) { warning = `文件已移动，但元数据写入失败：${error?.message || error}`; }
    audit(ctx, canvasId, { phase: 'archive_folder', fileId, folderId: folder.id });
    const finalWarning = [warning, targetWarning].filter(Boolean).join('；');
    return { canvasId, ok: true, mode: 'folder', elementId, fileId, folderId: targetFolderId, folderName: folder.name || '', ...(finalWarning ? { warning: finalWarning } : {}), movedFile: { id: moved?.id || fileId, fileName: moved?.filename || file?.display_name || file?.file_name || media.fileName || '', folderId: moved?.folderId ?? moved?.folder_id ?? targetFolderId } };
  }

  const storyProjectId = String(p.storyProjectId || rc.projectId || '').trim();
  if (!storyProjectId) throw canvasError(CODES.INVALID_INPUT, '入故事库需要 storyProjectId（或使用关联 runId）', { stage: 'validate' });
  const rest = await createRestCall(ctx);
  let folderList = [];
  try { folderList = await clients.files.listFolders({ canvasProjectId: canvasId, projectGroupId: Number(p.projectGroupId || rc.groupId || 0) || null }); } catch { /* optional */ }
  const folder = pickFolder(folderList, { folderId: p.folderId, folderName: p.folderName, canvasId, fallbackId: file?.folderId ?? file?.folder_id });
  if (!folder && p.folderName) throw canvasError(CODES.NOT_FOUND, `未找到入库文件夹：${p.folderName}（可先调用 folders 查看）`, { stage: 'validate' });
  const folderId = folder?.id ?? (p.folderName ? null : (file?.folderId ?? file?.folder_id ?? null));

  if (mode === 'asset' || mode === 'variant') {
    if (el.type !== 'image') throw canvasError(CODES.INVALID_INPUT, '图片入故事资产/变体只支持 image 元素（视频请用 mode=shot）', { stage: 'validate' });
    const assetId = String(p.assetId || '').trim();
    if (!assetId) throw canvasError(CODES.INVALID_INPUT, '入故事资产/变体需要 assetId', { stage: 'validate' });
    const variantId = mode === 'variant' ? String(p.variantId || '').trim() : '';
    if (mode === 'variant' && !variantId) throw canvasError(CODES.INVALID_INPUT, 'mode=variant 需要 variantId', { stage: 'validate' });
    const targetFolderId = requireFolderId(folderId, '入故事资产/变体');
    const assetRes = await callApi(rest, 'GET', `/story-assets/${encodeURIComponent(assetId)}`, undefined, '读取故事资产');
    const asset = assetRes?.asset || assetRes;
    if (!asset?.id) throw canvasError(CODES.NOT_FOUND, `故事资产不存在：${assetId}`, { stage: 'validate' });
    let variant = null;
    if (variantId) {
      const vr = await callApi(rest, 'GET', `/story-assets/${encodeURIComponent(assetId)}/variants`, undefined, '读取资产变体');
      const list = Array.isArray(vr) ? vr : (vr?.items || vr?.list || []);
      variant = list.find((v) => String(v.id) === variantId) || null;
      if (!variant) throw canvasError(CODES.NOT_FOUND, `故事资产变体不存在：${variantId}`, { stage: 'validate' });
    }
    const archiveMeta = { canvasElementId: elementId, folderId: targetFolderId, canvasProjectId: canvasId, userFileId: Number(fileId), ...(fileUrl ? { imageUrl: fileUrl } : {}), archivedAt };
    const candidatePayload = variantId
      ? buildStoryVariantCandidatePayload({ fileId, url: fileUrl, prompt, asset, variant, variantId, archivedAt, archiveMeta })
      : buildStoryAssetCandidatePayload({ fileId, url: fileUrl, prompt, asset, archivedAt, archiveMeta });
    const plan = { mode, elementId, fileId, folderId: targetFolderId, storyProjectId, assetId, ...(variantId ? { variantId } : {}), candidatePayload };
    if (dryRun) return { canvasId, dryRun: true, ...plan, note: '仅返回计划，未写入' };
    // Move first (same order as WebUI): if the file cannot be moved, do not touch the story asset.
    const moved = await clients.files.moveFile(fileId, targetFolderId, { canvasProjectId: canvasId, libraryCategory: null, storyAssetId: assetId, storyAssetVariantId: variantId || null });
    const candidate = await callApi(rest, 'POST', `/story-assets/${encodeURIComponent(assetId)}/variants`, candidatePayload, '创建资产候选版本');
    const candidateId = String(candidate?.id || '').trim();
    if (!candidateId) throw canvasError(CODES.INTERNAL, '平台返回的资产候选记录缺少 id，未写入引用', { stage: 'write' });
    try {
      if (variantId) {
        const patch = buildStoryVariantPatch({ variant, fileId, url: fileUrl, candidateId, archivedAt, archiveMeta });
        await callApi(rest, 'POST', `/story-asset-variants/${encodeURIComponent(variantId)}`, patch, '更新故事资产变体');
      } else {
        const patch = buildStoryAssetPatch({ asset, fileId, url: fileUrl, candidateId, archivedAt, archiveMeta });
        await callApi(rest, 'PUT', `/story-assets/${encodeURIComponent(assetId)}`, patch, '更新故事资产');
      }
    } catch (error) {
      try {
        await callApi(rest, 'POST', `/story-asset-variants/${encodeURIComponent(candidateId)}`, {
          status: 'deleted', metadata: { ...(isObj(candidate?.metadata) ? candidate.metadata : {}), deletedAt: new Date().toISOString(), deletedBy: 'canvas_archive_rollback' },
        }, '回滚候选版本');
      } catch { /* best effort rollback */ }
      throw error;
    }
    const storyMeta = buildStoryArchiveMetadata({ storyAssetId: assetId, variantId: variantId || null });
    const fileMetadata = fileArchiveMetadata({ file: moved || file, fileId, storyMeta, folderId: targetFolderId, canvasId, elementId, archivedAt });
    await clients.files.updateFile(fileId, { metadata: fileMetadata });
    await callApi(rest, 'POST', '/user-files/references', {
      userFileId: fileId, sourceSystem: 'beautyai-webui', sourceRefType: variantId ? 'story_asset_variant' : 'story_asset',
      sourceRefId: variantId || assetId, storyProjectId, canvasProjectId: canvasId,
      ...(Number(rc.groupId) > 0 ? { canvasProjectGroupId: Number(rc.groupId) } : {}),
      metadata: { source: 'canvas_element_story_archive', storyAssetId: assetId, ...(variantId ? { variantId } : {}) },
    }, '创建故事文件引用');
    const elMeta = { ...stripStoryArchiveMetadata(el.fileMetadata), ...storyMeta };
    const patch = archiveElementPatch({ el, fileId, fileMetadata: elMeta });
    const w = await executeRestWrite(ctx, { clients, canvasId, mutations: [{ kind: 'update', elementId, patch }], extra: { elementId, storyAssetId: assetId, variantId: variantId || undefined } });
    audit(ctx, canvasId, { phase: mode === 'variant' ? 'archive_story_variant' : 'archive_story_asset', fileId, assetId, variantId: variantId || undefined });
    return { canvasId, ok: true, mode, elementId, fileId, folderId: targetFolderId, storyProjectId, assetId, ...(variantId ? { variantId } : {}), candidateId, delivery: w.delivery, live: w.live, flushed: w.flushed, revision: w.revision };
  }

  // mode === 'shot'
  const shotId = String(p.shotId || '').trim();
  if (!shotId) throw canvasError(CODES.INVALID_INPUT, '入故事分镜需要 shotId', { stage: 'validate' });
  if (p.shotVariantId || p.storyShotVariantId) throw canvasError(CODES.INVALID_INPUT, '入故事分镜暂不支持分镜片段变体，请只传分镜 shotId', { stage: 'validate' });
  if (!['image', 'video'].includes(el.type)) throw canvasError(CODES.INVALID_INPUT, '入故事分镜只支持 image / video 元素', { stage: 'validate' });
  const targetFolderId = requireFolderId(folderId, '入故事分镜');
  const currentShotRes = await callApi(rest, 'GET', `/story-shots/${encodeURIComponent(shotId)}`, undefined, '读取故事分镜');
  const currentShot = currentShotRes?.shot || currentShotRes;
  if (!currentShot?.id) throw canvasError(CODES.NOT_FOUND, `故事分镜不存在：${shotId}`, { stage: 'validate' });
  const isVideo = el.type === 'video';
  const displayUrl = media.url || fileUrl;
  const thumbnailUrl = String(el.videoFirstFrame || displayUrl).trim();
  if (dryRun) return { canvasId, dryRun: true, mode: 'shot', elementId, fileId, folderId: targetFolderId, storyProjectId, shotId, isVideo, url: displayUrl, thumbnailUrl, note: '仅返回计划，未写入' };
  const moved = await clients.files.moveFile(fileId, targetFolderId, { canvasProjectId: canvasId, libraryCategory: null, storyAssetId: null, storyAssetVariantId: null });
  let selectedVideoOutputId = null;
  let warning = '';
  if (isVideo) {
    const imported = await callApi(rest, 'POST', `/story-shots/${encodeURIComponent(shotId)}/outputs/import-from-user-file`, {
      storyProjectId, userFileId: String(fileId), shotId, outputType: 'video', url: displayUrl || null, thumbnailUrl: thumbnailUrl || null, prompt: prompt || null,
    }, '导入分镜视频输出').catch((error) => { warning = `文件已移动、分镜已写入，但视频输出候选导入失败：${error?.message || error}`; return null; });
    selectedVideoOutputId = imported?.id ? String(imported.id) : null;
  }
  const currentMeta = isObj(currentShot.metadata) ? currentShot.metadata : {};
  const shotPatch = {
    userFileId: String(fileId), url: displayUrl || null, thumbnailUrl: thumbnailUrl || null, thumbnail_url: thumbnailUrl || null,
    metadata: {
      ...currentMeta, source: isVideo ? 'canvas_toolbar_story_shot_video_archive' : 'canvas_toolbar_story_shot_archive', canvasElementId: elementId,
      ...(selectedVideoOutputId ? { selectedVideoOutputId, selected_video_output_id: selectedVideoOutputId } : {}),
    },
  };
  await callApi(rest, 'PUT', `/story-shots/${encodeURIComponent(shotId)}`, shotPatch, '更新故事分镜');
  const storyMeta = { sourceRefType: 'story_shot', source_ref_type: 'story_shot', sourceRefId: shotId, source_ref_id: shotId, storyShotId: shotId, story_shot_id: shotId, storyProjectId, ...(currentShot.episodeId ? { storyEpisodeId: currentShot.episodeId } : {}) };
  const fileMetadata = { ...fileArchiveMetadata({ file: moved || file, fileId, storyMeta: {}, folderId: targetFolderId, canvasId, elementId, archivedAt }), ...storyMeta };
  await clients.files.updateFile(fileId, { metadata: fileMetadata });
  await callApi(rest, 'POST', '/user-files/references', {
    userFileId: fileId, sourceSystem: 'beautyai-webui', sourceRefType: 'story_shot', sourceRefId: shotId, storyProjectId,
    ...(currentShot.episodeId ? { storyEpisodeId: currentShot.episodeId } : {}),
    canvasProjectId: canvasId, ...(Number(rc.groupId) > 0 ? { canvasProjectGroupId: Number(rc.groupId) } : {}),
    metadata: { source: 'canvas_element_story_archive', shotId },
  }, '创建故事文件引用');
  const w = await executeRestWrite(ctx, {
    clients, canvasId, mutations: [{ kind: 'update', elementId, patch: { fileMetadata: { ...stripStoryArchiveMetadata(el.fileMetadata), ...storyMeta }, fileId } }],
    extra: { elementId, shotId },
  });
  audit(ctx, canvasId, { phase: 'archive_story_shot', fileId, shotId });
  return { canvasId, ok: true, mode: 'shot', elementId, fileId, folderId: targetFolderId, storyProjectId, shotId, selectedVideoOutputId: selectedVideoOutputId || undefined, ...(warning ? { warning } : {}), delivery: w.delivery, live: w.live, flushed: w.flushed, revision: w.revision };
}

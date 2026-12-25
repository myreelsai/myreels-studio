import { CODES, canvasError } from '../core/errors.js';
import {
  buildClients, targetCanvasId, loadDoc, executeRestWrite, audit,
} from '../runtime/context.js';
// ---------------------------------------------------------------------------
// versions: list imageVersions and/or switch active version (equivalent to
// WebUI buildCanvasImageVersionUpdate + createCanvasImageVersion persistent fields)
// ---------------------------------------------------------------------------

export function buildVersionSwitchPatch(el, versionId) {
  const versions = Array.isArray(el.imageVersions) ? el.imageVersions : [];
  const version = versions.find((v) => v && String(v.id) === String(versionId));
  if (!version) {
    throw canvasError(CODES.NOT_FOUND, `版本不存在：${versionId}`, {
      stage: 'validate',
      diagnostics: [{ detail: `可用版本：${versions.map((v) => v.id).join(', ') || '（无 imageVersions）'}` }],
    });
  }
  const patch = {
    imageVersions: versions,
    activeImageVersionId: version.id,
    resultFilesReady: version.resultFilesReady === true,
    needsRetry: false,
    mediaUnavailableReason: null,
    taskFailure: null,
    isLoadingImage: false,
    tempPreviewUrl: undefined,
  };
  const deleteKeys = ['tempPreviewUrl'];
  const optional = ['fileId', 'mediaAssetId', 'mediaMimeType', 'mediaSize', 'fileName', 'fileMetadata', 'originalWidth', 'originalHeight', 'seedanceAsset'];
  if (version.src !== undefined) patch.src = version.src; else deleteKeys.push('src');
  for (const k of optional) {
    if (version[k] !== undefined) patch[k] = version[k]; else deleteKeys.push(k);
  }
  if (version.size && typeof version.size === 'object') patch.size = { ...version.size };
  if (version.generator !== undefined) patch.generator = version.generator;
  if (version.fileId) deleteKeys.push('taskId');
  else patch.taskId = version.taskId;
  return { version, patch, deleteKeys, versions };
}

export function summarizeVersion(v, activeId) {
  return {
    id: v?.id,
    active: String(v?.id) === String(activeId),
    createdAt: v?.createdAt,
    fileId: v?.fileId,
    fileName: v?.fileName,
    hasSrc: !!v?.src,
    width: v?.size?.width,
    height: v?.size?.height,
    resultFilesReady: v?.resultFilesReady,
  };
}

export async function versions(ctx) {
  const p = ctx.params || {};
  const clients = await buildClients(ctx);
  const canvasId = targetCanvasId(ctx, p);
  const elementId = String(p.elementId || ctx.elementId || '').trim();
  if (!elementId) throw canvasError(CODES.INVALID_INPUT, 'versions 需要 elementId', { stage: 'validate' });
  const loaded = await loadDoc(clients, canvasId);
  const doc = loaded.canvasData;
  const el = (doc.elements || []).find((e) => e.id === elementId);
  if (!el) throw canvasError(CODES.NOT_FOUND, `元素不存在：${elementId}`, { stage: 'validate' });
  const list = Array.isArray(el.imageVersions) ? el.imageVersions : [];
  if (p.versionId === undefined || p.versionId === null || p.versionId === '') {
    return {
      canvasId, elementId, activeVersionId: el.activeImageVersionId || null, count: list.length,
      versions: list.map((v) => summarizeVersion(v, el.activeImageVersionId)),
      ...(list.length ? {} : { note: '该元素没有 imageVersions（可能需要先 apply_result 或它是旧版元素）；当前 src=' + (el.src ? '有' : '无') }),
    };
  }
  const built = buildVersionSwitchPatch(el, p.versionId);
  const mutation = { kind: 'update', elementId, patch: built.patch, ...(built.deleteKeys?.length ? { deleteKeys: built.deleteKeys } : {}) };
  if (p.dryRun === true) {
    return { canvasId, elementId, dryRun: true, activeVersionId: built.version.id, mutation };
  }
  const w = await executeRestWrite(ctx, { clients, canvasId, mutations: [mutation], extra: { elementId, activeVersionId: built.version.id } });
  return {
    canvasId, elementId, activeVersionId: built.version.id, switched: true,
    delivery: w.delivery, live: w.live, flushed: w.flushed, revision: w.revision,
    result: { fileId: built.version.fileId, fileName: built.version.fileName, hasSrc: !!built.version.src },
  };
}


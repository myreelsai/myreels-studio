import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { CODES, canvasError } from '../core/errors.js';
import { stripRuntimeFields } from '../core/document.js';
import { newElementId } from '../core/ids.js';
import { placeNewElement, validatePlacementParam, withDefaultAnchorSpacing } from '../core/placement.js';
import { mimeTypeOf, elementTypeOfMime, safeFileName } from '../client/user-files-api.js';
import {
  buildClients, targetCanvasId, loadDoc, executeRestWrite, assertWritable, assertCanWriteCanvas, audit, resolvePlacementWithHints,
} from '../runtime/context.js';
// ---------------------------------------------------------------------------
// upload: local file -> POST /user-files/upload -> fileId -> optional canvas element
// ---------------------------------------------------------------------------

/** WebUI getImagePreviewDisplaySize equivalent for video elements (long edge 960, portrait short edge ≤540). */
export function videoPreviewDisplaySize(width, height) {
  const w = Number(width);
  const h = Number(height);
  if (!(Number.isFinite(w) && w > 0 && Number.isFinite(h) && h > 0)) return null;
  let scale = 960 / Math.max(w, h);
  if (h > w) {
    const shortEdge = w * scale;
    if (shortEdge > 540) scale = 540 / w;
  }
  return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
}

/** Best-effort local video probe (same role as WebUI <video> metadata load); null when ffprobe is unavailable. */
export function probeLocalVideo(localPath) {
  try {
    const result = spawnSync('ffprobe', [
      '-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height,duration:format=duration', '-of', 'json', String(localPath),
    ], { encoding: 'utf8', timeout: 8000, windowsHide: true });
    if (result.status !== 0 || !result.stdout) return null;
    const parsed = JSON.parse(result.stdout);
    const stream = Array.isArray(parsed.streams) ? parsed.streams[0] : null;
    const width = Number(stream?.width);
    const height = Number(stream?.height);
    if (!(Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0)) return null;
    const rawDuration = Number(stream?.duration) > 0 ? Number(stream.duration) : Number(parsed.format?.duration);
    const duration = Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : undefined;
    return { width, height, ...(duration !== undefined ? { duration } : {}) };
  } catch {
    return null;
  }
}

/** Upload confirm can return image.myreels.ai even on the .tv site; media hosts are not interchangeable. */
export function normalizeUploadUrl(rawUrl, apiBase = '') {
  const value = String(rawUrl || '').trim();
  if (!value) return '';
  try {
    const parsed = new URL(value);
    if (!/^image\.myreels\.(ai|tv)$/i.test(parsed.host)) return value;
    let apiHost = '';
    try { apiHost = new URL(String(apiBase || '')).hostname.toLowerCase(); } catch { apiHost = ''; }
    parsed.protocol = 'https:';
    parsed.host = (apiHost === 'myreels.ai' || apiHost.endsWith('.myreels.ai')) ? 'image.myreels.ai' : 'image.myreels.tv';
    return parsed.toString();
  } catch {
    return value;
  }
}

export function buildUploadElement({ fileId, url, fileName, type, mime, x = 0, y = 0, width, height, rotation = 0, zIndex = 1, extra = {} }) {
  const defaults = type === 'video' ? { width: 640, height: 360 } : type === 'audio' ? { width: 320, height: 80 } : { width: 512, height: 512 };
  return {
    ...stripRuntimeFields(extra || {}),
    id: String(extra?.id || newElementId(type || 'file')),
    type,
    position: { x, y },
    size: { width: width ?? defaults.width, height: height ?? defaults.height },
    rotation,
    zIndex,
    fileName: fileName || undefined,
    ...(fileId ? { fileId } : {}),
    ...(url ? { src: url } : {}),
    ...(mime ? { mediaMimeType: mime } : {}),
  };
}

export async function upload(ctx) {
  const p = ctx.params || {};
  const clients = await buildClients(ctx);
  const canvasId = targetCanvasId(ctx, p);
  const localPath = String(p.path || '').trim();
  if (!localPath) throw canvasError(CODES.INVALID_INPUT, 'upload 需要本地文件路径 params.path', { stage: 'validate' });
  if (!existsSync(localPath)) throw canvasError(CODES.NOT_FOUND, `本地文件不存在：${localPath}`, { stage: 'validate' });
  const fileName = safeFileName(p.fileName || localPath.split(/[\\/]/).pop(), 'upload');
  const mime = String(p.mimeType || mimeTypeOf(fileName));
  const type = String(p.type || elementTypeOfMime(mime) || '');
  if (p.dryRun === true) {
    return { canvasId, dryRun: true, path: localPath, fileName, mimeType: mime, elementType: type || null, wouldCreateElement: p.createElement !== false && !!type };
  }
  if (p.createElement !== false && type) {
    // Validate placement shape before uploading, so malformed placement does not leave an orphan upload.
    validatePlacementParam({ placement: p.placement, x: p.x, y: p.y });
  }
  await assertWritable(ctx);
  await assertCanWriteCanvas(ctx, clients, { canvasId, groupId: ctx.runContext?.groupId });
  const videoProbe = type === 'video' ? probeLocalVideo(localPath) : null;
  const uploaded = await clients.files.uploadFile({
    localPath, fileName, mimeType: mime, canvasProjectId: canvasId,
    // p.width/p.height are display size for the node, NOT the media's natural dimensions: do not record them as file metadata
    durationMs: p.durationMs ?? (videoProbe?.duration ? Math.round(videoProbe.duration * 1000) : null),
  });
  const apiBase = typeof ctx.deps.getApiBase === 'function' ? ctx.deps.getApiBase() : '';
  uploaded.url = normalizeUploadUrl(uploaded.url, apiBase);
  const out = { canvasId, uploaded: { fileId: uploaded.fileId, fileName: uploaded.fileName, fileSize: uploaded.fileSize, fileType: uploaded.fileType }, delivery: 'local' };
  if (p.createElement === false) return { ...out, elementCreated: false };
  if (!type) {
    return {
      ...out, elementCreated: false,
      note: '文件已上传；扩展名/MIME 未识别为 image/video/audio，未建节点（可传 params.type 指定后用 add(type, props:{fileId}) 建节点）',
    };
  }

  try {
    const loaded = await loadDoc(clients, canvasId);
    const elements = loaded.canvasData.elements || [];
    const z = elements.reduce((m, e) => Math.max(m, Number(e.zIndex) || 0), 0) + 1;
    const probedDisplay = videoProbe ? videoPreviewDisplaySize(videoProbe.width, videoProbe.height) : null;
    const defaults = type === 'video'
      ? (probedDisplay || { width: 640, height: 360 })
      : type === 'audio' ? { width: 320, height: 80 } : { width: 512, height: 512 };
    const width = p.width ?? defaults.width;
    const height = p.height ?? defaults.height;
    const effectiveParams = await resolvePlacementWithHints(ctx, {
      clients, canvasId, elements, params: p,
      hasExplicit: p.x !== undefined || p.y !== undefined,
      enabled: true,
    });
    const spacedParams = withDefaultAnchorSpacing(elements, effectiveParams, { width, height });
    const placed = placeNewElement({
      doc: loaded.canvasData, elements, size: { width, height }, params: spacedParams,
      explicit: { x: p.x, y: p.y }, config: ctx.deps.getConfig(),
    });
    const element = buildUploadElement({
      fileId: uploaded.fileId, url: uploaded.url, fileName: uploaded.fileName, type, mime,
      x: placed.position.x, y: placed.position.y,
      width, height, zIndex: z,
      extra: {
        ...(Number(uploaded.fileSize) > 0 ? { mediaSize: Number(uploaded.fileSize) } : {}),
        ...(videoProbe ? {
          originalWidth: videoProbe.width,
          originalHeight: videoProbe.height,
          ...(videoProbe.duration !== undefined ? { duration: videoProbe.duration } : {}),
        } : {}),
      },
    });
    const w = await executeRestWrite(ctx, { clients, canvasId, mutations: [{ kind: 'add', element }], extra: { element } });
    audit(ctx, canvasId, { phase: 'upload', delivery: w.delivery, revision: w.revision });
    return { ...out, element, created: true, elementCreated: true, delivery: w.delivery, live: w.live, flushed: w.flushed, revision: w.revision, placement: placed.info };
  } catch (error) {
    // upload already succeeded: keep the fileId visible to the caller; do not re-upload.
    if (error && typeof error === 'object') {
      error.extra = {
        ...(error.extra || {}),
        uploaded: out.uploaded,
        fileUploaded: true,
        hint: `文件已上传成功（fileId=${uploaded.fileId}），但建节点失败；可用 add(type='${type}', props:{fileId:${uploaded.fileId}, src:'${uploaded.url}'}) 重试建节点，不要重复上传`,
      };
    }
    throw error;
  }
}

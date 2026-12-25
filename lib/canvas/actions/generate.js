import { existsSync, readdirSync } from 'node:fs';
import { CODES, canvasError, diag } from '../core/errors.js';
import { deepClone } from '../core/document.js';
import { newElementId, newSubmitId } from '../core/ids.js';
import { readJob, writeJob, listJobs } from '../store/job-store.js';
import {
  buildClients, targetCanvasId, assertWritable, assertCanWriteCanvas, executeRestWrite, audit, resolvePlacementWithHints,
  preflightRealtimeAudience, wsOutputFields,
} from '../runtime/context.js';

const GEN_DEFAULTS = {
  image: { width: 512, height: 512 },
  video: { width: 640, height: 360 },
  audio: { width: 320, height: 80 },
  // Must match WebUI DEFAULT_SUBTITLE_DISPLAY_SIZE (1200×800). KonvaSubtitleElement renders the
  // card at this fixed size regardless of element.size; using 400×80 here made placement believe
  // subtitle nodes were tiny, so neighbors (images/audio) were placed on top of the real card.
  subtitle: { width: 1200, height: 800 },
  [VIDEO_STORY_ELEMENT_TYPE]: { ...VIDEO_STORY_DEFAULT_SIZE },
};

import { pickToolKind, resolveToolFromList, isTemplateTool, isSubjectTemplateTool, selectedModelOption, missingTemplateFiles, resolveToolTaskType, resolveToolOutputType } from '../core/tools.js';
import { isLightingTool, applyLightingStructuredInputs } from '../core/lighting.js';
import { resolveLightingSpec } from '../client/lighting-spec-loader.js';
import { isProcessingTool, pickPrimaryMediaField, validateToolInputs } from '../core/tool-schema.js';
import { fetchJsonOnce } from '../client/http.js';
import { placeNewElement, validatePlacementParam, connectorResultSpacing } from '../core/placement.js';
export { connectorResultSpacing };
import { extractSubjectResult, buildSubjectElementPatch } from '../core/subject-result.js';
import { normalizeRefRequests, applyReferenceBindings } from '../core/generation-refs.js';
import { resolveBatchCount, withBatchMetadata } from '../core/generation-batch.js';
import {
  resolveFeatureResourceAlias, detectVideoStoryMode, isVideoStoryFeatureId, VIDEO_SUBTITLE_REMOVE_STANDARD_MODEL, normalizeVideoEnhanceVisibleInputs,
} from '../core/feature-resources.js';
import {
  VIDEO_STORY_ELEMENT_TYPE, VIDEO_STORY_DEFAULT_SIZE, VIDEO_STORY_ANALYSIS_DEFAULT_NAME, VIDEO_STORY_DEFAULT_NAME,
  createPendingVideoStoryData, extractVideoStoryResult, buildVideoStorySourceConnector,
} from '../core/video-story.js';

export function buildSnapshot(el) {
  const snap = {
    version: 1,
    id: el.id,
    type: el.type,
    position: { ...(el.position || { x: 0, y: 0 }) },
    size: { ...(el.size || { width: 0, height: 0 }) },
    rotation: Number.isFinite(Number(el.rotation)) ? Number(el.rotation) : 0,
    zIndex: Number.isFinite(Number(el.zIndex)) ? Number(el.zIndex) : 0,
  };
  for (const k of ['parentGroupId', 'processingType', 'processingProgress', 'opacity', 'fileName', 'originalWidth', 'originalHeight', 'duration', 'batchId', 'batchIndex', 'batchCount', 'sourceElementId']) {
    if (el[k] !== undefined && el[k] !== null) snap[k] = el[k];
  }
  if (el.generator && typeof el.generator === 'object') {
    try {
      const s = JSON.stringify(el.generator);
      if (s.length <= 32 * 1024) snap.generator = deepClone(el.generator);
    } catch { /* skip oversized generator */ }
  }
  if (el.fileMetadata && typeof el.fileMetadata === 'object') {
    try {
      const s = JSON.stringify(el.fileMetadata);
      if (s.length <= 32 * 1024) snap.fileMetadata = deepClone(el.fileMetadata);
    } catch { /* skip oversized metadata */ }
  }
  if (el.videoStory && typeof el.videoStory === 'object') {
    try {
      const s = JSON.stringify(el.videoStory);
      if (s.length <= 64 * 1024) snap.videoStory = deepClone(el.videoStory);
    } catch { /* skip oversized story */ }
  }
  return snap;
}

async function resolveElementReferenceUrl(clients, el) {
  const activeImage = Array.isArray(el.imageVersions)
    ? el.imageVersions.find((v) => v.id === el.activeImageVersionId) || el.imageVersions[el.imageVersions.length - 1] : null;
  const activeVideo = Array.isArray(el.videoVersions)
    ? el.videoVersions.find((v) => v.id === el.activeVideoVersionId) || el.videoVersions[el.videoVersions.length - 1] : null;
  let url = '';
  // Prefer the active version's own fileId; only fall back to the element-level fileId when the
  // element has no version array (using an old element fileId could reference a different version).
  const activeFileId = el.type === 'image' ? Number(activeImage?.fileId) || 0
    : el.type === 'video' ? Number(activeVideo?.fileId) || 0
      : Number(el.fileId) || 0;
  const fallbackFileId = !activeImage && !activeVideo ? Number(el.fileId) || 0 : 0;
  const fileId = activeFileId || fallbackFileId;
  if (fileId > 0) { try { url = await clients.files.getDownloadUrl(fileId); } catch { url = ''; } }
  if (!url) url = String(activeImage?.src || activeVideo?.src || el.src || '').trim();
  return /^https?:\/\//i.test(url) ? url : '';
}

/** Positive duration in seconds from a canvas video element (top-level or metadata). */
export function resolveElementDurationSeconds(el) {
  if (!el || typeof el !== 'object') return undefined;
  const positive = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : undefined);
  const metas = [el.metadata, el.fileMetadata, el.metadata?.mediaInfo, el.fileMetadata?.mediaInfo, el.fileMetadata?.metadata]
    .filter((m) => m && typeof m === 'object');
  const seconds = positive(el.duration) ?? metas.map((m) => positive(m.duration ?? m.duration_seconds ?? m.durationSeconds)).find((v) => v !== undefined);
  if (seconds !== undefined) return seconds;
  const ms = metas.map((m) => positive(m.duration_ms ?? m.durationMs)).find((v) => v !== undefined);
  return ms !== undefined ? ms / 1000 : undefined;
}

/** Estimate-only duration field required by WebUI's enhance/subtitle prompt resources. */
export function videoEstimateDurationField(tool) {
  const slug = String(tool?.slug || '').trim().toLowerCase();
  const model = String(tool?.modelName || '').trim().toLowerCase();
  if (slug === 'pr-90ecd058' || slug === 'pr-4d3d30a4' || model.includes('enhance-video')) return 'video_url_duration';
  if (slug === 'volcengine-video-subtitle-removal' || slug.includes('video-subtitle-removal') || model.includes('erase-video-subtitle')) return 'duration';
  return '';
}

function mediaKindForField(type) {
  const t = String(type || '').toLowerCase();
  if (t.startsWith('audio')) return 'audio';
  if (t.startsWith('video')) return 'video';
  if (t.startsWith('image')) return 'image';
  return '';
}

function baseNameFromUrl(url) {
  try {
    const part = String(url).split(/[?#]/)[0].split('/').pop() || '';
    return decodeURIComponent(part);
  } catch {
    return String(url).split('/').pop() || '';
  }
}

/** Signed/media URLs point at the same underlying media as the persisted canvas element URL. */
function canonicalMediaUrlKey(rawUrl) {
  const raw = String(rawUrl || '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    const host = u.hostname.toLowerCase();
    let path = u.pathname || '';
    try { path = decodeURIComponent(path); } catch { /* keep raw path */ }
    // MyReels media CDN can be served through .ai/.tv and signed with a short-lived query token.
    // The path is the canonical media identity; ignore host/CDN switch and signature query.
    if (/^(image|video|audio|media)\.myreels\.(ai|tv)$/i.test(host)) return `myreels:${path}`;
    // External CDNs keep their query string: same path with a different transform/version is not
    // necessarily the same media asset (only MyReels' short-lived signature is stripped).
    return `${u.protocol}//${host}${path}${u.search}`;
  } catch {
    return raw.split(/[?#]/)[0].trim();
  }
}

function mediaUrlsOfElement(el) {
  if (!el || typeof el !== 'object') return [];
  const out = [el.src, el.fileMetadata?.url];
  for (const list of [el.imageVersions, el.videoVersions, el.audioVersions]) {
    if (!Array.isArray(list)) continue;
    for (const v of list) if (v) out.push(v.url, v.src, v.originalUrl);
  }
  return out.filter((v) => typeof v === 'string' && v.trim());
}

function findMediaSourceElements(elements, url) {
  const target = String(url || '').trim();
  if (!target) return [];
  const targetKey = canonicalMediaUrlKey(target);
  const matches = [];
  (Array.isArray(elements) ? elements : []).forEach((el, index) => {
    if (!el || typeof el !== 'object') return;
    const urls = mediaUrlsOfElement(el);
    const hit = urls.some((u) => u === target || (targetKey && canonicalMediaUrlKey(u) === targetKey));
    if (!hit) return;
    const z = Number.isFinite(Number(el.zIndex)) ? Number(el.zIndex) : index;
    matches.push({ el, z, index });
  });
  // Multiple canvas nodes may share the same file (duplicated poster). Prefer the newest
  // (highest zIndex, later on ties), which is the copy most recently created/used on canvas.
  matches.sort((a, b) => (b.z - a.z) || (b.index - a.index));
  return matches.map((m) => m.el);
}

function findMediaSourceElement(elements, url) {
  return findMediaSourceElements(elements, url)[0] || null;
}

/** Canvas source ids matched from explicit inputs media URLs (e.g. 720 panorama images[]). */
export function inferMediaSourceElementIds(mediaState = {}) {
  const ids = [];
  for (const key of ['selectedImages', 'selectedAudios', 'selectedVideos']) {
    for (const item of Array.isArray(mediaState?.[key]) ? mediaState[key] : []) {
      if (item?.sourceElementId) ids.push(item.sourceElementId);
    }
  }
  return uniqueSourceIds(ids);
}

/**
 * WebUI generator overlays restore reference media from generator.imageInputs (per field) and
 * generator.selectedAudios (flat audio list), not from generator.inputs raw URL strings.
 * Persist these display-friendly media item lists alongside inputs so canvas badges/thumbnails
 * show the same references that were sent to the platform task.
 */
export function buildGeneratorMediaState(tool, inputs, elements = []) {
  const schema = tool?.userInputSchema && typeof tool.userInputSchema === 'object' ? tool.userInputSchema : {};
  const imageInputs = {};
  const selectedImages = [];
  const selectedAudios = [];
  const selectedVideos = [];
  for (const [name, def] of Object.entries(schema)) {
    const kind = mediaKindForField(def?.type);
    if (!kind) continue;
    const raw = inputs?.[name];
    if (raw === undefined || raw === null) continue;
    const values = (Array.isArray(raw) ? raw : [raw]).filter((v) => typeof v === 'string' && v.trim());
    if (!values.length) continue;
    const items = values.map((value, index) => {
      const url = value.trim();
      const source = findMediaSourceElement(elements, url);
      const fileName = source?.fileName || baseNameFromUrl(url);
      return {
        id: source?.id ? `${source.id}:${name}:${index}` : `${name}:${index}:${url.slice(-40)}`,
        url,
        originalUrl: url,
        mediaType: kind,
        ...(fileName ? { fileName } : {}),
        ...(Number.isFinite(Number(source?.fileId)) ? { fileId: Number(source.fileId) } : {}),
        ...(source?.id ? { sourceElementId: source.id } : {}),
        ...(Number.isFinite(Number(source?.originalWidth || source?.size?.width)) ? { width: Number(source?.originalWidth || source?.size?.width) } : {}),
        ...(Number.isFinite(Number(source?.originalHeight || source?.size?.height)) ? { height: Number(source?.originalHeight || source?.size?.height) } : {}),
      };
    });
    imageInputs[name] = items;
    if (kind === 'image') selectedImages.push(...items);
    else if (kind === 'audio') selectedAudios.push(...items);
    else if (kind === 'video') selectedVideos.push(...items);
  }
  return {
    imageInputs,
    ...(selectedImages.length ? { selectedImages } : {}),
    ...(selectedAudios.length ? { selectedAudios } : {}),
    ...(selectedVideos.length ? { selectedVideos } : {}),
  };
}

export function pickResultFile(files) {
  const list = Array.isArray(files) ? files : [];
  return list.find((f) => f && f.url) || list.find((f) => f && f.fileId) || null;
}

/**
 * Build the update mutation patch for an image result: equivalent to WebUI
 * buildCanvasImageVersionUpdate + createCanvasImageVersion (persistent fields only;
 * runtime fields are stripped by realtime-ops / applyMutations anyway).
 */
export function buildImageVersionPatch(el, taskId, file) {
  const existing = Array.isArray(el.imageVersions) ? el.imageVersions : [];
  const versionId = `image-version:${el.id}:${taskId}:0`;
  const size = { ...(el.size || { width: 512, height: 512 }) };
  // An uploaded image has no imageVersions yet: its current src/fileId IS the original version.
  // Seed it before appending the processing result, otherwise the original disappears from history.
  const baseVersions = [...existing];
  const sameAsResult = String(el.src || '') === String(file.url || '')
    && String(el.fileId ?? '') === String(file.fileId ?? '');
  if (!existing.some((v) => v && v.id) && !sameAsResult && (el.src || Number(el.fileId) > 0)) {
    baseVersions.push({
      id: `image-version:${el.id}:original`,
      createdAt: Number(el.createdAt) || Date.now() - 1,
      ...(el.src ? { src: el.src } : {}),
      ...(Number(el.fileId) > 0 ? { fileId: Number(el.fileId) } : {}),
      ...(el.fileName ? { fileName: el.fileName } : {}),
      size,
      resultFilesReady: el.resultFilesReady !== false,
      generator: null,
    });
  }
  const version = {
    id: versionId,
    createdAt: Date.now(),
    ...(file.url ? { src: file.url } : {}),
    ...(file.fileId ? { fileId: file.fileId } : {}),
    ...(file.fileName ? { fileName: file.fileName } : {}),
    size,
    resultFilesReady: true,
    generator: el.generator ?? null,
    ...(file.fileId ? {} : { taskId }),
  };
  const versions = [...baseVersions.filter((v) => v && v.id !== versionId), version];
  const patch = {
    ...(file.url ? { src: file.url } : {}),
    ...(file.fileId ? { fileId: file.fileId } : {}),
    ...(file.fileName ? { fileName: file.fileName } : {}),
    size,
    resultFilesReady: true,
    generator: el.generator ?? null,
    imageVersions: versions,
    activeImageVersionId: versionId,
    needsRetry: false,
    mediaUnavailableReason: null,
    taskFailure: null,
    isProcessing: false,
    processingTaskPhase: 'completed',
    processingProgress: 100,
    isLoadingImage: false,
    tempPreviewUrl: undefined,
  };
  const deleteKeys = ['tempPreviewUrl'];
  if (file.fileId) deleteKeys.push('taskId'); else patch.taskId = taskId;
  return { version, patch, deleteKeys };
}

/** Best-effort generic result apply for video/audio (top-level fields; no version array). */
export function buildGenericResultPatch(el, taskId, file, type) {
  const patch = {
    ...(file.url ? { src: file.url } : {}),
    ...(file.fileId ? { fileId: file.fileId } : {}),
    ...(file.fileName ? { fileName: file.fileName } : {}),
    resultFilesReady: true,
    isProcessing: false,
    processingType: `ai-${type}-generation`,
    processingTaskPhase: 'completed',
    processingProgress: 100,
    taskFailure: null,
  };
  const deleteKeys = [];
  if (file.fileId) deleteKeys.push('taskId'); else patch.taskId = taskId;
  return { version: null, patch, deleteKeys };
}

/** TTS/audio tasks with enable_subtitle return an .srt/.vtt/.ass alongside the audio file. */
export function isSubtitleResultFile(file) {
  if (!file || typeof file !== 'object') return false;
  const name = String(file.fileName || file.filename || '');
  const rawUrl = String(file.url || '');
  let path = rawUrl;
  try { path = new URL(rawUrl).pathname; } catch { /* not a url: keep raw */ }
  return /\.(srt|vtt|ass)$/i.test(name) || /\.(srt|vtt|ass)$/i.test(path);
}

export function subtitleFormatFromResultFile(file) {
  const name = String(file?.fileName || file?.filename || '');
  const rawUrl = String(file?.url || '');
  let path = rawUrl;
  try { path = new URL(rawUrl).pathname; } catch { /* keep raw */ }
  const m = /\.(srt|vtt|ass)$/i.exec(name) || /\.(srt|vtt|ass)$/i.exec(path);
  return m ? m[1].toLowerCase() : 'srt';
}

export function subtitleFileNameFromResultFile(file, fallback = '') {
  const fromName = String(file?.fileName || file?.filename || '').trim();
  if (fromName) return fromName;
  try {
    const base = decodeURIComponent(new URL(String(file?.url || '')).pathname.split('/').pop() || '');
    if (/\.(srt|vtt|ass)$/i.test(base)) return base;
  } catch { /* not a url */ }
  return fallback;
}

/** Result write-back for a subtitle target (e.g. template audio-to-subtitle / video-to-subtitle). */
export function buildSubtitleResultPatch(el, taskId, file, text) {
  const base = buildGenericResultPatch(el, taskId, file, 'subtitle');
  const format = subtitleFormatFromResultFile(file);
  const fileName = subtitleFileNameFromResultFile(file, String(el?.fileName || `subtitles.${format}`));
  return {
    ...base,
    patch: {
      ...base.patch,
      subtitleContent: String(text || el?.subtitleContent || ''),
      subtitleFormat: format,
      fileName,
      size: { width: 1200, height: 800 },
    },
  };
}

export function buildSubtitleResultElement({ id, audioElement, file, text, zIndex }) {
  const audioPos = audioElement?.position || { x: 0, y: 0 };
  const audioWidth = Number(audioElement?.size?.width) || 320;
  const linkGap = connectorResultSpacing(audioElement?.size, 'right');
  return {
    id,
    type: 'subtitle',
    position: { x: Math.round(Number(audioPos.x) || 0) + audioWidth + linkGap, y: Math.round(Number(audioPos.y) || 0) },
    size: { width: 1200, height: 800 },
    rotation: 0,
    zIndex: Number(zIndex) || 0,
    subtitleContent: String(text || ''),
    subtitleFormat: subtitleFormatFromResultFile(file),
    ...(file?.fileName || file?.filename ? { fileName: String(file.fileName || file.filename) } : {}),
    ...(Number(file?.fileId) > 0 ? { fileId: Number(file.fileId) } : {}),
    ...(typeof file?.url === 'string' && file.url ? { src: file.url } : {}),
  };
}

export function buildAudioSubtitleConnector({ id, audioElementId, subtitleElementId }) {
  return {
    id,
    type: 'connector',
    connectorType: 'curved-arrow',
    startElementId: audioElementId,
    endElementId: subtitleElementId,
    lineColor: 'rgba(176, 186, 198, 0.85)',
    lineWidth: 0.5,
    position: { x: 0, y: 0 },
    size: { width: 0, height: 0 },
    rotation: 0,
    zIndex: 0,
  };
}

/** WebUI composite video tools (enhance / subtitle removal) create a new result node linked from the source video. */
export function buildVideoCompositeConnector({ sourceElementId = '', resultElementId = '', zIndex = 0 } = {}) {
  if (!sourceElementId || !resultElementId) return null;
  return {
    id: newElementId('connector'),
    type: 'connector',
    connectorType: 'curved-arrow',
    startElementId: String(sourceElementId),
    endElementId: String(resultElementId),
    lineColor: 'rgba(176, 186, 198, 0.85)',
    lineWidth: 0.5,
    position: { x: 0, y: 0 },
    size: { width: 0, height: 0 },
    rotation: 0,
    zIndex: Math.max(0, Number(zIndex) || 0),
  };
}

/** De-dupe non-empty element ids preserving order. */
export function uniqueSourceIds(ids = []) {
  const out = [];
  for (const raw of Array.isArray(ids) ? ids : []) {
    const id = typeof raw === 'string' ? raw.trim() : '';
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * Agent connector decision for run/tool:
 * - omitted/null/true: auto (link all input canvas elements used by this task)
 * - false or []: no connectors
 * - array of element ids / {elementId}: explicit source elements to link
 */
export function parseConnectSourcesOption(value) {
  if (value === undefined || value === null || value === true) return { explicit: false, ids: null };
  if (value === false) return { explicit: true, ids: [] };
  if (!Array.isArray(value)) {
    throw canvasError(CODES.INVALID_INPUT, 'connectSources 必须为元素 id 数组、false（不连线）或省略（自动连线）', { stage: 'validate' });
  }
  const ids = [];
  for (const item of value) {
    const id = typeof item === 'string' ? item.trim() : (item && typeof item === 'object' && typeof item.elementId === 'string' ? item.elementId.trim() : '');
    if (!id) throw canvasError(CODES.INVALID_INPUT, 'connectSources 每项必须是非空元素 id 字符串（或 {elementId}）', { stage: 'validate' });
    if (!ids.includes(id)) ids.push(id);
  }
  return { explicit: true, ids };
}

/** Append source→result connectors that do not exist yet (idempotent for run/apply_result backfill and batch candidates). */
export function appendMissingSourceConnectors({ elementsNow = [], mutations = [], sourceIds = [], resultElementId = '' } = {}) {
  const added = [];
  const resultId = String(resultElementId || '');
  if (!resultId) return added;
  for (const sid of uniqueSourceIds(sourceIds)) {
    if (!sid || sid === resultId) continue;
    const sourceEl = (elementsNow || []).find((e) => e && e.id === sid);
    if (!sourceEl) continue;
    const exists = (elementsNow || []).some((e) => e && e.type === 'connector' && e.startElementId === sid && e.endElementId === resultId)
      || (mutations || []).some((m) => m && m.kind === 'add' && m.element && m.element.type === 'connector' && m.element.startElementId === sid && m.element.endElementId === resultId);
    if (exists) continue;
    const connector = buildVideoCompositeConnector({
      sourceElementId: sid, resultElementId: resultId, zIndex: Math.max(0, (Number(sourceEl.zIndex) || 1) - 1),
    });
    if (connector) {
      mutations.push({ kind: 'add', element: connector });
      added.push(connector);
    }
  }
  return added;
}

/**
 * Some generation models declare select options as string "true"/"false" while the schema default
 * is a real boolean (e.g. Suno Music V5_5 customMode / instrumental). Passing the string "false"
 * to such an upstream gateway is truthy in JS and makes Suno treat it as custom/instrumental mode,
 * which surfaces as "Please enter prompt, lyrics, style or negativeTags." / "Please enter prompt."
 * Normalize string/number booleans to real booleans whenever the schema default/options are boolean.
 */
export function normalizeGenerationModelInputs(tool, inputs) {
  const schema = tool?.userInputSchema;
  if (!schema || typeof schema !== 'object' || !inputs || typeof inputs !== 'object' || Array.isArray(inputs)) return inputs;
  for (const [name, def] of Object.entries(schema)) {
    if (!def || typeof def !== 'object' || inputs[name] === undefined || inputs[name] === null) continue;
    const type = String(def.type || '').toLowerCase();
    if (!['select', 'enum', 'switch'].includes(type)) continue;
    const booleanField = typeof def.default === 'boolean'
      || (Array.isArray(def.options) && def.options.some((o) => typeof o?.value === 'boolean'));
    if (!booleanField) continue;
    const value = inputs[name];
    if (typeof value === 'string' && /^(true|false)$/i.test(value.trim())) {
      inputs[name] = value.trim().toLowerCase() === 'true';
    } else if (value === 0 || value === 1) {
      inputs[name] = Boolean(value);
    }
  }
  return inputs;
}

function findJob(root, submitId, canvasId = 0) {
  if (!submitId || !root || !existsSync(root)) return null;
  if (canvasId > 0) {
    const j = readJob(root, canvasId, submitId);
    if (j) return j;
  }
  for (const name of readdirSync(root)) {
    const j = readJob(root, name, submitId);
    if (j) return j;
  }
  return null;
}

function jobForRequest(ctx, clients, p) {
  const root = ctx.deps.getCanvasRoot();
  const auth = ctx.deps.getAuthStatus() || {};
  const submitId = String(p.submitId || '').trim();
  if (!submitId) return { job: null, submitId: '' };
  const job = findJob(root, submitId, Number(p.canvasId || ctx.canvasId || 0) || 0);
  if (!job) throw canvasError(CODES.NOT_FOUND, `未找到 job：${submitId}`, { stage: 'resolve' });
  if (job.operatorKey && auth.ownerKey && job.operatorKey !== auth.ownerKey) {
    throw canvasError(CODES.BLOCKED, '该 job 不属于当前操作者', { stage: 'permission', reason: 'job_not_visible' });
  }
  return { job, submitId };
}

/** Mark a job applied and clear any earlier background auto-apply failure diagnostics. */
function markJobApplied(job, now, patch = {}) {
  job.state = 'applied';
  job.appliedAt = now;
  job.updatedAt = now;
  delete job.autoApplyError;
  delete job.autoApplyAttempts;
  delete job.autoApplyUpdatedAt;
  Object.assign(job, patch);
}

export async function run(ctx) {
  const p = ctx.params || {};
  const videoStoryEnabled = ctx.deps.getConfig()?.videoStoryFeaturesEnabled === true;
  const connectOption = parseConnectSourcesOption(p.connectSources);
  const explicitConnectSourceIds = connectOption.explicit ? connectOption.ids : null;
  const clients = await buildClients(ctx);
  const canvasId = targetCanvasId(ctx, p);
  await assertWritable(ctx);
  await assertCanWriteCanvas(ctx, clients, { canvasId, groupId: ctx.runContext?.groupId });

  const all = await clients.tools.listTools();
  let tool = resolveToolFromList(all, p);
  const rawIdents = Array.from(new Set([p.toolId, p.slug, p.model].map((v) => String(v ?? '').trim()).filter(Boolean)));
  const featureAlias = rawIdents.map((ident) => resolveFeatureResourceAlias(ident)).find(Boolean) || null;
  if (!videoStoryEnabled && featureAlias && isVideoStoryFeatureId(featureAlias.id)) {
    throw canvasError(CODES.BLOCKED, '视频故事分析与视频故事生成功能已取消接入，当前不提供', { stage: 'validate', reason: 'video_story_disabled' });
  }
  if (!tool) {
    // R37: composite templates (utilities/Kling/Vidu) and any resource outside GET /tools listing
    // are resolvable by toolId/slug/model via GET /tools/:id.
    const idents = Array.from(new Set([...rawIdents, ...(featureAlias ? [featureAlias.id] : [])]));
    for (const ident of idents) {
      try {
        const found = await clients.tools.getTool(ident);
        if (found && found.id) { tool = found; break; }
      } catch (error) {
        if (error?.code === CODES.NEEDS_LOGIN) throw error;
      }
    }
  }
  if (!tool) {
    const sample = all.slice(0, 200).map((t) => ({ id: t.id, name: t.name, kind: pickToolKind(t) }));
    throw canvasError(CODES.INVALID_INPUT, '找不到工具：请传 params.toolId 或 params.model（工具名/工具 id；先用 models / tools 查看候选）', {
      stage: 'resolve',
      diagnostics: [diag(`工具目录共 ${all.length} 条`, '从 models/tools 返回的 id 或 name 中选一个')],
      extra: { candidates: sample.slice(0, 12) },
    });
  }
  const storyMode = detectVideoStoryMode(tool);
  if (storyMode && !videoStoryEnabled) {
    throw canvasError(CODES.BLOCKED, '视频故事分析与视频故事生成功能已取消接入，当前不提供', { stage: 'validate', reason: 'video_story_disabled' });
  }
  const videoCompositeMode = !storyMode && Boolean(videoEstimateDurationField(tool));
  const inputs = p.inputs && typeof p.inputs === 'object' && !Array.isArray(p.inputs) ? { ...p.inputs } : {};
  if (featureAlias?.defaults) {
    for (const [key, value] of Object.entries(featureAlias.defaults)) {
      if (inputs[key] === undefined || inputs[key] === null || String(inputs[key]).trim() === '') inputs[key] = value;
    }
  }
  if (String(tool.slug || '').trim() === 'volcengine-video-subtitle-removal'
    && (inputs.model === undefined || inputs.model === null || String(inputs.model).trim() === '')) {
    inputs.model = VIDEO_SUBTITLE_REMOVE_STANDARD_MODEL;
  }
  if (p.prompt !== undefined && inputs.prompt === undefined) inputs.prompt = String(p.prompt);
  const allowRefsOnly = (p.refs !== undefined && p.refs !== null && !(Array.isArray(p.refs) && p.refs.length === 0))
    || (Boolean(String(p.elementId || ctx.elementId || '').trim()) && (storyMode === 'analyze' || isProcessingTool(tool)));
  if (Object.keys(inputs).length === 0 && !allowRefsOnly) {
    throw canvasError(CODES.INVALID_INPUT, '需要 params.inputs（工具 userInput）或 params.prompt', { stage: 'validate' });
  }
  if (storyMode) {
    // WebUI always submits output_language (default en); the story-script form also defaults
    // target_duration_seconds=20 and schema default input_type=auto.
    if (!String(inputs.output_language || '').trim()) inputs.output_language = 'en';
    if (storyMode === 'generate') {
      if (inputs.target_duration_seconds === undefined || inputs.target_duration_seconds === null || String(inputs.target_duration_seconds).trim() === '') {
        inputs.target_duration_seconds = 20;
      }
      if (!String(inputs.input_type || '').trim()) inputs.input_type = 'auto';
    }
  }
  if (isSubjectTemplateTool(tool)) {
        throw canvasError(CODES.INVALID_INPUT, `创建主体模板（Kling/Vidu：${tool.name || '该工具'}）需要专用主体元数据/主体库流程；请改用 create_subject（不要把主体模板当普通通用 tool 调用）`, { stage: 'validate' });
  }
  if (isTemplateTool(tool)) {
    const modelSchema = tool.userInputSchema?.model || {};
    const options = Array.isArray(modelSchema.options) ? modelSchema.options : [];
    const chosen = String(inputs.model ?? '').trim();
    if (!chosen && modelSchema.required === true) {
      throw canvasError(CODES.INVALID_INPUT, `模板工具 ${tool.name || '该工具'} 需要 inputs.model（可选：${options.map((o) => o.value).join(' / ')}）`, { stage: 'validate' });
    }
    if (chosen && options.length && !options.some((o) => String(o.value) === chosen)) {
      throw canvasError(CODES.INVALID_INPUT, `未知的 inputs.model：${chosen}（可选：${options.map((o) => o.value).join(' / ')}）`, { stage: 'validate' });
    }
  }
  const isTemplate = isTemplateTool(tool);
  if (!isTemplate) normalizeGenerationModelInputs(tool, inputs);
  // G-10: schema-driven reference binding. Callers can pass canvas element ids (or {elementId, role/field})
  // and the plugin resolves each element's current active media URL into the model's media fields.
  let referenceBindings = [];
  let sourceVideoElementForEstimate = null;
  let sourceVideoRefId = '';
  const effectiveRefs = p.refs !== undefined && p.refs !== null
    ? p.refs
    : (storyMode === 'analyze' && String(p.elementId || ctx.elementId || '').trim() && !String(inputs.video_url || '').trim()
      ? String(p.elementId || ctx.elementId).trim()
      : undefined);
  const refRequests = normalizeRefRequests(effectiveRefs);
  const refsProvided = effectiveRefs !== undefined && effectiveRefs !== null && !(Array.isArray(effectiveRefs) && effectiveRefs.length === 0);
  if (refsProvided && refRequests.length === 0 && (Array.isArray(effectiveRefs) || typeof effectiveRefs === 'object')) {
    throw canvasError(CODES.INVALID_INPUT, 'refs 里的条目缺少元素 id：每项需为 elementId 字符串或 {elementId, role?, field?}', { stage: 'validate' });
  }
  if (refRequests.length) {
    const loadedForRefs = await clients.canvas.getCanvas(canvasId);
    const elsForRefs = loadedForRefs.canvasData.elements || [];
    const resolvedRefs = [];
    for (const req of refRequests) {
      const refEl = elsForRefs.find((e) => e.id === req.elementId);
      if (!refEl) throw canvasError(CODES.NOT_FOUND, `参考元素不存在：${req.elementId}`, { stage: 'validate' });
      if (!['image', 'video', 'audio', 'voice'].includes(refEl.type)) {
        throw canvasError(CODES.INVALID_INPUT, `参考元素 ${req.elementId} 类型为 ${refEl.type}；自动参考只支持图片/视频/音频元素`, { stage: 'validate' });
      }
      if (refEl.type === 'video' && !sourceVideoElementForEstimate) sourceVideoElementForEstimate = refEl;
      if (refEl.type === 'video' && !sourceVideoRefId) sourceVideoRefId = refEl.id;
      const refUrl = await resolveElementReferenceUrl(clients, refEl);
      if (!refUrl) throw canvasError(CODES.INVALID_INPUT, `无法解析参考元素 ${req.elementId} 当前版本的媒体地址（元素可能还没有生成/上传结果）`, { stage: 'validate' });
      resolvedRefs.push({ elementId: refEl.id, kind: refEl.type, url: refUrl, role: req.role, field: req.field });
    }
    const mapped = applyReferenceBindings({ tool, inputs, resolvedRefs });
    if (!mapped.ok) throw canvasError(CODES.INVALID_INPUT, mapped.error, { stage: 'validate', extra: { refs: refRequests, bindings: mapped.bindings } });
    for (const key of Object.keys(inputs)) delete inputs[key];
    Object.assign(inputs, mapped.inputs);
    referenceBindings = mapped.bindings;
  }
  if (storyMode === 'analyze') {
    if (!String(inputs.source_video_node_id || '').trim() && sourceVideoRefId) inputs.source_video_node_id = sourceVideoRefId;
    if (!String(inputs.job_id || '').trim()) {
      inputs.job_id = `canvas-video-story-${sourceVideoRefId || 'source'}-${Date.now()}`;
    }
  }
  const requestedId = String(p.elementId || ctx.elementId || '').trim();
  let preloadedCanvas = null;
  let preloadedElements = null;
  // Explicit agent-selected connector sources are validated before estimate/confirm so a bad id
  // never produces a misleading confirmation prompt (and pure no-link [] needs no canvas read).
  if (explicitConnectSourceIds !== null && explicitConnectSourceIds.length) {
    if (!preloadedCanvas) {
      preloadedCanvas = await clients.canvas.getCanvas(canvasId);
      preloadedElements = preloadedCanvas.canvasData?.elements || [];
    }
    for (const sid of explicitConnectSourceIds) {
      const sourceEl = (preloadedElements || []).find((e) => e.id === sid);
      if (!sourceEl) {
        throw canvasError(CODES.NOT_FOUND, `connectSources 指定的源元素不存在：${sid}`, { stage: 'validate', extra: { connectSources: explicitConnectSourceIds } });
      }
      if (sourceEl.type === 'connector') {
        throw canvasError(CODES.INVALID_INPUT, `connectSources 只能指定生成源元素，不能指定连线节点：${sid}`, { stage: 'validate' });
      }
    }
  }
  // Story analysis: when the caller names a source element, validate it BEFORE cost estimate /
  // confirm gate, even if an explicit inputs.video_url is also supplied (so a non-video or missing
  // element never asks the user to confirm a task that would fail validation).
  if (storyMode === 'analyze' && requestedId) {
    if (!preloadedCanvas) preloadedCanvas = await clients.canvas.getCanvas(canvasId);
    preloadedElements = preloadedCanvas.canvasData?.elements || [];
    const candidate = preloadedElements.find((e) => e.id === requestedId);
    if (!candidate) throw canvasError(CODES.NOT_FOUND, `源视频元素不存在：${requestedId}`, { stage: 'validate' });
    if (candidate.type !== 'video') {
      throw canvasError(CODES.INVALID_INPUT, '视频故事分析需要引用视频元素（当前传入的不是视频元素）', { stage: 'validate' });
    }
    if (!String(inputs.source_video_node_id || '').trim()) inputs.source_video_node_id = candidate.id;
    if (!String(p.inputs?.job_id || '').trim()) inputs.job_id = `canvas-video-story-${candidate.id}-${Date.now()}`;
  }
  // R38: for utility templates, validate the source element and auto-bind its signed file URL into the
  // selected model's missing media field (image_file/video_file/audio_file), matching WebUI behavior.
  if (isTemplate && requestedId) {
    const loaded = await clients.canvas.getCanvas(canvasId);
    preloadedCanvas = loaded;
    preloadedElements = loaded.canvasData.elements || [];
    const src = preloadedElements.find((e) => e.id === requestedId);
    if (!src) throw canvasError(CODES.NOT_FOUND, `源元素不存在：${requestedId}`, { stage: 'validate' });
    const opt = selectedModelOption(tool, inputs) || {};
    const requires = Array.isArray(opt.requiresFiles) ? opt.requiresFiles : [];
    const activeVersion = Array.isArray(src.imageVersions) ? src.imageVersions.find((v) => v.id === src.activeImageVersionId) : null;
    const sourceFileId = Number(src.fileId) > 0 ? Number(src.fileId) : (Number(activeVersion?.fileId) > 0 ? Number(activeVersion.fileId) : 0);
    let sourceUrl = null;
    if (sourceFileId) {
      try { sourceUrl = await clients.files.getDownloadUrl(sourceFileId); } catch { sourceUrl = null; }
    }
    if (!sourceUrl) {
      const raw = src.src || activeVersion?.src;
      if (typeof raw === 'string' && /^https?:\/\//i.test(raw)) sourceUrl = raw;
    }
    const fieldForType = { image: 'image_file', video: 'video_file', audio: 'audio_file', voice: 'audio_file', subtitle: 'subtitle_file' }[src.type];
    if (sourceUrl) {
      for (const field of requires) {
        if (inputs[field] !== undefined && inputs[field] !== null && String(inputs[field]).trim() !== '') continue;
        if (field === fieldForType) inputs[field] = sourceUrl;
      }
    }
  }
  if (isTemplate) {
    const missingFiles = missingTemplateFiles(tool, inputs);
    if (missingFiles.length) {
      throw canvasError(CODES.INVALID_INPUT, `模板工具 ${tool.name || '该工具'}（${String(inputs.model || '')}）缺少必填素材：${missingFiles.join(', ')}；请显式传对应 URL，或传同类型源元素 elementId 自动绑定`, { stage: 'validate' });
    }
  }
  // R44: 图片打光工具（pr-477ed52c）支持与 WebUI 打光面板同款的结构化参数 inputs.lighting；
  // 插件编译成 prompt1 后提交（平台 schema 本身只有 images + prompt1）。也可继续直接传 prompt1。
  let lightingInfo = null;
  if (isLightingTool(tool)) {
    const applied = applyLightingStructuredInputs(tool, inputs, resolveLightingSpec(ctx.deps.getConfig()));
    if (!applied.ok) throw canvasError(CODES.INVALID_INPUT, applied.error, { stage: 'validate' });
    if (applied.structured) {
      for (const key of Object.keys(inputs)) delete inputs[key];
      Object.assign(inputs, applied.inputs);
      lightingInfo = applied.structured;
    }
  }
  // R45: 其它 AI 处理工具（高清化/滤镜/扩展/放大/九宫格/换装...）也走同一套 schema 驱动逻辑：
  // - 必填媒体字段缺失时，用目标元素 elementId 自动绑定其当前版本（普通工具 elementId=目标元素）
  // - 按线上 schema 校验/归一化可选参数（select 支持传 label→value；范围/必填/长度校验）
  const isProcessing = isProcessingTool(tool);
  let inputBound = [];
  let inputNormalized = [];
  if (isProcessing) {
    const schema = tool.userInputSchema && typeof tool.userInputSchema === 'object' ? tool.userInputSchema : {};
    const mediaEntries = Object.entries(schema).filter(([, def]) => {
      const type = String(def?.type || '').toLowerCase();
      return ['image', 'images', 'image_file', 'source_image', 'reference_image', 'video', 'videos', 'video_file', 'video_url', 'audio', 'audios', 'audio_file', 'audio_url'].includes(type);
    });
    const isEmptyMedia = (v) => v === undefined || v === null || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && v.length === 0);
    const explicitMedia = mediaEntries.filter(([name]) => !isEmptyMedia(inputs[name]));
    const missingRequired = mediaEntries.some(([name, def]) => isEmptyMedia(inputs[name]) && def?.required === true);
    // Auto-bind only when (a) no media was provided at all (elementId is the sole source), or
    // (b) the primary media field itself is a missing required field. Never fill optional
    // reference_image with the target element when the caller already supplied source_image.
    const shouldTryBind = Boolean(requestedId) && (explicitMedia.length === 0 ? mediaEntries.length > 0 : missingRequired);
    if (shouldTryBind) {
      if (!preloadedCanvas) {
        preloadedCanvas = await clients.canvas.getCanvas(canvasId);
        preloadedElements = preloadedCanvas.canvasData.elements || [];
      }
      const src = (preloadedElements || []).find((e) => e.id === requestedId);
      if (!src) throw canvasError(CODES.NOT_FOUND, `目标元素不存在：${requestedId}`, { stage: 'validate' });
      if (src.type === 'video' && !sourceVideoElementForEstimate) sourceVideoElementForEstimate = src;
      const field = pickPrimaryMediaField(tool, src.type);
      if (!field) {
        if (explicitMedia.length === 0) throw canvasError(CODES.INVALID_INPUT, `元素 ${requestedId} 类型为 ${src.type}，与该工具的媒体字段不匹配；请检查工具所需的素材类型`, { stage: 'validate' });
      } else if (isEmptyMedia(inputs[field.name]) && (explicitMedia.length === 0 || field.required === true)) {
        const activeVersion = Array.isArray(src.imageVersions) ? src.imageVersions.find((v) => v.id === src.activeImageVersionId) : null;
        const sourceFileId = Number(src.fileId) > 0 ? Number(src.fileId) : (Number(activeVersion?.fileId) > 0 ? Number(activeVersion.fileId) : 0);
        let sourceUrl = null;
        if (sourceFileId) {
          try { sourceUrl = await clients.files.getDownloadUrl(sourceFileId); } catch { sourceUrl = null; }
        }
        if (!sourceUrl) {
          const raw = src.src || activeVersion?.src;
          if (typeof raw === 'string' && /^https?:\/\//i.test(raw)) sourceUrl = raw;
        }
        if (!sourceUrl) throw canvasError(CODES.INVALID_INPUT, `无法解析元素 ${requestedId} 的媒体地址，请显式传 inputs.${field.name}`, { stage: 'validate' });
        let bytes;
        if (Number(field.maxSize) > 0) {
          bytes = await clients.files.headContentLength(sourceUrl);
          if (bytes && bytes > Number(field.maxSize)) {
            throw canvasError(CODES.INVALID_INPUT, `元素 ${requestedId} 当前版本文件约 ${(bytes / 1048576).toFixed(1)}MB，超过 ${tool.name || '该工具'} 的「${field.label}」上限 ${(Number(field.maxSize) / 1048576).toFixed(0)}MB；请压缩/换较小版本后显式传 inputs.${field.name}，或改用其他素材`, { stage: 'validate' });
          }
        }
        const plural = ['images', 'videos', 'audios'].includes(String(field.type).toLowerCase());
        inputs[field.name] = plural ? [sourceUrl] : sourceUrl;
        inputBound.push({ field: field.name, elementId: requestedId, source: 'element:currentVersion', ...(bytes ? { bytes } : {}) });
        if (lightingInfo && field.name === 'images') lightingInfo.imageSource = 'element:auto';
      }
    }
    if (isLightingTool(tool) && !String(inputs.prompt1 ?? '').trim()) {
      throw canvasError(CODES.INVALID_INPUT, '图片打光需要提示词：传 inputs.lighting:{...}（WebUI 同款结构化参数，如 {mainLight:"bottom",brightness:60}）或 inputs.prompt1 自定义文本；先 tools(toolId="pr-477ed52c") 查看全部可选参数', { stage: 'validate' });
    }
    const validated = validateToolInputs(tool, inputs);
    if (!validated.ok) {
      const hint = isLightingTool(tool) && (validated.missing || []).includes('prompt1') ? '；图片打光可用 inputs.lighting:{...} 或 inputs.prompt1' : '';
      throw canvasError(CODES.INVALID_INPUT, `${validated.error}${hint}`, { stage: 'validate' });
    }
    for (const key of Object.keys(inputs)) delete inputs[key];
    Object.assign(inputs, validated.inputs);
    inputNormalized = validated.normalized || [];
    if (lightingInfo && !lightingInfo.imageSource) {
      if (Array.isArray(inputs.images) && inputs.images.length) lightingInfo.imageSource = 'inputs.images';
    }
  }
  if (videoCompositeMode && videoEstimateDurationField(tool) === 'video_url_duration') {
    const normalizedEnhance = normalizeVideoEnhanceVisibleInputs(tool, inputs);
    for (const key of Object.keys(inputs)) delete inputs[key];
    Object.assign(inputs, normalizedEnhance);
  }
  // Story-script prompt resource has no media field, so isProcessingTool() is false and it would
  // otherwise skip schema validation (required story_title/story_summary would only fail at submit).
  if (storyMode && !isProcessing) {
    const validated = validateToolInputs(tool, inputs);
    if (!validated.ok) throw canvasError(CODES.INVALID_INPUT, validated.error, { stage: 'validate' });
    for (const key of Object.keys(inputs)) delete inputs[key];
    Object.assign(inputs, validated.inputs);
    inputNormalized = validated.normalized || [];
  }
  // R37: separate generator taskType from written-back element type. Prompt resources with catalog
  // kind=other (image_tool) auto-infer image; templates infer from inputs.model / source media.
  const kind = String(storyMode ? 'video' : (resolveToolTaskType(tool, inputs, p.taskType) || 'other')).toLowerCase();
  if (!['image', 'video', 'audio'].includes(kind)) {
    throw canvasError(CODES.INVALID_INPUT, `不支持的生成类型：${kind}（仅 image/video/audio；可在 params.taskType 显式指定）`, { stage: 'validate' });
  }
  const outputType = String(storyMode ? VIDEO_STORY_ELEMENT_TYPE : (resolveToolOutputType(tool, inputs, kind) || 'other')).toLowerCase();
  if (!['image', 'video', 'audio', 'subtitle', VIDEO_STORY_ELEMENT_TYPE].includes(outputType)) {
    throw canvasError(CODES.INVALID_INPUT, `不支持的输出类型：${outputType}（当前通用回写支持 image/video/audio/subtitle；主体/元素类请用 create_subject 专用流程）`, { stage: 'validate' });
  }
  if (!requestedId || isTemplate || storyMode || videoCompositeMode) {
    // New element (or utility template, which always creates a new result element and keeps the source):
    // fail malformed placement input before cost estimate / user confirm gate.
    validatePlacementParam({ placement: p.placement, x: p.x, y: p.y });
  }
  // G-11: native multi-candidate image generation. Count comes from schema-supported count/n fields only.
  let batchInfo = null;
  if (outputType === 'image' || p.count !== undefined) {
    const countResolution = resolveBatchCount(tool, inputs, p.count);
    if (!countResolution.ok) throw canvasError(CODES.INVALID_INPUT, countResolution.error, { stage: 'validate' });
    if (countResolution.changed) {
      for (const key of Object.keys(inputs)) delete inputs[key];
      Object.assign(inputs, countResolution.inputs);
    }
    if (countResolution.count > 1 && outputType !== 'image') {
      throw canvasError(CODES.INVALID_INPUT, '批量候选目前仅支持图片模型；视频/音频一次生成一个，可连续多次提交（费用分别计算）', { stage: 'validate' });
    }
    batchInfo = countResolution.count > 1
      ? { requestedCount: countResolution.count, countField: countResolution.field, ...(countResolution.supportedCounts?.length ? { supportedCounts: countResolution.supportedCounts } : {}) }
      : null;
  }

  // read-only cost estimate (POST /tools/:id/estimate-cost)
  let estimate = null;
  let estimateError = null;
  const estimateDurationField = videoEstimateDurationField(tool);
  if (!sourceVideoElementForEstimate && estimateDurationField && requestedId) {
    try {
      if (!preloadedElements) {
        preloadedCanvas = preloadedCanvas || await clients.canvas.getCanvas(canvasId);
        preloadedElements = preloadedCanvas.canvasData?.elements || [];
      }
      const candidate = preloadedElements.find((e) => e.id === requestedId && e.type === 'video');
      if (candidate) sourceVideoElementForEstimate = candidate;
    } catch { /* best effort: fall back to platform estimate without duration */ }
  }
  const estimateDurationSeconds = sourceVideoElementForEstimate ? resolveElementDurationSeconds(sourceVideoElementForEstimate) : undefined;
  const estimateInputs = (estimateDurationField && estimateDurationSeconds !== undefined)
    ? { ...inputs, [estimateDurationField]: estimateDurationSeconds }
    : inputs;
  try {
    estimate = await clients.tools.estimateCost(tool.id, estimateInputs);
  } catch (error) {
    estimateError = String(error?.message || error).slice(0, 200);
  }
  // WebUI sends the source duration in execution userInput too (Generator uses it for dynamic
  // billing; subtitle removal Gateway ignores the extra field). Keep the same field names as the
  // platform schema/estimate contract; never fabricate a duration when the source element has none.
  if (estimateDurationField && estimateDurationSeconds !== undefined) inputs[estimateDurationField] = estimateDurationSeconds;
  const estimatedCost = estimate ? estimate.estimatedCost : null;
  const rc = ctx.runContext;
  const remaining = rc && rc.budgetPoints > 0 ? Math.max(0, rc.budgetPoints - rc.spentPoints) : null;
  const ceiling = p.ceiling !== undefined && p.ceiling !== null && Number.isFinite(Number(p.ceiling)) ? Number(p.ceiling) : remaining;
  if (estimatedCost !== null && ceiling !== null && estimatedCost > ceiling) {
    throw canvasError(CODES.NEEDS_CONFIRM, `预估 ${estimatedCost} 点超过上限 ${ceiling} 点，未提交（不扣点）`, {
      stage: 'validate', reason: 'over_budget',
      extra: { estimatedCost, ceiling, remainingBudget: remaining, canvasId, tool: { id: String(tool.id), name: tool.name, kind }, taskType: kind, outputType },
    });
  }
  const submitId = String(p.submitId || newSubmitId());
  const existingId = requestedId;

  if (p.confirm !== true) {
    // 付费生成提交前只读探测实时房间：把 wsWarning 放进确认信息，让 Agent 在向用户确认费用时
    // 一并告知画布 WS 是否在线（探测结果也写入 ctx，工具适配器会合并到错误/确认数据里）。
    await preflightRealtimeAudience(ctx, { clients, canvasId });
    throw canvasError(CODES.NEEDS_CONFIRM, estimate
      ? `生成任务尚未确认：预估 ${estimatedCost} 点。向用户确认后传 params.confirm=true（建议带同一 submitId）`
      : `估价不可用（${estimateError || 'unknown'}）；请向用户确认后传 params.confirm=true 提交`, {
      stage: 'validate',
      reason: estimate ? 'confirm_required' : 'estimate_unavailable',
      extra: {
        estimatedCost,
        estimateUnavailable: estimatedCost === null,
        estimateError: estimateError || undefined,
        submitId, canvasId, tool: { id: String(tool.id), name: tool.name, kind }, taskType: kind, outputType,
        template: isTemplate || undefined,
        structuredInputs: lightingInfo || undefined,
        ...(inputBound.length || referenceBindings.length ? { inputBindings: [...inputBound, ...referenceBindings] } : {}),
        inputNormalizations: inputNormalized.length ? inputNormalized : undefined,
        ...(batchInfo ? { batch: batchInfo } : {}),
        ...(storyMode ? { storyMode } : {}),
        ...(explicitConnectSourceIds !== null ? { connectSources: explicitConnectSourceIds } : {}),
        ...(estimateDurationField && estimateDurationSeconds !== undefined ? { estimateDurationSeconds } : {}),
        ...(estimateDurationField && estimateDurationSeconds === undefined ? { estimateDurationNotice: '未取得源视频时长，估价使用平台默认值；引用画布视频元素可按实际时长估价' } : {}),
        ...(videoCompositeMode && existingId ? { sourceElementId: existingId } : {}),
        inputsKeys: Object.keys(inputs), plannedElementId: (isTemplate || storyMode || videoCompositeMode) ? undefined : (existingId || undefined), remainingBudget: remaining,
        next: '向用户确认预估费用后，用相同 submitId + params.confirm=true 重新调用 run',
        ...wsOutputFields(ctx),
      },
    });
  }

  // ---- duplicate-submit guards (agent-level) ----
  const dedupeRoot = ctx.deps.getCanvasRoot();
  const prevJob = findJob(dedupeRoot, submitId, canvasId);
  if (prevJob && ['submitting', 'submitted', 'running', 'succeeded', 'applying', 'applied', 'unknown'].includes(prevJob.state)) {
    const isUnknown = prevJob.state === 'unknown';
    throw canvasError(CODES.BLOCKED, `submitId 已存在任务记录（state=${prevJob.state}${prevJob.taskId ? `, taskId=${prevJob.taskId}` : ''}）：不要重复提交；先用 run_status/jobs 核对（确认前次失败后再换新任务）`, {
      stage: 'conflict',
      reason: isUnknown ? 'submit_unknown' : 'duplicate_submit_id',
      extra: { submitId, taskId: prevJob.taskId || undefined, jobState: prevJob.state, canvasId, next: 'run_status(params.submitId) 或 jobs 查看状态' },
    });
  }

  const loaded = preloadedCanvas || await clients.canvas.getCanvas(canvasId);
  const elements = preloadedElements || loaded.canvasData.elements || [];
  const processingType = `ai-${outputType}-generation`;
  const generatorMediaState = buildGeneratorMediaState(tool, inputs, elements);
  const genObj = { kind: outputType, model: String(tool.id), inputs, ...generatorMediaState };
  let sourceElement = null;
  let extraMutations = [];
  if (isTemplate && existingId) {
    // Utility templates treat params.elementId as the SOURCE element (never overwritten); the result
    // is written to a new element of outputType (WebUI behaves the same way).
    sourceElement = elements.find((e) => e.id === existingId) || null;
    if (!sourceElement) throw canvasError(CODES.NOT_FOUND, `源元素不存在：${existingId}`, { stage: 'validate' });
  }
  if (storyMode === 'analyze') {
    const refIds = refRequests.map((r) => r.elementId);
    const requestedSourceId = String(p.elementId || ctx.elementId || '').trim();
    sourceElement = elements.find((e) => e.type === 'video' && refIds.includes(e.id))
      || elements.find((e) => e.id === requestedSourceId)
      || null;
    if (sourceElement && sourceElement.type !== 'video') {
      throw canvasError(CODES.INVALID_INPUT, '视频故事分析需要引用视频元素（当前传入的不是视频元素）', { stage: 'validate' });
    }
    if (!sourceElement && !String(inputs.video_url || '').trim()) {
      throw canvasError(CODES.INVALID_INPUT, '视频故事分析需要引用画布视频元素（refs 或 elementId）或显式传 inputs.video_url', { stage: 'validate' });
    }
    if (!String(inputs.source_video_node_id || '').trim() && sourceElement?.id) {
      inputs.source_video_node_id = sourceElement.id;
    }
  }
  if (videoCompositeMode) {
    if (existingId) {
      sourceElement = elements.find((e) => e.id === existingId) || null;
      if (!sourceElement) throw canvasError(CODES.NOT_FOUND, `源视频元素不存在：${existingId}`, { stage: 'validate' });
      if (sourceElement.type !== 'video') throw canvasError(CODES.INVALID_INPUT, '视频高清增强/去字幕需要引用视频元素（当前传入的不是视频元素）', { stage: 'validate' });
    } else if (sourceVideoElementForEstimate) {
      sourceElement = sourceVideoElementForEstimate;
    }
  }
  // Generic result linking: every canvas element this task uses as a source is a link candidate.
  // The agent can override the auto set with params.connectSources ([] / false disables links).
  // Explicit inputs media URLs (e.g. 720 panorama images[] / prompt-resource reference images)
  // are matched back to canvas elements too, so callers that pass URLs instead of refs still get
  // an automatic source→result connector and near-source placement.
  // Explicit refs carry the Agent's source choice (including which duplicate copy to link), so
  // URL inference is only a fallback when no refs were supplied; never add a second duplicate.
  const inferredMediaSourceIds = explicitConnectSourceIds === null && refRequests.length === 0
    ? inferMediaSourceElementIds(generatorMediaState)
    : [];
  // A URL-only prompt-resource call still has a primary source when its media URL matches a
  // canvas element; promote it like an explicit ref so generator.sourceElementId / result metadata
  // (and composite video result sizing/duration) behave the same as refs-based calls.
  if (!sourceElement && inferredMediaSourceIds.length) {
    const primaryInferred = elements.find((e) => e.id === inferredMediaSourceIds[0]);
    if (primaryInferred && ['image', 'video', 'audio'].includes(primaryInferred.type)) sourceElement = primaryInferred;
  }
  const autoSourceIds = uniqueSourceIds([
    sourceElement?.id || '',
    existingId || '',
    ...refRequests.map((r) => r.elementId),
    ...inferredMediaSourceIds,
  ]);
  const linkSourceIds = explicitConnectSourceIds !== null ? explicitConnectSourceIds : autoSourceIds;
  let elementId = isTemplate || storyMode || videoCompositeMode ? '' : existingId;
  let elementMutation;
  let created = false;
  let elementForSnapshot;
  let placementInfo = null;
  if (elementId) {
    const el = elements.find((e) => e.id === elementId);
    if (!el) throw canvasError(CODES.NOT_FOUND, `元素不存在：${elementId}`, { stage: 'validate' });
    const ownerKey = String((ctx.deps.getAuthStatus() || {}).ownerKey || '');
    const activeJob = listJobs(dedupeRoot, canvasId, { operatorKey: ownerKey }).find((j) => j.elementId === elementId && ['submitting', 'submitted', 'running', 'applying'].includes(j.state));
    if (activeJob) {
      throw canvasError(CODES.BLOCKED, `该元素有活跃生成任务（submitId=${activeJob.submitId}${activeJob.taskId ? `, taskId=${activeJob.taskId}` : ''}）：先 run_status 等待/查看，不要重复提交`, {
        stage: 'conflict',
        reason: 'element_job_active',
        extra: { submitId: activeJob.submitId, taskId: activeJob.taskId || undefined, elementId, canvasId, next: 'run_status(params.submitId) 或 jobs' },
      });
    }
    if (el.isProcessing === true && el.taskId) {
      // The element may still carry isProcessing=true from a task that already failed (e.g. platform
      // side 0-progress failure). Confirm with the platform task status so a confirmed retry is not
      // permanently blocked; never overwrite a running/completed-but-unapplied task.
      let prevTask;
      try {
        prevTask = await clients.task.getTask(el.taskId);
      } catch (error) {
        if (error?.code === CODES.NEEDS_LOGIN) throw error;
        throw canvasError(CODES.BLOCKED, `元素正在处理中（taskId=${el.taskId}）：查询任务状态失败，先 run_status(params.taskId) 查看，不要重复提交`, {
          stage: 'conflict', reason: 'element_task_active', extra: { taskId: el.taskId, elementId, canvasId, next: 'run_status(params.taskId=…)' },
        });
      }
      if (prevTask.isCompleted) {
        throw canvasError(CODES.BLOCKED, `元素上的任务已完成（taskId=${el.taskId}）但结果尚未回写：先 apply_result(submitId) 回写结果，不要直接重提`, {
          stage: 'conflict', reason: 'element_task_completed_unapplied', extra: { taskId: el.taskId, elementId, canvasId, next: 'apply_result(submitId=…)' },
        });
      }
      if (!prevTask.failed) {
        throw canvasError(CODES.BLOCKED, `元素正在处理中（taskId=${el.taskId}）：先 run_status(params.taskId) 查看状态，不要重复提交`, {
          stage: 'conflict', reason: 'element_task_active', extra: { taskId: el.taskId, elementId, canvasId, next: 'run_status(params.taskId=…)' },
        });
      }
      // prevTask.failed → stale processing flag; the new submit below overwrites it with fresh state.
    }
    elementMutation = {
      kind: 'update', elementId,
      patch: {
        isProcessing: true, processingType, processingTaskPhase: 'queued', processingProgress: 0, resultFilesReady: false, taskFailure: null, generator: genObj,
        ...(inputs.prompt !== undefined ? { prompt: inputs.prompt } : {}),
      },
    };
    elementForSnapshot = { ...el, ...elementMutation.patch };
  } else {
    elementId = newElementId(outputType);
    const dims = GEN_DEFAULTS[outputType] || GEN_DEFAULTS.image;
    // New nodes default to content-anchor (near latest / realtime cursor). Results linked to a
    // source element (any tool/output type) default to a connector-friendly gap beside their source;
    // Agent can still override placement / spacing / x / y.
    const hasExplicitAxis = p.x !== undefined || p.y !== undefined;
    let placementParams = p;
    if (!hasExplicitAxis && linkSourceIds.length) {
      if (p.placement === undefined) {
        const anchorEl = sourceElement || elements.find((e) => e.id === linkSourceIds[0]);
        if (anchorEl) {
          placementParams = {
            ...p,
            placement: {
              mode: 'near-element', elementId: anchorEl.id, side: 'right',
              spacing: connectorResultSpacing(anchorEl.size, 'right'),
            },
          };
        }
      } else if (p.placement && typeof p.placement === 'object'
        && String(p.placement.mode || '').toLowerCase() === 'near-element'
        && p.placement.spacing === undefined) {
        const explicitAnchor = elements.find((e) => e.id === String(p.placement.elementId || '').trim());
        if (explicitAnchor && linkSourceIds.includes(explicitAnchor.id)) {
          const side = String(p.placement.side || 'right').toLowerCase();
          placementParams = {
            ...p,
            placement: { ...p.placement, spacing: connectorResultSpacing(explicitAnchor.size, side) },
          };
        }
      }
    }
    const effectiveParams = await resolvePlacementWithHints(ctx, {
      clients, canvasId, elements, params: placementParams, hasExplicit: hasExplicitAxis, enabled: true,
    });
    const placed = placeNewElement({
      doc: loaded.canvasData, elements, size: dims, params: effectiveParams,
      explicit: { x: p.x, y: p.y }, config: ctx.deps.getConfig(),
    });
    placementInfo = placed.info;
    const x = placed.position.x;
    const y = placed.position.y;
    const z = elements.reduce((m, e) => Math.max(m, Number(e.zIndex) || 0), 0) + 1;
    const pendingStory = storyMode
      ? createPendingVideoStoryData({
          mode: storyMode,
          outputLanguage: String(inputs.output_language || 'en'),
          sourceVideoNodeId: storyMode === 'analyze' ? String(sourceElement?.id || '') : '',
          storyTitle: String(inputs.story_title || ''),
          storySummary: String(inputs.story_summary || ''),
          style: String(inputs.style || ''),
          targetDurationSeconds: inputs.target_duration_seconds,
          inputType: inputs.input_type,
          traceId: inputs.job_id,
          rawInputs: storyMode === 'generate' ? inputs : undefined,
        })
      : null;
    const el = {
      id: elementId, type: outputType, position: { x, y },
      size: (videoCompositeMode && sourceElement?.size ? { ...sourceElement.size } : dims),
      rotation: 0, zIndex: z,
      ...(inputs.prompt !== undefined ? { prompt: inputs.prompt } : {}),
      ...(storyMode ? {
        fileName: pendingStory?.storyTitle || pendingStory?.name || (storyMode === 'analyze' ? VIDEO_STORY_ANALYSIS_DEFAULT_NAME : VIDEO_STORY_DEFAULT_NAME),
        videoStory: pendingStory,
        ...(sourceElement ? { sourceElementId: sourceElement.id } : {}),
      } : {}),
      ...(videoCompositeMode ? {
        fileName: (typeof sourceElement?.fileName === 'string' && sourceElement.fileName.trim() ? sourceElement.fileName : 'video'),
        // Browser WebUI probes the completed result's duration/size; the plugin has no media decoder,
        // so carry the source video's duration across the composite copy (enhance/subtitle preserve
        // clip length) to keep downstream estimates accurate until WebUI loads the file metadata.
        ...(Number.isFinite(Number(sourceElement?.duration)) && Number(sourceElement?.duration) > 0 ? { duration: Number(sourceElement.duration) } : {}),
        ...(Number.isFinite(Number(sourceElement?.originalWidth)) && Number(sourceElement?.originalWidth) > 0 ? { originalWidth: Number(sourceElement.originalWidth) } : {}),
        ...(Number.isFinite(Number(sourceElement?.originalHeight)) && Number(sourceElement?.originalHeight) > 0 ? { originalHeight: Number(sourceElement.originalHeight) } : {}),
        ...(sourceElement ? { sourceElementId: sourceElement.id } : {}),
      } : {}),
      generator: sourceElement ? { ...genObj, sourceElementId: sourceElement.id } : genObj,
      isGeneratorElement: true, processingType, processingTaskPhase: 'queued', processingProgress: 0, resultFilesReady: false, isProcessing: true, taskFailure: null,
    };
    elementMutation = { kind: 'add', element: el };
    elementForSnapshot = el;
    created = true;
  }
  // 通用连线：凡是 run/tool 新建的结果节点，默认从本次实际使用的画布源元素（源 elementId + refs）连线。
  // 不按工具/输出类型判断；Agent 可用 params.connectSources 覆盖（[]/false=不连，字符串数组=只连指定源）。
  const createdConnectors = [];
  if (created) {
    const existingPairs = new Set(
      [...(elements || []), ...extraMutations.map((m) => m?.element)].filter((e) => e && e.type === 'connector')
        .map((e) => `${e.startElementId}→${e.endElementId}`),
    );
    for (const sourceId of linkSourceIds) {
      if (!sourceId || sourceId === elementId) continue;
      const sourceEl = elements.find((e) => e.id === sourceId);
      if (!sourceEl) continue;
      const pairKey = `${sourceId}→${elementId}`;
      if (existingPairs.has(pairKey)) continue;
      const isStoryAnalysisPrimary = storyMode === 'analyze' && sourceElement && sourceId === sourceElement.id;
      const connector = isStoryAnalysisPrimary
        ? buildVideoStorySourceConnector({ sourceElementId: sourceId, storyElementId: elementId, zIndex: 0 })
        : buildVideoCompositeConnector({
            sourceElementId: sourceId,
            resultElementId: elementId,
            zIndex: Math.max(0, (Number(sourceEl.zIndex) || 1) - 1),
          });
      if (!connector) continue;
      extraMutations.push({ kind: 'add', element: connector });
      existingPairs.add(pairKey);
      createdConnectors.push(connector);
    }
  }
  if (storyMode === 'generate') {
    // WebUI runVideoStoryScriptTask manages job_id/source_video_node_id itself (schema fields are
    // filtered out of the form). The generated story element id is the source_video_node_id target.
    if (!String(inputs.job_id || '').trim()) inputs.job_id = `canvas-video-story-script-${elementId}-${Date.now()}`;
    if (!String(inputs.source_video_node_id || '').trim()) inputs.source_video_node_id = elementId;
  }

  const auth = ctx.deps.getAuthStatus() || {};
  const root = ctx.deps.getCanvasRoot();
  const rawTitle = p.title || `${tool.name || 'generation'} · ${outputType}`;
  const title = typeof ctx.deps.formatTaskTitle === 'function' ? ctx.deps.formatTaskTitle(rawTitle) : rawTitle;
  const now = ctx.deps.now();
  const job = {
    schemaVersion: 1, submitId, operatorKey: String(auth.ownerKey || ''), canvasId, elementId, type: outputType,
    taskType: kind, ...(sourceElement ? { sourceElementId: sourceElement.id } : {}),
    createdElement: created,
    connectSourcesExplicit: explicitConnectSourceIds !== null,
    sourceElementIds: linkSourceIds,
    ...(batchInfo ? { batch: batchInfo } : {}),
    ...(storyMode ? {
      storyMode,
      storyMeta: {
        defaultName: storyMode === 'analyze' ? VIDEO_STORY_ANALYSIS_DEFAULT_NAME : VIDEO_STORY_DEFAULT_NAME,
        outputLanguage: String(inputs.output_language || 'en'),
        sourceElementId: storyMode === 'analyze' ? String(sourceElement?.id || '') : '',
        storyTitle: String(inputs.story_title || ''),
        storySummary: String(inputs.story_summary || ''),
        style: String(inputs.style || ''),
        ...(inputs.target_duration_seconds !== undefined ? { targetDurationSeconds: inputs.target_duration_seconds } : {}),
      },
    } : {}),
    toolId: String(tool.id), toolSlug: tool.slug || '', title,
    state: 'submitting', taskId: null, estimatedCost, actualCost: null, error: null, createdAt: now, updatedAt: now,
  };
  writeJob(root, canvasId, job);

  // 1) create/update processing element BEFORE submitting the task
  let w1;
  try {
    w1 = await executeRestWrite(ctx, { clients, canvasId, mutations: [elementMutation, ...extraMutations], extra: { elementId } });
  } catch (error) {
    // no task was submitted yet → mark the job failed so the same submitId can be retried
    job.state = 'failed';
    job.error = `写入处理元素失败（未提交任务）：${String(error?.message || error).slice(0, 300)}`;
    job.updatedAt = ctx.deps.now();
    try { writeJob(root, canvasId, job); } catch { /* best effort */ }
    error.extra = { ...(error.extra || {}), submitId, canvasId, elementId };
    throw error;
  }

  // 2) submit task ONCE (task_type:3); never retried
  let submitted;
  try {
    submitted = await clients.task.createCanvasTask({
      serviceId: tool.serviceId,
      promptResourceId: String(tool.id),
      slug: tool.slug,
      taskType: kind,
      title,
      canvasProjectId: canvasId,
      canvasProjectGroupId: rc?.groupId || null,
      canvasElementId: elementId,
      canvasElementSnapshot: buildSnapshot(elementForSnapshot),
      userInput: inputs,
    });
  } catch (error) {
    job.state = error?.code === CODES.UNKNOWN ? 'unknown' : 'failed';
    job.error = String(error?.message || error).slice(0, 400);
    job.updatedAt = ctx.deps.now();
    writeJob(root, canvasId, job);
    if (error?.code !== CODES.UNKNOWN) {
      try {
        await executeRestWrite(ctx, {
          clients, canvasId,
          mutations: [{ kind: 'update', elementId, patch: { isProcessing: false, processingTaskPhase: 'failed', taskFailure: { message: job.error } } }],
        });
      } catch { /* best effort cleanup */ }
    }
    error.extra = { ...(error.extra || {}), submitId, canvasId, elementId };
    throw error;
  }

  job.taskId = submitted.taskId;
  job.state = 'submitted';
  job.updatedAt = ctx.deps.now();
  writeJob(root, canvasId, job);

  // 3) write taskId into element (best-effort; failure after submit is not fatal)
  let w2 = null;
  let warning = '';
  try {
    w2 = await executeRestWrite(ctx, {
      clients, canvasId,
      mutations: [{ kind: 'update', elementId, patch: { taskId: submitted.taskId, processingTaskPhase: 'submitted' } }],
      extra: { elementId },
    });
  } catch (error) {
    warning = `任务已提交（taskId=${submitted.taskId}），但把 taskId 写回元素失败：${error?.message || error}`;
  }

  return {
    submitId, taskId: submitted.taskId, canvasId, elementId, created, type: outputType, taskType: kind, title,
    template: isTemplate || undefined,
    structuredInputs: lightingInfo || undefined,
    ...(inputBound.length || referenceBindings.length ? { inputBindings: [...inputBound, ...referenceBindings] } : {}),
    ...(inputNormalized.length ? { inputNormalizations: inputNormalized } : {}),
    ...(batchInfo ? { batch: batchInfo } : {}),
    ...(sourceElement ? { sourceElementId: sourceElement.id } : {}),
    connectSources: linkSourceIds,
    ...(createdConnectors.length
      ? { connectors: createdConnectors.map((c) => ({ id: c.id, sourceElementId: c.startElementId, resultElementId: c.endElementId, connectorType: c.connectorType })) }
      : {}),
    tool: { id: String(tool.id), name: tool.name, kind },
    estimatedCost, jobState: 'submitted',
    delivery: w1.delivery, live: w1.live, flushed: w1.flushed,
    revision: w2?.revision ?? w1.revision,
    taskIdWriteDelivery: w2?.delivery || null,
    warning: warning || undefined,
    ...(created && placementInfo ? { placement: placementInfo } : {}),
    next: '插件后台会自动跟踪并在完成后 apply_result 回写（也可用 run_status(params.submitId) 手动核对）；不要重复提交',
  };
}

export async function tool(ctx) {
  return run(ctx);
}

/**
 * A failed task leaves the processing element stuck at isProcessing=true / old taskId; that would
 * permanently block retries on the same element. Clear it only when the element still points at
 * this exact taskId (never touch a newer task's state). Best-effort, never throws.
 */
async function clearFailedTaskState(ctx, clients, { canvasId, elementId, taskId, task }) {
  try {
    if (!canvasId || !elementId) return false;
    const loaded = await clients.canvas.getCanvas(canvasId);
    const el = (loaded.canvasData?.elements || []).find((e) => e.id === elementId);
    if (!el || String(el.taskId || '') !== String(taskId || '') || el.isProcessing !== true) return false;
    await executeRestWrite(ctx, {
      clients, canvasId,
      mutations: [{ kind: 'update', elementId, patch: {
        isProcessing: false,
        processingTaskPhase: 'failed',
        taskFailure: { message: task?.error || `任务失败（${task?.status || 'failed'}）` },
      } }],
    });
    return true;
  } catch {
    return false;
  }
}

async function runStatusCore(ctx) {
  const p = ctx.params || {};
  const clients = await buildClients(ctx);
  const root = ctx.deps.getCanvasRoot();
  const { job, submitId } = jobForRequest(ctx, clients, p);
  const taskId = String(p.taskId || job?.taskId || '').trim();
  if (!taskId) {
    throw canvasError(CODES.NOT_FOUND, `没有 taskId（submitId=${submitId || '未提供'}）：若提交结果不确定，请先 jobs 查看，不要直接重发`, { stage: 'resolve' });
  }
  const task = await clients.task.getTask(taskId);
  if (job) {
    // never downgrade an already-applied job back to succeeded/running
    if (job.state !== 'applied') {
      job.state = task.isCompleted ? 'succeeded' : task.failed ? 'failed' : 'running';
    }
    job.taskStatus = task.status;
    job.progress = task.progress;
    job.resultCount = task.resultFiles.length;
    job.error = task.error || job.error || null;
    job.updatedAt = ctx.deps.now();
    writeJob(root, job.canvasId, job);
  }
  return {
    submitId: submitId || undefined,
    canvasId: job?.canvasId,
    elementId: job?.elementId || p.elementId || undefined,
    taskId,
    taskStatus: task.status,
    isCompleted: task.isCompleted,
    failed: task.failed,
    progress: task.progress,
    resultFiles: task.resultFiles.map((f) => ({ fileId: f.fileId, url: f.url, fileName: f.fileName })),
    error: task.error,
    ...(task.errorCode ? { errorCode: task.errorCode } : {}),
    ...(task.actualCost !== undefined || task.estimatedCost !== undefined ? { estimatedCost: task.estimatedCost, actualCost: task.actualCost } : {}),
    jobState: job?.state || undefined,
    next: job?.state === 'applied' ? '结果已回写过（无需再 apply_result）；可用 read/show 核对元素' : task.isCompleted ? '插件后台会自动 apply_result 回写；也可立即调用 apply_result(submitId)' : task.failed ? '任务失败：向用户报告；如需重试要另行确认' : '插件后台会自动跟踪，完成/失败后自动回写；也可稍后再查 run_status（不要重复提交）',
    ...(job?.autoApplyError ? { autoApplyError: job.autoApplyError, autoApplyAttempts: job.autoApplyAttempts || undefined } : {}),
  };
}

// run_status persists progress/job state too; serialize it with apply_result for the same task so a
// concurrent status poll can never overwrite an "applied" job back to running/succeeded.
export async function runStatus(ctx) {
  const p = ctx?.params || {};
  const key = String(p.submitId || p.taskId || '').trim();
  if (!key) return runStatusCore(ctx);
  return withTaskOperationLock(key, () => runStatusCore(ctx));
}

export async function toolStatus(ctx) {
  return runStatus(ctx);
}

async function applyResultCore(ctx) {
  const p = ctx.params || {};
  const clients = await buildClients(ctx);
  const root = ctx.deps.getCanvasRoot();
  const { job, submitId } = jobForRequest(ctx, clients, p);
  const taskId = String(p.taskId || job?.taskId || '').trim();
  if (!taskId) throw canvasError(CODES.NOT_FOUND, 'apply_result 需要 submitId（关联 job）或 taskId', { stage: 'resolve' });
  const canvasId = Number(job?.canvasId || p.canvasId || ctx.canvasId || 0) || 0;
  if (!canvasId) throw canvasError(CODES.INVALID_INPUT, 'apply_result 需要 canvasId 或关联 job 的 submitId', { stage: 'validate' });
  const elementId = String(job?.elementId || p.elementId || ctx.elementId || '').trim();
  if (!elementId) throw canvasError(CODES.INVALID_INPUT, 'apply_result 需要 elementId 或关联 job 的 submitId', { stage: 'validate' });

  // already applied -> no-op unless force:true (avoids rewriting realtime ops on retries)
  if (job && job.state === 'applied' && p.force !== true) {
    return {
      submitId: submitId || undefined, taskId: job.taskId, canvasId, elementId, type: job.type,
      applied: true, alreadyApplied: true, delivery: 'none',
      result: job.result, next: '该任务结果已回写过；如需重新回写传 params.force=true，或用 read/show 核对元素',
    };
  }

  const task = await clients.task.getTask(taskId);
  if (task.failed) {
    if (job) { job.state = 'failed'; job.error = task.error || task.status; job.updatedAt = ctx.deps.now(); writeJob(root, canvasId, job); }
    const cleared = await clearFailedTaskState(ctx, clients, { canvasId, elementId, taskId, task });
    throw canvasError(CODES.BLOCKED, `任务失败（${task.status}）：${task.error || 'no error message'}`, {
      stage: 'poll', reason: 'task_failed', extra: { submitId: submitId || undefined, taskId, status: task.status, error: task.error || undefined, ...(cleared ? { elementStateCleared: true } : {}) },
    });
  }
  if (!task.isCompleted) {
    throw canvasError(CODES.UNKNOWN, `任务尚未完成（状态 ${task.status}，进度 ${task.progress}%），请稍后再查 run_status`, {
      stage: 'poll', reason: 'task_pending', extra: { submitId: submitId || undefined, taskId, status: task.status, progress: task.progress },
    });
  }
  if (String(job?.type || '') === VIDEO_STORY_ELEMENT_TYPE) {
    const loadedStory = await clients.canvas.getCanvas(canvasId);
    const storyEl = (loadedStory.canvasData.elements || []).find((e) => e.id === elementId);
    if (!storyEl) throw canvasError(CODES.NOT_FOUND, `故事板元素不存在：${elementId}`, { stage: 'validate' });
    let raw;
    try { raw = await clients.task.getTaskRaw(taskId); } catch { raw = { external: null, detail: null }; }
    const meta = job.storyMeta || {};
    const defaultName = meta.defaultName || (job.storyMode === 'analyze' ? VIDEO_STORY_ANALYSIS_DEFAULT_NAME : VIDEO_STORY_DEFAULT_NAME);
    const story = extractVideoStoryResult([raw?.external, raw?.detail], { defaultName });
    if (!story) {
      throw canvasError(CODES.INTERNAL, '视频故事任务已完成，但结果中未找到结构化故事板（rows）；未写回画布', {
        stage: 'poll', reason: 'story_result_missing', extra: { taskId, submitId },
      });
    }
    const sourceId = String(meta.sourceElementId || job?.sourceElementId || '').trim();
    const finalStory = {
      ...story,
      ...(sourceId ? { sourceVideoNodeId: story.sourceVideoNodeId || sourceId } : {}),
      ...(!story.storyTitle && meta.storyTitle ? { storyTitle: meta.storyTitle } : {}),
      ...(!story.storySummary && meta.storySummary ? { storySummary: meta.storySummary } : {}),
      ...(!story.style && meta.style ? { style: meta.style } : {}),
      ...(story.targetDurationSeconds === undefined && meta.targetDurationSeconds !== undefined ? { targetDurationSeconds: meta.targetDurationSeconds } : {}),
    };
    const storyFileName = finalStory.storyTitle || finalStory.name || storyEl.fileName || defaultName;
    const storyNodeWidth = Number(finalStory.nodeWidth);
    const storyNodeHeight = Number(finalStory.nodeHeight);
    const patch = {
      isProcessing: false,
      processingTaskPhase: 'completed',
      processingProgress: 100,
      taskFailure: null,
      needsRetry: false,
      resultFilesReady: false,
      fileName: storyFileName,
      videoStory: finalStory,
      ...(Number.isFinite(storyNodeWidth) && storyNodeWidth > 0 && Number.isFinite(storyNodeHeight) && storyNodeHeight > 0
        ? { size: { width: storyNodeWidth, height: storyNodeHeight } } : {}),
      ...(sourceId ? { sourceElementId: sourceId } : {}),
    };
    const mutations = [{ kind: 'update', elementId, patch, deleteKeys: ['processingType', 'taskId', 'messageId', 'isRetrying'] }];
    const elementsNow = loadedStory.canvasData.elements || [];
    const sourceEl = sourceId ? elementsNow.find((e) => e.id === sourceId && e.type === 'video') : null;
    const hasConnector = elementsNow.some((e) => e.type === 'connector' && e.startElementId === sourceId && e.endElementId === elementId);
    // Respect an explicit Agent connector decision for storyboards too; legacy jobs (no new fields)
    // and auto mode keep the original source-video → storyboard connector behavior.
    if (job?.connectSourcesExplicit === true) {
      const explicitIds = Array.isArray(job?.sourceElementIds) ? job.sourceElementIds : [];
      for (const sid of uniqueSourceIds(explicitIds)) {
        if (!sid || sid === elementId) continue;
        const srcEl = elementsNow.find((e) => e.id === sid);
        if (!srcEl) continue;
        const already = elementsNow.some((e) => e.type === 'connector' && e.startElementId === sid && e.endElementId === elementId)
          || mutations.some((m) => m.kind === 'add' && m.element?.type === 'connector' && m.element.startElementId === sid && m.element.endElementId === elementId);
        if (already) continue;
        const connector = sid === sourceId
          ? buildVideoStorySourceConnector({ sourceElementId: sid, storyElementId: elementId, zIndex: 0 })
          : buildVideoCompositeConnector({
              sourceElementId: sid,
              resultElementId: elementId,
              zIndex: Math.max(0, (Number(srcEl.zIndex) || 1) - 1),
            });
        if (connector) mutations.push({ kind: 'add', element: connector });
      }
    } else {
      if (sourceEl && !hasConnector) {
        const connector = buildVideoStorySourceConnector({ sourceElementId: sourceId, storyElementId: elementId, zIndex: 0 });
        if (connector) mutations.push({ kind: 'add', element: connector });
      }
      // Auto/legacy jobs with additional ref sources: keep their generic source connectors in sync too.
      const extraSourceIds = (Array.isArray(job?.sourceElementIds) ? job.sourceElementIds : []).filter((sid) => sid !== sourceId);
      if (extraSourceIds.length) {
        appendMissingSourceConnectors({ elementsNow, mutations, sourceIds: extraSourceIds, resultElementId: elementId });
      }
    }
    const w = await executeRestWrite(ctx, { clients, canvasId, mutations, extra: { elementId, story: { name: finalStory.name, storyTitle: finalStory.storyTitle, rowCount: finalStory.rows.length } } });
    const summary = {
      type: VIDEO_STORY_ELEMENT_TYPE,
      name: finalStory.name,
      ...(finalStory.storyTitle ? { storyTitle: finalStory.storyTitle } : {}),
      ...(finalStory.storySummary ? { storySummary: finalStory.storySummary } : {}),
      ...(finalStory.style ? { style: finalStory.style } : {}),
      ...(finalStory.targetDurationSeconds !== undefined ? { targetDurationSeconds: finalStory.targetDurationSeconds } : {}),
      rowCount: finalStory.rows.length,
      columnCount: finalStory.shotColumns.length,
      ...(sourceId ? { sourceElementId: sourceId } : {}),
    };
    if (job) {
      markJobApplied(job, ctx.deps.now(), { result: summary });
      writeJob(root, canvasId, job);
    }
    audit(ctx, canvasId, { phase: 'apply_result', type: 'video-story', delivery: w.delivery, revision: w.revision, rowCount: finalStory.rows.length });
    return {
      submitId: submitId || undefined, taskId, canvasId, elementId, type: VIDEO_STORY_ELEMENT_TYPE, applied: true,
      delivery: w.delivery, live: w.live, flushed: w.flushed, revision: w.revision,
      result: summary,
      story: finalStory,
    next: '故事板数据已写回画布',
    };
  }
  if (job?.type === 'subject') {
    const loadedSubject = await clients.canvas.getCanvas(canvasId);
    const subjectEl = (loadedSubject.canvasData.elements || []).find((e) => e.id === elementId);
    if (!subjectEl) throw canvasError(CODES.NOT_FOUND, `主体元素不存在：${elementId}`, { stage: 'validate' });
    let raw;
    try { raw = await clients.task.getTaskRaw(taskId); } catch { raw = { external: null, detail: null }; }
    const meta = job.subject || {};
    const subject = extractSubjectResult({
      payloads: [raw?.external, raw?.detail], resultFiles: task.resultFiles || [],
      provider: meta.provider, name: meta.name, description: meta.description, taskId,
    });
    if (!subject.elementId) {
      throw canvasError(CODES.INTERNAL, '主体任务已完成，但结果中未找到主体 ID，未写回画布', {
        stage: 'poll', reason: 'subject_id_missing', extra: { taskId, submitId, hasDisplay: !!subject.display, candidateCount: subject.candidateCount },
      });
    }
    const built = buildSubjectElementPatch({
      el: subjectEl, taskId, provider: meta.provider || subject.provider, subject, display: subject.display, media: subject.media,
      name: meta.name, description: meta.description, referenceType: meta.referenceType,
    });
    const w = await executeRestWrite(ctx, {
      clients, canvasId,
      mutations: [{ kind: 'update', elementId, patch: built.patch, deleteKeys: built.deleteKeys }],
      extra: { elementId, subject: built.summary },
    });
    if (job) {
      markJobApplied(job, ctx.deps.now(), { result: { ...built.summary, hasUrl: !!subject.display?.url } });
      writeJob(root, canvasId, job);
    }
    audit(ctx, canvasId, { phase: 'apply_result', type: 'subject', delivery: w.delivery, revision: w.revision });
    return {
      submitId: submitId || undefined, taskId, canvasId, elementId, type: 'element', applied: true,
      delivery: w.delivery, live: w.live, flushed: w.flushed, revision: w.revision,
      result: built.summary, next: '主体已写回画布；可用 subjects 查看',
    };
  }
  const allResultFiles = Array.isArray(task.resultFiles) ? task.resultFiles : [];
  const subtitleFiles = allResultFiles.filter(isSubtitleResultFile);
  const primaryFiles = allResultFiles.filter((f) => !isSubtitleResultFile(f));
  let file = pickResultFile(primaryFiles.length ? primaryFiles : allResultFiles);
  if (!file || (!file.url && !file.fileId)) {
    throw canvasError(CODES.UNKNOWN, '任务已完成但没有可用结果文件', {
      stage: 'poll', reason: 'no_result_file', extra: { taskId, resultFiles: task.resultFiles },
    });
  }
  const loaded = await clients.canvas.getCanvas(canvasId);
  const el = (loaded.canvasData.elements || []).find((e) => e.id === elementId);
  if (!el) throw canvasError(CODES.NOT_FOUND, `元素不存在：${elementId}`, { stage: 'validate' });
  const type = String(job?.type || el.type || 'image');
  let built;
  let batchMeta = null;
  let batchShortfall = '';
  const extraMutations = [];
  const candidatesInfo = [];
  if (type === 'image') {
    const pool = (primaryFiles.length ? primaryFiles : allResultFiles).filter((f) => f && (f.url || f.fileId));
    const imageLike = pool.filter((f) => /\.(png|jpe?g|webp|gif|bmp|avif)(\?|#|$)/i.test(String(f.url || f.fileName || '')));
    const batchFiles = imageLike.length ? imageLike : (pool.length ? pool : [file]);
    file = batchFiles[0];
    built = buildImageVersionPatch(el, taskId, file);
    const total = batchFiles.length;
    const requestedCount = Number(job?.batch?.requestedCount) || total;
    if (total < requestedCount && total <= 1) batchShortfall = `期望生成 ${requestedCount} 张，平台实际返回 ${total} 张`;
    if (total > 1) {
      const batchId = job?.batch?.batchId || `batch_${submitId || taskId}`;
      const elementsNow = loaded.canvasData.elements || [];
      const maxZ = elementsNow.reduce((m, e) => Math.max(m, Number(e.zIndex) || 0), 0);
      const width = Number(el.size?.width) || 512;
      const height = Number(el.size?.height) || 512;
      const basePos = el.position || { x: 0, y: 0 };
      const batchSourceIds = job?.connectSourcesExplicit === true
        ? (Array.isArray(job?.sourceElementIds) ? job.sourceElementIds : [])
        : (Array.isArray(job?.sourceElementIds) && job.sourceElementIds.length ? job.sourceElementIds : [job?.elementId].filter(Boolean));
      // Linked candidates use connector-friendly spacing; unlinked (explicitly disabled) stay compact.
      const gap = batchSourceIds.length ? connectorResultSpacing({ width, height }, 'right') : 24;
      built.patch = { ...built.patch, batchId, batchIndex: 0, batchCount: total, sourceTaskId: taskId };
      candidatesInfo.push({ elementId, fileId: file.fileId || null, url: file.url || null, fileName: file.fileName || null, batchIndex: 0 });
      for (let index = 1; index < total; index += 1) {
        const ef = batchFiles[index];
        const newId = newElementId('image');
        const base = {
          id: newId, type: 'image',
          position: { x: Math.round(Number(basePos.x) || 0) + index * (width + gap), y: Math.round(Number(basePos.y) || 0) },
          size: { ...(el.size || { width, height }) }, rotation: 0, zIndex: maxZ + index, opacity: 1,
          fileName: ef.fileName || `${el.fileName || 'AI_Generated_Image'}_${index + 1}`,
          generator: el.generator ? deepClone(el.generator) : null, isGeneratorElement: true,
          ...(el.prompt !== undefined ? { prompt: el.prompt } : {}),
        };
        const extraBuilt = buildImageVersionPatch(base, taskId, ef);
        const extraEl = {
          ...base, ...extraBuilt.patch, batchId, batchIndex: index, batchCount: total,
          sourceTaskId: taskId, processingType: 'ai-image-generation',
        };
        for (const k of extraBuilt.deleteKeys || []) delete extraEl[k];
        delete extraEl.tempPreviewUrl;
        extraMutations.push({ kind: 'add', element: extraEl });
        appendMissingSourceConnectors({
          elementsNow: loaded.canvasData.elements || [],
          mutations: extraMutations,
          sourceIds: batchSourceIds,
          resultElementId: newId,
        });
        candidatesInfo.push({ elementId: newId, fileId: ef.fileId || null, url: ef.url || null, fileName: ef.fileName || null, batchIndex: index });
      }
      batchMeta = {
        batchId, batchCount: total, requestedCount, countField: job?.batch?.countField || null,
        elementIds: candidatesInfo.map((c) => c.elementId), candidates: candidatesInfo,
        ...(total < requestedCount ? { warning: `期望生成 ${requestedCount} 张，平台实际返回 ${total} 张` } : {}),
      };
    } else {
      const cleaned = withBatchMetadata(built.patch, { clear: true });
      built.patch = cleaned.patch;
      built.deleteKeys = [...new Set([...(built.deleteKeys || []), ...cleaned.deleteKeys])];
    }
  } else if (type === 'subtitle') {
    let subtitleText = '';
    try {
      let downloadUrl = '';
      if (Number(file.fileId) > 0) {
        try { downloadUrl = await clients.files.getDownloadUrl(file.fileId); } catch { downloadUrl = ''; }
      }
      if (!downloadUrl && file.url) downloadUrl = String(file.url);
      if (downloadUrl) {
        const fetched = await fetchJsonOnce(downloadUrl, { timeout: 30000 });
        if (fetched?.ok && typeof fetched.text === 'string') subtitleText = fetched.text;
      }
    } catch { /* keep existing subtitleContent if fetch fails */ }
    built = buildSubtitleResultPatch(el, taskId, file, subtitleText);
  } else {
    built = buildGenericResultPatch(el, taskId, file, type);
  }
  const mutation = { kind: 'update', elementId, patch: built.patch, ...(built.deleteKeys?.length ? { deleteKeys: built.deleteKeys } : {}) };
  // R50: TTS with enable_subtitle returns audio + SRT (multiple result files). Just like WebUI's
  // audio generation, write the primary audio into the target element, create a subtitle element
  // for each subtitle result (idempotent by fileId/fileName), and connect audio → subtitle with a
  // curved-arrow connector when no connector exists yet.
  const subtitleMutations = [];
  const appliedSubtitles = [];
  const subtitleWarnings = [];
  if (subtitleFiles.length && type !== 'subtitle' && el.type !== 'subtitle') {
    const elementsNow = loaded.canvasData.elements || [];
    let maxZ = Math.max(0, ...elementsNow.map((e) => Number(e.zIndex) || 0));
    for (const sf of subtitleFiles) {
      const format = subtitleFormatFromResultFile(sf);
      const fileName = subtitleFileNameFromResultFile(sf, `subtitle_${appliedSubtitles.length + 1}.${format}`);
      let subEl = elementsNow.find((e) => e && e.type === 'subtitle' && (
        (Number(e.fileId) > 0 && Number(sf.fileId) > 0 && Number(e.fileId) === Number(sf.fileId))
        || (e.fileName && String(e.fileName) === fileName)
      ));
      let created = false;
      if (!subEl) {
        let text = '';
        try {
          let downloadUrl = '';
          if (Number(sf.fileId) > 0) {
            try { downloadUrl = await clients.files.getDownloadUrl(sf.fileId); } catch { downloadUrl = ''; }
          }
          if (!downloadUrl && sf.url) downloadUrl = String(sf.url);
          if (downloadUrl) {
            const fetched = await fetchJsonOnce(downloadUrl, { timeout: 30000 });
            if (fetched?.ok && typeof fetched.text === 'string') text = fetched.text;
          }
        } catch (error) {
          subtitleWarnings.push(`字幕文件 ${sf.fileId || fileName} 读取失败：${error?.message || error}`);
        }
        if (!String(text || '').trim()) {
          subtitleWarnings.push(`字幕文件 ${sf.fileId || fileName} 内容为空或无法读取，未创建字幕节点`);
          continue;
        }
        maxZ += 1;
        subEl = buildSubtitleResultElement({ id: newElementId('subtitle'), audioElement: el, file: { ...sf, fileName }, text, zIndex: maxZ });
        subtitleMutations.push({ kind: 'add', element: subEl });
        created = true;
      }
      const subtitleSourceIds = job?.connectSourcesExplicit === true
        ? (Array.isArray(job?.sourceElementIds) ? job.sourceElementIds : [])
        : uniqueSourceIds([el.id, ...(Array.isArray(job?.sourceElementIds) ? job.sourceElementIds : [])]);
      const addedSubtitleConnectors = appendMissingSourceConnectors({
        elementsNow, mutations: subtitleMutations, sourceIds: subtitleSourceIds, resultElementId: subEl.id,
      });
      const connectorId = addedSubtitleConnectors[0]?.id;
      appliedSubtitles.push({
        elementId: subEl.id, fileId: Number(sf.fileId) > 0 ? Number(sf.fileId) : null, fileName: String(subEl.fileName || fileName), subtitleFormat: format,
        created, ...(connectorId ? { connectorId } : {}), ...(sf.url ? { url: sf.url } : {}),
      });
    }
  }
  // 通用补线：凡是本任务新建的结果节点，apply_result 时再次确保各来源→结果节点的连线存在。
  // 新 job 以 createdElement + sourceElementIds 为准（Agent 传 connectSources:[] 时保持不连线）；
  // 旧 job 没有这两个字段时沿用 sourceElementId，兼容历史模板/视频/字幕任务。
  const isNewResultNode = job?.createdElement === true
    || (job?.createdElement === undefined && Boolean(job?.sourceElementId));
  if (isNewResultNode) {
    const sourceIds = Array.isArray(job?.sourceElementIds) ? job.sourceElementIds : [job?.sourceElementId].filter(Boolean);
    appendMissingSourceConnectors({
      elementsNow: loaded.canvasData.elements || [],
      mutations: extraMutations,
      sourceIds,
      resultElementId: elementId,
    });
  }
  const w = await executeRestWrite(ctx, {
    clients, canvasId, mutations: [mutation, ...extraMutations, ...subtitleMutations],
    extra: { elementId, batch: batchMeta || undefined, subtitles: appliedSubtitles.length ? appliedSubtitles : undefined },
  });
  if (job) {
    markJobApplied(job, ctx.deps.now(), {
      result: {
        fileId: file.fileId || null, fileName: file.fileName || null, hasUrl: !!file.url,
        ...(batchMeta ? { batch: batchMeta } : {}),
        ...(appliedSubtitles.length ? { subtitles: appliedSubtitles.map((s) => ({ elementId: s.elementId, fileId: s.fileId, fileName: s.fileName })) } : {}),
      },
    });
    writeJob(root, canvasId, job);
  }
  audit(ctx, canvasId, { phase: 'apply_result', delivery: w.delivery, revision: w.revision });
  return {
    submitId: submitId || undefined, taskId, canvasId, elementId, type, applied: true,
    delivery: w.delivery, live: w.live, flushed: w.flushed, revision: w.revision,
    result: { fileId: file.fileId, url: file.url, fileName: file.fileName },
    ...(batchMeta ? { batch: { batchId: batchMeta.batchId, batchCount: batchMeta.batchCount, requestedCount: batchMeta.requestedCount, countField: batchMeta.countField, ...(batchMeta.warning ? { warning: batchMeta.warning } : {}) }, candidates: batchMeta.candidates } : {}),
    ...(appliedSubtitles.length ? { subtitles: appliedSubtitles } : {}),
    ...([...(subtitleWarnings || []), ...(batchShortfall ? [batchShortfall] : [])].length ? { warnings: [...subtitleWarnings, ...(batchShortfall ? [batchShortfall] : [])] } : {}),
    versionId: built.version?.id || undefined,
    jobState: 'applied',
    next: '用 read/show 核对元素；如需切换到历史版本用 versions(versionId)',
  };
}

// Agent-triggered and background watcher run_status/apply_result calls can overlap for the same
// task. Serialize per submitId/taskId inside the plugin process so the second call observes the
// already-applied job state (idempotent) instead of racing duplicate versions/connectors or
// downgrading an applied job with a stale status snapshot.
const taskOperationLocks = new Map();

async function withTaskOperationLock(key, fn) {
  const prev = taskOperationLocks.get(key) || Promise.resolve();
  const run = prev.then(() => fn());
  const settled = run.then(() => undefined, () => undefined);
  taskOperationLocks.set(key, settled);
  try {
    return await run;
  } finally {
    if (taskOperationLocks.get(key) === settled) taskOperationLocks.delete(key);
  }
}

export async function applyResult(ctx) {
  const p = ctx?.params || {};
  const key = String(p.submitId || p.taskId || '').trim();
  if (!key) return applyResultCore(ctx);
  return withTaskOperationLock(key, () => applyResultCore(ctx));
}

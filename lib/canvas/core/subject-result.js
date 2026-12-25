/** Pure helpers for Kling/Vidu subject-creation task results (core layer, no I/O). */

const ID_KEYS = ['element_id', 'elementId', 'role_id', 'roleId', 'subject_id', 'subjectId', 'element_uuid', 'role_uuid'];
const NAME_KEYS = ['element_name', 'elementName', 'role_name', 'roleName', 'subject_name', 'subjectName', 'name', 'title'];
const DESC_KEYS = ['element_description', 'elementDescription', 'role_description', 'roleDescription', 'subject_description', 'description', 'desc'];
const TYPE_KEYS = ['element_type', 'elementType', 'reference_type', 'referenceType', 'subject_type', 'role_type', 'type'];
const LIFECYCLE_TYPES = new Set(['complete', 'completed', 'progress', 'start', 'started', 'failed', 'failure', 'error', 'warning', 'cancelled', 'canceled']);

function isObject(v) { return v && typeof v === 'object' && !Array.isArray(v); }
function str(v) { return typeof v === 'string' ? v.trim() : (typeof v === 'number' && Number.isFinite(v) ? String(v) : ''); }
function maybeJson(v) {
  if (typeof v !== 'string') return v;
  const t = v.trim();
  if (!t || !/^[\[{]/.test(t) || t.length > 2_000_000) return v;
  try { return JSON.parse(t); } catch { return v; }
}
function firstKey(obj, keys) {
  for (const k of keys) { const v = str(obj?.[k]); if (v) return v; }
  return '';
}
function firstType(obj) {
  for (const k of TYPE_KEYS) { const v = str(obj?.[k]); if (v && !LIFECYCLE_TYPES.has(v.toLowerCase())) return v; }
  return '';
}
function visitRecords(root, cb, path = '', depth = 0, seen = new Set()) {
  if (depth > 14 || root === null || root === undefined) return;
  const value = maybeJson(root);
  if (typeof value === 'string') return;
  if (Array.isArray(value)) {
    value.forEach((item, i) => visitRecords(item, cb, `${path}[${i}]`, depth + 1, seen));
    return;
  }
  if (!isObject(value) || seen.has(value)) return;
  seen.add(value);
  cb(value, path);
  for (const [k, v] of Object.entries(value)) visitRecords(v, cb, path ? `${path}.${k}` : k, depth + 1, seen);
}

/**
 * Extract subject identifiers from raw external/detail task payloads. Platform payload shapes vary
 * by provider, so we choose the record with the strongest set of subject fields instead of
 * hard-coding one nesting path.
 */
export function extractSubjectResult({ payloads = [], resultFiles = [], provider = 'kling', name = '', description = '', taskId = '' } = {}) {
  const candidates = [];
  for (const payload of payloads) {
    visitRecords(payload, (record, path) => {
      let id = firstKey(record, ID_KEYS);
      // Some providers return `elements: [{ id, name, element_type }]` without `element_id`.
      // Only accept a bare `id` when the record clearly looks like a subject record, so task/file ids
      // from unrelated wrappers are not mistaken for the subject id.
      if (!id) {
        const bareId = firstKey(record, ['id']);
        const looksLikeSubject = Boolean(firstKey(record, NAME_KEYS) || firstType(record)
          || /(^|[.\[])(elements?|elementList|items)([.\[]|$)/i.test(path));
        if (bareId && looksLikeSubject) id = bareId;
      }
      if (!id || (taskId && id === taskId)) return;
      let score = 3;
      if (firstKey(record, NAME_KEYS)) score += 2;
      if (firstKey(record, DESC_KEYS)) score += 1;
      if (firstType(record)) score += 1;
      if (/element|subject|role|kling|vidu|result|data/i.test(path)) score += 1;
      candidates.push({ record, path, id, score });
    });
  }
  candidates.sort((a, b) => b.score - a.score);
  const best = candidates[0] || null;
  const subject = best ? {
    elementId: best.id || firstKey(best.record, ID_KEYS),
    elementName: firstKey(best.record, NAME_KEYS) || name || '',
    elementDescription: firstKey(best.record, DESC_KEYS) || description || '',
    elementType: firstType(best.record) || '',
    raw: best.record,
    path: best.path,
  } : {
    elementId: '', elementName: name || '', elementDescription: description || '', elementType: '', raw: null, path: '',
  };

  // Media display: prefer platform result files; otherwise scan payload URL fields.
  const media = [];
  const pushMedia = (url, extra = {}) => {
    const u = str(url);
    if (!/^https?:\/\//i.test(u)) return;
    if (media.some((m) => m.url === u)) return;
    const kind = extra.kind || (/\.(mp4|mov|webm|m4v)(\?|$)/i.test(u) ? 'video' : /\.(mp3|wav|m4a|aac|ogg)(\?|$)/i.test(u) ? 'audio' : 'image');
    media.push({ url: u, kind, ...extra });
  };
  for (const f of Array.isArray(resultFiles) ? resultFiles : []) pushMedia(f?.url, {
    ...(Number(f?.fileId) > 0 ? { fileId: Number(f.fileId) } : {}),
    ...(f?.fileName ? { fileName: String(f.fileName) } : {}),
  });
  if (!media.length) {
    // Rank result-bearing containers above userInput/reference containers.
    const ranked = [];
    for (const payload of payloads) visitRecords(payload, (record, path) => {
      const url = firstKey(record, ['url', 'src', 'displayUrl', 'display_url', 'resultUrl', 'result_url', 'imageUrl', 'videoUrl', 'audioUrl']);
      if (!/^https?:\/\//i.test(url)) return;
      let priority = 0;
      if (/result|output|artifact|element|mediaInfo|media_info/i.test(path)) priority += 10;
      if (/userInput|user_input|request|params|input|reference|source/i.test(path)) priority -= 20;
      // Request/user-input references are not subject outputs; never present them as the result preview.
      if (priority < 0) return;
      ranked.push({ url, record, priority });
    });
    ranked.sort((a, b) => b.priority - a.priority);
    for (const { url, record } of ranked) {
      const mediaInfo = isObject(record.mediaInfo) ? record.mediaInfo : isObject(record.media_info) ? record.media_info : null;
      const urlType = firstKey(record, ['urlType', 'url_type']) || firstKey(mediaInfo, ['urlType', 'url_type']);
      const mimeType = firstKey(record, ['mimeType', 'mime_type']) || firstKey(mediaInfo, ['mimeType', 'mime_type']);
      const hintKind = /^video\//i.test(mimeType) || /video/i.test(urlType) ? 'video'
        : /^audio\//i.test(mimeType) || /audio/i.test(urlType) ? 'audio' : undefined;
      pushMedia(url, {
        ...(hintKind ? { kind: hintKind } : {}),
        ...(urlType ? { urlType } : {}),
        ...(mimeType ? { mimeType } : {}),
        ...(firstKey(record, ['filename', 'fileName', 'file_name']) ? { fileName: firstKey(record, ['filename', 'fileName', 'file_name']) } : {}),
      });
    }
  }
  return {
    provider: provider === 'vidu' ? 'vidu' : 'kling',
    ...subject,
    display: media[0] || null,
    media,
    candidateCount: candidates.length,
  };
}

/** Build the canvas element patch for a finished subject-creation task. */
export function buildSubjectElementPatch({ el = {}, taskId, provider = 'kling', subject = {}, display = null, media = [], name = '', description = '', referenceType = '' } = {}) {
  const kind = provider === 'vidu' ? 'vidu' : 'kling';
  const elementId = subject.elementId || '';
  const elementName = subject.elementName || name || el.fileName || '主体';
  const elementDescription = subject.elementDescription || description || '';
  const elementType = subject.elementType || referenceType || '';
  const displayUrl = display?.url || '';
  const displayKind = display?.kind || 'image';
  const resultUrls = (Array.isArray(media) ? media : []).map((m) => ({
    url: m.url, kind: m.kind || 'unknown', ...(m.fileId ? { fileId: m.fileId } : {}),
    ...(m.mimeType ? { mimeType: m.mimeType } : {}), ...(m.fileName ? { filename: m.fileName } : {}),
    ...(m.urlType ? { urlType: m.urlType } : {}),
  }));
  const elementFile = {
    elementId, elementName, elementType, elementDescription, displayUrl,
    ...(display?.fileId ? { displayFileId: Number(display.fileId) } : {}),
    displayKind, displayUrlType: display?.urlType || '', resultUrls,
  };
  const createMeta = { completed: true, taskId, ...(elementId ? { elementId } : {}), elementName, elementType, elementDescription };
  const existingMeta = isObject(el.fileMetadata) ? el.fileMetadata : {};
  const fileMetadata = {
    ...existingMeta,
    source: 'user_custom_element',
    ...(resultUrls.length ? { resultUrls } : {}),
    ...(kind === 'vidu' ? { viduElementCreate: createMeta } : {}),
    ...(kind === 'kling' ? { klingElementCreate: createMeta } : {}),
    ...(subject.raw ? { klingElement: subject.raw } : {}),
    elementFile,
  };
  const patch = {
    type: 'element',
    isProcessing: false,
    processingTaskPhase: 'completed',
    processingProgress: 100,
    needsRetry: false,
    taskFailure: null,
    opacity: 1,
    ...(displayUrl ? { src: displayUrl } : {}),
    ...(display?.fileId ? { fileId: Number(display.fileId) } : {}),
    fileName: elementName,
    fileMetadata,
    subject: {
      provider: kind,
      elementId,
      name: elementName,
      description: elementDescription,
      elementType,
      referenceType: referenceType || elementType,
      ...(displayUrl ? { displayUrl } : {}),
      ...(display?.fileId ? { fileId: Number(display.fileId) } : {}),
    },
  };
  return { patch, deleteKeys: ['processingType', 'taskId', 'messageId', 'isRetrying'], summary: { provider: kind, elementId, name: elementName, description: elementDescription, displayUrl, displayKind } };
}

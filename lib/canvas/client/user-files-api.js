import { existsSync, readFileSync, mkdirSync, writeFileSync, statSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { CODES, canvasError } from '../core/errors.js';
import { fetchJsonOnce } from './http.js';

const MIME_BY_EXT = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp', '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.m4v': 'video/x-m4v', '.avi': 'video/x-msvideo',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.flac': 'audio/flac', '.ogg': 'audio/ogg',
};

export function mimeTypeOf(fileName) {
  return MIME_BY_EXT[extname(String(fileName || '')).toLowerCase()] || 'application/octet-stream';
}

export function elementTypeOfMime(mimeType) {
  if (String(mimeType).startsWith('image/')) return 'image';
  if (String(mimeType).startsWith('video/')) return 'video';
  if (String(mimeType).startsWith('audio/')) return 'audio';
  return '';
}

function safeFileName(name, fallback = 'file') {
  const base = String(name || '').replace(/[\\/:*?"<>|\r\n]+/g, '_').replace(/^\.+/, '').trim();
  return base.slice(0, 120) || fallback;
}

export function createUserFilesApi({ base, token, apiKey = '', timeout = 60000, request = fetchJsonOnce }) {
  const b = String(base || '').replace(/\/+$/, '');

  async function uploadFile({ localPath, fileName = '', mimeType = '', canvasProjectId = null, width = null, height = null, durationMs = null, sourceType = 'upload' }) {
    const path = String(localPath || '').trim();
    if (!path) throw canvasError(CODES.INVALID_INPUT, 'upload 需要本地文件路径', { stage: 'validate' });
    if (!existsSync(path)) throw canvasError(CODES.NOT_FOUND, `本地文件不存在：${path}`, { stage: 'validate' });
    const st = statSync(path);
    if (!st.isFile()) throw canvasError(CODES.INVALID_INPUT, `不是文件：${path}`, { stage: 'validate' });
    const name = safeFileName(fileName || basename(path), 'upload');
    const mime = mimeType || mimeTypeOf(name);
    let buffer;
    try { buffer = readFileSync(path); } catch (error) { throw canvasError(CODES.INTERNAL, `读取本地文件失败：${error?.message || error}`, { stage: 'io' }); }

    // 1) request presigned upload URL (JSON): POST /user-files/upload
    const req1 = { filename: name, sourceType, size: buffer.length, mimeType: mime };
    if (canvasProjectId) req1.canvasProjectId = Number(canvasProjectId);
    if (width !== null && width !== undefined) req1.width = Number(width);
    if (height !== null && height !== undefined) req1.height = Number(height);
    if (durationMs !== null && durationMs !== undefined) req1.duration_ms = Number(durationMs);
    const r1 = await request(`${b}/api/v1/user-files/upload`, { method: 'POST', token, apiKey, body: req1, timeout: Math.max(timeout, 30000) });
    if (!r1?.ok || r1?.json?.success === false) {
      const status = r1?.status;
      const msg = r1?.json?.error || r1?.json?.message || r1?.text || `HTTP ${status}`;
      const errtxt = typeof msg === 'object' ? (msg.message || JSON.stringify(msg)) : String(msg);
      if (status === 401) throw canvasError(CODES.NEEDS_LOGIN, '上传：需要登录（401）', { stage: 'auth', httpStatus: 401 });
      if (status === 403) throw canvasError(CODES.BLOCKED, `上传：无权限（403）${errtxt}`, { stage: 'permission', httpStatus: 403 });
      if (status === 'ERR') throw canvasError(CODES.UNKNOWN, '申请上传地址超时/网络异常（结果不确定，先查文件库再重试）', { stage: 'fetch' });
      throw canvasError(CODES.INTERNAL, `申请上传地址失败：${errtxt.slice(0, 200)}`, { stage: 'fetch', httpStatus: typeof status === 'number' ? status : undefined });
    }
    if (r1.json?.is_pass === false) {
      throw canvasError(CODES.BLOCKED, '上传失败：存储空间不足', { stage: 'submit', reason: 'storage_space_exceeded' });
    }
    const ud = r1.json?.data;
    const structured = ud && typeof ud === 'object' ? ud : r1.json;
    const uploadUrl = typeof ud === 'string' ? ud : String(structured?.uploadUrl || structured?.presignedUrl || structured?.url || '');
    const objectKey = String(structured?.objectKey || structured?.filepath || structured?.key || '');
    if (!uploadUrl) throw canvasError(CODES.INTERNAL, '上传地址响应为空', { stage: 'fetch' });

    // 2) PUT bytes to presigned URL
    let etag = '';
    {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.max(timeout, 120000));
      try {
        const headers = { 'Content-Type': mime };
        const putRes = await fetch(uploadUrl, { method: 'PUT', headers, body: buffer, signal: controller.signal });
        if (!putRes.ok) {
          const t = await putRes.text().catch(() => '');
          throw canvasError(CODES.INTERNAL, `上传文件到存储失败：HTTP ${putRes.status} ${String(t).slice(0, 120)}`, { stage: 'submit', httpStatus: putRes.status });
        }
        etag = String(putRes.headers.get('etag') || putRes.headers.get('ETag') || '');
      } catch (error) {
        if (error?.code) throw error;
        throw canvasError(CODES.UNKNOWN, `上传结果不确定（PUT 异常：${error?.message || error}）；先查文件库核对，不要盲目重传`, { stage: 'submit' });
      } finally {
        clearTimeout(timer);
      }
    }

    // 3) confirm upload (JSON): POST /user-files/upload/confirm
    let key = objectKey;
    if (!key) {
      try { key = decodeURIComponent(new URL(uploadUrl).pathname.replace(/^\/+/, '')); } catch { key = ''; }
    }
    const req3 = { filename: name, size: buffer.length, mimeType: mime, sourceType, objectKey: key };
    if (width !== null && width !== undefined) req3.width = Number(width);
    if (height !== null && height !== undefined) req3.height = Number(height);
    if (durationMs !== null && durationMs !== undefined) req3.duration_ms = Number(durationMs);
    if (canvasProjectId) req3.canvasProjectId = Number(canvasProjectId);
    const r3 = await request(`${b}/api/v1/user-files/upload/confirm`, {
      method: 'POST', token, apiKey, body: req3, timeout: Math.max(timeout, 60000),
      headers: etag ? { etag } : null,
    });
    if (!r3?.ok || r3?.json?.success === false) {
      const status = r3?.status;
      const msg = r3?.json?.error || r3?.json?.message || r3?.text || `HTTP ${status}`;
      const errtxt = typeof msg === 'object' ? (msg.message || JSON.stringify(msg)) : String(msg);
      if (status === 401) throw canvasError(CODES.NEEDS_LOGIN, '确认上传：需要登录（401）', { stage: 'auth', httpStatus: 401 });
      if (status === 'ERR') throw canvasError(CODES.UNKNOWN, '确认上传超时/网络异常（文件可能已上传成功，先查文件库）', { stage: 'submit' });
      throw canvasError(CODES.INTERNAL, `确认上传失败：${errtxt.slice(0, 200)}`, { stage: 'submit', httpStatus: typeof status === 'number' ? status : undefined });
    }
    const d = r3.json?.data && typeof r3.json.data === 'object' ? r3.json.data : {};
    const fileId = Number(d.id ?? d.fileId ?? d.file_id ?? 0) || 0;
    if (!fileId) throw canvasError(CODES.UNKNOWN, '确认上传响应缺少 fileId（结果不确定，请查文件库）', { stage: 'submit' });
    return {
      fileId,
      fileName: String(d.filename || d.displayName || d.display_name || name),
      url: String(d.r2Url || d.r2_url || d.url || ''),
      fileType: String(d.fileType || d.file_type || mime),
      fileSize: Number(d.fileSize ?? d.file_size ?? st.size) || st.size,
      raw: d,
    };
  }

  async function getDownloadUrl(fileId) {
    const id = String(fileId ?? '').trim();
    if (!id) throw canvasError(CODES.INVALID_INPUT, 'getDownloadUrl 需要 fileId', { stage: 'validate' });
    const res = await request(`${b}/api/v1/user-files/download/${encodeURIComponent(id)}`, { method: 'GET', token, apiKey, timeout });
    if (!res?.ok || res?.json?.success === false) {
      const status = res?.status;
      if (status === 401) throw canvasError(CODES.NEEDS_LOGIN, '获取下载地址：需要登录（401）', { stage: 'auth', httpStatus: 401 });
      if (status === 404) throw canvasError(CODES.NOT_FOUND, `文件不存在：${id}`, { stage: 'fetch', httpStatus: 404 });
      if (status === 'ERR') throw canvasError(CODES.UNKNOWN, '获取下载地址超时/网络异常', { stage: 'fetch' });
      throw canvasError(CODES.INTERNAL, `获取下载地址失败：${res?.json?.message || res?.text || `HTTP ${status}`}`, { stage: 'fetch', httpStatus: typeof status === 'number' ? status : undefined });
    }
    const data = res.json?.data;
    const url = typeof data === 'string' ? data : String(data?.url || data?.downloadUrl || data?.presignedUrl || '');
    if (!url) throw canvasError(CODES.INTERNAL, '下载地址响应为空', { stage: 'fetch' });
    return url;
  }

  async function downloadToFile({ fileId = null, url = '', fileName = '', outDir, fallbackName = 'download.bin', timeoutMs = 60000 }) {
    if (!outDir) throw canvasError(CODES.INVALID_INPUT, 'downloadToFile 需要 outDir', { stage: 'validate' });
    let target = String(url || '').trim();
    let from = 'element.src';
    if (fileId) {
      try {
        target = await getDownloadUrl(fileId);
        from = 'user-files/download';
      } catch (error) {
        if (!target) throw error;
      }
    }
    if (!target) throw canvasError(CODES.NOT_FOUND, '元素没有可下载的 src 或 fileId', { stage: 'validate' });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res;
    try {
      const headers = { Accept: '*/*' };
      // presigned URLs must not receive Authorization; private myreels URLs may need it
      const looksPresigned = /[?&](X-Amz-Signature|X-Amz-Credential|signature|Expires)=/i.test(target);
      if (!looksPresigned && token && /(^|\.)myreels\.(tv|ai)(\/|$)/i.test(target)) headers.Authorization = `Bearer ${token}`;
      res = await fetch(target, { method: 'GET', headers, signal: controller.signal });
    } catch (error) {
      throw canvasError(CODES.UNKNOWN, `下载失败（网络异常：${error?.message || error}）`, { stage: 'io' });
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) throw canvasError(CODES.INTERNAL, `下载媒体失败：HTTP ${res.status}`, { stage: 'fetch', httpStatus: res.status });
    const buffer = Buffer.from(await res.arrayBuffer());
    if (!buffer.length) throw canvasError(CODES.INTERNAL, '下载到的文件为空', { stage: 'fetch' });
    let name = fileName ? basename(String(fileName)) : '';
    if (!name) {
      try { name = decodeURIComponent(new URL(target).pathname.split('/').pop() || ''); } catch { name = ''; }
    }
    name = safeFileName(name || fallbackName, fallbackName);
    let finalName = name;
    mkdirSync(outDir, { recursive: true });
    let full = join(outDir, finalName);
    if (existsSync(full)) {
      const ext = extname(finalName);
      const stem = finalName.slice(0, finalName.length - ext.length) || 'file';
      finalName = `${stem}-${Date.now()}${ext}`;
      full = join(outDir, finalName);
    }
    writeFileSync(full, buffer);
    return { path: full, fileName: finalName, bytes: buffer.length, fileId: fileId || undefined, urlSource: from };
  }

  /**
   * Best-effort remote size probe (HEAD Content-Length). Returns bytes or null when unavailable;
   * never throws (callers treat null as "unknown, let the platform decide").
   */
  async function headContentLength(url, { timeoutMs = 15000 } = {}) {
    const target = String(url || '').trim();
    if (!target) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(target, { method: 'HEAD', signal: controller.signal });
      if (!res.ok) return null;
      const n = Number(res.headers.get('content-length') || 0);
      return Number.isFinite(n) && n > 0 ? n : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function requestFileApi(method, path, body, what, { allowNotFound = false } = {}) {
    const res = await request(`${b}/api/v1${path}`, { method, token, apiKey, body, timeout: Math.max(timeout, 30000) });
    if (allowNotFound && res?.status === 404) return null;
    if (!res?.ok || res?.json?.success === false) {
      const status = res?.status;
      const msg = res?.json?.error || res?.json?.message || res?.text || `HTTP ${status}`;
      const text = typeof msg === 'object' ? (msg.message || JSON.stringify(msg)) : String(msg);
      if (status === 401) throw canvasError(CODES.NEEDS_LOGIN, `${what}：需要登录（401）`, { stage: 'auth', httpStatus: 401 });
      if (status === 403) throw canvasError(CODES.BLOCKED, `${what}：无权限（403）${text}`, { stage: 'permission', httpStatus: 403 });
      if (status === 404) throw canvasError(CODES.NOT_FOUND, `${what}：资源不存在（404）`, { stage: 'fetch', httpStatus: 404 });
      if (status === 'ERR') throw canvasError(CODES.UNKNOWN, `${what}超时/网络异常`, { stage: 'fetch' });
      throw canvasError(CODES.INTERNAL, `${what}失败：${text.slice(0, 240)}`, { stage: 'fetch', httpStatus: typeof status === 'number' ? status : undefined });
    }
    return res.json;
  }

  async function getFileById(fileId, { resolveStoryReference = true } = {}) {
    const id = String(fileId ?? '').trim();
    if (!id) throw canvasError(CODES.INVALID_INPUT, 'getFileById 需要 fileId', { stage: 'validate' });
    const query = resolveStoryReference ? '?resolve_story_reference=1' : '';
    const json = await requestFileApi('GET', `/user-files/get/${encodeURIComponent(id)}${query}`, undefined, '读取文件详情');
    return json?.data && typeof json.data === 'object' ? json.data : json;
  }

  async function updateFile(fileId, updates = {}) {
    const id = String(fileId ?? '').trim();
    if (!id) throw canvasError(CODES.INVALID_INPUT, 'updateFile 需要 fileId', { stage: 'validate' });
    const payload = { ...updates };
    if ('folderId' in payload) { payload.folder_id = payload.folderId; delete payload.folderId; }
    if ('canvasProjectId' in payload) { payload.canvas_project_id = payload.canvasProjectId; delete payload.canvasProjectId; }
    if ('libraryCategory' in payload) { payload.library_category = payload.libraryCategory; delete payload.libraryCategory; }
    if ('displayName' in payload) { payload.display_name = payload.displayName; delete payload.displayName; }
    if (payload.metadata && typeof payload.metadata === 'object') payload.metadata = JSON.stringify(payload.metadata);
    const json = await requestFileApi('PUT', `/user-files/tags/${encodeURIComponent(id)}`, payload, '更新文件信息');
    return json?.data && typeof json.data === 'object' ? json.data : json;
  }

  async function moveFile(fileId, folderId, options = {}) {
    const id = String(fileId ?? '').trim();
    if (!id) throw canvasError(CODES.INVALID_INPUT, 'moveFile 需要 fileId', { stage: 'validate' });
    const body = { folderId: folderId === null || folderId === undefined ? null : Number(folderId) };
    for (const key of ['canvasProjectId', 'libraryCategory', 'storyAssetId', 'storyAssetVariantId']) {
      if (Object.prototype.hasOwnProperty.call(options, key)) body[key] = options[key] ?? null;
    }
    const json = await requestFileApi('POST', `/user-files/${encodeURIComponent(id)}/move`, body, '移动文件到文件夹');
    return json?.data && typeof json.data === 'object' ? json.data : json;
  }

  async function listFolders({ canvasProjectId = null, projectGroupId = null } = {}) {
    const out = [];
    const seen = new Set();
    const add = (folders) => {
      for (const f of Array.isArray(folders) ? folders : []) {
        const id = String(f?.id ?? '').trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        out.push(f);
      }
    };
    if (Number(projectGroupId) > 0) {
      try {
        const json = await requestFileApi('GET', `/user-files/project-folders?projectGroupId=${encodeURIComponent(String(projectGroupId))}`, undefined, '读取项目文件夹');
        const data = json?.data && typeof json.data === 'object' ? json.data : {};
        add(data.folders);
      } catch { /* fallback below */ }
    }
    const params = new URLSearchParams({ parent_id: 'all' });
    if (Number(canvasProjectId) > 0) params.set('canvasProjectId', String(canvasProjectId));
    try {
      const json = await requestFileApi('GET', `/user-files/folders?${params.toString()}`, undefined, '读取文件文件夹');
      add(json?.data);
    } catch (error) {
      if (!out.length) throw error;
    }
    return out;
  }

  return { uploadFile, getDownloadUrl, downloadToFile, headContentLength, getFileById, updateFile, moveFile, listFolders };
}

export { safeFileName };

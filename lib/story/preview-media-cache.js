/**
 * 预览媒体的本地缓存。
 *
 * 平台媒体的内容按地址不可变：同一项目跨集、跨 run、预览构建与面板代理共用一份，
 * 每个文件最多从 CDN 下载一次，避免每生成一集预览就把全项目资产重新拉一遍。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const projectCacheDir = (runsRootPath, kind, projectId) => join(
  String(runsRootPath || '.'), kind, String(projectId || '').replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 80) || 'unknown',
);

/** 预览缩略图/原图/音色的项目级缓存目录（不放在某个 runId 下，删除单集不影响其它集）。 */
export const previewMediaDir = (runsRootPath, projectId) => projectCacheDir(runsRootPath, '.preview-media-cache', projectId);

/** 资产检查原图的项目级缓存目录。 */
export const assetCheckCacheDir = (runsRootPath, projectId) => projectCacheDir(runsRootPath, '.assetcheck-cache', projectId);

const IMAGE_MIME = {
  webp: 'image/webp', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', bmp: 'image/bmp', avif: 'image/avif',
};

/** 图片地址的 MIME；不是图片扩展名时返回空串。 */
export function imageMimeOf(url) {
  try {
    const ext = /\.([a-z0-9]+)$/i.exec(new URL(url).pathname)?.[1] || '';
    return IMAGE_MIME[ext.toLowerCase()] || '';
  } catch {
    return '';
  }
}

/** 缓存文件路径：按完整地址取名，只忽略会轮换的 token；不同目录、格式、查询参数的图不会互相覆盖。 */
export function mediaCachePath(dir, url) {
  try {
    const { host, pathname, searchParams } = new URL(url);
    searchParams.delete('token');
    const ext = /\.[a-z0-9]{2,5}$/i.exec(pathname)?.[0].toLowerCase() || '';
    return join(dir, createHash('sha1').update(`${host}${pathname}?${searchParams}`).digest('hex').slice(0, 24) + ext);
  } catch {
    return '';
  }
}

/**
 * 状态码 200 但内容是文字（错误页、JSON、提示语）：不是媒体，不能写进持久缓存，否则坏图不会自愈。
 * 网页/JSON 看开头符号（不论什么编码）；其余看文件头：图片/音频必有控制字符或非 UTF-8 字节。
 */
export function isTextResponse(data) {
  const head = data.subarray(0, 64);
  const text = head.toString('latin1');
  if (/^(?:\xef\xbb\xbf)?\s*[<{[]/.test(text)) return true;
  if (/[\0-\x08\x0e-\x1f]/.test(text)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(head, { stream: true });
    return true;
  } catch {
    return false;
  }
}

/** 读缓存并续期：还在用的文件不会被清理挤掉，超大项目也不会反复重下。 */
export function readCacheFile(file) {
  if (!file) return null;
  let data = null;
  try { data = readFileSync(file); } catch { return null; }
  if (!data.length) return null;
  try { const now = new Date(); utimesSync(file, now, now); } catch { /* 续期失败只影响清理顺序 */ }
  return data;
}

let tmpSeq = 0;

/** 先写临时文件再改名：并发构建或中途退出都不会留下半个文件。写失败只影响下次复用。 */
export function writeCacheFile(file, data) {
  if (!file || !data?.length) return false;
  tmpSeq += 1;
  const tmp = `${file}.${process.pid}.${tmpSeq}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(tmp, data);
    renameSync(tmp, file);
    return true;
  } catch {
    try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    return false;
  }
}

/** 同 key 并发任务只执行一次；结果（含 Promise 拒绝）共享给同时等待的调用方。 */
export function createSingleFlight() {
  const inflight = new Map();
  return async function run(key, worker) {
    if (inflight.has(key)) return inflight.get(key);
    const promise = Promise.resolve().then(worker);
    inflight.set(key, promise);
    try {
      return await promise;
    } finally {
      if (inflight.get(key) === promise) inflight.delete(key);
    }
  };
}

const mediaSingleFlight = createSingleFlight();

async function downloadMedia(url, { timeoutMs, maxBytes }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok || !res.body || Number(res.headers.get('content-length') || 0) > maxBytes) {
      await res.body?.cancel().catch(() => {});
      return { status: res.status, buf: null };
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size > maxBytes) return { status: res.status, buf: null }; // 提前返回会取消响应体
      chunks.push(chunk);
    }
    const buf = Buffer.concat(chunks);
    return { status: res.status, buf: size && !isTextResponse(buf) ? buf : null };
  } catch {
    return { status: 0, buf: null };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 读共享缓存，没有才下载（同一文件并发只下载一次）。
 * 超过 maxBytes 时只看响应头就放弃，不会整张下载完再丢掉；失败不写缓存。
 * 返回 { status, buf }：buf 为空表示拿不到或超限，status 0 表示网络错误。
 */
export async function loadMedia(dir, url, { timeoutMs = 20000, maxBytes = Infinity } = {}) {
  const file = mediaCachePath(dir, url);
  if (!file) return { status: 0, buf: null };
  const hit = readCacheFile(file);
  if (hit) return { status: 200, buf: hit.length <= maxBytes ? hit : null };
  return mediaSingleFlight(`${file}|${maxBytes}`, async () => {
    const result = await downloadMedia(url, { timeoutMs, maxBytes });
    writeCacheFile(file, result.buf);
    return result;
  });
}

/** 清理共享缓存：30 天没用过的删掉；总量超限时从最久没用的开始删。最近一小时用过的不参与清理。 */
export function pruneMediaCache(dir, {
  maxBytes = 512 * 1024 * 1024,
  maxAgeMs = 30 * 24 * 60 * 60 * 1000,
  protectMs = 60 * 60 * 1000,
  now = Date.now(),
} = {}) {
  if (!dir || !existsSync(dir)) return;
  let files = [];
  try {
    files = readdirSync(dir).map((name) => {
      const file = join(dir, name);
      try {
        const info = statSync(file);
        return info.isFile() ? { file, size: info.size, age: now - info.mtimeMs } : null;
      } catch {
        return null;
      }
    }).filter(Boolean).sort((a, b) => a.age - b.age);
  } catch { /* 读不了目录就跳过本轮清理 */ }
  let bytes = 0;
  for (const { file, size, age } of files) {
    bytes += size;
    if (age < protectMs || (age <= maxAgeMs && bytes <= maxBytes)) continue;
    try { rmSync(file, { force: true }); } catch { /* 占用中的文件下次再清 */ }
  }
}

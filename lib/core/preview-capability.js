/**
 * 预览页/预览媒体的短时能力令牌。
 *
 * 预览 iframe 可能拿不到 DSH 会话 cookie，不能直接依赖 cookie；
 * 但也不应让预览 HTML 里的 CDN 媒体 token 裸露给浏览器。
 * 这里用本机持久化密钥给 runId 签一个带过期时间的能力令牌，
 * 只用于读取该 run 的预览页面和本地媒体代理。
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stateDir } from './state.js';

const DEFAULT_TTL_MS = 48 * 60 * 60 * 1000;
let cachedSecret = '';

function secret() {
  if (cachedSecret) return cachedSecret;
  const dir = stateDir();
  const file = join(dir, '.preview-cap-secret');
  try {
    if (existsSync(file)) {
      const stored = String(readFileSync(file, 'utf8') || '').trim();
      if (stored.length >= 32) { cachedSecret = stored; return cachedSecret; }
    }
    const fresh = randomBytes(32).toString('hex');
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, fresh, { encoding: 'utf8', mode: 0o600 });
    cachedSecret = fresh;
    return cachedSecret;
  } catch {
    // 极端情况下目录不可写：退化为进程内临时密钥，预览媒体仍可用但重启后失效。
    cachedSecret = randomBytes(32).toString('hex');
    return cachedSecret;
  }
}

export function signPreviewCapability(runId, ttlMs = DEFAULT_TTL_MS) {
  return signCapability(runId, '', ttlMs);
}

/** 为预览媒体 URL 单独签发能力令牌：换一个 URL 即失效，避免代理被当成任意图片下载器。 */
export function signPreviewMediaCapability(runId, mediaUrl, ttlMs = DEFAULT_TTL_MS) {
  return signCapability(runId, String(mediaUrl || ''), ttlMs);
}

/**
 * 预览页自己的产物根目录（写进“播放”链接）。DSH 重启后播放接口不知道预览属于哪个工作区，
 * 只能靠页面带回来；签名保证目录是本机生成预览时写入的，不能被改成别的路径。接口本身仍要求会话。
 */
export function previewRootQuery(runId, root) {
  const cap = signCapability(runId, `root:${root}`, 10 * 365 * 24 * 60 * 60 * 1000);
  return new URLSearchParams({ root, rootCap: cap }).toString();
}

/** 链接里签名有效的产物根目录；没有（旧页面）或被改过时返回空串，由调用方用当前默认目录。 */
export function previewRootOf(searchParams, runId) {
  const root = String(searchParams?.get('root') || '');
  return root && verifyCapability(searchParams.get('rootCap'), runId, `root:${root}`) ? root : '';
}

function signCapability(runId, resource, ttlMs = DEFAULT_TTL_MS) {
  const id = String(runId || '');
  if (!id) return '';
  const exp = Math.floor((Date.now() + Math.max(0, Number(ttlMs) || DEFAULT_TTL_MS)) / 1000);
  const sig = createHmac('sha256', secret()).update(`${id}.${exp}.${resource || ''}`).digest('base64url');
  return `${exp}.${sig}`;
}

export function verifyPreviewCapability(token, runId) {
  return verifyCapability(token, runId, '');
}

export function verifyPreviewMediaCapability(token, runId, mediaUrl) {
  return verifyCapability(token, runId, String(mediaUrl || ''));
}

function verifyCapability(token, runId, resource) {
  const id = String(runId || '');
  const raw = String(token || '');
  if (!id || !raw) return false;
  const dot = raw.indexOf('.');
  if (dot <= 0) return false;
  const exp = Number(raw.slice(0, dot));
  const sig = raw.slice(dot + 1);
  if (!Number.isFinite(exp) || exp * 1000 <= Date.now() || !sig) return false;
  const expected = createHmac('sha256', secret()).update(`${id}.${exp}.${resource || ''}`).digest('base64url');
  try {
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

export function previewCapabilityExpiryMs(token) {
  const raw = String(token || '');
  const dot = raw.indexOf('.');
  if (dot <= 0) return 0;
  const exp = Number(raw.slice(0, dot));
  return Number.isFinite(exp) ? exp * 1000 : 0;
}

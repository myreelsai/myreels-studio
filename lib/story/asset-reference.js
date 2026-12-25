import { httpJson } from '../core/http.js';
import { resolveUserFileIdByUrl } from './client.js';
import { fetchMediaToken, signMediaUrl } from './media.js';

function urlHasSignature(value) {
  const raw = String(value || '').trim();
  if (!raw || !/^https?:\/\//i.test(raw)) return false;
  try {
    const u = new URL(raw);
    return Boolean(
      u.searchParams.get('token')
      || u.searchParams.get('X-Amz-Signature')
      || u.searchParams.get('X-Goog-Signature')
      || u.searchParams.get('Signature'),
    );
  } catch {
    return false;
  }
}

/** 资产参考图是否是私有媒体（相对路径、image.myreels.* /private/、或 OSS/R2 的 /private/ 对象）。 */
export function isPrivateMediaReference(value) {
  const raw = String(value || '').trim();
  if (!raw) return false;
  if (/^(data|blob):/i.test(raw)) return false;
  if (!/^https?:\/\//i.test(raw)) return true;
  try {
    const u = new URL(raw);
    return /\/private\//i.test(u.pathname);
  } catch {
    return false;
  }
}

/**
 * 把私有对象地址归一成当前站点媒体 CDN 的相对 key：
 * - 相对 key 原样保留；
 * - image.myreels.tv / image.myreels.ai 的 /private/ URL 交给 signMediaUrl 校正站点并覆盖 token；
 * - OSS/R2 直链（/bucket/private/...）丢弃域名与 bucket，改成 private/... 由当前站点 CDN 重新签名。
 */
function cdnPrivateTarget(base, rawUrl) {
  const raw = String(rawUrl || '').trim();
  if (!raw) return '';
  if (!/^https?:\/\//i.test(raw)) return raw;
  try {
    const u = new URL(raw);
    const host = u.hostname.toLowerCase();
    if (/^image\.myreels\.(?:ai|tv)$/i.test(host)) return raw;
    const idx = u.pathname.indexOf('/private/');
    if (idx >= 0) return u.pathname.slice(idx + 1);
    return '';
  } catch {
    return '';
  }
}

async function signPrivateReference(base, token, rawUrl, mediaToken) {
  const target = cdnPrivateTarget(base, rawUrl);
  if (!target) return '';
  let mtoken = mediaToken;
  if (mtoken === undefined || mtoken === null) mtoken = await fetchMediaToken(base, token);
  if (!mtoken) return urlHasSignature(rawUrl) ? rawUrl : '';
  return signMediaUrl(target, mtoken, base) || '';
}

async function downloadUserFileUrl(base, token, fileId) {
  const dl = await httpJson(`${base}/api/v1/user-files/download/${encodeURIComponent(fileId)}`, { token }).catch(() => null);
  const url = typeof dl?.json?.data === 'string' ? dl.json.data : dl?.json?.data?.url;
  return String(url || '').trim();
}

/**
 * 取资产主图的可访问 URL，用于变体生成的垫图。
 * 关键：绝不把未签名的私有 URL 交给生成接口（模型侧拉取会 401/403）。
 * 1) 优先 referenceUserFileId 换下载地址；
 * 2) 私有媒体（相对路径 / 私有 CDN / OSS / R2）统一用当前站点 media token 重新签名；
 * 3) 拿不到签名时，才尝试用 URL 反查 userFileId 再下载；仍失败则返回空（由调用方阻止/退化为无垫图）。
 */
export async function resolveAssetReferenceImage(base, token, asset, { mediaToken } = {}) {
  if (!asset) return '';
  let fileId = String(asset.referenceUserFileId || '').trim();
  const rawUrl = String(asset.referenceImageUrl || '').trim();
  let candidate = '';
  if (fileId) candidate = await downloadUserFileUrl(base, token, fileId);
  if (!candidate) candidate = rawUrl;
  if (!candidate) return '';
  if (/^(data|blob):/i.test(candidate)) return '';
  if (!isPrivateMediaReference(candidate)) return /^https?:\/\//i.test(candidate) ? candidate : '';
  let signed = await signPrivateReference(base, token, candidate, mediaToken);
  if (signed) return signed;
  // media token 暂时不可用时，再尝试用对象 key 反查 userFileId 换下载地址（下载接口本身会带签名）。
  if (rawUrl) {
    const looked = await resolveUserFileIdByUrl(base, token, rawUrl).catch(() => '');
    if (looked) {
      fileId = looked;
      const dlUrl = await downloadUserFileUrl(base, token, looked);
      if (dlUrl) {
        if (!isPrivateMediaReference(dlUrl)) return /^https?:\/\//i.test(dlUrl) ? dlUrl : '';
        signed = await signPrivateReference(base, token, dlUrl, mediaToken);
        if (signed) return signed;
        if (urlHasSignature(dlUrl)) return dlUrl;
      }
    }
  }
  return urlHasSignature(candidate) ? candidate : '';
}

/**
 * 媒体地址工具：把平台返回的相对路径（如 `private/100081/xxx.png`）
 * 转成当前站点可访问的签名 URL。
 *
 * - 预览页展示、任务提交（参考图/参考音频）都必须用这里签名后的地址；
 *   直接提交相对路径，模型侧无法拉取，等于没带参考图。
 * - 站点跟随当前登录部署：image.myreels.ai ⇄ .tv 互写，跨站图会 404（预期）。
 */
import { mediaBaseFor } from '../config.js';
import { httpJson } from '../core/http.js';

/** 平台图片/媒体域名：只有这里的地址需要（也只应该）带平台签名。 */
export function isPlatformMediaUrl(url) {
  try {
    return /^image\.myreels\.(?:ai|tv)$/i.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

export function absoluteMediaUrl(value, base, host = '') {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  return `${host || mediaBaseFor(base)}/${raw.replace(/^\/+/, '')}`;
}

export function signMediaUrl(value, mediaToken, base, { webp = false } = {}) {
  const absolute = absoluteMediaUrl(value, base);
  if (!absolute) return '';
  try {
    const parsed = new URL(absolute);
    try {
      const mediaHost = new URL(mediaBaseFor(base)).host;
      if (/^image\.myreels\.(?:ai|tv)$/i.test(parsed.hostname)) parsed.host = mediaHost;
    } catch {
      /* keep original host */
    }
    if (webp) parsed.pathname = parsed.pathname.replace(/\.(?:jpe?g|png|gif|bmp|avif)(?=([?#]|$))/i, '.webp');
    if (mediaToken) parsed.searchParams.set('token', mediaToken);
    return parsed.toString();
  } catch {
    return '';
  }
}

/** 取一次媒体签名 token（失败返回空串，调用方退化为不带 token 的地址）。 */
export async function fetchMediaToken(base, token) {
  if (!base || !token) return '';
  try {
    const res = await httpJson(`${base}/api/v1/media/url-token`, { token });
    return String(res.json?.data?.token || '');
  } catch {
    return '';
  }
}

/**
 * 解析实际要请求的 API 域名。
 *
 * 令牌是在登录站点签发的，所以以登录态里的站点为准：切换站点后插件配置快照
 * 可能滞后（要重启 DSH 才会刷新），这里兜住这种情况，避免打错站点。
 */
import { authStatus } from './auth.js';
import { DEFAULT_API, configOf } from '../config.js';

export function apiBaseOf(config) {
  const sessionBase = String(authStatus().apiBaseUrl || '').trim().replace(/\/+$/, '');
  if (sessionBase) return sessionBase;
  const cfg = configOf(config);
  return String(cfg.apiBaseUrl || DEFAULT_API).replace(/\/+$/, '');
}
import { authStatus, operatorKeyOf } from './auth.js';
import { httpJson } from './http.js';

/**
 * 归属判定（本地 run 与项目组共用）：
 * - 空的 ownerKey = 早期数据没写归属，平台已按 token 授权，视为可见；
 * - 与当前身份完全一致 → 可见；
 * - 子账号登录时，同一租户「主账号」（user:<session.userId>）名下的项目/run 也可见：
 *   主账号与其子账号共享 userId，同一个人的账号来回切换不该互相藏数据；
 *   其他租户/其他子账号（sub:<别的 id>、user:<别的 id>）仍然隐藏。
 */
export function ownerKeyMatches(session, ownerKey) {
  const owner = String(ownerKey || '').trim();
  if (!owner) return true;
  const current = session || {};
  const key = String(current.ownerKey || operatorKeyOf(current) || '');
  if (owner === key) return true;
  // 主账号登录：自己的子账号（sub:<id>）创建的项目/run 也属于本账号，
  // 否则来回切号会看不到、还会重复建 run。
  if (!current.isSubaccount && owner.startsWith('sub:')) return true;
  const tenantUserId = String(current.userId || '');
  if (tenantUserId && owner === `user:${tenantUserId}`) return true;
  return false;
}

/** 当前登录用户的稳定身份；OAuth 登录直接读 auth.json，旧密码登录回退 /users/me。 */
export async function resolveOwner(base, token) {
  const session = authStatus();
  if (session.userId) {
    return {
      userId: String(session.userId),
      username: String(session.username || ''),
      ownerKey: session.ownerKey || operatorKeyOf(session),
      ownerType: String(session.operatorType || 'user'),
      ownerSubaccountId: session.operatorSubaccountId ?? null,
      ownerLabel: String(session.operatorLabel || session.username || ''),
      tokenProvider: String(session.tokenProvider || session.provider || ''),
    };
  }
  if (!token) return { userId: '', username: '', ownerKey: '', ownerType: 'user', ownerSubaccountId: null, ownerLabel: '', tokenProvider: '' };
  const r = await httpJson(`${base}/api/v1/users/me`, { token }).catch(() => null);
  const u = r?.json?.data || r?.json || {};
  return {
    userId: String(u.id ?? u.userId ?? ''),
    username: String(u.username || u.email || ''),
    ownerKey: u.id || u.userId ? `user:${String(u.id ?? u.userId)}` : '',
    ownerType: 'user',
    ownerSubaccountId: null,
    ownerLabel: String(u.username || u.email || ''),
    tokenProvider: '',
  };
}

export function ownerFields(owner) {
  const value = owner && typeof owner === 'object' ? owner : {};
  return {
    ownerUserId: String(value.userId || ''),
    ownerUsername: String(value.ownerLabel || value.operatorLabel || value.username || ''),
    ownerKey: String(value.ownerKey || ''),
    ownerType: String(value.ownerType || value.operatorType || 'user'),
    ownerSubaccountId: value.ownerSubaccountId ?? value.operatorSubaccountId ?? null,
    ownerLabel: String(value.ownerLabel || value.operatorLabel || value.username || ''),
  };
}

/**
 * Local run visibility must use the operator identity. A parent user and all
 * its subaccounts share userId, so userId alone cannot isolate subaccounts.
 */
export function localRunVisible(state, session = authStatus()) {
  const key = session?.ownerKey || operatorKeyOf(session);
  if (!key || !state) return false;
  if (state.ownerKey) return ownerKeyMatches(session, state.ownerKey);
  // 早期 run 没有 operator 归属，只有 ownerUserId。子账号下仍隐藏：
  // 同一父账号的其它子账号也会共享 userId，不能让 A 子账号看到 B 的历史 run；
  // 需要归拢时用 myreels_runs_claim 认领给当前身份。
  if (session.isSubaccount) return false;
  return String(state.ownerUserId || '') === String(session.userId || '');
}

export function localProjectVisible(projectId, metadata, session = authStatus()) {
  const id = String(projectId || '');
  if (!id) return false;
  const meta = metadata && typeof metadata === 'object' ? metadata : {};
  const owner = String(meta.harnessOwnerKey || '');
  // 历史项目没写归属：平台按 token 授权返回，按可读处理（与面板可见性判定一致）。
  if (!owner) return true;
  return ownerKeyMatches(session, owner);
}

export function runOwnedBy(state, viewer) {
  if (!state) return null;
  const key = String(viewer?.ownerKey || '');
  if (key && state.ownerKey) return String(state.ownerKey) === key;
  const owner = String(state.ownerUserId || '');
  const uid = String(viewer?.userId || '');
  if (!owner) return null;
  return Boolean(uid) && owner === uid;
}

/**
 * 登录/账号状态诊断：把"看起来登录了但实际不可用"的情况说清楚，
 * 不要用「用户1 / 0 点」这类兜底值糊过去。
 */
const SWITCH_HINT = '换账号时请先在 MyReels 网页退出登录、再在插件点「退出登录」，然后用目标账号重新登录（插件跟随网页登录态，网页残留会让插件登回旧账号）。';

function withSwitchHint(text) {
  return text ? `${text} ${SWITCH_HINT}` : SWITCH_HINT;
}

export function describeAuthProblem({
  loggedOut = false,
  profileStatus = 0,
  profileError = '',
  tenantUserId = '',
  profileFetched = true,
  subaccountStatus = 0,
  subaccountError = '',
  remoteProjectCount = 0,
  visibleProjectCount = null,
  localRunCount = 0,
  pointsBalance = null,
} = {}) {
  if (loggedOut) return null;
  const uid = String(tenantUserId || '').trim();
  const code = String(profileError || '').trim();

  if (profileStatus === 401 && /oauth|session|token/i.test(code)) {
    return {
      code: 'AUTH_EXPIRED',
      message: '登录已过期或授权失效',
      hint: '请重新登录 MyReels（插件页右上角「重新登录」）。',
    };
  }
  if (!profileFetched) {
    return {
      code: 'PROFILE_UNAVAILABLE',
      message: '读取账号信息失败（接口不可达或超时）',
      hint: withSwitchHint('先检查网络/站点设置（myreels.tv 或 myreels.ai）后刷新。'),
    };
  }
  // 只有确实是"查无此人"才判定登错账号；接口路由不存在（无 USER_NOT_FOUND 字样）不误报。
  const userNotFound = /USER_NOT_FOUND/i.test(code) || /user not found/i.test(code) || /查无此用户/.test(code);
  if (userNotFound || (profileStatus === 404 && !code)) {
    return {
      code: 'USER_NOT_FOUND',
      message: `登录账号在平台侧查不到用户资料（user_id=${uid || '?'}）`,
      hint: withSwitchHint('如果你切换过账号：请退出后用有项目的账号（例如子账号）重新登录。'),
    };
  }
  // 子账号信息接口 403：父账号没有相应会员资格（平台明确返回 SUBACCOUNT_PARENT_NOT_TVIP 等）。
  if (subaccountStatus === 403) {
    return {
      code: 'SUBACCOUNT_FORBIDDEN',
      message: `子账号信息不可读（403 ${String(subaccountError || '').slice(0, 60) || '无权限'}）`,
      hint: withSwitchHint('父账号可能没有对应会员资格，或当前 token 不是子账号 token；可以改用主账号登录。'),
    };
  }
  // 账号下确实有项目，但当前身份一个都看不到（切换账号后的典型情况）。
  if (remoteProjectCount > 0 && visibleProjectCount !== null && visibleProjectCount !== undefined && Number(visibleProjectCount) === 0) {
    return {
      code: 'PROJECTS_NOT_VISIBLE',
      message: `账号下有 ${remoteProjectCount} 个故事项目，但当前登录身份一个都看不到`,
      hint: withSwitchHint('你切换过账号吗？项目归属原账号（例如子账号），请退出后用原账号登录再操作。'),
    };
  }
  if (remoteProjectCount === 0 && localRunCount > 0) {
    const balanceText = Number.isFinite(Number(pointsBalance)) ? `，余额 ${Number(pointsBalance)} 点` : '';
    return {
      code: 'NO_PROJECTS',
      message: `当前账号看不到任何故事项目（账号 ${uid || '?'}${balanceText}；本地有 ${localRunCount} 个历史 run）`,
      hint: withSwitchHint('如果你切换了账号：本地历史 run 仍归属原账号（例如子账号），当前账号看不到它们。要接着用以前的项目，请退出后用原子账号登录。'),
    };
  }
  return null;
}
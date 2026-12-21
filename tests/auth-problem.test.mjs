import test from 'node:test';
import assert from 'node:assert/strict';
import { describeAuthProblem } from '../lib/core/auth-problem.js';

test('正常登录 + 有项目：不报问题', () => {
  assert.equal(describeAuthProblem({ tenantUserId: '30', remoteProjectCount: 3, localRunCount: 5 }), null);
});

test('平台查不到用户（404 USER_NOT_FOUND）要说清楚', () => {
  const p = describeAuthProblem({ profileStatus: 404, profileError: 'USER_NOT_FOUND', tenantUserId: '1' });
  assert.equal(p.code, 'USER_NOT_FOUND');
  assert.match(p.message, /user_id=1/);
  assert.match(p.hint, /子账号/);
});

test('授权失效（401 oauth）提示重新登录', () => {
  const p = describeAuthProblem({ profileStatus: 401, profileError: 'INVALID_OAUTH_TOKEN' });
  assert.equal(p.code, 'AUTH_EXPIRED');
});

test('没有项目但本地有可用 run：不报登录异常（交给普通提示）', () => {
  assert.equal(describeAuthProblem({ tenantUserId: '1', remoteProjectCount: 0, localRunCount: 4, pointsBalance: 0 }), null);
});

test('没有项目也没有 run：不报登录异常（新建即可）', () => {
  assert.equal(describeAuthProblem({ tenantUserId: '1', remoteProjectCount: 0, localRunCount: 0, pointsBalance: 0 }), null);
});

test('新账号没有任何项目也没有本地 run：不误报', () => {
  assert.equal(describeAuthProblem({ tenantUserId: '9', remoteProjectCount: 0, localRunCount: 0 }), null);
});

test('没有项目、只有别的身份的 run：不报登录异常（交给普通提示）', () => {
  assert.equal(describeAuthProblem({ tenantUserId: '9', remoteProjectCount: 0, localRunCount: 0, hiddenRunCount: 7 }), null);
});

test('有项目但都不可见，却还有可用 run：不报登录异常（实际能用）', () => {
  assert.equal(describeAuthProblem({ tenantUserId: '100004', remoteProjectCount: 12, visibleProjectCount: 0, localRunCount: 1, pointsBalance: 1140999 }), null);
});

test('有项目、不可见、也没有可用 run：仍然明确报出', () => {
  const p = describeAuthProblem({ tenantUserId: '100004', remoteProjectCount: 12, visibleProjectCount: 0, localRunCount: 0 });
  assert.equal(p?.code, 'PROJECTS_NOT_VISIBLE');
});

test('已退出登录：不报问题（走退出态展示）', () => {
  assert.equal(describeAuthProblem({ loggedOut: true, profileStatus: 404, localRunCount: 3 }), null);
});

test('平台真实返回形态（error=USER_NOT_FOUND, message=User not found.）也能识别', () => {
  const p = describeAuthProblem({ profileStatus: 404, profileError: 'User not found.', tenantUserId: '1' });
  assert.equal(p?.code, 'USER_NOT_FOUND');
});

test('接口路由不存在（404 且无 USER_NOT_FOUND 字样）不误报登错账号', () => {
  assert.equal(describeAuthProblem({ profileStatus: 404, profileError: 'API_NOT_FOUND', tenantUserId: '1', remoteProjectCount: 2 }), null);
});

test('账号信息接口不可达：报读取失败，而不是 0 点', () => {
  const p = describeAuthProblem({ profileFetched: false, tenantUserId: '1', pointsBalance: 0 });
  assert.equal(p?.code, 'PROFILE_UNAVAILABLE');
  assert.match(p.hint, /重新登录|网络/);
});


test('项目都归属其他操作者 → 指出换回对应账号或主账号（历史项目无归属不再误报）', () => {
  const p = describeAuthProblem({ tenantUserId: '1', remoteProjectCount: 3, visibleProjectCount: 0 });
  assert.equal(p?.code, 'PROJECTS_NOT_VISIBLE');
  assert.match(p.message, /3 个插件项目/);
  assert.match(p.message, /归属其他操作者/);
  assert.match(p.hint, /子账号|主账号/);
});

test('账号有项目且可见：不报问题', () => {
  assert.equal(describeAuthProblem({ remoteProjectCount: 3, visibleProjectCount: 2 }), null);
});


test('子账号接口 403（父账号非 TVIP）：报无权限而不是接口不可达', () => {
  const p = describeAuthProblem({ subaccountStatus: 403, subaccountError: 'SUBACCOUNT_PARENT_NOT_TVIP' });
  assert.equal(p?.code, 'SUBACCOUNT_FORBIDDEN');
  assert.match(p.message, /403/);
  assert.match(p.hint, /主账号|会员/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describeAuthProblem } from '../lib/core/auth-problem.js';

const AUTH_MODULE = new URL('../lib/core/auth.js', import.meta.url).href;
const CLIENT_SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8');

/** 在与宿主隔离的临时 home 里执行登录态脚本，模拟首次安装/正常登录/退出等流程。 */
function runAuthScriptInFreshHome(authJson, bodyLines) {
  const home = mkdtempSync(join(tmpdir(), 'myreels-auth-first-install-'));
  if (authJson) {
    const dir = join(home, '.dsh', 'storages', 'myreels-studio');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'auth.json'), JSON.stringify(authJson), 'utf8');
  }
  const code = [
    `import { authStatus, beginOAuthLogin, consumeOAuthState, saveOAuthSession, logoutAuthSession, resumeAuthSession, loginToken } from ${JSON.stringify(AUTH_MODULE)};`,
    'const out = {};',
    ...bodyLines,
    'process.stdout.write(JSON.stringify(out));',
  ].join('\n');
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', code], {
    env: { ...process.env, HOME: home, USERPROFILE: home },
    encoding: 'utf8',
  });
  return JSON.parse(out);
}

/** 读取临时 home 下的登录态，不触发任何网络请求。 */
function readStatusInFreshHome(authJson) {
  return runAuthScriptInFreshHome(authJson, ['out.status = authStatus();']).status;
}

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

test('首次安装：没有 auth.json 时应为未登录', () => {
  const status = readStatusInFreshHome(null);
  assert.equal(status.hasToken, false);
  assert.equal(status.hasRefreshToken, false);
  assert.equal(status.loggedOut, true);
  assert.equal(status.userId, '');
});

test('退出登录：显式 loggedOut=true 且无凭据时应为未登录', () => {
  const status = readStatusInFreshHome({ loggedOut: true, accessToken: '', refreshToken: '' });
  assert.equal(status.loggedOut, true);
});

test('仅有 refreshToken：仍视为可恢复会话，不显示未登录', () => {
  const status = readStatusInFreshHome({ loggedOut: false, refreshToken: 'refresh-only' });
  assert.equal(status.hasToken, false);
  assert.equal(status.hasRefreshToken, true);
  assert.equal(status.loggedOut, false);
});

test('仅有 refreshToken：刷新成功后恢复正常登录态', () => {
  const out = runAuthScriptInFreshHome({ loggedOut: false, refreshToken: 'refresh-only' }, [
    "globalThis.fetch = async () => new Response(JSON.stringify({ success: true, data: { accessToken: 'refreshed-access', refreshToken: 'refreshed-refresh' } }), { status: 200, headers: { 'content-type': 'application/json' } });",
    "out.token = await loginToken('https://api.myreels.tv', {});",
    'out.status = authStatus();',
    "out.loggedInToken = await loginToken('https://api.myreels.tv', {});",
  ]);
  assert.equal(out.token, 'refreshed-access');
  assert.equal(out.status.loggedOut, false);
  assert.equal(out.status.hasToken, true);
  assert.equal(out.status.hasRefreshToken, true);
  assert.equal(out.loggedInToken, 'refreshed-access');
});

test('正常登录：有 accessToken 时为已登录', () => {
  const status = readStatusInFreshHome({ loggedOut: false, accessToken: 'access-token' });
  assert.equal(status.hasToken, true);
  assert.equal(status.loggedOut, false);
});

test('面板登录态判定同时要求 loggedOut=false 且存在凭据', () => {
  assert.match(CLIENT_SOURCE, /data\.auth\?\.hasToken \|\| data\.auth\?\.hasRefreshToken/);
  assert.match(CLIENT_SOURCE, /loggedOut = !data\.auth \|\| data\.auth\.loggedOut === true \|\| !authHasCredential/);
  assert.match(CLIENT_SOURCE, /polledHasCredential/);
});

test('正常 SSO 登录流程：发起登录未登录，授权落库后恢复已登录', () => {
  const out = runAuthScriptInFreshHome(null, [
    'const state = beginOAuthLogin();',
    'out.pending = authStatus();',
    "out.pendingToken = await loginToken('https://api.myreels.tv', {});",
    'out.stateAccepted = consumeOAuthState(state);',
    "saveOAuthSession({ accessToken: 'access-a', refreshToken: 'refresh-a', userId: '100081', username: 'tester', provider: 'myreels' });",
    'out.loggedIn = authStatus();',
    "out.loggedInToken = await loginToken('https://api.myreels.tv', {});",
  ]);
  assert.equal(out.pending.loggedOut, true);
  assert.equal(out.pending.hasToken, false);
  assert.equal(out.pendingToken, '');
  assert.equal(out.stateAccepted, true);
  assert.equal(out.loggedIn.loggedOut, false);
  assert.equal(out.loggedIn.hasToken, true);
  assert.equal(out.loggedIn.userId, '100081');
  assert.equal(out.loggedIn.username, 'tester');
  assert.equal(out.loggedInToken, 'access-a');
});

test('重新登录：发起后旧凭据不会被视为可用，授权成功后恢复', () => {
  const out = runAuthScriptInFreshHome(null, [
    "saveOAuthSession({ accessToken: 'access-a', refreshToken: 'refresh-a', userId: '1', username: 'u' });",
    'const state = beginOAuthLogin();',
    'out.cancelled = authStatus();',
    "out.cancelledToken = await loginToken('https://api.myreels.tv', {});",
    'out.accepted = consumeOAuthState(state);',
    "saveOAuthSession({ accessToken: 'access-b', refreshToken: 'refresh-b', userId: '1', username: 'u' });",
    'out.relogged = authStatus();',
    "out.reloggedToken = await loginToken('https://api.myreels.tv', {});",
  ]);
  assert.equal(out.cancelled.loggedOut, true);
  assert.equal(out.cancelledToken, '');
  assert.equal(out.accepted, true);
  assert.equal(out.relogged.loggedOut, false);
  assert.equal(out.relogged.hasToken, true);
  assert.equal(out.reloggedToken, 'access-b');
});

test('退出登录后凭据清空，不能自动登录，重新授权后恢复', () => {
  const out = runAuthScriptInFreshHome(null, [
    "saveOAuthSession({ accessToken: 'access-a', refreshToken: 'refresh-a', userId: '1', username: 'u' });",
    'logoutAuthSession();',
    'out.loggedOut = authStatus();',
    "out.loggedOutToken = await loginToken('https://api.myreels.tv', {});",
    'const state = beginOAuthLogin();',
    'consumeOAuthState(state);',
    "saveOAuthSession({ accessToken: 'access-c', userId: '1', username: 'u' });",
    'out.back = authStatus();',
    "out.backToken = await loginToken('https://api.myreels.tv', {});",
  ]);
  assert.equal(out.loggedOut.loggedOut, true);
  assert.equal(out.loggedOut.hasToken, false);
  assert.equal(out.loggedOut.hasRefreshToken, false);
  assert.equal(out.loggedOutToken, '');
  assert.equal(out.back.loggedOut, false);
  assert.equal(out.back.hasToken, true);
  assert.equal(out.backToken, 'access-c');
});

test('仅 resumeAuthSession 不写入凭据：仍保持未登录', () => {
  const out = runAuthScriptInFreshHome(null, [
    'resumeAuthSession();',
    'out.status = authStatus();',
    "out.token = await loginToken('https://api.myreels.tv', {});",
  ]);
  assert.equal(out.status.loggedOut, true);
  assert.equal(out.status.hasToken, false);
  assert.equal(out.token, '');
});

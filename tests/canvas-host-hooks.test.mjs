import test from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createCanvasHostHooks } from '../lib/canvas-host-hooks.js';
import { localRunVisible } from '../lib/core/owner.js';

test('canvas host hooks: 只放行当前操作者可见的本地 run，缺失 run 拒绝', () => {
  const states = new Map([
    ['run-ok', { runId: 'run-ok', ownerKey: 'sub:30' }],
    ['run-other', { runId: 'run-other', ownerKey: 'sub:31' }],
  ]);
  const seen = [];
  const hooks = createCanvasHostHooks({
    readRunState: (id) => states.get(id) || null,
    authStatus: () => ({ ownerKey: 'sub:30', userId: '100081' }),
    localRunVisible: (state, session) => {
      seen.push([state.ownerKey, session.ownerKey]);
      return state.ownerKey === session.ownerKey;
    },
    toolExecutionStorage: { run: (_store, fn) => fn() },
  });
  assert.equal(hooks.assertRunVisible('run-ok'), true);
  assert.equal(hooks.assertRunVisible('run-other'), false);
  assert.equal(hooks.assertRunVisible('run-missing'), false);
  assert.equal(hooks.assertRunVisible(''), false);
  assert.deepEqual(seen, [['sub:30', 'sub:30'], ['sub:31', 'sub:30']]);
});

test('canvas host hooks: withAgentContext 把当前 Agent 带入异步上下文并返回结果', async () => {
  const als = new AsyncLocalStorage();
  const hooks = createCanvasHostHooks({
    readRunState: () => null,
    authStatus: () => ({}),
    localRunVisible: () => false,
    toolExecutionStorage: als,
  });
  const agent = { session: { id: 's1' } };
  const result = await hooks.withAgentContext({ agent }, async () => {
    await Promise.resolve();
    return als.getStore()?.agent;
  });
  assert.deepEqual(result, agent);
  assert.equal(als.getStore(), undefined);
});

test('canvas host hooks: 与真实 localRunVisible 口径一致（本人/子账号/历史 run）', () => {
  const states = new Map([
    ['own', { runId: 'own', ownerKey: 'sub:30', ownerUserId: '100081' }],
    ['sibling', { runId: 'sibling', ownerKey: 'sub:31', ownerUserId: '100081' }],
    ['parent', { runId: 'parent', ownerKey: 'user:100081', ownerUserId: '100081' }],
    ['legacy', { runId: 'legacy', ownerUserId: '100081' }],
  ]);
  const session = { ownerKey: 'sub:30', userId: '100081', isSubaccount: true };
  const hooks = createCanvasHostHooks({
    readRunState: (id) => states.get(id) || null,
    authStatus: () => session,
    localRunVisible,
    toolExecutionStorage: new AsyncLocalStorage(),
  });
  assert.equal(hooks.assertRunVisible('own'), true);
  assert.equal(hooks.assertRunVisible('parent'), true);
  assert.equal(hooks.assertRunVisible('sibling'), false);
  assert.equal(hooks.assertRunVisible('legacy'), false);
  assert.equal(hooks.assertRunVisible('missing'), false);
});

test('canvas host hooks: formatTaskTitle 由宿主注入，缺省保持原标题', () => {
  const base = {
    readRunState: () => null,
    authStatus: () => ({}),
    localRunVisible: () => false,
    toolExecutionStorage: new AsyncLocalStorage(),
  };
  const withTitleHook = createCanvasHostHooks({ ...base, pluginTaskTitle: (title) => `【MyReels Studio】${title}` });
  assert.equal(withTitleHook.formatTaskTitle('Task'), '【MyReels Studio】Task');
  const withoutTitleHook = createCanvasHostHooks(base);
  assert.equal(withoutTitleHook.formatTaskTitle('Task'), 'Task');
});

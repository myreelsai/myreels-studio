import test from 'node:test';
import assert from 'node:assert/strict';
import { ensureCanvasBound, ensure, assertEnsureInputs } from '../lib/canvas/actions/ensure.js';
import { createConfirmStore } from '../lib/canvas/core/confirm.js';
import { CODES } from '../lib/canvas/core/errors.js';

/** Fake API for ensureCanvasBound; records all calls; override per test. */
function fakeCall(overrides = {}) {
  const calls = [];
  const fn = async (method, path, body) => {
    calls.push({ method, path, body });
    const key = `${method} ${path.split('?')[0]}`;
    const q = path.includes('?') ? path.split('?')[1] : '';
    if (overrides[key]) return overrides[key]({ method, path, body, q });
    if (key === 'GET /story-projects/p1') {
      return overrides.project || { ok: true, status: 200, json: { success: true, data: { id: 'p1', title: '一品布衣', metadata: overrides.meta || {} } } };
    }
    if (key === 'GET /canvas/project-groups') {
      return overrides.groups || { ok: true, status: 200, json: { success: true, data: [{ id: 976, name: '默认组' }] } };
    }
    if (key === 'POST /canvas/projects') {
      return overrides.create || { ok: true, status: 200, json: { success: true, data: { id: 5000 } } };
    }
    if (key === 'POST /canvas/project-group-bindings') {
      return overrides.bind || { ok: true, status: 200, json: { success: true, data: { id: 1 } } };
    }
    if (key === 'PUT /story-projects/p1') {
      return overrides.put || { ok: true, status: 200, json: { success: true, data: {} } };
    }
    if (key === 'DELETE /canvas/projects/5000') {
      return overrides.del || { ok: true, status: 200, json: { success: true } };
    }
    if (key === 'GET /canvas/project-group-bindings') {
      return overrides.groupBindings || { ok: true, status: 200, json: { success: true, data: { items: [] } } };
    }
    if (key.startsWith('PUT /canvas/project-group-bindings/')) {
      return overrides.bindingPut || { ok: true, status: 200, json: { success: true, data: {} } };
    }
    if (key === 'GET /story-canvas-bindings') {
      return overrides.storyBindings || { ok: true, status: 200, json: { success: true, data: { items: [] } } };
    }
    if (key === 'POST /story-canvas-bindings') {
      return overrides.storyBind || { ok: true, status: 200, json: { success: true, data: { id: 1 } } };
    }
    return { ok: false, status: 404, json: { success: false, message: 'not mocked: ' + key } };
  };
  fn.calls = calls;
  fn.round = (method, pathPrefix) => calls.filter((c) => c.method === method && c.path.startsWith(pathPrefix));
  return fn;
}

test('assertEnsureInputs: 缺少 projectId 或 groupId 直接拒绝（不创建无项目画布）', () => {
  assert.throws(() => assertEnsureInputs({}), (e) => e.code === CODES.INVALID_INPUT);
  assert.throws(() => assertEnsureInputs({ projectId: 'p1' }), (e) => e.code === CODES.INVALID_INPUT);
  assert.throws(() => assertEnsureInputs({ projectId: 'p1', groupId: 0 }), (e) => e.code === CODES.INVALID_INPUT);
  assert.throws(() => assertEnsureInputs({ groupId: 976 }), (e) => e.code === CODES.INVALID_INPUT);
  assert.deepEqual(assertEnsureInputs({ projectId: ' p1 ', groupId: '976' }), { projectId: 'p1', groupId: 976 });
});

test('ensureCanvasBound: 项目已有默认画布 → 复用，不创建', async () => {
  const call = fakeCall({ meta: { canvasProjectId: 3230 } });
  const r = await ensureCanvasBound({ call, projectId: 'p1', groupId: 976 });
  assert.equal(r.canvasId, 3230);
  assert.equal(r.created, false);
  assert.equal(r.reused, true);
  assert.equal(call.round('POST', '/canvas/projects').length, 0);
  assert.equal(call.round('POST', '/canvas/project-group-bindings').length, 0);
});

test('ensureCanvasBound: 创建 → 绑定项目组 → 回写项目 metadata（绑定失败不存在于成功路径）', async () => {
  const call = fakeCall({ meta: { otherKey: 'keep' } });
  const r = await ensureCanvasBound({ call, projectId: 'p1', groupId: 976, name: '一品布衣 EP4' });
  assert.equal(r.canvasId, 5000);
  assert.equal(r.created, true);
  assert.equal(r.bound, true);
  assert.equal(r.metadataUpdated, true);
  assert.deepEqual(call.calls.map((c) => `${c.method} ${c.path.split('?')[0]}`), [
    'GET /story-projects/p1',
    'GET /canvas/project-groups',
    'POST /canvas/projects',
    'POST /canvas/project-group-bindings',
    // default-sync: demote other defaults (none here) + read/create story project binding
    'GET /canvas/project-group-bindings',
    'GET /story-canvas-bindings',
    'POST /story-canvas-bindings',
    'PUT /story-projects/p1',
  ]);
  assert.equal(r.defaultSync.storyBinding, 'created');
  assert.deepEqual(r.defaultSync.demoted, []);
  const createBody = call.round('POST', '/canvas/projects')[0].body;
  assert.equal(createBody.name, '一品布衣 EP4');
  assert.deepEqual(createBody.canvas_data.elements, []);
  const bindBody = call.round('POST', '/canvas/project-group-bindings')[0].body;
  assert.deepEqual(bindBody, { canvasProjectGroupId: 976, canvasProjectId: 5000, bindingRole: 'project_canvas', metadata: { isDefaultCanvas: true } });
  const metaBody = call.round('PUT', '/story-projects/p1')[0].body.metadata;
  assert.equal(metaBody.canvasProjectId, 5000);
  assert.equal(metaBody.canvasProjectGroupId, 976);
  assert.equal(metaBody.projectGroupId, 976);
  assert.equal(metaBody.otherKey, 'keep');
});

test('ensureCanvasBound: forceNew 时新建并绑定；setAsDefault=false 不改项目 metadata', async () => {
  const call = fakeCall({ meta: { canvasProjectId: 3230 } });
  const r = await ensureCanvasBound({ call, projectId: 'p1', groupId: 976, runCanvasId: 3230, forceNew: true, setAsDefault: false });
  assert.equal(r.created, true);
  assert.equal(r.canvasId, 5000);
  assert.equal(call.round('PUT', '/story-projects/p1').length, 0);
  assert.equal(call.round('POST', '/canvas/project-group-bindings').length, 1);
  // default setAsDefault=true for forceNew updates metadata
  const call2 = fakeCall({ meta: { canvasProjectId: 3230 } });
  const r2 = await ensureCanvasBound({ call: call2, projectId: 'p1', groupId: 976, runCanvasId: 3230, forceNew: true });
  assert.equal(r2.metadataUpdated, true);
  assert.equal(call2.round('PUT', '/story-projects/p1').length, 1);
});

test('ensureCanvasBound: forceNew + setAsDefault:false → 新画布只绑为 member，不抢默认、不改故事台/metadata', async () => {
  const call = fakeCall({ meta: { canvasProjectId: 3230 } });
  const r = await ensureCanvasBound({ call, projectId: 'p1', groupId: 976, forceNew: true, setAsDefault: false });
  assert.equal(r.created, true);
  assert.equal(r.setAsDefault, false);
  assert.equal(r.defaultSync, undefined);
  const bindBody = call.round('POST', '/canvas/project-group-bindings')[0].body;
  assert.equal(bindBody.bindingRole, 'member');
  assert.equal(bindBody.metadata.isDefaultCanvas, false);
  assert.equal(call.round('GET', '/canvas/project-group-bindings').length, 0);
  assert.equal(call.round('GET', '/story-canvas-bindings').length, 0);
  assert.equal(call.round('POST', '/story-canvas-bindings').length, 0);
  assert.equal(call.round('PUT', '/story-projects/p1').length, 0);
});

test('ensureCanvasBound: 新建默认会降级旧 project_canvas 默认并绑定故事台；故事台已固定到其他画布则告警', async () => {
  // old default binding (1262 → canvas 3230) gets demoted, story binding gets created for the new canvas
  const call = fakeCall({
    meta: { canvasProjectId: 3230 },
    groupBindings: { ok: true, status: 200, json: { success: true, data: { items: [
      { id: 1262, canvas_project_id: 3230, binding_role: 'project_canvas', metadata: {}, status: 'active' },
      { id: 1299, canvas_project_id: 5000, binding_role: 'project_canvas', metadata: {}, status: 'active' },
    ] } } },
  });
  const r = await ensureCanvasBound({ call, projectId: 'p1', groupId: 976, forceNew: true });
  assert.equal(r.created, true);
  assert.equal(r.defaultSync.demoted.length, 1);
  assert.equal(r.defaultSync.demoted[0].canvasId, 3230);
  const demoteCall = call.calls.find((c) => c.method === 'PUT' && c.path === '/canvas/project-group-bindings/1262');
  assert.ok(demoteCall, 'old default should be demoted');
  assert.equal(demoteCall.body.bindingRole, 'member');
  assert.equal(demoteCall.body.metadata.isDefaultCanvas, false);
  assert.equal(call.round('POST', '/story-canvas-bindings').length, 1);
  assert.equal(r.defaultSync.storyBinding, 'created');

  // story project already fixed to another canvas -> warning, never forced
  const call2 = fakeCall({
    meta: { canvasProjectId: 3230 },
    groupBindings: { ok: true, status: 200, json: { success: true, data: { items: [
      { id: 1262, canvas_project_id: 3230, binding_role: 'project_canvas', metadata: {}, status: 'active' },
    ] } } },
    storyBindings: { ok: true, status: 200, json: { success: true, data: { items: [
      { id: 7, canvas_project_id: 3230, binding_type: 'project_canvas', story_episode_id: null, status: 'active' },
    ] } } },
  });
  const r2 = await ensureCanvasBound({ call: call2, projectId: 'p1', groupId: 976, forceNew: true });
  assert.equal(r2.defaultSync.storyBinding, 'fixed_to_other');
  assert.match(r2.warning, /固定绑定/);
  assert.equal(call2.round('POST', '/story-canvas-bindings').length, 0);
});

test('ensureCanvasBound: 绑定失败 → 回滚删除，抛 canvas_bind_failed(rolledBack=true)', async () => {
  const call = fakeCall({ bind: { ok: false, status: 500, json: { success: false, message: 'bind failed' } } });
  await assert.rejects(
    ensureCanvasBound({ call, projectId: 'p1', groupId: 976 }),
    (e) => e.code === CODES.INTERNAL && e.reason === 'canvas_bind_failed' && e.extra?.rolledBack === true && e.extra?.rollback === 'deleted' && e.extra?.canvasId === 5000,
  );
  assert.equal(call.round('DELETE', '/canvas/projects/').length, 1);
  assert.equal(call.round('PUT', '/story-projects/p1').length, 0);
});

test('ensureCanvasBound: 绑定失败且回滚删除也失败 → UNKNOWN，带 orphanCanvasId 与提示', async () => {
  const call = fakeCall({
    bind: { ok: false, status: 500, json: { success: false, message: 'bind failed' } },
    del: { ok: false, status: 403, json: { success: false, message: 'forbidden' } },
  });
  await assert.rejects(
    ensureCanvasBound({ call, projectId: 'p1', groupId: 976 }),
    (e) => e.code === CODES.UNKNOWN && e.reason === 'canvas_bind_failed' && e.extra?.rolledBack === false && e.extra?.orphanCanvasId === 5000 && /绑定|删除/.test(e.extra?.hint || ''),
  );
});

test('ensureCanvasBound: 项目组不存在时预检失败直接拒绝，不创建画布', async () => {
  const call = fakeCall({ groups: { ok: true, status: 200, json: { success: true, data: [{ id: 111 }] } } });
  await assert.rejects(ensureCanvasBound({ call, projectId: 'p1', groupId: 976 }), (e) => e.code === CODES.INVALID_INPUT && e.reason === 'project_group_not_found');
  assert.equal(call.round('POST', '/canvas/projects').length, 0);
});

test('ensureCanvasBound: 项目组查询按 id 返回单个对象（生产接口真实形态）→ 预检通过并继续创建绑定', async () => {
  const call = fakeCall({ groups: { ok: true, status: 200, json: { success: true, data: { id: 976, name: '一品布衣项目组' } } } });
  const res = await ensureCanvasBound({ call, projectId: 'p1', groupId: 976 });
  assert.equal(res.created, true);
  assert.equal(res.canvasId, 5000);
  assert.equal(call.round('POST', '/canvas/projects').length, 1);
  assert.equal(call.round('POST', '/canvas/project-group-bindings').length, 1);
});

test('ensureCanvasBound: 项目不存在(404) → NOT_FOUND，不创建；创建响应丢失 → UNKNOWN create_ambiguous 不绑定', async () => {
  const call = fakeCall({ project: { ok: false, status: 404, json: { success: false, message: 'not found' } } });
  await assert.rejects(ensureCanvasBound({ call, projectId: 'p1', groupId: 976 }), (e) => e.code === CODES.NOT_FOUND);
  assert.equal(call.round('POST', '/canvas/projects').length, 0);
  const call2 = fakeCall({ create: { ok: false, status: 'ERR', text: 'ECONNRESET' } });
  await assert.rejects(ensureCanvasBound({ call: call2, projectId: 'p1', groupId: 976 }), (e) => e.code === CODES.UNKNOWN && e.reason === 'create_ambiguous');
  assert.equal(call2.round('POST', '/canvas/project-group-bindings').length, 0);
});

test('ensureCanvasBound: 创建被拒（子账号 createEnabled=false / 403）→ BLOCKED 13，无绑定', async () => {
  const call = fakeCall({ create: { ok: false, status: 403, json: { success: false, error: 'SUBACCOUNT_CANVAS_CREATE_FORBIDDEN', message: 'forbidden' } } });
  await assert.rejects(ensureCanvasBound({ call, projectId: 'p1', groupId: 976 }), (e) => e.code === CODES.BLOCKED && e.reason === 'subaccount_create_forbidden');
  assert.equal(call.round('POST', '/canvas/project-group-bindings').length, 0);
});

test('confirmStore: 一次性确认 token 绑定目标；目标不一致/过期/重复使用均拒绝', () => {
  let t = 100000;
  const store = createConfirmStore({ now: () => t, ttlMs: 600000, genId: (() => { let i = 0; return () => `t${++i}`; })() });
  const payload = { projectId: 'p1', groupId: 976, name: '一品布衣 EP4', forceNew: false, setAsDefault: true, runId: 'r1' };
  const { token, expiresAt } = store.issue(payload);
  assert.match(token, /^cv_/);
  assert.ok(expiresAt);
  // same target -> ok, single-use
  assert.deepEqual(store.verifyAndConsume(token, { ...payload, name: '一品布衣 EP4', runId: 'r1' }), { ok: true });
  assert.deepEqual(store.verifyAndConsume(token, payload), { ok: false, reason: 'not_found' });

  // mismatched projectId -> invalid + token invalidated
  const t2 = store.issue(payload).token;
  assert.deepEqual(store.verifyAndConsume(t2, { ...payload, projectId: 'p2' }), { ok: false, reason: 'target_mismatch' });
  assert.deepEqual(store.verifyAndConsume(t2, payload), { ok: false, reason: 'not_found' });

  // mismatched groupId / name / forceNew -> mismatch
  for (const patch of [{ groupId: 977 }, { name: '另一张' }, { forceNew: true }, { setAsDefault: false }, { runId: 'r2' }]) {
    const tk = store.issue(payload).token;
    const r = store.verifyAndConsume(tk, { ...payload, ...patch });
    assert.equal(r.ok, false, JSON.stringify(patch));
    assert.equal(r.reason, 'target_mismatch', JSON.stringify(patch));
  }

  // expired
  const tk3 = store.issue(payload).token;
  t += 600001;
  assert.deepEqual(store.verifyAndConsume(tk3, payload), { ok: false, reason: 'expired' });
  // unknown
  assert.deepEqual(store.verifyAndConsume('cv_nope', payload), { ok: false, reason: 'not_found' });
});

test('ensure action: dryRun 只返回计划；缺项目/项目组被拒；已有 run 画布直接复用（不发网络）', async () => {
  let fetched = 0;
  const deps = {
    getConfig: () => ({ writeEnabled: true, requestTimeoutMs: 1000 }),
    readRunContext: () => ({ runId: 'r1', projectId: 'p1', groupId: 976, canvasProjectId: 0, projectTitle: '一品布衣', episodeNo: 4 }),
    getAuthStatus: () => ({ isSubaccount: false }),
    getAuthToken: async () => { fetched += 1; return 'tok'; },
    getApiBase: () => 'https://api.invalid',
    getPublicApiKey: () => '',
    updateRunCanvasId: () => true,
    now: () => 't',
  };
  const ctx = (runContext, params) => ({ deps, action: 'ensure', invocationId: 'i', params, runId: runContext ? 'r1' : undefined, runContext });
  // dryRun: no network, plan only
  const dry = await ensure(ctx({ runId: 'r1', projectId: 'p1', groupId: 976, canvasProjectId: 0 }, { runId: 'r1', dryRun: true }));
  assert.equal(dry.dryRun, true);
  assert.equal(dry.wouldCreate, true);
  assert.equal(dry.willBind, true);
  assert.equal(fetched, 0);
  // missing project/group: rejected before network
  await assert.rejects(ensure(ctx(null, {})), (e) => e.code === CODES.INVALID_INPUT);
  assert.equal(fetched, 0);
  // run already has a canvas: reuse, no network
  const reuse = await ensure(ctx({ runId: 'r1', projectId: 'p1', groupId: 976, canvasProjectId: 3230 }, { runId: 'r1' }));
  assert.equal(reuse.canvasId, 3230);
  assert.equal(reuse.created, false);
  assert.equal(reuse.reused, true);
  assert.equal(fetched, 0);
});

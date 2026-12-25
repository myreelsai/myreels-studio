import test from 'node:test';
import assert from 'node:assert/strict';
import {
  previewDefaultCanvasBound, applyDefaultCanvasBound, defaultCanvas,
} from '../lib/canvas/actions/default-canvas.js';
import { createConfirmStore } from '../lib/canvas/core/confirm.js';
import { CODES } from '../lib/canvas/core/errors.js';

function fakeCall({ groupBindings = [], storyBindings = [], project, bindingPut, storyBind } = {}) {
  const calls = [];
  const fn = async (method, path, body) => {
    calls.push({ method, path, body });
    const key = `${method} ${path.split('?')[0]}`;
    if (key === 'GET /story-projects/p1') {
      return project || { ok: true, status: 200, json: { success: true, data: { id: 'p1', title: '一品布衣', metadata: { canvasProjectId: 3230, other: 'keep' } } } };
    }
    if (key === 'GET /canvas/project-group-bindings') {
      return { ok: true, status: 200, json: { success: true, data: { items: groupBindings } } };
    }
    if (key.startsWith('PUT /canvas/project-group-bindings/')) {
      return (typeof bindingPut === 'function' ? bindingPut(method, path, body) : bindingPut) || { ok: true, status: 200, json: { success: true, data: {} } };
    }
    if (key === 'GET /story-canvas-bindings') {
      return { ok: true, status: 200, json: { success: true, data: { items: storyBindings } } };
    }
    if (key === 'POST /story-canvas-bindings') {
      return (typeof storyBind === 'function' ? storyBind(method, path, body) : storyBind) || { ok: true, status: 200, json: { success: true, data: { id: 1 } } };
    }
    if (key === 'PUT /story-projects/p1') {
      return { ok: true, status: 200, json: { success: true, data: {} } };
    }
    return { ok: false, status: 404, json: { success: false, message: 'not mocked: ' + key } };
  };
  fn.calls = calls;
  fn.round = (method, prefix) => calls.filter((c) => c.method === method && c.path.startsWith(prefix));
  return fn;
}

const TARGET = { id: 11, canvas_project_id: 5001, canvas_project_name: '新画布', binding_role: 'member', metadata: {}, status: 'active' };
const OLD_DEFAULT = { id: 1262, canvas_project_id: 3230, canvas_project_name: '一品布衣', binding_role: 'project_canvas', metadata: {}, status: 'active' };

test('preview: 目标已是唯一默认画布且故事台未固定到别处 → alreadyDefault（无需确认/无写入）', async () => {
  const call = fakeCall({ groupBindings: [{ ...TARGET, binding_role: 'project_canvas' }] });
  const pre = await previewDefaultCanvasBound({ call, projectId: 'p1', groupId: 976, canvasId: 5001 });
  assert.equal(pre.alreadyDefault, true);
  assert.equal(pre.wouldChange, false);
  assert.equal(pre.blocked, false);
  assert.equal(pre.currentDefaultCanvasId, 5001);
  assert.equal(pre.storyStatus, 'none');
  // apply is a no-op
  const r = await applyDefaultCanvasBound({ call, projectId: 'p1', groupId: 976, canvasId: 5001 });
  assert.equal(r.alreadyDefault, true);
  assert.equal(call.round('PUT', '/canvas/project-group-bindings').length, 0);
  // story binding already pointing to target is also alreadyDefault
  const call2 = fakeCall({ groupBindings: [{ ...TARGET, binding_role: 'project_canvas' }], storyBindings: [{ canvas_project_id: 5001, binding_type: 'project_canvas', story_episode_id: null, status: 'active' }] });
  const pre2 = await previewDefaultCanvasBound({ call: call2, projectId: 'p1', groupId: 976, canvasId: 5001 });
  assert.equal(pre2.alreadyDefault, true);
  assert.equal(pre2.storyStatus, 'bound_to_target');
});

test('preview: 目标为 member、旧画布为默认 → wouldChange + 列出旧默认；当前默认取组内 project_canvas', async () => {
  const call = fakeCall({ groupBindings: [{ ...OLD_DEFAULT }, { ...TARGET }] });
  const pre = await previewDefaultCanvasBound({ call, projectId: 'p1', groupId: 976, canvasId: 5001 });
  assert.equal(pre.alreadyDefault, false);
  assert.equal(pre.wouldChange, true);
  assert.equal(pre.currentDefaultCanvasId, 3230);
  assert.equal(pre.otherDefaults.length, 1);
  assert.equal(pre.otherDefaults[0].bindingId, 1262);
  assert.equal(pre.otherDefaults[0].canvasId, 3230);
  assert.equal(pre.canvasName, '新画布');
  assert.equal(pre.projectTitle, '一品布衣');
});

test('preview/apply: 故事台已固定绑定到另一张画布 → blocked + 13 story_binding_fixed，不做任何修改', async () => {
  const call = fakeCall({
    groupBindings: [{ ...OLD_DEFAULT }, { ...TARGET }],
    storyBindings: [{ canvas_project_id: 3230, binding_type: 'project_canvas', story_episode_id: null, status: 'active' }],
  });
  const pre = await previewDefaultCanvasBound({ call, projectId: 'p1', groupId: 976, canvasId: 5001 });
  assert.equal(pre.blocked, true);
  assert.equal(pre.storyFixedToOther, true);
  assert.equal(pre.storyBoundCanvasId, 3230);
  await assert.rejects(
    applyDefaultCanvasBound({ call, projectId: 'p1', groupId: 976, canvasId: 5001 }),
    (e) => e.code === CODES.BLOCKED && e.reason === 'story_binding_fixed' && e.extra?.storyBoundCanvasId === 3230,
  );
  assert.equal(call.round('PUT', '').length, 0);
  assert.equal(call.round('POST', '').length, 0);
});

test('apply: 提升目标绑定 → 降级旧默认 → 创建故事台绑定 → 回写项目 metadata', async () => {
  const call = fakeCall({ groupBindings: [{ ...OLD_DEFAULT }, { ...TARGET }] });
  const r = await applyDefaultCanvasBound({ call, projectId: 'p1', groupId: 976, canvasId: 5001 });
  assert.equal(r.setDefault, true);
  assert.equal(r.alreadyDefault, false);
  assert.equal(r.previousDefaultCanvasId, 3230);
  assert.equal(r.storyBinding, 'created');
  assert.equal(r.metadataUpdated, true);
  assert.deepEqual(r.warnings, []);
  assert.deepEqual(r.demoted, [{ bindingId: 1262, canvasId: 3230 }]);

  const puts = call.round('PUT', '/canvas/project-group-bindings');
  assert.equal(puts.length, 2);
  assert.equal(puts[0].path, '/canvas/project-group-bindings/11');
  assert.equal(puts[0].body.bindingRole, 'project_canvas');
  assert.equal(puts[0].body.metadata.isDefaultCanvas, true);
  assert.equal(puts[1].path, '/canvas/project-group-bindings/1262');
  assert.equal(puts[1].body.bindingRole, 'member');
  assert.equal(puts[1].body.metadata.isDefaultCanvas, false);

  const storyPosts = call.round('POST', '/story-canvas-bindings');
  assert.equal(storyPosts.length, 1);
  assert.deepEqual(storyPosts[0].body, {
    storyProjectId: 'p1', storyEpisodeId: null, canvasProjectId: 5001, bindingType: 'project_canvas',
    metadata: { source: 'myreels-studio', title: '一品布衣' },
  });
  const meta = call.round('PUT', '/story-projects/p1')[0].body.metadata;
  assert.equal(meta.canvasProjectId, 5001);
  assert.equal(meta.canvasProjectGroupId, 976);
  assert.equal(meta.projectGroupId, 976);
  assert.equal(meta.other, 'keep');
});

test('apply: 故事台绑定创建冲突(STORY_CANVAS_BINDING_CONFLICT) → 仍完成组默认与 metadata，warning 说明故事台回退', async () => {
  const call = fakeCall({
    groupBindings: [{ ...OLD_DEFAULT }, { ...TARGET }],
    storyBind: { ok: false, status: 409, json: { success: false, errorCode: 'STORY_CANVAS_BINDING_CONFLICT', message: 'bound' } },
  });
  const r = await applyDefaultCanvasBound({ call, projectId: 'p1', groupId: 976, canvasId: 5001 });
  assert.equal(r.setDefault, true);
  assert.equal(r.storyBinding, 'conflict_skipped');
  assert.equal(r.metadataUpdated, true);
  assert.ok(r.warnings.some((w) => /STORY_CANVAS_BINDING_CONFLICT|故事台/.test(w)));
});

test('preview: 画布不在该项目组 → 3 canvas_not_in_group（不写）', async () => {
  const call = fakeCall({ groupBindings: [{ ...OLD_DEFAULT }] });
  await assert.rejects(
    previewDefaultCanvasBound({ call, projectId: 'p1', groupId: 976, canvasId: 8888 }),
    (e) => e.code === CODES.NOT_FOUND && e.reason === 'canvas_not_in_group' && e.extra?.groupCanvasIds?.[0] === 3230,
  );
});

test('confirmStore: 默认画布确认 token 绑定 canvasId/action/name（换画布或换项目即 mismatch）', () => {
  const store = createConfirmStore({ genId: (() => { let i = 0; return () => `d${++i}`; })() });
  const payload = { projectId: 'p1', groupId: 976, name: '新画布', canvasId: 5001, action: 'default_canvas', runId: '' };
  const t1 = store.issue(payload).token;
  assert.deepEqual(store.verifyAndConsume(t1, { ...payload, canvasId: 5002 }), { ok: false, reason: 'target_mismatch' });
  assert.deepEqual(store.verifyAndConsume(t1, payload), { ok: false, reason: 'not_found' });
  const t2 = store.issue(payload).token;
  assert.deepEqual(store.verifyAndConsume(t2, { ...payload, projectId: 'p2' }), { ok: false, reason: 'target_mismatch' });
  const t3 = store.issue(payload).token;
  assert.deepEqual(store.verifyAndConsume(t3, { ...payload, name: '别的画布' }), { ok: false, reason: 'target_mismatch' });
  const t4 = store.issue(payload).token;
  assert.deepEqual(store.verifyAndConsume(t4, payload), { ok: true });
});

test('defaultCanvas action: 缺 canvasId 直接 2 拒绝；writeEnabled=false 拒绝（不发网络写入）', async () => {
  let fetched = 0;
  const deps = {
    getConfig: () => ({ writeEnabled: false, requestTimeoutMs: 1000 }),
    readRunContext: () => ({ runId: 'r1', projectId: 'p1', groupId: 976, canvasProjectId: 3230, projectTitle: '一品布衣' }),
    getAuthStatus: () => ({ isSubaccount: false }),
    getAuthToken: async () => { fetched += 1; return ''; },
    getApiBase: () => 'https://api.invalid',
    getPublicApiKey: () => '',
    updateRunCanvasId: () => true,
    now: () => 't',
  };
  const rc = deps.readRunContext('r1');
  const ctx = (params) => ({ deps, action: 'default_canvas', invocationId: 'i', params, runId: 'r1', runContext: rc });
  await assert.rejects(defaultCanvas(ctx({})), (e) => e.code === CODES.INVALID_INPUT);
  assert.equal(fetched, 0);
  await assert.rejects(defaultCanvas(ctx({ canvasId: 5001 })), (e) => e.code === CODES.NEEDS_LOGIN);
});

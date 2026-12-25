import test from 'node:test';
import assert from 'node:assert/strict';
import { applyMutations, buildRemoveMutations } from '../lib/canvas/core/document.js';
import { computeLayout } from '../lib/canvas/core/layout.js';
import { verifyMutationsApplied } from '../lib/canvas/core/revision.js';
import { mutationsToRealtimeOps } from '../lib/canvas/client/realtime-ops.js';
import { createTaskApi } from '../lib/canvas/client/task-api.js';
import { createCanvasApi } from '../lib/canvas/client/canvas-api.js';
import { buildDuplicateElement } from '../lib/canvas/actions/write.js';
import { doctor } from '../lib/canvas/actions/meta.js';
import { operatorPermission } from '../lib/canvas/runtime/context.js';
import { CODES } from '../lib/canvas/core/errors.js';

const baseEl = (id, type, extra = {}) => ({
  id, type, position: { x: 0, y: 0 }, size: { width: 50, height: 20 }, rotation: 0, zIndex: 1, ...extra,
});

test('document: 删除分组内子元素会从父分组 childrenIds 移除（buildRemoveMutations 与 apply 两条路径一致）', () => {
  const elements = [
    baseEl('g', 'group', { position: { x: 100, y: 200 }, size: { width: 300, height: 300 }, zIndex: 5, childrenIds: ['a', 'b'], name: 'G' }),
    baseEl('a', 'text', { position: { x: 10, y: 20 }, parentGroupId: 'g', text: 'a' }),
    baseEl('b', 'text', { position: { x: 60, y: 20 }, parentGroupId: 'g', text: 'b' }),
    baseEl('c', 'connector', { zIndex: 6, startElementId: 'a', endElementId: 'b' }),
    baseEl('other', 'text', { zIndex: 2 }),
  ];
  // explicit mutations for realtime path: parent group update + dangling connector remove + element remove
  const ops = buildRemoveMutations(elements, 'a');
  const groupUpdate = ops.find((o) => o.kind === 'update' && o.elementId === 'g');
  assert.ok(groupUpdate, 'parent group childrenIds update op expected');
  assert.deepEqual(groupUpdate.patch, { childrenIds: ['b'] });
  assert.deepEqual(ops.filter((o) => o.kind === 'remove').map((o) => o.elementId).sort(), ['a', 'c']);
  // REST/document path: applyMutations on the explicit ops
  const next = applyMutations({ elements }, ops);
  assert.equal(next.elements.some((e) => e.id === 'a' || e.id === 'c'), false);
  assert.deepEqual(next.elements.find((e) => e.id === 'g').childrenIds, ['b']);
  // REST path with a bare remove mutation still cleans childrenIds
  const next2 = applyMutations({ elements }, [{ kind: 'remove', elementId: 'b' }]);
  assert.deepEqual(next2.elements.find((e) => e.id === 'g').childrenIds, ['a']);
  assert.equal(next2.elements.find((e) => e.id === 'other').text, undefined);
  assert.equal(next2.elements.some((e) => e.id === 'c'), false);
});

test('document: 删除分组保留子元素及其画布绝对坐标；不误删无关元素', () => {
  const elements = [
    baseEl('g', 'group', { position: { x: 100, y: 200 }, size: { width: 300, height: 300 }, zIndex: 5, childrenIds: ['a', 'b'] }),
    baseEl('a', 'text', { position: { x: 10, y: 20 }, parentGroupId: 'g' }),
    baseEl('b', 'text', { position: { x: 60, y: 20 }, parentGroupId: 'g' }),
    baseEl('other', 'text', { zIndex: 2 }),
  ];
  const ops = buildRemoveMutations(elements, 'g');
  assert.ok(ops.some((o) => o.kind === 'update' && o.elementId === 'a' && o.patch.parentGroupId === null && o.patch.position === undefined));
  const next = applyMutations({ elements }, ops);
  assert.equal(next.elements.some((e) => e.id === 'g'), false);
  const a = next.elements.find((e) => e.id === 'a');
  assert.equal(a.parentGroupId, null);
  assert.deepEqual(a.position, { x: 10, y: 20 });
  assert.equal(next.elements.length, 3);
});

test('layout: columns 模式遵守 columns 参数；默认 3 列；timeline 水平排列', () => {
  const els = ['a', 'b', 'c', 'd'].map((id) => baseEl(id, 'text', { size: { width: 100, height: 50 } }));
  // cellWidth min 120, cellHeight min 80 in computeLayout
  const twoCols = computeLayout(els, { mode: 'columns', columns: 2, cellWidth: 120, cellHeight: 80, gap: 10 });
  assert.deepEqual(twoCols.map((u) => u.position), [
    { x: 0, y: 0 }, { x: 0, y: 90 }, { x: 130, y: 0 }, { x: 130, y: 90 },
  ]);
  const defaultCols = computeLayout(els, { mode: 'columns', cellWidth: 120, cellHeight: 80, gap: 10 });
  // 4 items, 3 columns → colH=ceil(4/3)=2: a(0,0) b(0,90) c(130,0) d(130,90)
  assert.deepEqual(defaultCols.map((u) => u.position), [
    { x: 0, y: 0 }, { x: 0, y: 90 }, { x: 130, y: 0 }, { x: 130, y: 90 },
  ]);
  const timeline = computeLayout(els, { mode: 'timeline', cellWidth: 120, gap: 10, originX: 5 });
  assert.deepEqual(timeline.map((u) => u.position), [
    { x: 5, y: 0 }, { x: 135, y: 0 }, { x: 265, y: 0 }, { x: 395, y: 0 },
  ]);
});

test('verifyMutationsApplied: 校验 deleteKeys 真的被删除（版本切换删顶层 fileId/taskId 等）', () => {
  const present = { elements: [{ id: 'e', type: 'image', src: 'old', fileId: 11, taskId: 't', position: { x: 1, y: 2 } }] };
  const deleted = { elements: [{ id: 'e', type: 'image', src: 'new', position: { x: 1, y: 2 } }] };
  const mut = { kind: 'update', elementId: 'e', patch: { src: 'new' }, deleteKeys: ['fileId', 'taskId'] };
  assert.equal(verifyMutationsApplied(deleted, [mut]), true);
  assert.equal(verifyMutationsApplied(present, [mut]), false);
  // runtime fields in deleteKeys are ignored, absent runtime keys are fine
  assert.equal(verifyMutationsApplied(deleted, [{ kind: 'update', elementId: 'e', patch: { src: 'new' }, deleteKeys: ['tempPreviewUrl'] }]), true);
  // null/undefined value counts as removed
  assert.equal(verifyMutationsApplied({ elements: [{ id: 'e', type: 'image', src: 'new', fileId: null }] }, [{ kind: 'update', elementId: 'e', patch: { src: 'new' }, deleteKeys: ['fileId'] }]), true);
});

test('realtime-ops: update 去掉 type/id 与运行时字段；delete_keys 透传并过滤运行时键', () => {
  const r = mutationsToRealtimeOps([{ kind: 'update', elementId: 'e', patch: { type: 'video', id: 'x', src: 'u', tempPreviewUrl: 'blob:', needsRetry: true }, deleteKeys: ['taskId', 'id', 'type', 'tempPreviewUrl'] }]);
  assert.equal(r.noChange, false);
  assert.deepEqual(r.ops, { kind: 'update', element_id: 'e', patch: { src: 'u' }, delete_keys: ['taskId'] });
  assert.equal('type' in r.ops.patch, false);
  assert.equal('id' in r.ops.patch, false);
  assert.equal(r.ops.delete_keys.includes('id') || r.ops.delete_keys.includes('type'), false);
  // only type/runtime changes → nothing to send
  const noop = mutationsToRealtimeOps([{ kind: 'update', elementId: 'e', patch: { type: 'video', isLoadingImage: true }, deleteKeys: ['tempPreviewUrl'] }]);
  assert.equal(noop.noChange, true);
  assert.equal(noop.skippedRuntimeOnly, 1);
});

test('task-api: POST /tasks 5xx 视为"结果不确定"(20) 而不是失败；400 仍为参数错误(1)', async () => {
  const api502 = createTaskApi({ base: 'https://api.example', token: 't', request: async () => ({ ok: false, status: 502, json: { success: false, message: 'bad gateway' }, text: '' }) });
  await assert.rejects(api502.createCanvasTask({ promptResourceId: 'x' }), (e) => e.code === CODES.UNKNOWN && e.reason === 'submit_ambiguous');
  const api400 = createTaskApi({ base: 'https://api.example', token: 't', request: async () => ({ ok: false, status: 400, json: { success: false, message: 'bad input' }, text: '' }) });
  await assert.rejects(api400.createCanvasTask({ promptResourceId: 'x' }), (e) => e.code === CODES.INTERNAL);
  // network exception → UNKNOWN
  const apiErr = createTaskApi({ base: 'https://api.example', token: 't', request: async () => { throw new Error('ECONNRESET'); } });
  await assert.rejects(apiErr.createCanvasTask({ promptResourceId: 'x' }), (e) => e.code === CODES.UNKNOWN);
});

test('task-api.getTask: 完成状态可由 status/webhook 判定；failed 优先；files 只对已完成查询', async () => {
  const mk = (json) => {
    const calls = [];
    const api = createTaskApi({
      base: 'https://api.example', token: 't',
      request: async (url, opts) => {
        calls.push(url);
        if (url.includes('/tasks/external/')) return { ok: true, status: 200, json };
        if (url.includes('/files')) return { ok: true, status: 200, json: { success: true, data: { files: [{ fileId: 7, url: 'https://cdn/x.png', fileName: 'x.png' }] } } };
        return { ok: false, status: 404, json: {} };
      },
    });
    return { api, calls };
  };
  // status=completed without root.isCompleted
  const a = mk({ success: true, data: { status: 'completed', progress: 100, messageData: { resultUrls: ['https://cdn/a.png'] } } });
  const ta = await a.api.getTask('t1');
  assert.equal(ta.isCompleted, true);
  assert.equal(ta.failed, false);
  assert.ok(a.calls.some((u) => u.includes('/tasks/t1/files')));
  assert.ok(ta.resultFiles.some((f) => f.url === 'https://cdn/a.png'));
  // taskFailure wins over completed status
  const b = mk({ success: true, data: { status: 'completed', taskFailure: { message: 'boom' } } });
  const tb = await b.api.getTask('t2');
  assert.equal(tb.failed, true);
  assert.equal(tb.isCompleted, false);
  assert.equal(b.calls.some((u) => u.includes('/files')), false);
  // webhook_completed + running status → completed; root.isCompleted string 'true' works
  const c = mk({ success: true, webhookStatus: 'webhook_completed', data: { status: 'running' } });
  assert.equal((await c.api.getTask('t3')).isCompleted, true);
  const d = mk({ success: true, isCompleted: 'true', data: { status: 'running' } });
  assert.equal((await d.api.getTask('t4')).isCompleted, true);
  // pending
  const e = mk({ success: true, data: { status: 'running', progress: 40 } });
  const te = await e.api.getTask('t5');
  assert.equal(te.isCompleted, false);
  assert.equal(te.progress, 40);
});

test('canvas-api.resolveGroupMap: 绑定列表超过一页时继续翻页并缓存', async () => {
  const calls = [];
  const api = createCanvasApi({
    base: 'https://api.example', token: 't',
    request: async (url) => {
      calls.push(url);
      if (url.includes('/canvas/project-group-bindings')) {
        if (url.includes('page=1')) return { ok: true, status: 200, json: { success: true, data: { items: Array.from({ length: 100 }, (_, i) => ({ canvas_project_id: i + 1, canvas_project_group_id: 10 })) } } };
        if (url.includes('page=2')) return { ok: true, status: 200, json: { success: true, data: { items: [{ canvas_project_id: 500, canvas_project_group_id: 77 }] } } };
      }
      return { ok: false, status: 404, json: {} };
    },
  });
  const map = await api.resolveGroupMap();
  assert.equal(map.get(1), 10);
  assert.equal(map.get(500), 77);
  assert.equal(map.size, 101);
  const bindingCalls = calls.filter((u) => u.includes('project-group-bindings')).length;
  assert.equal(bindingCalls, 2);
  await api.resolveGroupMap();
  assert.equal(calls.filter((u) => u.includes('project-group-bindings')).length, 2, 'second call must use the cache');
});

test('buildDuplicateElement: 分组内子元素复制为顶层并保持绝对坐标；分组复制不带 childrenIds', () => {
  const elements = [
    baseEl('g', 'group', { position: { x: 100, y: 200 }, size: { width: 300, height: 300 }, zIndex: 5, childrenIds: ['a'], name: 'G' }),
    baseEl('a', 'image', { position: { x: 10, y: 20 }, size: { width: 80, height: 60 }, parentGroupId: 'g', zIndex: 1, src: 'https://cdn/a.png' }),
    baseEl('other', 'text', { zIndex: 2 }),
  ];
  const srcChild = elements[1];
  const copy = buildDuplicateElement(elements, srcChild);
  assert.notEqual(copy.id, 'a');
  assert.equal(copy.parentGroupId, undefined);
  assert.deepEqual(copy.position, { x: 50, y: 60 }); // 子元素已是绝对坐标 10,20 + 40,40
  assert.equal(copy.zIndex, 6);
  assert.equal(copy.src, 'https://cdn/a.png');
  const copy2 = buildDuplicateElement(elements, srcChild, { offsetX: 0, offsetY: -10 });
  assert.deepEqual(copy2.position, { x: 10, y: 10 });
  // top-level element stays unchanged in coordinates
  const top = buildDuplicateElement(elements, elements[1] && { ...srcChild, parentGroupId: undefined, position: { x: 30, y: 40 } });
  assert.deepEqual(top.position, { x: 70, y: 80 });
  // group duplicate: new empty childrenIds + name suffix
  const gcopy = buildDuplicateElement(elements, elements[0]);
  assert.deepEqual(gcopy.childrenIds, []);
  assert.equal(gcopy.name, 'G copy');
});

test('operatorPermission: 子账号按"画布自身所属项目组"解析权限（忽略不匹配的 run/params groupId）', async () => {
  const ctx = { deps: { getAuthStatus: () => ({ isSubaccount: true, operatorSubaccountId: 7 }) } };
  const clients = {
    canvas: {
      resolveGroupIdForCanvas: async (cid) => (cid === 3230 ? 976 : 0),
      getSubaccountMe: async () => ({
        success: true,
        data: { id: 7, metadata: { canvasProjectGroups: { editAllEnabled: false, permissions: { '976': { permission: 'edit' }, '100': { permission: 'read' } } } } },
      }),
    },
  };
  // caller passes a stale/mismatched groupId 100 (read), but canvas 3230 actually belongs to group 976 (edit)
  const perm = await operatorPermission(ctx, clients, { canvasId: 3230, groupId: 100 });
  assert.equal(perm.groupId, 976);
  assert.equal(perm.permission, 'edit');
  assert.equal(perm.canEdit, true);
  // unknown canvas (no binding) falls back to the passed group
  const perm2 = await operatorPermission(ctx, clients, { canvasId: 9999, groupId: 100 });
  assert.equal(perm2.permission, 'read');
  assert.equal(perm2.canEdit, false);
});

test('doctor: 文案反映现状（writeEnabled 默认 true；不再声称生成闭环/版本/上传未接入）', async () => {
  const deps = {
    getConfig: () => ({ enabled: true, writeEnabled: true, realtimeEnabled: true }),
    getAuthStatus: () => ({ hasToken: false, isSubaccount: false, ownerKey: '' }),
    getApiBase: () => 'https://api.myreels.tv',
    getRealtimeBaseUrl: () => 'https://api.myreels.tv',
    getAuthToken: async () => '',
    getCanvasRoot: () => '/tmp/canvas-root',
    readRunContext: () => null,
  };
  const ctx = { deps, params: {}, action: 'doctor', invocationId: 'i' };
  const r = await doctor(ctx);
  const wg = r.checks.find((c) => c.name === 'write_gate');
  assert.match(wg.detail, /默认 true/);
  const hints = (r.hints || []).join('\n');
  assert.ok(!/run\/tool\/apply_result（生成闭环）/.test(hints));
  assert.ok(/整墙缩略图/.test(hints));
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CODES, CanvasError, canvasError } from '../lib/canvas/core/errors.js';
import { ok, fail, fromError } from '../lib/canvas/core/envelope.js';
import { validateParams } from '../lib/canvas/core/validate.js';
import {
  parseCanvasData, applyMutations, buildRemoveMutations, stripRuntimeFields, summarizeElements,
} from '../lib/canvas/core/document.js';
import { writeJob, readJob, listJobs } from '../lib/canvas/store/job-store.js';
import { writeBackup } from '../lib/canvas/store/backup-store.js';
import { appendAudit } from '../lib/canvas/store/audit-log.js';

const el = (id, extra = {}) => ({
  id, type: 'text', position: { x: 0, y: 0 }, size: { width: 100, height: 40 }, rotation: 0, zIndex: 1, ...extra,
});
const docOf = (...els) => ({ version: '1.1', contentRevision: 3, customTop: 'keep', elements: els });

test('envelope: ok 信封与 fail 数值错误码', () => {
  const good = ok({ canvasId: 1 }, { invocationId: 'inv-1' });
  assert.equal(good.schemaVersion, 2);
  assert.equal(good.ok, true);
  assert.equal(good.data.canvasId, 1);
  assert.equal(good.meta.invocationId, 'inv-1');
  const bad = fail(CODES.BLOCKED, 'blocked', { stage: 'permission', reason: 'write_disabled', diagnostics: [{ detail: 'd' }] });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 13);
  assert.equal(bad.error.stage, 'permission');
  assert.equal(bad.error.reason, 'write_disabled');
  const mapped = fromError(canvasError(CODES.NOT_FOUND, 'nope', { stage: 'validate' }));
  assert.equal(mapped.error.code, 3);
  assert.equal(mapped.error.stage, 'validate');
  const internal = fromError(new Error('boom'));
  assert.equal(internal.error.code, 1);
});

test('validateParams: 缺必填/类型/枚举报 INVALID_INPUT(2)', () => {
  const d = { params: { elementId: { type: 'string', required: true }, limit: { type: 'number', min: 1, max: 10 }, mode: { type: 'string', enum: ['a', 'b'] } } };
  assert.deepEqual(validateParams(d, { elementId: 'e1', limit: 3, mode: 'a' }), { elementId: 'e1', limit: 3, mode: 'a' });
  assert.throws(() => validateParams(d, {}), (e) => e.code === CODES.INVALID_INPUT);
  assert.throws(() => validateParams(d, { elementId: 5 }), (e) => e.code === CODES.INVALID_INPUT);
  assert.throws(() => validateParams(d, { elementId: 'e', limit: 99 }), (e) => e.code === CODES.INVALID_INPUT);
  assert.throws(() => validateParams(d, { elementId: 'e', mode: 'c' }), (e) => e.code === CODES.INVALID_INPUT);
});

test('parseCanvasData: 字符串/对象解析，elements 缺失补空数组', () => {
  assert.equal(parseCanvasData(JSON.stringify(docOf())).elements.length, 0);
  assert.equal(parseCanvasData(docOf(el('a'))).elements[0].id, 'a');
  assert.throws(() => parseCanvasData('{bad'), (e) => e instanceof CanvasError && e.code === CODES.INVALID_INPUT);
  assert.throws(() => parseCanvasData('[]'), (e) => e.code === CODES.INVALID_INPUT);
});

test('applyMutations: add/update/remove 不改原文档，保留未知字段，运行时字段被剔除', () => {
  const base = docOf(el('a'));
  const next = applyMutations(base, [
    { kind: 'add', element: { ...el('b'), isLoadingImage: true, customField: 1 } },
    { kind: 'update', elementId: 'a', patch: { position: { x: 5, y: 6 }, tempPreviewUrl: 'blob:x', unknownField: 'u' }, deleteKeys: ['rotation'] },
  ]);
  assert.equal(base.elements.length, 1, 'input doc untouched');
  assert.equal(next.customTop, 'keep');
  assert.equal(next.elements.length, 2);
  const b = next.elements.find((e) => e.id === 'b');
  assert.equal(b.isLoadingImage, undefined);
  assert.equal(b.customField, 1);
  const a = next.elements.find((e) => e.id === 'a');
  assert.deepEqual(a.position, { x: 5, y: 6 });
  assert.equal(a.tempPreviewUrl, undefined);
  assert.equal(a.unknownField, 'u');
  assert.equal('rotation' in a, false);
  assert.equal(stripRuntimeFields({ needsRetry: true, x: 1 }).needsRetry, undefined);
});

test('applyMutations: add 已存在 id → CONFLICT(4)；update/remove 缺失 → NOT_FOUND(3)', () => {
  assert.throws(() => applyMutations(docOf(el('a')), [{ kind: 'add', element: el('a') }]), (e) => e.code === CODES.CONFLICT);
  assert.throws(() => applyMutations(docOf(), [{ kind: 'update', elementId: 'a', patch: {} }]), (e) => e.code === CODES.NOT_FOUND);
  assert.throws(() => applyMutations(docOf(), [{ kind: 'remove', elementId: 'a' }]), (e) => e.code === CODES.NOT_FOUND);
});

test('applyMutations: 删除 group 解组保留子元素与绝对坐标；悬空 connector 被清理', () => {
  const doc = docOf(
    el('g', { type: 'group', position: { x: 100, y: 50 }, size: { width: 300, height: 200 }, childrenIds: ['c1'] }),
    el('c1', { parentGroupId: 'g', position: { x: 10, y: 20 } }),
    el('c2', { position: { x: 400, y: 0 } }),
    { id: 'k', type: 'connector', position: { x: 0, y: 0 }, size: { width: 0, height: 0 }, rotation: 0, zIndex: 2, startElementId: 'c1', endElementId: 'c2' },
  );
  const mutations = buildRemoveMutations(doc.elements, 'g');
  assert.ok(mutations.some((m) => m.kind === 'remove' && m.elementId === 'g'));
  const next = applyMutations(doc, mutations);
  const child = next.elements.find((e) => e.id === 'c1');
  assert.ok(child, 'child kept');
  assert.equal(child.parentGroupId, null);
  assert.deepEqual(child.position, { x: 10, y: 20 });
  assert.ok(next.elements.find((e) => e.id === 'k'), 'connector kept while both ends exist');
  // remove c1 -> connector k dangling -> pruned
  const next2 = applyMutations(next, [{ kind: 'remove', elementId: 'c1' }]);
  assert.equal(next2.elements.find((e) => e.id === 'k'), undefined);
  assert.equal(summarizeElements(next2.elements).count, 1);
});

test('applyMutations: 不允许把 type 改成别的，也不允许写 opacityBeforeState', () => {
  const next = applyMutations(docOf(el('a')), [{ kind: 'update', elementId: 'a', patch: { type: 'video', opacityBeforeState: 0.3, opacity: 0.5 } }]);
  const a = next.elements[0];
  assert.equal(a.type, 'text');
  assert.equal(a.opacity, 0.5);
  assert.equal('opacityBeforeState' in a, false);
});

test('store: job 按 operatorKey 过滤、备份与审计落盘', () => {
  const root = mkdtempSync(join(tmpdir(), 'canvas-store-'));
  try {
    writeJob(root, 3230, { submitId: 's1', operatorKey: 'user:1', state: 'prepared', createdAt: 't1' });
    writeJob(root, 3230, { submitId: 's2', operatorKey: 'user:2', state: 'prepared', createdAt: 't2' });
    assert.equal(readJob(root, 3230, 's1').state, 'prepared');
    assert.equal(listJobs(root, 3230, { operatorKey: 'user:1' }).length, 1);
    assert.equal(listJobs(root, 3230, {}).length, 2);
    const b = writeBackup(root, 3230, 7, { elements: [] });
    assert.ok(existsSync(b));
    assert.ok(b.endsWith('7.json'));
    const log = appendAudit(root, 3230, { action: 'read', ok: true, token: 'SECRET', prompt: 'secret prompt' });
    assert.ok(existsSync(log));
    assert.ok(log.endsWith('.jsonl'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

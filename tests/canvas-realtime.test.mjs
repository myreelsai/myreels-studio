import test from 'node:test';
import assert from 'node:assert/strict';
import { mutationsToRealtimeOps } from '../lib/canvas/client/realtime-ops.js';
import { mapRealtimeCode, isGatewayHost } from '../lib/canvas/client/realtime-client.js';
import { CODES } from '../lib/canvas/core/errors.js';

const el = (id) => ({ id, type: 'text', position: { x: 0, y: 0 }, size: { width: 10, height: 10 }, rotation: 0, zIndex: 1 });

test('mutationsToRealtimeOps: add 必须带 element_id（后端 apply 只认 element_id）', () => {
  const { ops, noChange } = mutationsToRealtimeOps([{ kind: 'add', element: { ...el('a'), isLoadingImage: true, isProcessing: false } }]);
  assert.equal(noChange, false);
  assert.equal(ops.kind, 'add');
  assert.equal(ops.element_id, 'a');
  assert.equal(ops.element.id, 'a');
  assert.equal(ops.element.isLoadingImage, undefined);
  assert.equal(ops.element.isProcessing, false);
});

test('mutationsToRealtimeOps: update 用 element_id + patch + delete_keys，剔除运行时字段', () => {
  const { ops } = mutationsToRealtimeOps([{ kind: 'update', elementId: 'a', patch: { text: 'hi', needsRetry: true, tempPreviewUrl: 'blob:x' }, deleteKeys: ['rotation', 'uploadingFile'] }]);
  assert.equal(ops.kind, 'update');
  assert.equal(ops.element_id, 'a');
  assert.deepEqual(ops.patch, { text: 'hi' });
  assert.deepEqual(ops.delete_keys, ['rotation']);
});

test('mutationsToRealtimeOps: 仅运行时字段的 update 被丢弃；全空 → noChange', () => {
  const r = mutationsToRealtimeOps([{ kind: 'update', elementId: 'a', patch: { needsRetry: true }, deleteKeys: ['isRetrying'] }]);
  assert.equal(r.noChange, true);
  assert.equal(r.ops, null);
  assert.equal(r.skippedRuntimeOnly, 1);
});

test('mutationsToRealtimeOps: remove 与 batch 扁平化', () => {
  const single = mutationsToRealtimeOps([{ kind: 'remove', elementId: 'x' }]);
  assert.deepEqual(single.ops, { kind: 'remove', element_id: 'x' });
  const multi = mutationsToRealtimeOps([
    { kind: 'add', element: el('a') },
    { kind: 'update', elementId: 'b', patch: { opacity: 0.5 } },
    { kind: 'remove', elementId: 'c' },
  ]);
  assert.equal(multi.ops.kind, 'batch');
  assert.equal(multi.ops.ops.length, 3);
  assert.equal(multi.ops.ops[0].element_id, 'a');
  assert.equal(multi.ops.ops[1].element_id, 'b');
  assert.equal(multi.ops.ops[2].element_id, 'c');
});

test('mapRealtimeCode: 关键错误码映射与 fallbackAllowed', () => {
  assert.equal(mapRealtimeCode('ROOM_FULL').code, CODES.BLOCKED);
  assert.equal(mapRealtimeCode('ROOM_FULL').reason, 'realtime_room_full');
  assert.equal(mapRealtimeCode('FORBIDDEN').reason, 'realtime_forbidden');
  assert.equal(mapRealtimeCode('SUBACCOUNT_SESSION_REVOKED').code, CODES.NEEDS_LOGIN);
  const disabled = mapRealtimeCode('REALTIME_DISABLED');
  assert.equal(disabled.reason, 'realtime_disabled');
  assert.equal(disabled.fallbackAllowed, true);
  const unauth = mapRealtimeCode('UNAUTHORIZED');
  assert.equal(unauth.reason, 'realtime_unauthorized');
  assert.equal(unauth.fallbackAllowed, undefined);
  assert.equal(mapRealtimeCode('FLUSH_FAILED').code, CODES.UNKNOWN);
});

test('isGatewayHost: 生产网关注入 X-API-Key；本地/自定义地址不注入', () => {
  assert.equal(isGatewayHost('https://api.myreels.tv'), true);
  assert.equal(isGatewayHost('https://ws.myreels.ai'), true);
  assert.equal(isGatewayHost('http://127.0.0.1:5000'), false);
  assert.equal(isGatewayHost('https://api-platform.ai.rgsis.cn'), false);
});

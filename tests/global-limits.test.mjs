import test from 'node:test';
import assert from 'node:assert/strict';
import {
  acquireGlobalSlots,
  adoptGlobalLeases,
  consumeGlobalSlot,
  globalLimitFacts,
  globalLimitForConfig,
  releaseGlobalReservation,
  releaseGlobalTasks,
  resetGlobalLimitsForTest,
  touchGlobalRun,
} from '../lib/core/global-limits.js';

test('全局并发：limit<=0 不限制，配置读取正确', () => {
  resetGlobalLimitsForTest();
  assert.equal(globalLimitForConfig({ globalVideoParallelism: 40 }, 'video'), 40);
  assert.equal(globalLimitForConfig({ globalImageParallelism: 100 }, 'image'), 100);
  assert.equal(globalLimitForConfig({}, 'video'), 0);
  const unlimited = acquireGlobalSlots('video', { runId: 'r1', desired: 5, limit: 0 });
  assert.equal(unlimited.unlimited, true);
  assert.equal(unlimited.granted, 5);
  assert.equal(unlimited.id, '');
});

test('全局并发：多会话按剩余槽位/公平配额发放租约，释放后回收', () => {
  resetGlobalLimitsForTest();
  const a = acquireGlobalSlots('video', { runId: 'run-a', desired: 20, limit: 20 });
  assert.equal(a.granted, 20);
  for (let i = 1; i <= 20; i += 1) consumeGlobalSlot(a.id, `a-${i}`);
  releaseGlobalReservation(a.id);
  assert.equal(globalLimitFacts('video').heldTotal, 20);

  // 第二个活跃会话加入：总容量已满，不能继续超额提交。
  const b = acquireGlobalSlots('video', { runId: 'run-b', desired: 20, limit: 20 });
  assert.equal(b.granted, 0);
  releaseGlobalReservation(b.id);

  // run-a 释放 12 个任务后：活跃会话各一半（10），run-a 已占 8 只能再拿 2，run-b 可拿剩余 10。
  releaseGlobalTasks(Array.from({ length: 12 }, (_, i) => `a-${i + 1}`));
  assert.equal(globalLimitFacts('video').heldTotal, 8);
  const a2 = acquireGlobalSlots('video', { runId: 'run-a', desired: 20, limit: 20 });
  assert.equal(a2.granted, 2);
  releaseGlobalReservation(a2.id);
  const b2 = acquireGlobalSlots('video', { runId: 'run-b', desired: 20, limit: 20 });
  assert.equal(b2.granted, 10);
  for (let i = 1; i <= 10; i += 1) consumeGlobalSlot(b2.id, `b-${i}`);
  releaseGlobalReservation(b2.id);
  assert.equal(globalLimitFacts('video').heldTotal, 18);
  releaseGlobalTasks(['b-1', 'b-2']);
  assert.equal(globalLimitFacts('video').heldTotal, 16);
});

test('全局并发：不同资源类型互不占用；adopt 让接手任务计入租约且不重复计数', () => {
  resetGlobalLimitsForTest();
  const img = acquireGlobalSlots('image', { runId: 'r1', desired: 3, limit: 10 });
  assert.equal(img.granted, 3);
  for (const id of ['i1', 'i2', 'i3']) consumeGlobalSlot(img.id, id);
  releaseGlobalReservation(img.id);
  const vid = acquireGlobalSlots('video', { runId: 'r1', desired: 4, limit: 10 });
  assert.equal(vid.granted, 4, '视频不受图片租约影响');
  releaseGlobalReservation(vid.id);
  adoptGlobalLeases('video', 'r2', ['old-1', 'old-2']);
  adoptGlobalLeases('video', 'r2', ['old-1']);
  assert.equal(globalLimitFacts('video').heldTotal, 2);
  assert.equal(globalLimitFacts('image').heldTotal, 3);
  touchGlobalRun('video', 'r2');
  releaseGlobalTasks(['old-1', 'old-2']);
  assert.equal(globalLimitFacts('video').heldTotal, 0);
  resetGlobalLimitsForTest();
});

test('全局并发：未消费的 reservation 也计入上限；活跃 reservation 期间不允许其它会话抢走本池容量', () => {
  resetGlobalLimitsForTest();
  const a = acquireGlobalSlots('video', { runId: 'A', desired: 20, limit: 40 });
  const b = acquireGlobalSlots('video', { runId: 'B', desired: 20, limit: 40 });
  assert.equal(a.granted + b.granted, 40);
  const c = acquireGlobalSlots('video', { runId: 'C', desired: 20, limit: 40 });
  assert.equal(c.granted, 0);
  releaseGlobalReservation(c.id);
  resetGlobalLimitsForTest();

  const a2 = acquireGlobalSlots('video', { runId: 'A', desired: 2, limit: 2 });
  assert.equal(a2.granted, 2);
  assert.equal(consumeGlobalSlot(a2.id, 'a1'), true);
  assert.equal(consumeGlobalSlot(a2.id, 'a2'), true);
  assert.equal(globalLimitFacts('video').heldTotal, 2, 'reservation 与其内部租约不能重复计数');
  assert.equal(consumeGlobalSlot(a2.id, 'a3'), false, 'reservation 容量用尽后不能继续补位');
  releaseGlobalTasks(['a3']); // 真实超额任务会被兜底租约跟踪，完成后释放
  releaseGlobalTasks(['a1']);
  const b2 = acquireGlobalSlots('video', { runId: 'B', desired: 2, limit: 2 });
  assert.equal(b2.granted, 1, 'A 释放一个任务后，B 可按公平配额接手空出的槽位');
  releaseGlobalReservation(b2.id);
  releaseGlobalReservation(a2.id);
  const c2 = acquireGlobalSlots('video', { runId: 'C', desired: 2, limit: 2 });
  assert.equal(c2.granted, 1, 'A 调用结束后只剩实际 inflight 租约占用，B/C 可接手空出的槽位');
  releaseGlobalReservation(c2.id);
  releaseGlobalTasks(['a2']);
  resetGlobalLimitsForTest();
});

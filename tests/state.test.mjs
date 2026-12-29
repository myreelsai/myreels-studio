import test from 'node:test';
import assert from 'node:assert/strict';
import { readRunState, writeRunState, updateRunState, statePath, migrateState, STATE_VERSION, acquireLock, releaseLock } from '../lib/core/state.js';
import { unlinkSync } from 'node:fs';

const RUN_ID = '__state_test__';

test('writeRunState: 原子写 + schemaVersion', () => {
  const file = writeRunState(RUN_ID, { projectId: 'p1', stage: 'ASSETS_DONE' });
  assert.equal(file, statePath(RUN_ID));
  const state = readRunState(RUN_ID);
  assert.equal(state.schemaVersion, STATE_VERSION);
  assert.equal(state.projectId, 'p1');
  try { unlinkSync(statePath(RUN_ID)); } catch { /* ignore */ }
});

test('readRunState: 不存在返回 null', () => {
  assert.equal(readRunState('__missing_run__'), null);
});

test('migrateState: v0 补版本号', () => {
  const migrated = migrateState({ projectId: 'p1' });
  assert.equal(migrated.schemaVersion, STATE_VERSION);
  assert.equal(migrated.migratedFrom, 0);
});

test('锁：互斥与释放', () => {
  const lock = acquireLock('__lock_test__', { retries: 1, intervalMs: 1 });
  assert.ok(lock);
  const second = acquireLock('__lock_test__', { retries: 1, intervalMs: 1 });
  assert.equal(second, '');
  releaseLock(lock);
  const third = acquireLock('__lock_test__', { retries: 1, intervalMs: 1 });
  assert.ok(third);
  releaseLock(third);
});

test('updateRunState: 持锁读取最新 state 再合并，不丢失其它并发写入', () => {
  writeRunState(RUN_ID, { projectId: 'p1', spentPoints: 0, candidateDraws: [] });
  const seen = [];
  const first = updateRunState(RUN_ID, (fresh) => {
    seen.push(Array.isArray(fresh.candidateDraws) ? fresh.candidateDraws.length : -1);
    return { ...fresh, spentPoints: Number(fresh.spentPoints || 0) + 2, candidateDraws: [...(fresh.candidateDraws || []), { taskId: 't1' }] };
  });
  assert.equal(first.spentPoints, 2);
  const second = updateRunState(RUN_ID, (fresh) => ({
    ...fresh,
    spentPoints: Number(fresh.spentPoints || 0) + 3,
    candidateDraws: [...(fresh.candidateDraws || []), { taskId: 't2' }],
  }));
  assert.equal(second.spentPoints, 5);
  const state = readRunState(RUN_ID);
  assert.equal(state.spentPoints, 5);
  assert.deepEqual(state.candidateDraws.map((row) => row.taskId), ['t1', 't2']);
  assert.equal(seen[0], 0);
  try { unlinkSync(statePath(RUN_ID)); } catch { /* ignore */ }
});

test('updateRunState: 不存在的 run 返回 null，不创建文件', () => {
  const missing = '__missing_update_run__';
  assert.equal(updateRunState(missing, (fresh) => ({ ...fresh })), null);
  assert.equal(readRunState(missing), null);
});

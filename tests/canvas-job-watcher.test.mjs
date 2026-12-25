import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeJob, readJob, deleteJobFile } from '../lib/canvas/store/job-store.js';
import { createCanvasJobWatcher, listActiveCanvasJobs } from '../lib/canvas/runtime/job-watcher.js';
import { registerCanvas } from '../lib/canvas/index.js';

function tmpRoot() {
  return mkdtempSync(join(tmpdir(), 'canvas-watcher-'));
}

function makeDeps(root, { config = {}, ownerKey = 'owner-1', token = 'tok', status = {} } = {}) {
  return {
    getCanvasRoot: () => root,
    getConfig: () => ({ enabled: true, writeEnabled: true, autoApplyCompletedJobs: true, autoApplyMaxAttempts: 3, ...config }),
    getAuthToken: async () => token,
    getAuthStatus: () => ({ ownerKey, ...status }),
    now: () => new Date().toISOString(),
  };
}

function jobOf(submitId, extra = {}) {
  return {
    schemaVersion: 1, submitId, operatorKey: 'owner-1', canvasId: 901, elementId: `el_${submitId}`,
    type: 'video', taskType: 'video', taskId: `task_${submitId}`, title: 'test',
    state: 'running', createdAt: '2026-12-25T01:00:00.000Z', updatedAt: '2026-12-25T01:00:00.000Z', ...extra,
  };
}

test('listActiveCanvasJobs: 只挑本操作者的 submitted/running/succeeded，忽略 applied/failed/submitting/无 taskId', () => {
  const root = tmpRoot();
  try {
    writeJob(root, 901, jobOf('j_running', { state: 'running', updatedAt: '2026-12-25T01:03:00.000Z' }));
    writeJob(root, 901, jobOf('j_succeeded', { state: 'succeeded', updatedAt: '2026-12-25T01:02:00.000Z' }));
    writeJob(root, 901, jobOf('j_submitted', { state: 'submitted', updatedAt: '2026-12-25T01:01:00.000Z' }));
    writeJob(root, 901, jobOf('j_applied', { state: 'applied' }));
    writeJob(root, 901, jobOf('j_failed', { state: 'failed' }));
    writeJob(root, 901, jobOf('j_submitting', { state: 'submitting' }));
    writeJob(root, 901, jobOf('j_other', { operatorKey: 'owner-2' }));
    writeJob(root, 902, jobOf('j_other_canvas', { canvasId: 902, taskId: '', state: 'running' }));

    const list = listActiveCanvasJobs(root, { operatorKey: 'owner-1' });
    assert.deepEqual(list.map((j) => j.submitId), ['j_running', 'j_succeeded', 'j_submitted']);
    assert.ok(list.every((j) => j.canvasId === 901));
    assert.deepEqual(listActiveCanvasJobs(root, { operatorKey: 'owner-2' }).map((j) => j.submitId), ['j_other']);
    assert.deepEqual(listActiveCanvasJobs(join(root, 'missing')), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('watcher: 待处理只同步状态，不 apply；完成即自动 apply_result 并停止后续轮询', async () => {
  const root = tmpRoot();
  try {
    writeJob(root, 901, jobOf('j1', { state: 'submitted' }));
    const applyCalls = [];
    let statusCall = 0;
    const runStatusFn = async (ctx) => {
      statusCall += 1;
      assert.equal(ctx.params.submitId, 'j1');
      assert.equal(ctx.params.allowRestFallback, true);
      if (statusCall === 1) return { isCompleted: false, failed: false, taskStatus: 'processing' };
      writeJob(root, 901, { ...readJob(root, 901, 'j1'), state: 'succeeded', taskStatus: 'completed' });
      return { isCompleted: true, failed: false, taskStatus: 'completed' };
    };
    const applyResultFn = async (ctx) => {
      applyCalls.push(ctx.params.submitId);
      writeJob(root, 901, { ...readJob(root, 901, 'j1'), state: 'applied', result: { ok: true } });
      return { elementId: 'el_j1', revision: 7, delivery: 'realtime' };
    };
    const watcher = createCanvasJobWatcher({ deps: makeDeps(root), runStatusFn, applyResultFn });
    const first = await watcher.tick();
    assert.equal(first.results[0].action, 'pending');
    assert.equal(applyCalls.length, 0);
    assert.equal(readJob(root, 901, 'j1').state, 'submitted');
    const second = await watcher.tick();
    assert.equal(second.results[0].action, 'applied');
    assert.deepEqual(applyCalls, ['j1']);
    assert.equal(readJob(root, 901, 'j1').state, 'applied');
    const third = await watcher.tick();
    assert.deepEqual(third.results, []);
    assert.equal(applyCalls.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('watcher: 自动回写失败记录 autoApplyAttempts/autoApplyError，重试上限后停止且可由 Agent 手动回写', async () => {
  const root = tmpRoot();
  try {
    writeJob(root, 901, jobOf('j2', { state: 'succeeded' }));
    let applyCalls = 0;
    const runStatusFn = async () => ({ isCompleted: true, failed: false, taskStatus: 'completed' });
    const applyResultFn = async () => { applyCalls += 1; throw new Error('temporary apply failure'); };
    const watcher = createCanvasJobWatcher({ deps: makeDeps(root, { config: { autoApplyMaxAttempts: 2 } }), runStatusFn, applyResultFn });
    const r1 = await watcher.tick();
    assert.equal(r1.results[0].action, 'apply_error');
    assert.equal(r1.results[0].attempts, 1);
    assert.equal(readJob(root, 901, 'j2').autoApplyAttempts, 1);
    assert.equal(readJob(root, 901, 'j2').autoApplyError, 'temporary apply failure');
    const r2 = await watcher.tick();
    assert.equal(r2.results[0].attempts, 2);
    const r3 = await watcher.tick();
    assert.deepEqual(r3.results, []);
    assert.equal(applyCalls, 2);
    assert.equal(readJob(root, 901, 'j2').state, 'succeeded'); // Agent can still inspect and apply manually
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('watcher: 回写报错时若 job 已被删除不复活；若已被并发回写为 applied 则按幂等成功处理', async () => {
  const root = tmpRoot();
  try {
    writeJob(root, 901, jobOf('j_deleted', { state: 'running' }));
    writeJob(root, 901, jobOf('j_raced', { state: 'running' }));
    const watcher = createCanvasJobWatcher({
      deps: makeDeps(root),
      runStatusFn: async () => ({ isCompleted: true, failed: false, taskStatus: 'completed' }),
      applyResultFn: async (ctx) => {
        const submitId = ctx.params.submitId;
        if (submitId === 'j_deleted') {
          deleteJobFile(root, 901, submitId);
          throw new Error('job vanished during apply');
        }
        writeJob(root, 901, { ...readJob(root, 901, submitId), state: 'applied' });
        throw new Error('late race error after another apply finished');
      },
    });
    const r = await watcher.tick();
    const deletedResult = r.results.find((x) => x.submitId === 'j_deleted');
    assert.equal(deletedResult.action, 'apply_error');
    assert.equal(readJob(root, 901, 'j_deleted'), null); // not resurrected
    const racedResult = r.results.find((x) => x.submitId === 'j_raced');
    assert.equal(racedResult.action, 'applied');
    assert.equal(racedResult.alreadyApplied, true);
    assert.equal(readJob(root, 901, 'j_raced').state, 'applied');
    assert.equal(readJob(root, 901, 'j_raced').autoApplyAttempts, undefined);
    assert.equal(readJob(root, 901, 'j_raced').autoApplyError, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('watcher: 任务失败时 applyResult 清理处理中并记录失败，不计入自动回写失败次数；多任务并行检查', async () => {
  const root = tmpRoot();
  try {
    writeJob(root, 901, jobOf('j_fail', { state: 'running' }));
    writeJob(root, 901, jobOf('j_ok', { state: 'running' }));
    writeJob(root, 902, jobOf('j_ok2', { state: 'running', canvasId: 902 }));
    let active = 0;
    let maxActive = 0;
    const applyCalls = [];
    const runStatusFn = async (ctx) => {
      active += 1; maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active -= 1;
      const submitId = ctx.params.submitId;
      return submitId === 'j_fail'
        ? { isCompleted: false, failed: true, taskStatus: 'failed' }
        : { isCompleted: true, failed: false, taskStatus: 'completed' };
    };
    const applyResultFn = async (ctx) => {
      applyCalls.push(ctx.params.submitId);
      const rootDir = root;
      const canvasId = ctx.params.canvasId;
      const current = readJob(rootDir, canvasId, ctx.params.submitId);
      if (ctx.params.submitId === 'j_fail') {
        writeJob(rootDir, canvasId, { ...current, state: 'failed', error: 'failed task' });
        throw new Error('任务失败（failed）：boom');
      }
      writeJob(rootDir, canvasId, { ...current, state: 'applied' });
      return { elementId: current.elementId, revision: 1, delivery: 'realtime' };
    };
    const watcher = createCanvasJobWatcher({ deps: makeDeps(root), runStatusFn, applyResultFn });
    const r = await watcher.tick();
    assert.equal(maxActive, 3); // all three active jobs are polled in parallel
    assert.deepEqual(applyCalls.sort(), ['j_fail', 'j_ok', 'j_ok2']);
    const failResult = r.results.find((x) => x.submitId === 'j_fail');
    assert.equal(failResult.action, 'task_failed');
    assert.equal(readJob(root, 901, 'j_fail').state, 'failed');
    assert.equal(readJob(root, 901, 'j_fail').autoApplyAttempts, undefined);
    assert.equal(readJob(root, 901, 'j_ok').state, 'applied');
    assert.equal(readJob(root, 902, 'j_ok2').state, 'applied');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('watcher: 配置关闭/未登录跳过；start/stop 幂等并清理定时器', async () => {
  const root = tmpRoot();
  try {
    writeJob(root, 901, jobOf('j3', { state: 'running' }));
    let calls = 0;
    const fns = { runStatusFn: async () => { calls += 1; return { isCompleted: false }; }, applyResultFn: async () => { calls += 1; } };
    const off = createCanvasJobWatcher({ deps: makeDeps(root, { config: { autoApplyCompletedJobs: false } }), ...fns });
    assert.equal((await off.tick()).skipped, 'disabled');
    const noAuth = createCanvasJobWatcher({ deps: makeDeps(root, { token: '' }), ...fns });
    assert.equal((await noAuth.tick()).skipped, 'not_logged_in');
    assert.equal(calls, 0);
    const watcher = createCanvasJobWatcher({ deps: makeDeps(root), ...fns });
    assert.equal(watcher.start(), true);
    assert.equal(watcher.start(), false);
    assert.equal(watcher.isRunning(), true);
    assert.equal(watcher.stop(), true);
    assert.equal(watcher.stop(), false);
    assert.equal(watcher.isRunning(), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('watcher: start 后无需手动 tick，定时器会独立轮询活跃任务；stop 后不再轮询', async () => {
  const root = tmpRoot();
  try {
    writeJob(root, 901, jobOf('j_timer', { state: 'running' }));
    let calls = 0;
    const watcher = createCanvasJobWatcher({
      deps: makeDeps(root),
      initialDelayMs: 10,
      runStatusFn: async () => { calls += 1; return { isCompleted: false, failed: false, taskStatus: 'processing' }; },
      applyResultFn: async () => { throw new Error('should not apply while pending'); },
    });
    assert.equal(watcher.start(), true);
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.ok(calls >= 1, `expected background timer to tick, got ${calls}`);
    watcher.stop();
    const afterStop = calls;
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(calls, afterStop);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('watcher: 获取登录令牌这一异步阶段也受 ticking 保护，并发 tick 不会重复处理同一批任务', async () => {
  const root = tmpRoot();
  try {
    writeJob(root, 901, jobOf('j_busy', { state: 'running' }));
    const base = makeDeps(root);
    let releaseToken;
    const deps = {
      ...base,
      getAuthToken: () => new Promise((resolve) => { releaseToken = resolve; }),
    };
    let statusCalls = 0;
    const watcher = createCanvasJobWatcher({
      deps,
      runStatusFn: async () => { statusCalls += 1; return { isCompleted: false, failed: false, taskStatus: 'processing' }; },
      applyResultFn: async () => { throw new Error('should not apply'); },
    });
    const first = watcher.tick();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(typeof releaseToken, 'function');
    const second = await watcher.tick();
    assert.equal(second.skipped, 'busy');
    assert.equal(statusCalls, 0);
    releaseToken('tok');
    const done = await first;
    assert.equal(done.results[0].action, 'pending');
    assert.equal(statusCalls, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('registerCanvas: 默认启动后台 watcher 并在 dispose 时停止；配置关闭时不启动', () => {
  const sctx = { tools: { register: () => () => {} } };
  const handle = registerCanvas({
    sctx,
    config: { canvas: { enabled: true, writeEnabled: true, autoApplyCompletedJobs: true, autoApplyIntervalMs: 15000, autoApplyInitialDelayMs: 1500 } },
  });
  try {
    assert.equal(handle.watcher?.isRunning(), true);
  } finally {
    handle.dispose();
  }
  assert.equal(handle.watcher.isRunning(), false);

  const off = registerCanvas({
    sctx,
    config: { canvas: { enabled: true, writeEnabled: true, autoApplyCompletedJobs: false } },
  });
  try {
    assert.equal(off.watcher, null);
  } finally {
    off.dispose();
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { runRollingPool } from '../lib/story/pool.js';

const noSleep = async () => {};
const itemsOf = (n) => Array.from({ length: n }, (_, i) => ({ id: `s${i + 1}` }));

test('滚动池始终保持并发上限并补位', async () => {
  const submitted = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const completionOrder = [];
  const running = [];

  const result = await runRollingPool({
    items: itemsOf(5),
    slots: 2,
    submit: async ([item]) => {
      const taskId = `t${item.id}`;
      submitted.push(taskId);
      running.push(taskId);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return [{ taskId, itemId: item.id }];
    },
    poll: async (ids) => {
      const done = running.shift();
      inFlight -= 1;
      completionOrder.push(done);
      return new Map(ids.map((id) => [id, id === done ? 'completed' : 'running']));
    },
    intervalMs: 0,
    sleep: noSleep,
  });

  assert.equal(result.stop, '');
  assert.equal(result.settled.length, 5);
  assert.equal(result.submitted, 5);
  assert.equal(result.pending, 0);
  assert.equal(result.inflight.length, 0);
  assert.equal(maxInFlight, 2);
  assert.deepEqual(completionOrder, ['ts1', 'ts2', 'ts3', 'ts4', 'ts5']);
  assert.deepEqual(submitted, ['ts1', 'ts2', 'ts3', 'ts4', 'ts5']);
});

test('submitOnly: 填满槽位后立即返回，不调用 poll；任务留在 inflight 供下次接手', async () => {
  let polls = 0;
  const submitted = [];
  const result = await runRollingPool({
    items: itemsOf(5),
    slots: 2,
    submitOnly: true,
    submit: async ([item]) => {
      const taskId = `t-${item.id}`;
      submitted.push(taskId);
      return [{ taskId, itemId: item.id }];
    },
    poll: async () => {
      polls += 1;
      return new Map();
    },
    sleep: noSleep,
  });
  assert.equal(result.stop, 'submitted');
  assert.equal(result.submitted, 2);
  assert.equal(result.pending, 3);
  assert.equal(result.inflight.length, 2);
  assert.equal(result.settled.length, 0);
  assert.equal(polls, 0, 'submitOnly 不应阻塞等下一次轮询');
  assert.deepEqual(submitted, ['t-s1', 't-s2']);
});

test('完成一个后先补位，再进入下一轮 poll', async () => {
  const timeline = [];
  const running = [];
  await runRollingPool({
    items: itemsOf(3),
    slots: 2,
    submit: async ([item]) => {
      timeline.push(`submit:${item.id}`);
      const taskId = `t${item.id}`;
      running.push({ taskId, itemId: item.id });
      return [{ taskId, itemId: item.id }];
    },
    poll: async (ids) => {
      const next = running.shift();
      timeline.push(`poll:done=${next.itemId}`);
      return new Map(ids.map((id) => [id, id === next.taskId ? 'completed' : 'running']));
    },
    intervalMs: 0,
    sleep: noSleep,
  });
  assert.deepEqual(timeline, [
    'submit:s1', 'submit:s2',
    'poll:done=s1',
    'submit:s3',
    'poll:done=s2',
    'poll:done=s3',
  ]);
});

test('提交失败时停止补位，但已在跑的任务仍收尾', async () => {
  let calls = 0;
  const result = await runRollingPool({
    items: itemsOf(3),
    slots: 2,
    submit: async () => {
      calls += 1;
      return calls === 1 ? [{ taskId: 't1', itemId: 's1' }] : [];
    },
    poll: async (ids) => new Map(ids.map((id) => [id, 'completed'])),
    intervalMs: 0,
    sleep: noSleep,
  });
  assert.equal(result.stop, 'submit-failed');
  assert.equal(result.settled.length, 1);
  assert.equal(result.pending, 2);
  assert.equal(result.inflight.length, 0);
});

test('超时返回在跑与待提交数量', async () => {
  let tick = 0;
  const result = await runRollingPool({
    items: itemsOf(5),
    slots: 2,
    submit: async ([item]) => [{ taskId: `t${item.id}`, itemId: item.id }],
    poll: async (ids) => new Map(ids.map((id) => [id, 'processing'])),
    intervalMs: 10,
    now: () => (tick += 100),
    deadline: 150,
    sleep: noSleep,
  });
  assert.equal(result.stop, 'timeout');
  assert.equal(result.inflight.length, 2);
  assert.equal(result.pending, 3);
});

test('单个任务回写失败不影响整体', async () => {
  const running = ['t1', 't2'];
  const result = await runRollingPool({
    items: itemsOf(2),
    slots: 2,
    submit: async ([item]) => [{ taskId: `t${item.id.slice(1)}`, itemId: item.id }],
    poll: async (ids) => {
      const done = running.shift();
      return new Map(ids.map((id) => [id, id === done ? 'completed' : 'running']));
    },
    onSettled: async (done) => {
      if (done.taskId === 't1') throw new Error('write failed');
    },
    intervalMs: 0,
    sleep: noSleep,
  });
  assert.equal(result.settled.length, 2);
  assert.equal(result.stop, '');
});

test('可接手上一轮在跑的任务：占并发名额、先轮询旧任务再补位', async () => {
  const timeline = [];
  const running = new Map([['t1', true], ['t2', true]]);
  const result = await runRollingPool({
    items: itemsOf(2), // s1, s2：本轮待提交
    slots: 2,
    inflight: [{ taskId: 't1', itemId: 'old1', shotId: 'old1' }, { taskId: 't2', itemId: 'old2', shotId: 'old2' }],
    submit: async ([item]) => {
      timeline.push(`submit:${item.id}`);
      const taskId = `t-${item.id}`;
      running.set(taskId, true);
      return [{ taskId, itemId: item.id, shotId: item.id }];
    },
    poll: async (ids) => {
      timeline.push(`poll:${ids.join(',')}`);
      // 先完成一个旧任务腾出名额，再完成另一个旧任务，最后补位的新任务陆续完成。
      const order = ['t1', 't2', 't-s1', 't-s2'];
      for (const id of order) {
        if (running.get(id) && running.get(id) === true) {
          running.set(id, false);
          return new Map(ids.map((x) => [x, x === id ? 'completed' : 'running']));
        }
      }
      return new Map(ids.map((x) => [x, 'running']));
    },
    intervalMs: 0,
    sleep: noSleep,
  });
  assert.equal(result.stop, '');
  assert.equal(result.submitted, 2);
  assert.deepEqual(result.settled.map((x) => x.itemId), ['old1', 'old2', 's1', 's2']);
  // 两个旧任务还在跑时没有名额，不应提前提交新任务。
  assert.equal(timeline.indexOf('poll:t1,t2'), 0);
  assert.ok(timeline.indexOf('submit:s1') > timeline.indexOf('poll:t1,t2'));
});

test('超时返回后可带着 inflight 再次调用续查并完成', async () => {
  const clock = { t: 0 };
  const states = new Map([['t1', 'running']]);
  const first = await runRollingPool({
    items: itemsOf(1), // s1
    slots: 1,
    inflight: [{ taskId: 't1', itemId: 'old', shotId: 'old' }],
    submit: async ([item]) => [{ taskId: `t-${item.id}`, itemId: item.id }],
    poll: async (ids) => new Map(ids.map((id) => [id, states.get(id) || 'running'])),
    onSettled: async () => {},
    intervalMs: 10000,
    now: () => clock.t,
    sleep: async (ms) => { clock.t += ms; },
    deadline: 15000,
  });
  assert.equal(first.stop, 'timeout');
  assert.equal(first.submitted, 0);
  assert.equal(first.inflight.length, 1);
  assert.equal(first.inflight[0].taskId, 't1');
  assert.equal(first.pending, 1);

  // 下一轮：接手 t1（平台已跑完），再补位提交 s1。
  states.set('t1', 'completed');
  const second = await runRollingPool({
    items: itemsOf(1),
    slots: 1,
    inflight: first.inflight,
    submit: async ([item]) => {
      states.set(`t-${item.id}`, 'completed');
      return [{ taskId: `t-${item.id}`, itemId: item.id }];
    },
    poll: async (ids) => new Map(ids.map((id) => [id, states.get(id) || 'running'])),
    onSettled: async () => {},
    intervalMs: 0,
    sleep: noSleep,
  });
  assert.equal(second.stop, '');
  assert.equal(second.submitted, 1);
  assert.equal(second.settled.length, 2);
  assert.deepEqual(second.settled.map((x) => x.taskId), ['t1', 't-s1']);
  assert.equal(second.inflight.length, 0);
});

test('并发 10 个时有 2 个完成：当场补位 2 个，不等剩余 8 个完成', async () => {
  const submitted = [];
  const running = new Set();
  let pollRound = 0;
  const result = await runRollingPool({
    items: itemsOf(12), // s1..s12
    slots: 10,
    submit: async ([item]) => {
      const taskId = `t-${item.id}`;
      submitted.push(taskId);
      running.add(taskId);
      return [{ taskId, itemId: item.id, shotId: item.id }];
    },
    poll: async (ids) => {
      pollRound += 1;
      if (pollRound === 1) {
        assert.equal(ids.length, 10);
        assert.equal(submitted.length, 10);
        assert.equal(submitted.includes('t-s11'), false);
        return new Map(ids.map((id) => [id, 'running']));
      }
      if (pollRound === 2) {
        // 两个先完成，其余 8 个仍在跑
        for (const id of ['t-s1', 't-s2']) running.delete(id);
        return new Map(ids.map((id) => [id, running.has(id) ? 'running' : 'completed']));
      }
      if (pollRound === 3) {
        // 还没等其余 8 个完成，下一轮 poll 已经带着补位的 2 个新任务，并发仍是 10
        assert.equal(ids.length, 10);
        assert.ok(ids.includes('t-s11') && ids.includes('t-s12'), `ids=${ids.join(',')}`);
        for (const id of [...running]) running.delete(id);
        return new Map(ids.map((id) => [id, 'completed']));
      }
      return new Map(ids.map((id) => [id, running.has(id) ? 'running' : 'completed']));
    },
    intervalMs: 0,
    sleep: noSleep,
  });
  assert.equal(result.stop, '');
  assert.equal(result.submitted, 12);
  assert.equal(result.settled.length, 12);
});

test('slots=0 时只接手收尾 inflight、不提交新任务', async () => {
  let submitCalls = 0;
  const result = await runRollingPool({
    items: itemsOf(2),
    slots: 0,
    inflight: [{ taskId: 't-old', shotId: 'old' }],
    submit: async () => { submitCalls += 1; return [{ taskId: 'should-not' }]; },
    poll: async (ids) => new Map(ids.map((id) => [id, 'completed'])),
    onSettled: async () => {},
    intervalMs: 0,
    sleep: noSleep,
  });
  assert.equal(result.stop, '');
  assert.equal(submitCalls, 0);
  assert.equal(result.submitted, 0);
  assert.equal(result.pending, 2);
  assert.deepEqual(result.settled.map((x) => x.taskId), ['t-old']);
  assert.equal(result.inflight.length, 0);
});

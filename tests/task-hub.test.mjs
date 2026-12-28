import test from 'node:test';
import assert from 'node:assert/strict';
import { hubFor, resetTaskHubs } from '../lib/story/task-hub.js';

function sseResponse(blocks) {
  const text = blocks.map((b) => `data: ${JSON.stringify(b)}\n\n`).join('');
  const bytes = new TextEncoder().encode(text);
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

test('task hub 用一条聚合 SSE 订阅多个任务并按 taskId 分发终态', async () => {
  resetTaskHubs();
  const prev = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), body: JSON.parse(String(init.body || '{}')) });
    return sseResponse([
      { type: 'connected' },
      { type: 'connected', taskIds: ['t1', 't2'], count: 2 },
      { type: 'connected', taskId: 't1', status: 'processing', progress: 10 },
      { taskId: 't2', status: 'completed', resultUrls: [{ url: 'https://x/2.mp4' }] },
      { taskId: 't1', type: 'webhook_completed', status: 'completed', resultUrls: [{ url: 'https://x/1.mp4' }] },
      { type: 'heartbeat' },
      { type: 'done' },
    ]);
  };
  try {
    const hub = hubFor('https://api.test', 'token-a');
    const result = await hub.wait(['t1', 't2'], { timeoutMs: 2000 });
    assert.equal(result.get('t1'), 'completed');
    assert.equal(result.get('t2'), 'completed');
    assert.equal(calls.length, 1, '多个任务只能建立一条 SSE 请求');
    assert.equal(calls[0].url, 'https://api.test/api/v1/tasks/stream');
    assert.deepEqual(calls[0].body.taskIds.sort(), ['t1', 't2']);
  } finally {
    resetTaskHubs();
    globalThis.fetch = prev;
  }
});

test('task hub 把失败/取消事件映射为终态并支持重复轮询命中缓存', async () => {
  resetTaskHubs();
  const prev = globalThis.fetch;
  let count = 0;
  globalThis.fetch = async () => {
    count += 1;
    return sseResponse([
      { taskId: 'a', type: 'failed', errorMessage: 'boom' },
      { taskId: 'b', status: 'cancelled' },
      { taskId: 'c', status: 'processing' },
    ]);
  };
  try {
    const hub = hubFor('https://api.test', 'token-b');
    const first = await hub.poll(['a', 'b', 'c'], { waitMs: 1000 });
    assert.equal(first.get('a'), 'failed');
    assert.equal(first.get('b'), 'cancelled');
    assert.equal(first.get('c'), 'processing');
    const before = count;
    const second = await hub.poll(['a', 'b'], { waitMs: 10 });
    assert.equal(second.get('a'), 'failed');
    assert.equal(second.get('b'), 'cancelled');
    assert.equal(count, before, '已缓存终态不应触发额外状态请求');
  } finally {
    resetTaskHubs();
    globalThis.fetch = prev;
  }
});

test('task hub SSE 失败时返回降级信号，让调用方走 HTTP 轮询', async () => {
  resetTaskHubs();
  const prev = globalThis.fetch;
  globalThis.fetch = async () => new Response('bad gateway', { status: 503 });
  try {
    const hub = hubFor('https://api.test', 'token-c');
    const result = await hub.poll(['x'], { waitMs: 2000 });
    assert.equal(result, null, 'SSE 不可用时应通知调用方降级');
  } finally {
    resetTaskHubs();
    globalThis.fetch = prev;
  }
});

test('task hub 在滚动池新增任务后会重新订阅新的 taskIds', async () => {
  resetTaskHubs();
  const prev = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    const id = calls === 1 ? 'old-1' : 'new-2';
    return sseResponse([{ type: 'connected', taskId: id, status: 'completed', resultUrls: [{ url: 'https://x/' + id + '.mp4' }] }]);
  };
  try {
    const hub = hubFor('https://api.test', 'token-d');
    const first = await hub.wait(['old-1'], { timeoutMs: 1000 });
    assert.equal(first.get('old-1'), 'completed');
    const second = await hub.wait(['new-2'], { timeoutMs: 1500 });
    assert.equal(second.get('new-2'), 'completed');
    assert.equal(calls >= 2, true, '新增 taskId 必须触发重新订阅');
  } finally {
    resetTaskHubs();
    globalThis.fetch = prev;
  }
});

test('task hub 不把缺少结果文件的 completed 提前当成终态，等待 webhook_completed', async () => {
  resetTaskHubs();
  const prev = globalThis.fetch;
  globalThis.fetch = async () => {
    const encoder = new TextEncoder();
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'completed', taskId: 'slow', status: 'completed' })}\n\n`));
        setTimeout(() => {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'webhook_completed', taskId: 'slow', status: 'completed', resultUrls: [{ url: 'https://x/slow.mp4' }] })}\n\n`));
          controller.close();
        }, 100);
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  try {
    const hub = hubFor('https://api.test', 'token-e');
    const early = await hub.poll(['slow'], { waitMs: 20 });
    assert.equal(early.get('slow'), 'processing', '上游 completed 但无结果文件时不能提前完成');
    const final = await hub.wait(['slow'], { timeoutMs: 1000 });
    assert.equal(final.get('slow'), 'completed');
  } finally {
    resetTaskHubs();
    globalThis.fetch = prev;
  }
});

test('task hub connected 快照缺少结果文件信息时用一次 HTTP 状态查询确认', async () => {
  resetTaskHubs();
  const prev = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET' });
    if (String(url).endsWith('/api/v1/tasks/stream')) {
      return sseResponse([{ type: 'connected', taskId: 'snap-1', status: 'completed' }]);
    }
    return new Response(JSON.stringify({ success: true, data: { status: 'completed', resultUrls: [{ url: 'https://x/snap.mp4' }] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  try {
    const hub = hubFor('https://api.test', 'token-f');
    const result = await hub.wait(['snap-1'], { timeoutMs: 1500 });
    assert.equal(result.get('snap-1'), 'completed');
    assert.ok(calls.some((c) => c.method === 'POST' && c.url.endsWith('/tasks/stream')));
    assert.ok(calls.some((c) => c.method === 'GET' && c.url.endsWith('/tasks/snap-1')));
  } finally {
    resetTaskHubs();
    globalThis.fetch = prev;
  }
});

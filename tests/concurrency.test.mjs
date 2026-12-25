import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mapConcurrent } from '../lib/core/util.js';
import { fetchToolsListCached, fetchVariantsByAsset, lookupRunStatus } from '../lib/story/client.js';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function sendJson(res, body, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function withServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(base);
  } finally {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

test('mapConcurrent: 结果顺序与输入一致且并发有上限', async () => {
  const items = [1, 2, 3, 4, 5, 6, 7];
  let active = 0;
  let maxActive = 0;
  const out = await mapConcurrent(items, 3, async (n) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await delay((8 - n) * 3);
    active -= 1;
    return n * n;
  });
  assert.deepEqual(out, items.map((n) => n * n));
  assert.ok(maxActive <= 3, `maxActive=${maxActive}`);
  assert.ok(maxActive >= 2, `maxActive=${maxActive}`);
  assert.deepEqual(await mapConcurrent([], 4, async () => 1), []);
  assert.deepEqual(await mapConcurrent([1, 2], 0, async (n) => n), [1, 2]);
});

test('mapConcurrent: worker 异常会向上传播', async () => {
  await assert.rejects(
    () => mapConcurrent([1, 2, 3], 2, async (n) => {
      if (n === 2) throw new Error('boom');
      return n;
    }),
    /boom/,
  );
});

test('fetchVariantsByAsset: 并发行拉取且映射不串', async () => {
  let active = 0;
  let maxActive = 0;
  let calls = 0;
  await withServer(async (req, res) => {
    const m = req.url.match(/^\/api\/v1\/story-assets\/([^/?]+)\/variants/);
    if (!m) { sendJson(res, { error: 'not found' }, 404); return; }
    calls += 1;
    active += 1;
    maxActive = Math.max(maxActive, active);
    await delay(20);
    active -= 1;
    sendJson(res, { data: { items: [{ id: `v-${m[1]}` }] } });
  }, async (base) => {
    const assets = Array.from({ length: 9 }, (_, i) => ({ id: `a${i}` }));
    const map = await fetchVariantsByAsset(base, 'tok', assets, { concurrency: 3 });
    assert.equal(calls, 9);
    assert.ok(maxActive <= 3, `maxActive=${maxActive}`);
    assert.ok(maxActive >= 2, `maxActive=${maxActive}`);
    for (const asset of assets) {
      assert.equal(map.get(asset.id)[0].id, `v-${asset.id}`);
    }
  });
});

test('fetchToolsListCached: 短缓存命中且不同 limit 分开缓存', async () => {
  let calls = 0;
  await withServer((req, res) => {
    calls += 1;
    sendJson(res, { data: { items: [{ slug: `t${calls}` }] } });
  }, async (base) => {
    const first = await fetchToolsListCached(base, 'tok-cache-1', 400);
    const second = await fetchToolsListCached(base, 'tok-cache-1', 400);
    const third = await fetchToolsListCached(base, 'tok-cache-1', 500);
    assert.equal(calls, 2);
    assert.equal(first.json.data.items[0].slug, 't1');
    assert.equal(second.json.data.items[0].slug, 't1');
    assert.equal(third.json.data.items[0].slug, 't2');
  });
});

test('lookupRunStatus: 资产/分镜并行拉取并按接口口径汇总', async () => {
  await withServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    if (u.pathname === '/api/v1/tasks/task-1') return sendJson(res, { data: { status: 'completed', progress: 100 } });
    if (u.pathname === '/api/v1/story-projects/p1/episodes') {
      return sendJson(res, { data: { items: [{ id: 'ep1', episodeNo: 1, scriptAnalysisStatus: 'completed' }] } });
    }
    if (u.pathname === '/api/v1/story-projects/p1/assets') {
      return sendJson(res, { data: { items: [{ id: 'a1' }, { id: 'a2' }] } });
    }
    if (u.pathname === '/api/v1/story-assets/a1/variants') {
      return sendJson(res, { data: { items: [{ id: 'v1', imageUrl: 'u1' }] } });
    }
    if (u.pathname === '/api/v1/story-assets/a2/variants') {
      return sendJson(res, { data: { items: [{ id: 'v2' }, { id: 'v3' }] } });
    }
    if (u.pathname === '/api/v1/story-episodes/ep1/shots') {
      return sendJson(res, {
        data: {
          items: [
            { id: 's1', outputs: { latestVideo: { status: 'completed', url: 'x' } } },
            { id: 's2', outputs: {} },
          ],
        },
      });
    }
    return sendJson(res, { error: 'not found', path: u.pathname }, 404);
  }, async (base) => {
    const status = await lookupRunStatus(base, 'tok', { taskId: 'task-1', projectId: 'p1', episodeNo: 1 });
    assert.equal(status.stage, 'ANALYSIS_DONE');
    assert.equal(status.analysisStatus, 'completed');
    assert.equal(status.progress, 100);
    assert.equal(status.episodeStatus, 'completed');
    assert.equal(status.assetsCount, 2);
    assert.equal(status.assetsWithImage, 1);
    assert.equal(status.assetsGeneratable, 2);
    assert.equal(status.shotsCount, 2);
    assert.equal(status.videoCount, 1);
  });
});

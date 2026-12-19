import test from 'node:test';
import assert from 'node:assert/strict';
import { httpJsonPaged } from '../lib/core/http.js';

/** 用桩替换 fetch，模拟服务端分页（limit 上限 100，带 hasMore）。 */
function mockPages(pages, { cap = 100 } = {}) {
  const calls = [];
  globalThis.fetch = async (url) => {
    const u = new URL(String(url));
    const page = Number(u.searchParams.get('page') || 1);
    const limit = Math.min(Number(u.searchParams.get('limit') || 20), cap);
    calls.push({ page, limit });
    const all = pages;
    const start = (page - 1) * limit;
    const items = all.slice(start, start + limit);
    const body = {
      data: {
        items,
        pagination: {
          page,
          limit,
          total: all.length,
          totalPages: Math.max(1, Math.ceil(all.length / limit)),
          hasMore: start + items.length < all.length,
        },
      },
    };
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify(body),
    };
  };
  return calls;
}

test('objectKeyOfMediaUrl：取 private/ 之后完整路径，避免只认文件名', async () => {
  const { objectKeyOfMediaUrl } = await import('../lib/story/client.js');
  assert.equal(
    objectKeyOfMediaUrl('https://image.myreels.tv/private/100081/story_asset_variants_generate.png?token=x'),
    'private/100081/story_asset_variants_generate.png',
  );
  assert.equal(objectKeyOfMediaUrl('private/100081/a/b.png'), 'private/100081/a/b.png');
  assert.equal(objectKeyOfMediaUrl('https://x/y/p.png'), 'y/p.png');
});

test('resolveUserFileIdByUrl：同名文件多个时不猜，返回空', async () => {
  const { resolveUserFileIdByUrl } = await import('../lib/story/client.js');
  const items = [
    { id: 1, r2_object_key: 'private/100081/story_asset_variants_generate.png' },
    { id: 2, r2_object_key: 'private/100082/story_asset_variants_generate.png' },
  ];
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ data: { items } }) });
  const hit = await resolveUserFileIdByUrl('http://x', 't', 'private/100081/story_asset_variants_generate.png', '', {});
  assert.equal(hit, '1');
  // 完整 key 对不上、只剩同名 → 不能跨项目猜
  const ambiguous = await resolveUserFileIdByUrl('http://x', 't', 'https://h/private/100099/story_asset_variants_generate.png', '', {});
  assert.equal(ambiguous, '');
});

test('httpJsonPaged：逐页取全（111 条 → 2 页）', async () => {
  const all = Array.from({ length: 111 }, (_, i) => ({ id: `a${i}` }));
  const calls = mockPages(all);
  const r = await httpJsonPaged('http://x/api/v1/story-projects/p/assets?page=1&limit=100', { token: 't' });
  assert.equal(r.json.data.items.length, 111);
  assert.deepEqual(r.json.data.pagination, { total: 111, fetched: 111, truncated: false });
  assert.deepEqual(calls.map((c) => c.page), [1, 2]);
  assert.ok(calls.every((c) => c.limit === 100));
});

test('httpJsonPaged：单页且 hasMore=false 时只请求一次', async () => {
  const all = Array.from({ length: 8 }, (_, i) => ({ id: `s${i}` }));
  const calls = mockPages(all);
  const r = await httpJsonPaged('http://x/api/v1/story-episodes/e/shots', { token: 't' });
  assert.equal(r.json.data.items.length, 8);
  assert.equal(calls.length, 1);
  assert.equal(r.json.data.pagination.truncated, false);
});

test('httpJsonPaged：41 条分镜（limit 100 一页取完，不再按默认 20 截断）', async () => {
  const all = Array.from({ length: 41 }, (_, i) => ({ shotNo: i + 1 }));
  const calls = mockPages(all);
  const r = await httpJsonPaged('http://x/api/v1/story-episodes/e/shots', { token: 't' });
  assert.equal(r.json.data.items.length, 41);
  assert.equal(r.json.data.pagination.total, 41);
  assert.equal(calls.length, 1);
});

test('httpJsonPaged：空列表返回空数组且不 panic', async () => {
  mockPages([]);
  const r = await httpJsonPaged('http://x/api/v1/story-projects/p/assets', { token: 't' });
  assert.deepEqual(r.json.data.items, []);
  assert.equal(r.json.data.pagination.total, 0);
});

test('httpJsonPaged：maxPages 保护生效（不会无限翻页）', async () => {
  // 服务端永远返回 hasMore=true
  let n = 0;
  globalThis.fetch = async () => {
    n += 1;
    const body = {
      data: {
        items: [{ id: `x${n}` }],
        pagination: { page: n, limit: 100, total: 9999, totalPages: 9999, hasMore: true },
      },
    };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const r = await httpJsonPaged('http://x/api/v1/story-projects/p/assets', { token: 't', maxPages: 3 });
  assert.equal(n, 3);
  assert.equal(r.json.data.items.length, 3);
  assert.equal(r.json.data.pagination.truncated, true);
});
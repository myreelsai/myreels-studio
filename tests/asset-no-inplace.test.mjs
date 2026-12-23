import test from 'node:test';
import assert from 'node:assert/strict';
import { applyCandidateImage } from '../lib/story/apply-candidate.js';

const BASE = 'https://fake.local';
const jsonRes = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });

function stubFetch(handler) {
  const calls = [];
  const prev = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    const method = String(init.method || 'GET').toUpperCase();
    const body = init.body ? JSON.parse(init.body) : null;
    const call = { method, path: u.pathname, body };
    calls.push(call);
    return handler(call, calls);
  };
  return { calls, restore: () => { globalThis.fetch = prev; } };
}

const assetOf = (url = 'https://img/old.png', fileId = 7) => ({ id: 'a1', name: '资产A', description: '描述', referenceImageUrl: url, referenceUserFileId: fileId });

test('主图：旧图归档失败 → 中止覆盖，旧主图仍是当前主图', async () => {
  const stub = stubFetch((c) => {
    if (c.method === 'GET' && c.path === '/api/v1/story-assets/a1') return jsonRes(200, { success: true, data: assetOf() });
    if (c.method === 'GET' && c.path === '/api/v1/story-assets/a1/variants') return jsonRes(200, { success: true, data: { items: [] } });
    if (c.method === 'POST' && c.path === '/api/v1/story-assets/a1/variants') return jsonRes(500, { success: false });
    if (c.method === 'PUT' && c.path === '/api/v1/story-assets/a1') return jsonRes(200, { success: true, data: assetOf('https://img/new.png', 8) });
    return jsonRes(404, { success: false });
  });
  try {
    const r = await applyCandidateImage({ base: BASE, token: 't', storyProjectId: 'p1', assetId: 'a1', targetType: 'main', candidateId: 'cand1', imageUrl: 'https://img/new.png', userFileId: 8, taskId: 'task1' });
    assert.equal(r.ok, false);
    assert.match(r.blockers.join('；'), /旧主图归档失败/);
    assert.equal(stub.calls.some((c) => c.method === 'PUT'), false, '归档失败时绝不能写主图');
    assert.equal(stub.calls.some((c) => c.path.endsWith('/generated-results/sync')), false);
  } finally { stub.restore(); }
});

test('主图：先归档旧图成候选，再写入新图', async () => {
  let asset = assetOf();
  const stub = stubFetch((c) => {
    if (c.method === 'GET' && c.path === '/api/v1/story-assets/a1') return jsonRes(200, { success: true, data: asset });
    if (c.method === 'GET' && c.path === '/api/v1/story-assets/a1/variants') return jsonRes(200, { success: true, data: { items: [] } });
    if (c.method === 'POST' && c.path === '/api/v1/story-assets/a1/variants') return jsonRes(200, { success: true, data: { id: 'snap1' } });
    if (c.method === 'PUT' && c.path === '/api/v1/story-assets/a1') {
      asset = { ...asset, referenceImageUrl: c.body.referenceImageUrl, referenceUserFileId: c.body.referenceUserFileId };
      return jsonRes(200, { success: true, data: asset });
    }
    return jsonRes(404, { success: false });
  });
  try {
    const r = await applyCandidateImage({ base: BASE, token: 't', storyProjectId: 'p1', assetId: 'a1', targetType: 'main', candidateId: 'cand1', imageUrl: 'https://img/new.png', userFileId: 8, taskId: 'task1' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.archivedCandidateId, 'snap1');
    const snapIdx = stub.calls.findIndex((c) => c.method === 'POST' && c.path === '/api/v1/story-assets/a1/variants');
    const putIdx = stub.calls.findIndex((c) => c.method === 'PUT' && c.path === '/api/v1/story-assets/a1');
    assert.ok(snapIdx >= 0 && putIdx > snapIdx, '必须先归档成候选，再覆盖主图');
    const snap = stub.calls[snapIdx].body;
    assert.equal(snap.variantType, 'asset_candidate');
    assert.equal(snap.imageUrl, 'https://img/old.png');
    assert.equal(snap.metadata.autoArchived, true);
    assert.equal(stub.calls[putIdx].body.referenceImageUrl, 'https://img/new.png');
  } finally { stub.restore(); }
});

test('主图：读不到当前主图 → 中止覆盖（不知道旧图就不覆盖）', async () => {
  const stub = stubFetch((c) => {
    if (c.method === 'GET' && c.path === '/api/v1/story-assets/a1') return jsonRes(404, { success: false });
    if (c.method === 'PUT') return jsonRes(200, { success: true, data: assetOf('https://img/new.png', 8) });
    return jsonRes(200, { success: true, data: { items: [] } });
  });
  try {
    const r = await applyCandidateImage({ base: BASE, token: 't', storyProjectId: 'p1', assetId: 'a1', targetType: 'main', candidateId: 'cand1', imageUrl: 'https://img/new.png', userFileId: 8, taskId: 'task1' });
    assert.equal(r.ok, false);
    assert.match(r.blockers.join('；'), /读取当前图失败|旧主图归档失败/);
    assert.equal(stub.calls.some((c) => c.method === 'PUT'), false);
  } finally { stub.restore(); }
});

test('变体：旧图归档失败 → 中止写回，不调用 sync', async () => {
  const variant = { id: 'v1', name: '造型A', variantType: 'costume', prompt: 'p', imageUrl: 'https://img/oldv.png', userFileId: 9 };
  const stub = stubFetch((c) => {
    if (c.method === 'GET' && c.path === '/api/v1/story-assets/a1/variants') return jsonRes(200, { success: true, data: { items: [variant] } });
    if (c.method === 'POST' && c.path === '/api/v1/story-assets/a1/variants') return jsonRes(500, { success: false });
    if (c.path.endsWith('/generated-results/sync')) return jsonRes(200, { success: true });
    if (c.method === 'POST' && c.path === '/api/v1/story-asset-variants/v1') return jsonRes(200, { success: true });
    return jsonRes(404, { success: false });
  });
  try {
    const r = await applyCandidateImage({
      base: BASE, token: 't', storyProjectId: 'p1', assetId: 'a1', targetType: 'variant', targetVariantId: 'v1',
      candidateId: 'cand1', candidateVariantType: 'variant_candidate', imageUrl: 'https://img/newv.png', userFileId: 8, taskId: 'task1',
      listVariants: async () => [variant],
    });
    assert.equal(r.ok, false);
    assert.match(r.blockers.join('；'), /旧图归档失败/);
    assert.equal(stub.calls.some((c) => c.path.endsWith('/generated-results/sync')), false, '归档失败时绝不能写回变体');
    assert.equal(stub.calls.some((c) => c.path === '/api/v1/story-asset-variants/v1'), false);
  } finally { stub.restore(); }
});

test('变体：先归档旧图成候选，再 sync 写回新图', async () => {
  let variant = { id: 'v1', name: '造型A', variantType: 'costume', prompt: 'p', imageUrl: 'https://img/oldv.png', userFileId: 9 };
  const stub = stubFetch((c) => {
    if (c.method === 'GET' && c.path === '/api/v1/story-assets/a1/variants') return jsonRes(200, { success: true, data: { items: [variant] } });
    if (c.method === 'POST' && c.path === '/api/v1/story-assets/a1/variants') return jsonRes(200, { success: true, data: { id: 'snapv' } });
    if (c.method === 'POST' && c.path === '/api/v1/story-workbench/generated-results/sync') {
      variant = { ...variant, imageUrl: 'https://img/newv.png', userFileId: 8 };
      return jsonRes(200, { success: true, data: { ok: true } });
    }
    if (c.method === 'POST' && c.path === '/api/v1/story-asset-variants/v1') return jsonRes(200, { success: true });
    return jsonRes(404, { success: false });
  });
  try {
    const r = await applyCandidateImage({
      base: BASE, token: 't', storyProjectId: 'p1', assetId: 'a1', targetType: 'variant', targetVariantId: 'v1',
      candidateId: 'cand1', candidateVariantType: 'variant_candidate', imageUrl: 'https://img/newv.png', userFileId: 8, taskId: 'task1',
      listVariants: async () => [variant],
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.archivedCandidateId, 'snapv');
    const snapIdx = stub.calls.findIndex((c) => c.method === 'POST' && c.path === '/api/v1/story-assets/a1/variants');
    const syncIdx = stub.calls.findIndex((c) => c.path === '/api/v1/story-workbench/generated-results/sync');
    assert.ok(snapIdx >= 0 && syncIdx > snapIdx, '必须先归档旧变体图，再 sync 写回新图');
    const snap = stub.calls[snapIdx].body;
    assert.equal(snap.variantType, 'variant_candidate');
    assert.equal(snap.imageUrl, 'https://img/oldv.png');
    assert.equal(snap.metadata.candidateForVariantId, 'v1');
    assert.equal(snap.metadata.autoArchived, true);
    assert.equal(stub.calls[syncIdx].body.variantId, 'v1', 'sync 必须指向目标变体，而不是候选 id');
    assert.equal(stub.calls[syncIdx].body.parentVariantId, 'cand1');
    assert.equal(stub.calls[syncIdx].body.storyAssetId, 'a1');
  } finally { stub.restore(); }
});

test('变体：sync 没写回目标变体时退回 patch，并带 status/thumbnailUrl', async () => {
  let variant = { id: 'v1', name: '造型A', variantType: 'costume', prompt: 'p', imageUrl: 'https://img/oldv.png', userFileId: 9 };
  const stub = stubFetch((c) => {
    if (c.method === 'GET' && c.path === '/api/v1/story-assets/a1/variants') return jsonRes(200, { success: true, data: { items: [variant] } });
    if (c.method === 'POST' && c.path === '/api/v1/story-assets/a1/variants') return jsonRes(200, { success: true, data: { id: 'snapv2' } });
    // sync 返回 200 但并没有更新目标变体（模拟平台忽略/写错目标）
    if (c.method === 'POST' && c.path === '/api/v1/story-workbench/generated-results/sync') return jsonRes(200, { success: true, data: { ok: true } });
    if (c.method === 'POST' && c.path === '/api/v1/story-asset-variants/v1') {
      variant = { ...variant, imageUrl: c.body.imageUrl, userFileId: c.body.userFileId ?? variant.userFileId };
      return jsonRes(200, { success: true, data: variant });
    }
    return jsonRes(404, { success: false });
  });
  try {
    const r = await applyCandidateImage({
      base: BASE, token: 't', storyProjectId: 'p1', assetId: 'a1', targetType: 'variant', targetVariantId: 'v1',
      candidateId: 'cand1', candidateVariantType: 'variant_candidate', imageUrl: 'https://img/newv.png', userFileId: 8, taskId: 'task1',
      listVariants: async () => [variant],
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    const patch = stub.calls.find((c) => c.method === 'POST' && c.path === '/api/v1/story-asset-variants/v1');
    assert.ok(patch, 'sync 没写回时必须走 patch');
    assert.equal(patch.body.status, 'completed');
    assert.equal(patch.body.thumbnailUrl, 'https://img/newv.png');
    assert.equal(patch.body.imageUrl, 'https://img/newv.png');
    assert.equal(patch.body.userFileId, 8);
    assert.equal(variant.imageUrl, 'https://img/newv.png');
  } finally { stub.restore(); }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import module from 'node:module';
import { applyCandidateImage } from '../lib/story/apply-candidate.js';

const BASE = 'https://fake.local';
const jsonRes = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });

const TEST_HOME = mkdtempSync(join(tmpdir(), 'myreels-asset-sync-'));
mkdirSync(join(TEST_HOME, '.dsh', 'storages', 'myreels-studio'), { recursive: true });
process.env.USERPROFILE = TEST_HOME;
process.env.HOME = TEST_HOME;
module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/dsh-tools') {
      return { url: 'data:text/javascript,export function defineTool(def){return def;}', shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
writeFileSync(join(TEST_HOME, '.dsh', 'storages', 'myreels-studio', 'auth.json'), JSON.stringify({
  accessToken: 'test-token', apiBaseUrl: BASE, loggedOut: false, updatedAt: new Date().toISOString(),
}), 'utf8');

const PROJECT_METADATA = {
  harnessSettingsRequired: false,
  defaultCharacterTemplateSlug: '1',
  defaultSceneTemplateSlug: '2',
  defaultItemTemplateSlug: '3',
  defaultCreatureTemplateSlug: '4',
  defaultCharacterRatio: '9:16',
  defaultSceneRatio: '16:9',
  defaultItemRatio: '1:1',
  defaultCreatureRatio: '16:9',
  imageModelSlug: 'img-1',
  canvasProjectId: 3301,
};
const IMAGE_TOOL = { id: 'tool-1', slug: 'img-1', serviceId: 'svc-1', modelName: 'img-model', name: '图片模型' };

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

test('主图：先 sync 资产主图引用，再 PUT 主图', async () => {
  let asset = assetOf();
  const stub = stubFetch((c) => {
    if (c.method === 'GET' && c.path === '/api/v1/story-assets/a1') return jsonRes(200, { success: true, data: asset });
    if (c.method === 'GET' && c.path === '/api/v1/story-assets/a1/variants') return jsonRes(200, { success: true, data: { items: [] } });
    if (c.method === 'POST' && c.path === '/api/v1/story-assets/a1/variants') return jsonRes(200, { success: true, data: { id: 'snap-main-sync' } });
    if (c.method === 'POST' && c.path === '/api/v1/story-workbench/generated-results/sync') return jsonRes(200, { success: true, data: { syncStatus: 'synced' } });
    if (c.method === 'PUT' && c.path === '/api/v1/story-assets/a1') {
      asset = { ...asset, referenceImageUrl: c.body.referenceImageUrl, referenceUserFileId: c.body.referenceUserFileId };
      return jsonRes(200, { success: true, data: asset });
    }
    return jsonRes(404, { success: false });
  });
  try {
    const r = await applyCandidateImage({
      base: BASE, token: 't', storyProjectId: 'p1', canvasProjectId: 3301, canvasProjectGroupId: 976,
      assetId: 'a1', targetType: 'main', candidateId: 'cand1',
      imageUrl: 'https://img/new.png', userFileId: 8, taskId: 'task1',
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.match(r.method, /sync/);
    const sync = stub.calls.find((c) => c.path === '/api/v1/story-workbench/generated-results/sync');
    assert.ok(sync, '主图写回必须调用 generated-results/sync');
    assert.equal(sync.body.targetType, 'asset');
    assert.equal(sync.body.assetId, 'a1');
    assert.equal(sync.body.storyAssetId, 'a1');
    assert.equal(sync.body.sourceRefType, 'story_asset');
    assert.equal(sync.body.sourceRefId, 'a1');
    assert.equal(sync.body.canvasProjectId, 3301);
    assert.equal(sync.body.canvasProjectGroupId, 976);
    assert.equal(sync.body.outputType, 'image');
    assert.equal(sync.body.url, 'https://img/new.png');
    assert.equal(sync.body.userFileId, 8);
    assert.equal(sync.body.idempotencyKey, 'p1:task1:a1:8');
    const syncIdx = stub.calls.findIndex((c) => c.path === '/api/v1/story-workbench/generated-results/sync');
    const putIdx = stub.calls.findIndex((c) => c.method === 'PUT' && c.path === '/api/v1/story-assets/a1');
    assert.ok(syncIdx >= 0 && putIdx > syncIdx, '必须先 sync 引用，再 PUT 主图');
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
      base: BASE, token: 't', storyProjectId: 'p1', canvasProjectId: 3301, canvasProjectGroupId: 976,
      assetId: 'a1', targetType: 'variant', targetVariantId: 'v1',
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
    assert.equal(stub.calls[syncIdx].body.sourceRefType, 'story_asset_variant');
    assert.equal(stub.calls[syncIdx].body.sourceRefId, 'v1');
    assert.equal(stub.calls[syncIdx].body.idempotencyKey, 'p1:task1:v1:8');
    assert.equal(stub.calls[syncIdx].body.canvasProjectId, 3301, 'sync 必须带 canvasProjectId，否则平台直接 400');
    assert.equal(stub.calls[syncIdx].body.canvasProjectGroupId, 976);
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

test('ensureAssetMainImage：主图生成完成后调用 generated-results/sync 写资产引用', async () => {
  const stub = stubFetch((c) => {
    if (c.method === 'POST' && c.path === '/api/v1/story-projects/p1/assets/generate-batch') {
      return jsonRes(200, { success: true, data: { items: [{ taskId: 't-main-1' }] } });
    }
    if (c.method === 'POST' && c.path === '/api/v1/tasks/stream') return jsonRes(404, { success: false });
    if (c.method === 'GET' && c.path === '/api/v1/tasks/t-main-1') {
      return jsonRes(200, { success: true, data: { status: 'completed' } });
    }
    if (c.method === 'POST' && c.path.includes('/wiki-prompts/')) {
      return jsonRes(200, { success: true, data: { items: [] } });
    }
    if (c.method === 'GET' && c.path === '/api/v1/story-assets/a1') {
      return jsonRes(200, { success: true, data: { id: 'a1', referenceImageUrl: 'https://img/main.png', referenceUserFileId: 'f-main-1' } });
    }
    if (c.method === 'POST' && c.path === '/api/v1/story-workbench/generated-results/sync') {
      return jsonRes(200, { success: true, data: { syncStatus: 'synced' } });
    }
    return jsonRes(404, { success: false });
  });
  try {
    const { ensureAssetMainImage } = await import('../lib/story/ensure-main.js');
    const r = await ensureAssetMainImage({
      base: BASE,
      token: 't',
      asset: { id: 'a1', assetType: 'character', name: '角色A' },
      metadata: { defaultCharacterTemplateSlug: '12345', canvasProjectId: 3301 },
      tool: { id: 'tool-1', serviceId: 'svc-1', modelName: 'img-model' },
      state: { projectId: 'p1', groupId: 976, settings: { aspect: '9:16' } },
    });
    assert.equal(r.url, 'https://img/main.png');
    const sync = stub.calls.find((c) => c.path === '/api/v1/story-workbench/generated-results/sync');
    assert.ok(sync, '主图生成完成后必须调用 generated-results/sync');
    assert.equal(sync.body.targetType, 'asset');
    assert.equal(sync.body.assetId, 'a1');
    assert.equal(sync.body.sourceRefType, 'story_asset');
    assert.equal(sync.body.sourceRefId, 'a1');
    assert.equal(sync.body.storyProjectId, 'p1');
    assert.equal(sync.body.canvasProjectId, 3301);
    assert.equal(sync.body.canvasProjectGroupId, 976);
    assert.equal(sync.body.outputType, 'image');
    assert.equal(sync.body.taskId, 't-main-1');
    assert.equal(sync.body.url, 'https://img/main.png');
    assert.equal(sync.body.userFileId, 'f-main-1');
    assert.equal(sync.body.idempotencyKey, 'p1:t-main-1:a1:f-main-1');
  } finally { stub.restore(); }
});

test('ensureAssetMainImage：sync 失败不影响已生成主图', async () => {
  const stub = stubFetch((c) => {
    if (c.method === 'POST' && c.path === '/api/v1/story-projects/p1/assets/generate-batch') {
      return jsonRes(200, { success: true, data: { items: [{ taskId: 't-main-2' }] } });
    }
    if (c.method === 'POST' && c.path === '/api/v1/tasks/stream') return jsonRes(404, { success: false });
    if (c.method === 'GET' && c.path === '/api/v1/tasks/t-main-2') {
      return jsonRes(200, { success: true, data: { status: 'completed' } });
    }
    if (c.method === 'POST' && c.path.includes('/wiki-prompts/')) {
      return jsonRes(200, { success: true, data: { items: [] } });
    }
    if (c.method === 'GET' && c.path === '/api/v1/story-assets/a1') {
      return jsonRes(200, { success: true, data: { id: 'a1', referenceImageUrl: 'https://img/main2.png', referenceUserFileId: 'f-main-2' } });
    }
    if (c.method === 'POST' && c.path === '/api/v1/story-workbench/generated-results/sync') {
      return jsonRes(500, { success: false, message: 'sync failed' });
    }
    return jsonRes(404, { success: false });
  });
  try {
    const { ensureAssetMainImage } = await import('../lib/story/ensure-main.js');
    const r = await ensureAssetMainImage({
      base: BASE,
      token: 't',
      asset: { id: 'a1', assetType: 'character', name: '角色A' },
      metadata: { defaultCharacterTemplateSlug: '12345' },
      tool: { id: 'tool-1', serviceId: 'svc-1', modelName: 'img-model' },
      state: { projectId: 'p1', canvasProjectId: 3301, groupId: 976, settings: { aspect: '9:16' } },
    });
    assert.equal(r.url, 'https://img/main2.png');
    assert.equal(r.fallback, false);
    assert.ok(stub.calls.some((c) => c.path === '/api/v1/story-workbench/generated-results/sync'));
  } finally { stub.restore(); }
});

test('asset_add(generate=true)：主图和变体生成后都调用 generated-results/sync', async () => {
  writeFileSync(join(TEST_HOME, '.dsh', 'storages', 'myreels-studio', 'run-add.json'), JSON.stringify({
    runId: 'run-add', schemaVersion: 1, projectId: 'p1', canvasProjectId: 3301, groupId: 976,
    settings: { aspect: '9:16' }, assetsConfirmed: true,
  }, null, 2), 'utf8');
  const stub = stubFetch((c) => {
    if (c.method === 'GET' && c.path === '/api/v1/story-projects/p1') {
      return jsonRes(200, { success: true, data: { id: 'p1', metadata: PROJECT_METADATA } });
    }
    if (c.method === 'GET' && c.path === '/api/v1/story-projects/p1/assets') {
      return jsonRes(200, { success: true, data: { items: [] } });
    }
    if (c.method === 'GET' && c.path === '/api/v1/tools') {
      return jsonRes(200, { success: true, data: { items: [IMAGE_TOOL] } });
    }
    if (c.method === 'POST' && c.path === '/api/v1/story-projects/p1/assets') {
      return jsonRes(200, { success: true, data: { id: 'a1', name: '新角色', assetType: 'character' } });
    }
    if (c.method === 'POST' && c.path === '/api/v1/story-projects/p1/assets/generate-batch') {
      return jsonRes(200, { success: true, data: { items: [{ taskId: 't-main' }] } });
    }
    if (c.method === 'POST' && c.path.includes('/wiki-prompts/')) {
      return jsonRes(200, { success: true, data: { items: [] } });
    }
    if (c.method === 'POST' && c.path === '/api/v1/tasks/stream') return jsonRes(404, { success: false });
    if (c.method === 'GET' && c.path === '/api/v1/tasks/t-main') {
      return jsonRes(200, { success: true, data: { status: 'completed' } });
    }
    if (c.method === 'GET' && c.path === '/api/v1/tasks/t-variant') {
      return jsonRes(200, { success: true, data: { status: 'completed' } });
    }
    if (c.method === 'GET' && c.path === '/api/v1/story-assets/a1') {
      return jsonRes(200, { success: true, data: { id: 'a1', referenceImageUrl: 'https://img/main.png', referenceUserFileId: 'f-main' } });
    }
    if (c.method === 'POST' && c.path === '/api/v1/story-assets/a1/variants') {
      return jsonRes(200, { success: true, data: { id: 'v1' } });
    }
    if (c.method === 'POST' && c.path === '/api/v1/story-asset-variants/v1/generate') {
      return jsonRes(200, { success: true, data: { task: { id: 't-variant' } } });
    }
    if (c.method === 'GET' && c.path === '/api/v1/story-assets/a1/variants') {
      return jsonRes(200, { success: true, data: { items: [{ id: 'v1', name: '默认造型', imageUrl: 'https://img/variant.png', userFileId: 'f-variant' }] } });
    }
    if (c.method === 'POST' && c.path === '/api/v1/story-workbench/generated-results/sync') {
      return jsonRes(200, { success: true, data: { syncStatus: 'synced' } });
    }
    return jsonRes(404, { success: false });
  });
  try {
    const { default: createTool } = await import('../lib/tools/asset-add.js');
    const tool = createTool({});
    const r = await tool.execute({
      runId: 'run-add', assetType: 'character', name: '新角色', description: '测试角色描述',
      prompt: '测试角色提示词', variantName: '默认造型', generate: true,
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.assetId, 'a1');
    assert.equal(r.variantId, 'v1');
    const syncs = stub.calls.filter((c) => c.method === 'POST' && c.path === '/api/v1/story-workbench/generated-results/sync');
    assert.equal(syncs.length, 2, `主图+变体应各 sync 一次，实际 ${syncs.length}`);
    const mainSync = syncs.find((c) => c.body.targetType === 'asset');
    const variantSync = syncs.find((c) => c.body.targetType === 'asset_variant');
    assert.ok(mainSync, '缺少主图 sync');
    assert.ok(variantSync, '缺少变体 sync');
    assert.equal(mainSync.body.assetId, 'a1');
    assert.equal(mainSync.body.sourceRefType, 'story_asset');
    assert.equal(mainSync.body.sourceRefId, 'a1');
    assert.equal(mainSync.body.canvasProjectId, 3301);
    assert.equal(mainSync.body.outputType, 'image');
    assert.equal(mainSync.body.url, 'https://img/main.png');
    assert.equal(mainSync.body.userFileId, 'f-main');
    assert.equal(variantSync.body.assetId, 'a1');
    assert.equal(variantSync.body.variantId, 'v1');
    assert.equal(variantSync.body.sourceRefType, 'story_asset_variant');
    assert.equal(variantSync.body.sourceRefId, 'v1');
    assert.equal(variantSync.body.canvasProjectId, 3301);
    assert.equal(variantSync.body.outputType, 'image');
    assert.equal(variantSync.body.url, 'https://img/variant.png');
    assert.equal(variantSync.body.userFileId, 'f-variant');
    assert.equal(variantSync.body.taskId, 't-variant');
    assert.equal(variantSync.body.idempotencyKey, 'p1:t-variant:v1:f-variant');
  } finally { stub.restore(); }
});

test('asset_main(action=ensure)：主图生成后调用 generated-results/sync', async () => {
  writeFileSync(join(TEST_HOME, '.dsh', 'storages', 'myreels-studio', 'run-main.json'), JSON.stringify({
    runId: 'run-main', schemaVersion: 1, projectId: 'p1', canvasProjectId: 3301, groupId: 976,
    settings: { aspect: '9:16' }, assetsConfirmed: true,
  }, null, 2), 'utf8');
  const stub = stubFetch((c) => {
    if (c.method === 'GET' && c.path === '/api/v1/story-projects/p1/assets') {
      return jsonRes(200, { success: true, data: { items: [{ id: 'a1', assetType: 'character', name: '角色A', referenceImageUrl: null, referenceUserFileId: null }] } });
    }
    if (c.method === 'GET' && c.path === '/api/v1/story-projects/p1') {
      return jsonRes(200, { success: true, data: { id: 'p1', metadata: PROJECT_METADATA } });
    }
    if (c.method === 'GET' && c.path === '/api/v1/tools') {
      return jsonRes(200, { success: true, data: { items: [IMAGE_TOOL] } });
    }
    if (c.method === 'POST' && c.path === '/api/v1/story-projects/p1/assets/generate-batch') {
      return jsonRes(200, { success: true, data: { items: [{ taskId: 't-main' }] } });
    }
    if (c.method === 'POST' && c.path.includes('/wiki-prompts/')) {
      return jsonRes(200, { success: true, data: { items: [] } });
    }
    if (c.method === 'POST' && c.path === '/api/v1/tasks/stream') return jsonRes(404, { success: false });
    if (c.method === 'GET' && c.path === '/api/v1/tasks/t-main') {
      return jsonRes(200, { success: true, data: { status: 'completed' } });
    }
    if (c.method === 'GET' && c.path === '/api/v1/story-assets/a1') {
      return jsonRes(200, { success: true, data: { id: 'a1', referenceImageUrl: 'https://img/main.png', referenceUserFileId: 'f-main' } });
    }
    if (c.method === 'POST' && c.path === '/api/v1/story-workbench/generated-results/sync') {
      return jsonRes(200, { success: true, data: { syncStatus: 'synced' } });
    }
    return jsonRes(404, { success: false });
  });
  try {
    const { default: createMainTool } = await import('../lib/tools/asset-main.js');
    const tool = createMainTool({});
    const r = await tool.execute({ runId: 'run-main', action: 'ensure' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(r.ensured, ['角色A']);
    const sync = stub.calls.find((c) => c.method === 'POST' && c.path === '/api/v1/story-workbench/generated-results/sync');
    assert.ok(sync, '主图生成完成后必须调用 generated-results/sync');
    assert.equal(sync.body.targetType, 'asset');
    assert.equal(sync.body.assetId, 'a1');
    assert.equal(sync.body.sourceRefType, 'story_asset');
    assert.equal(sync.body.sourceRefId, 'a1');
    assert.equal(sync.body.canvasProjectId, 3301);
    assert.equal(sync.body.outputType, 'image');
    assert.equal(sync.body.taskId, 't-main');
    assert.equal(sync.body.url, 'https://img/main.png');
    assert.equal(sync.body.userFileId, 'f-main');
    assert.equal(sync.body.idempotencyKey, 'p1:t-main:a1:f-main');
  } finally { stub.restore(); }
});

test('asset_main(action=ensure)：多个缺主图目标按 imageParallelism 并发生成', async () => {
  writeFileSync(join(TEST_HOME, '.dsh', 'storages', 'myreels-studio', 'run-main-parallel.json'), JSON.stringify({
    runId: 'run-main-parallel', schemaVersion: 1, projectId: 'p1', canvasProjectId: 3301, groupId: 976,
    settings: { aspect: '9:16' }, assetsConfirmed: true,
  }, null, 2), 'utf8');
  const targets = ['角色1', '角色2', '角色3', '角色4', '未选择角色'].map((name, index) => ({
    id: `a${index + 1}`, assetType: 'character', name, referenceImageUrl: null, referenceUserFileId: null,
  }));
  let active = 0;
  let maxActive = 0;
  let batchPosts = 0;
  const stub = stubFetch(async (c) => {
    if (c.method === 'GET' && c.path === '/api/v1/story-projects/p1/assets') {
      return jsonRes(200, { success: true, data: { items: targets } });
    }
    if (c.method === 'GET' && c.path === '/api/v1/story-projects/p1') {
      return jsonRes(200, { success: true, data: { id: 'p1', metadata: { ...PROJECT_METADATA, imageParallelism: 2 } } });
    }
    if (c.method === 'GET' && c.path === '/api/v1/tools') {
      return jsonRes(200, { success: true, data: { items: [IMAGE_TOOL] } });
    }
    if (c.method === 'POST' && c.path === '/api/v1/story-projects/p1/assets/generate-batch') {
      batchPosts += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 30));
      active -= 1;
      const assetId = String(c.body?.assetIds?.[0] || '');
      return jsonRes(200, { success: true, data: { items: [{ taskId: `t-${assetId}` }] } });
    }
    if (c.method === 'POST' && c.path.includes('/wiki-prompts/')) {
      return jsonRes(200, { success: true, data: { items: [] } });
    }
    if (c.method === 'POST' && c.path === '/api/v1/tasks/stream') return jsonRes(404, { success: false });
    if (c.method === 'GET' && /^\/api\/v1\/tasks\/t-a\d+$/.test(c.path)) {
      return jsonRes(200, { success: true, data: { status: 'completed' } });
    }
    if (c.method === 'GET' && /^\/api\/v1\/story-assets\/a\d+$/.test(c.path)) {
      const id = c.path.split('/').pop();
      return jsonRes(200, { success: true, data: { id, referenceImageUrl: `https://img/${id}.png`, referenceUserFileId: `f-${id}` } });
    }
    if (c.method === 'POST' && c.path === '/api/v1/story-workbench/generated-results/sync') {
      return jsonRes(200, { success: true, data: { syncStatus: 'synced' } });
    }
    return jsonRes(404, { success: false });
  });
  try {
    const { default: createMainTool } = await import('../lib/tools/asset-main.js');
    const tool = createMainTool({});
    const r = await tool.execute({
      runId: 'run-main-parallel', action: 'ensure', assetNames: ['角色1', '角色2', '角色3', '角色4'],
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(r.ensured, ['角色1', '角色2', '角色3', '角色4']);
    assert.equal(r.taskIds.length, 4);
    assert.equal(batchPosts, 4);
    assert.equal(maxActive, 2, '应按项目 imageParallelism=2 并发提交主图任务');
    const syncs = stub.calls.filter((c) => c.method === 'POST' && c.path === '/api/v1/story-workbench/generated-results/sync');
    assert.equal(syncs.length, 4);
  } finally { stub.restore(); }
});

test('episode_add：优先继承项目当前 canvasProjectId，不继承旧 run 的过期画布', async () => {
  const projectId = 'p-canvas-test';
  writeFileSync(join(TEST_HOME, '.dsh', 'storages', 'myreels-studio', 'run-stale-canvas.json'), JSON.stringify({
    runId: 'run-stale-canvas', schemaVersion: 1, projectId, canvasProjectId: 3230, groupId: 976,
    stage: 'ANALYSIS_DONE',
  }, null, 2), 'utf8');
  const stub = stubFetch((c) => {
    if (c.method === 'GET' && c.path === `/api/v1/story-projects/${projectId}`) {
      return jsonRes(200, { success: true, data: { id: projectId, title: '画布继承测试', metadata: {
        canvasProjectId: 3301, projectGroupId: 976, canvasProjectGroupId: 976,
        harnessSettingsRequired: false, analysisReview: 'auto', defaultVideoRatio: '9:16', assetReview: 'auto',
        defaultStyleWikiPrompt: { promptTemplate: '' }, defaultStyleWikiPromptIds: ['10001410'],
        imageModelSlug: 'img-1', videoModelSlug: 'vid-1', scriptProcessingMode: '0', scriptAnalyzerScriptMode: '0',
        scriptAnalysisTemplateSlug: '10001744', storyboardTemplateSlug: '10001474',
      } } });
    }
    if (c.method === 'GET' && c.path === `/api/v1/story-projects/${projectId}/episodes`) {
      return jsonRes(200, { success: true, data: { items: [] } });
    }
    if (c.method === 'POST' && c.path === `/api/v1/story-projects/${projectId}/episodes`) {
      return jsonRes(200, { success: true, data: { id: 'ep-canvas' } });
    }
    if (c.method === 'POST' && c.path === '/api/v1/story-episodes/ep-canvas/scripts') {
      return jsonRes(200, { success: true, data: { id: 'sc-canvas' } });
    }
    if (c.method === 'POST' && c.path === '/api/v1/story-scripts/sc-canvas/analyze') {
      return jsonRes(200, { success: true, data: { task: { id: 'task-canvas' }, run: { status: 'queued' } } });
    }
    if (c.method === 'GET' && c.path === '/api/v1/users/me') {
      return jsonRes(200, { success: true, data: { id: 100081, username: 'test' } });
    }
    return jsonRes(404, { success: false });
  });
  try {
    const { default: createEpisodeAdd } = await import('../lib/tools/episode-add.js');
    const tool = createEpisodeAdd({});
    const r = await tool.execute({
      projectId, episodeNo: 14, script: '第14集\n\n【14-1 日 外 测试】\n人物：甲\n△甲走入。\n甲：你好。\n',
      analysisReview: 'auto', confirmAnalysis: true,
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    const created = JSON.parse((await import('node:fs')).readFileSync(r.statePath, 'utf8'));
    assert.equal(created.canvasProjectId, 3301, '新 run 应继承项目当前 canvasProjectId');
    assert.equal(created.groupId, 976);
  } finally { stub.restore(); }
});

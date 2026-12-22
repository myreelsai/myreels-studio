import { hasArchivedImage } from '../lib/story/archive.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeDrawCount,
  resolveDrawRequest,
  selectAutoApplyDraws,
  parseDrawClientKey,
  candidateClientKey,
  buildAssetCandidate,
  buildVariantCandidate,
  buildCandidateGroup,
  parseCandidateBatchResult,
  variantImageOf,
  stripMediaQuery,
} from '../lib/story/candidates.js';

const asset = { id: 'asset-1', assetType: 'scene', name: '草棚', description: '破旧草棚' };
const variant = { id: 'variant-1', variantType: 'lighting_view', name: '草棚·日间默认视角', prompt: '草棚 日间 视角' };

test('抽卡数量：非法值归零，超过 10 截断', () => {
  assert.equal(normalizeDrawCount(0), 0);
  assert.equal(normalizeDrawCount(-3), 0);
  assert.equal(normalizeDrawCount('abc'), 0);
  assert.equal(normalizeDrawCount(4), 4);
  assert.equal(normalizeDrawCount(99), 10);
});

test('候选 clientKey 同一目标内唯一（多次抽卡不会互相覆盖）', () => {
  assert.equal(candidateClientKey({ kind: 'asset', id: 'a1' }, 1), 'asset:a1:draw1');
  assert.equal(candidateClientKey({ kind: 'variant', id: 'v1' }, 2), 'variant:v1:draw2');
  assert.notEqual(candidateClientKey({ kind: 'variant', id: 'v1' }, 1), candidateClientKey({ kind: 'variant', id: 'v1' }, 2));
});

test('主图候选：variantType=asset_candidate，prompt 回退到资产描述', () => {
  const c = buildAssetCandidate({ asset, modelName: 'GPT Image 2 LCC', index: 1 });
  assert.equal(c.assetId, 'asset-1');
  assert.equal(c.variant.variantType, 'asset_candidate');
  assert.equal(c.variant.prompt, '破旧草棚');
  assert.equal(c.variant.metadata.displayScope, 'asset_candidate');
  assert.equal(c.variant.metadata.assetType, 'scene');
  assert.equal(c.variant.metadata.autoApplyOnComplete, false);
});

test('变体候选：candidateForVariantId 指向目标变体', () => {
  const c = buildVariantCandidate({ asset, variant, modelName: 'GPT Image 2 LCC', index: 2 });
  assert.equal(c.variant.variantType, 'variant_candidate');
  assert.equal(c.variant.metadata.candidateForVariantId, 'variant-1');
  assert.equal(c.variant.prompt, '草棚 日间 视角');
  assert.equal(c.clientKey, 'variant:variant-1:draw2');
});

test('group：一张候选对应一个 group（一任务）', () => {
  const c = buildAssetCandidate({ asset, index: 1 });
  const g = buildCandidateGroup({ candidate: c, generate: { targetType: 'asset_variant' } });
  assert.equal(g.groupKey, c.clientKey);
  assert.deepEqual(g.clientKeys, [c.clientKey]);
  assert.equal(g.generate.targetType, 'asset_variant');
});

test('解析返回：items → 候选/任务；无 items 时按 clientKeys 兜底', () => {
  const rows = parseCandidateBatchResult({
    candidates: [
      { clientKey: 'asset:a1:draw1', assetId: 'a1', variant: { id: 'cand1' } },
      { clientKey: 'variant:v1:draw1', assetId: 'a1', variant: { id: 'cand2' } },
    ],
    groups: [
      { groupKey: 'asset:a1:draw1', success: true, items: [{ clientKey: 'asset:a1:draw1', taskId: 't1', variantId: 'cand1', status: 'pending' }] },
      { groupKey: 'variant:v1:draw1', success: false, errorCode: 'INSUFFICIENT_POINTS', clientKeys: ['variant:v1:draw1'] },
    ],
  });
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { clientKey: 'asset:a1:draw1', candidateId: 'cand1', taskId: 't1', status: 'pending', error: '' });
  assert.equal(rows[1].candidateId, 'cand2');
  assert.equal(rows[1].status, 'failed');
  assert.equal(rows[1].error, 'INSUFFICIENT_POINTS');
});

test('解析返回：批次条目 id（direct-batch-item-…）不能当候选 id', () => {
  const rows = parseCandidateBatchResult({
    candidates: [{ clientKey: 'variant:v1:draw1', variant: { id: 'real-candidate' } }],
    groups: [{ groupKey: 'variant:v1:draw1', success: true, items: [{ clientKey: 'variant:v1:draw1', id: 'direct-batch-item-123', taskId: 't9', status: 'pending' }] }],
  });
  assert.equal(rows[0].candidateId, 'real-candidate');
  assert.equal(rows[0].taskId, 't9');
});

test('variantImageOf：只有 url 或只有 fileId 也算有图', () => {
  assert.deepEqual(variantImageOf({ imageUrl: 'https://x/a.png' }), { imageUrl: 'https://x/a.png', userFileId: 0, hasImage: true });
  assert.equal(variantImageOf({ userFileId: 62695 }).hasImage, true);
  assert.equal(variantImageOf({}).hasImage, false);
});

test('落库地址去掉签名 query 与 hash（避免把过期 token 写进资产）', () => {
  assert.equal(stripMediaQuery('https://image.myreels.tv/private/1/a.png?token=abc'), 'https://image.myreels.tv/private/1/a.png');
  assert.equal(stripMediaQuery('private/1/a.png#x'), 'private/1/a.png');
  assert.equal(stripMediaQuery(''), '');
});

test('抽卡默认 1 张：draw=true 且不传 candidates', () => {
  assert.deepEqual(resolveDrawRequest(true, undefined), { requested: true, count: 1, invalid: false });
  assert.equal(resolveDrawRequest(true, '')?.count, 1);
});

test('显式 candidates=N 才抽 N 张（上限 10）', () => {
  assert.equal(resolveDrawRequest(true, 4).count, 4);
  assert.equal(resolveDrawRequest(false, 4).count, 4);
  assert.equal(resolveDrawRequest(true, 99).count, 10);
});

test('不传、不开启就不抽卡；candidates=0 也视为不抽卡', () => {
  assert.deepEqual(resolveDrawRequest(false, undefined), { requested: false, count: 0, invalid: false });
  assert.deepEqual(resolveDrawRequest(false, 0), { requested: false, count: 0, invalid: false });
});

test('非法 candidates 报 invalid，不静默走补图', () => {
  assert.equal(resolveDrawRequest(true, 'abc').invalid, true);
  assert.equal(resolveDrawRequest(false, -3).invalid, true);
});


test('自动设图：每个目标只取最后完成的一张，失败/无图不选', () => {
  const targetByClientKey = new Map([
    ['variant:v1:draw1', { kind: 'variant', variant: { id: 'v1' } }],
    ['variant:v1:draw2', { kind: 'variant', variant: { id: 'v1' } }],
    ['asset:a1:draw1', { kind: 'asset', asset: { id: 'a1' } }],
  ]);
  const draws = [
    { clientKey: 'variant:v1:draw1', status: 'completed', url: 'u1' },
    { clientKey: 'variant:v1:draw2', status: 'completed', url: 'u2' },
    { clientKey: 'asset:a1:draw1', status: 'failed', url: '' },
  ];
  const picked = selectAutoApplyDraws(draws, targetByClientKey);
  assert.equal(picked.length, 1);
  assert.equal(picked[0].target.variant.id, 'v1');
  assert.equal(picked[0].row.url, 'u2');
});


test('clientKey 解析：asset / variant，非法返回 null', () => {
  assert.deepEqual(parseDrawClientKey('asset:a1:draw1'), { kind: 'asset', id: 'a1' });
  assert.deepEqual(parseDrawClientKey('variant:v1:draw2'), { kind: 'variant', id: 'v1' });
  assert.equal(parseDrawClientKey('probe:in-flight'), null);
  assert.equal(parseDrawClientKey(''), null);
});


test('旧图去重：同一张图只归档一次（忽略签名 query/前缀）', () => {
  const variants = [
    { variantType: 'variant_candidate', imageUrl: 'https://image.myreels.tv/private/1/old.png?token=abc', metadata: { archivedFromUrl: 'private/1/old.png', candidateForVariantId: 'v1' } },
    { variantType: 'lighting_view', imageUrl: 'private/1/current.png' },
  ];
  assert.equal(hasArchivedImage(variants, 'https://image.myreels.tv/private/1/old.png', { variantId: 'v1' }), true);
  assert.equal(hasArchivedImage(variants, 'private/1/old.png', { variantId: 'v1' }), true);
  assert.equal(hasArchivedImage(variants, 'private/1/new.png', { variantId: 'v1' }), false);
  assert.equal(hasArchivedImage(variants, '', { variantId: 'v1' }), false);
});

test('旧图去重按目标隔离：别的变体的候选不算已归档', () => {
  const variants = [
    { variantType: 'variant_candidate', imageUrl: 'private/1/same.png', metadata: { candidateForVariantId: 'v1' } },
  ];
  assert.equal(hasArchivedImage(variants, 'private/1/same.png', { variantId: 'v1' }), true);
  assert.equal(hasArchivedImage(variants, 'private/1/same.png', { variantId: 'v2' }), false);
  assert.equal(hasArchivedImage(variants, 'private/1/same.png', { targetType: 'main' }), false);
});

test('旧图去重（主图）：当前主图本身就是之前的抽卡候选 → 视为已保留，不再重复归档/阻断', () => {
  const variants = [
    { variantType: 'asset_candidate', imageUrl: 'private/1/main.png', metadata: { source: 'story_workbench_asset_candidate' } },
    { variantType: 'costume', imageUrl: 'private/1/costume.png' },
  ];
  assert.equal(hasArchivedImage(variants, 'https://image.myreels.tv/private/1/main.png?token=x', { targetType: 'main' }), true);
  assert.equal(hasArchivedImage(variants, 'private/1/other.png', { targetType: 'main' }), false);
});

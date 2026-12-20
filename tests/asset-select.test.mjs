import test from 'node:test';
import assert from 'node:assert/strict';
import { assetMayContain, matchVariant, isVariantContainer } from '../lib/story/asset-select.js';

const itemContainer = { name: '物品', assetType: 'item' };
const charAsset = { name: 'Carol Alden', assetType: 'character' };
const sceneAsset = { name: 'Oak Hill 墓园', assetType: 'scene' };

test('容器类型判断', () => {
  assert.equal(isVariantContainer('item'), true);
  assert.equal(isVariantContainer('creature'), true);
  assert.equal(isVariantContainer('character'), false);
});

test('按资产名：角色只进自己的资产，物品容器总会进入', () => {
  assert.equal(assetMayContain(charAsset, 'Carol'), true);
  assert.equal(assetMayContain(charAsset, 'Wren'), false);
  assert.equal(assetMayContain(itemContainer, '纪念石'), true);
  assert.equal(assetMayContain(sceneAsset, '墓园'), true);
  assert.equal(assetMayContain(sceneAsset, '家中'), false);
});

test('按 variantId 命中（优先于名字）', () => {
  assert.equal(matchVariant({ id: 'v1', name: '纪念石' }, { variantId: 'v1', variantName: '别的' }), true);
  assert.equal(matchVariant({ id: 'v2', name: '纪念石' }, { variantId: 'v1' }), false);
});

test('容器资产按变体名命中（物品/生物实体名在变体上）', () => {
  assert.equal(matchVariant({ id: 'v3', name: '纪念石' }, { assetName: '纪念石', assetType: 'item' }), true);
  assert.equal(matchVariant({ id: 'v4', name: '蜡烛' }, { assetName: '纪念石', assetType: 'item' }), false);
  assert.equal(
    matchVariant({ id: 'v5', name: null, metadata: { originalAssetName: '纪念石' } }, { assetName: '纪念石', assetType: 'item' }),
    true
  );
});

test('普通资产给资产名即返回全部变体；不给条件不命中', () => {
  assert.equal(matchVariant({ id: 'v6', name: '日常造型' }, { assetName: 'Carol', assetType: 'character' }), true);
  assert.equal(matchVariant({ id: 'v7', name: '日常造型' }, {}), false);
  assert.equal(matchVariant({ id: 'v8', name: 'Carol·日常造型' }, { assetName: 'Carol', variantName: '日常造型', assetType: 'character' }), true);
});
test('可按 metadata 名字查历史候选（旧图快照·…）', () => {
  const snap = { id: 'v9', name: null, metadata: { displayName: '旧图快照·纪念石·20261220' } };
  assert.equal(matchVariant(snap, { variantName: '旧图快照' }), true);
  assert.equal(matchVariant(snap, { variantName: '纪念石' }), true);
  assert.equal(matchVariant(snap, { variantName: '蜡烛' }), false);
});

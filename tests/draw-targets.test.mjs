import test from 'node:test';
import assert from 'node:assert/strict';
import { planDrawTargets, appliesAssetPromptReview } from '../lib/story/draw-targets.js';

const sameName = (a, b) => String(a || '').trim() === String(b || '').trim();
const asset = { id: 'a1', name: '小松鼠们', displayName: '小松鼠们', assetType: 'character' };
const variants = [
  { id: 'v1', name: '长屋松鼠群体造型', variantType: 'costume' },
  { id: 'c1', name: '旧图快照·长屋松鼠群体造型', variantType: 'variant_candidate' },
];

test('只给 assetName：默认只抽主图，不连带变体', () => {
  const targets = planDrawTargets([{ asset, variants }], { sameName, onlyName: '小松鼠们' });
  assert.equal(targets.length, 1);
  assert.equal(targets[0].kind, 'asset');
});

test('drawVariants=true 才连带在用变体（候选不算）', () => {
  const targets = planDrawTargets([{ asset, variants }], { sameName, onlyName: '小松鼠们', drawVariants: true });
  assert.equal(targets.length, 2);
  assert.deepEqual(targets.map((t) => t.kind), ['asset', 'variant']);
  assert.equal(targets[1].variant.id, 'v1');
});

test('variantName：只抽指定变体，不抽主图', () => {
  const targets = planDrawTargets([{ asset, variants }], { sameName, onlyVariant: '长屋松鼠群体造型' });
  assert.equal(targets.length, 1);
  assert.equal(targets[0].kind, 'variant');
  assert.equal(targets[0].variant.id, 'v1');
});

test('assetType 过滤 + 名字不匹配：不产出目标', () => {
  assert.equal(planDrawTargets([{ asset, variants }], { sameName, onlyName: '别的资产' }).length, 0);
  assert.equal(planDrawTargets([{ asset, variants }], { sameName, onlyType: 'scene' }).length, 0);
});

test('抽卡直接生成：draw=true / candidates>0 不跑资产提示词审查；补缺图仍审查', () => {
  assert.equal(appliesAssetPromptReview('assets', { draw: true }), false);
  assert.equal(appliesAssetPromptReview('assets', { candidates: 2 }), false);
  assert.equal(appliesAssetPromptReview('assets', { draw: true, candidates: 3 }), false);
  assert.equal(appliesAssetPromptReview('assets', {}), true);
  assert.equal(appliesAssetPromptReview('assets', { candidates: 0 }), true);
  assert.equal(appliesAssetPromptReview('shots', { draw: true }), false);
});

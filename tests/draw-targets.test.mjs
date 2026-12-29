import test from 'node:test';
import assert from 'node:assert/strict';
import { planDrawTargets, appliesAssetPromptReview, drawTargetKeyOf, drawTargetLabel, inflightDrawConflicts, filterDrawTargetsByInflight } from '../lib/story/draw-targets.js';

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

test('并行抽卡：主图与变体是不同目标，互不冲突', () => {
  const targets = planDrawTargets([{ asset, variants }], { sameName, onlyName: '小松鼠们', drawVariants: true });
  assert.equal(drawTargetKeyOf(targets[0]), 'asset:a1');
  assert.equal(drawTargetKeyOf(targets[1]), 'variant:v1');
  assert.equal(drawTargetLabel(targets[0]), '小松鼠们（主图）');
  assert.equal(drawTargetLabel(targets[1]), '小松鼠们·长屋松鼠群体造型');
  const inflight = [{ clientKey: 'asset:a1:draw1', taskId: 't1', status: 'running' }];
  const { conflicts, unknown } = inflightDrawConflicts(inflight, targets);
  assert.equal(unknown.length, 0);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].key, 'asset:a1');
  assert.equal(conflicts[0].target.kind, 'asset');
  // 只抽变体时，与在跑的主图抽卡不冲突
  const variantOnly = targets.filter((t) => t.kind === 'variant');
  assert.equal(inflightDrawConflicts(inflight, variantOnly).conflicts.length, 0);
});

test('并行抽卡：同一目标重复下单判冲突，不同资产判不冲突', () => {
  const target = planDrawTargets([{ asset, variants }], { sameName, onlyVariant: '长屋松鼠群体造型' })[0];
  const sameVariant = [{ clientKey: 'variant:v1:draw1', taskId: 't1' }];
  assert.equal(inflightDrawConflicts(sameVariant, [target]).conflicts.length, 1);
  const otherVariant = [{ clientKey: 'variant:v2:draw1', taskId: 't2' }];
  assert.equal(inflightDrawConflicts(otherVariant, [target]).conflicts.length, 0);
  const otherAsset = [{ clientKey: 'asset:a2:draw1', taskId: 't3' }];
  assert.equal(inflightDrawConflicts(otherAsset, [target]).conflicts.length, 0);
});

test('并行抽卡：未记录 clientKey 的历史行只提示不拦截', () => {
  const target = planDrawTargets([{ asset, variants }], { sameName, onlyName: '小松鼠们' })[0];
  const { conflicts, unknown } = inflightDrawConflicts([{ taskId: 'legacy', status: 'running' }], [target]);
  assert.equal(conflicts.length, 0);
  assert.equal(unknown.length, 1);
});

test('并行抽卡组合：主图在跑时跳过主图、继续提交变体目标；全部冲突时返回空目标', () => {
  const targets = planDrawTargets([{ asset, variants }], { sameName, onlyName: '小松鼠们', drawVariants: true });
  const inflightMain = [{ clientKey: 'asset:a1:draw1', taskId: 't1', status: 'processing' }];
  const partial = filterDrawTargetsByInflight(targets, inflightMain);
  assert.deepEqual(partial.targets.map((t) => `${t.kind}:${t.kind === 'asset' ? t.asset.id : t.variant.id}`), ['variant:v1']);
  assert.deepEqual(partial.skipped.map(drawTargetLabel), ['小松鼠们（主图）']);
  assert.equal(partial.conflicts.length, 1);
  // 只抽主图且主图在跑：剩余目标为空（由调用方转为唯一阻断项）
  const mainOnly = targets.filter((t) => t.kind === 'asset');
  const all = filterDrawTargetsByInflight(mainOnly, inflightMain);
  assert.equal(all.targets.length, 0);
  assert.deepEqual(all.skipped.map(drawTargetLabel), ['小松鼠们（主图）']);
  // 没有未完成任务时目标原样保留
  const none = filterDrawTargetsByInflight(targets, []);
  assert.deepEqual(none.targets, targets);
  assert.equal(none.skipped.length, 0);
});

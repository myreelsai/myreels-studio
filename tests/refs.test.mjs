import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRefTags, buildRefIndex, resolveRefTags, compileShotRefs, similarity, findClosestVariant, continuityRefIssues } from '../lib/story/refs.js';

const assets = [
  { id: 'a-char', name: '甲方代表', assetType: 'character' },
  { id: 'a-item', name: '物品', assetType: 'item' },
  { id: 'a-scene', name: '大会议室', assetType: 'scene' },
];
const variants = new Map([
  ['a-char', [{ id: 'v1', name: '深色衬衫商务造型', imageUrl: 'https://img/char.png' }]],
  ['a-item', [
    { id: 'v2', name: '项目章', imageUrl: 'https://img/seal.png' },
    { id: 'v3', name: '标书', imageUrl: '' },
  ]],
  ['a-scene', [{ id: 'v4', name: '大会议室·日间默认视角', imageUrl: '' }, { id: 'v5', name: '大会议室·夜间默认视角', imageUrl: 'https://img/night.png' }]],
]);
const index = buildRefIndex(assets, variants);

test('parseRefTags: 解析变体与资产名', () => {
  const tags = parseRefTags('(@深色衬衫商务造型 | 甲方代表) 与 (@标书 | 物品)');
  assert.equal(tags.length, 2);
  assert.equal(tags[0].variant, '深色衬衫商务造型');
  assert.equal(tags[0].asset, '甲方代表');
});

test('parseRefTags: 变体/资产名包含中英文括号时不被提前截断', () => {
  const tags = parseRefTags('(@客厅(内)·白天 | 客厅(内)) 和 (@客厅（内）·夜晚 | 客厅（内）)');
  assert.equal(tags.length, 2);
  assert.equal(tags[0].variant, '客厅(内)·白天');
  assert.equal(tags[0].asset, '客厅(内)');
  assert.equal(tags[1].variant, '客厅（内）·夜晚');
  assert.equal(tags[1].asset, '客厅（内）');
});

test('compileShotRefs: 含括号的变体/资产名正确映射参考图', () => {
  const parenIndex = buildRefIndex(
    [{ id: 's1', name: '客厅(内)', assetType: 'scene' }, { id: 's2', name: '客厅（内）', assetType: 'scene' }],
    new Map([
      ['s1', [{ id: 'v1', name: '客厅(内)·白天', imageUrl: 'https://img/hall-a.png' }]],
      ['s2', [{ id: 'v2', name: '客厅（内）·夜晚', imageUrl: 'https://img/hall-b.png' }]],
    ]),
  );
  const out = compileShotRefs('(@客厅(内)·白天 | 客厅(内)) 和 (@客厅（内）·夜晚 | 客厅（内）)', parenIndex);
  assert.equal(out.issues.length, 0);
  assert.deepEqual(out.images, ['https://img/hall-a.png', 'https://img/hall-b.png']);
  assert.match(out.prompt, /【<<<image1>>>】 和 【<<<image2>>>】/);
});

test('continuityRefIssues：只有角色会触发连续分镜造型变更/漏绑提示', () => {
  const characterAssets = new Set(['甲方代表']);
  const previous = new Map([
    ['甲方代表', { variantName: '深色衬衫商务造型' }],
    ['物品', { variantName: '项目章' }],
    ['大会议室', { variantName: '大会议室·日间默认视角' }],
  ]);
  // 同一容器下换成另一件物品、场景换时段都不是造型变更。
  const nonCharacter = new Map([
    ['甲方代表', { variantName: '深色衬衫商务造型' }],
    ['物品', { variantName: '标书' }],
    ['大会议室', { variantName: '大会议室·夜间默认视角' }],
  ]);
  assert.deepEqual(continuityRefIssues({ previousByAsset: previous, currentByAsset: nonCharacter, characterAssets, promptText: '甲方代表站在会议室', shotNo: 2 }), []);

  const changed = new Map([
    ['甲方代表', { variantName: '白色T恤居家造型' }],
    ['物品', { variantName: '标书' }],
  ]);
  const issues = continuityRefIssues({ previousByAsset: previous, currentByAsset: changed, characterAssets, promptText: '甲方代表站在会议室', shotNo: 3 });
  assert.equal(issues.length, 1);
  assert.equal(issues[0].status, 'continuity-variant-change');
  assert.equal(issues[0].variant, '白色T恤居家造型');
  assert.match(issues[0].suggestion, /上一镜使用 \(@深色衬衫商务造型 \| 甲方代表\)/);
  assert.equal(issues[0].patch, '(@深色衬衫商务造型 | 甲方代表)');

  const missing = new Map([['物品', { variantName: '标书' }]]);
  const missingIssues = continuityRefIssues({ previousByAsset: previous, currentByAsset: missing, characterAssets, promptText: '甲方代表仍站在会议室', shotNo: 4 });
  assert.equal(missingIssues.length, 1);
  assert.equal(missingIssues[0].status, 'continuity-ref-missing');
  assert.match(missingIssues[0].suggestion, /本镜仍出现角色「甲方代表」，但缺少参考标签/);
});

test('resolveRefTags: 变体有图=ok，变体缺图=variant-no-image', () => {
  const resolved = resolveRefTags('(@标书 | 物品)', index);
  assert.equal(resolved[0].status, 'variant-no-image');
  assert.equal(resolved[0].assetName, '物品');
});

test('compileShotRefs: 缺图变体不会被同资产其它图顶替', () => {
  const out = compileShotRefs('(@标书 | 物品) 和 (@项目章 | 物品)', index);
  assert.equal(out.images.length, 1);
  assert.match(out.images[0], /seal/);
  assert.match(out.prompt, /物品 和 【<<<image1>>>】/);
  assert.ok(out.issues.some((i) => i.status === 'variant-no-image'));
});

test('compileShotRefs: 资产不存在记为 missing', () => {
  const out = compileShotRefs('(@不存在 | 不存在)', index);
  assert.equal(out.issues[0].status, 'missing');
  assert.equal(out.images.length, 0);
});

test('similarity/findClosestVariant: 近似变体名可提示修正', () => {
  assert.ok(similarity('标书底稿', '标书') > 0.4);
  const closest = findClosestVariant('标书底稿', index);
  assert.equal(closest.variantName, '标书');
  assert.equal(closest.assetName, '物品');
});

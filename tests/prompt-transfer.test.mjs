import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PROMPT_TRANSFER_FILE_VERSION,
  PROMPT_TRANSFER_MANIFEST_KIND,
  buildPromptCatalog,
  buildPromptExportPackage,
  canonicalPromptText,
  parsePromptImport,
  promptHash,
  repairPromptReferences,
  auditPromptReferenceMatch,
} from '../lib/story/prompt-transfer.js';
import { dialogueDiff } from '../lib/story/shot-prompt-guard.js';

const assets = [
  { id: 'a_xu', name: '徐牧', assetType: 'character', aliasNames: ['牧哥'] },
  { id: 'a_jiang', name: '姜采薇', assetType: 'character', aliasNames: ['采薇'] },
  { id: 'a_scar', name: '刀疤男', assetType: 'character', aliasNames: ['刀疤'] },
  { id: 'a_yard', name: '徐牧家院子', assetType: 'scene', aliasNames: ['院子'] },
  { id: 'a_shed', name: '草棚', assetType: 'scene', aliasNames: ['棚内'] },
  { id: 'a_items', name: '物品', assetType: 'item', aliasNames: [] },
];
const variantsByAsset = new Map([
  ['a_xu', [
    { id: 'v_xu_gun', name: '徐牧·棍夫粗布短打造型', variantType: 'costume', imageUrl: 'https://img/xu-gun.png' },
    { id: 'v_xu_modern', name: '徐牧·现代土木工程师造型', variantType: 'costume', imageUrl: 'https://img/xu-modern.png' },
    { id: 'v_xu_none', name: '徐牧·缺图造型', variantType: 'costume', imageUrl: '' },
    { id: 'v_xu_candidate', name: null, variantType: 'asset_candidate', imageUrl: 'https://img/candidate.png' },
    { id: 'v_xu_candidate_named', name: '徐牧·候选旧图', variantType: 'asset_candidate', imageUrl: 'https://img/candidate-named.png' },
  ]],
  ['a_jiang', [
    { id: 'v_jiang_home', name: '姜采薇·居家劳作造型', variantType: 'costume', imageUrl: 'https://img/jiang-home.png' },
    { id: 'v_jiang_formal', name: '姜采薇·素色细绢襦裙造型', variantType: 'costume', imageUrl: 'https://img/jiang-formal.png' },
  ]],
  ['a_scar', [
    { id: 'v_scar', name: '刀疤男·打手造型', variantType: 'costume', imageUrl: 'https://img/scar.png' },
  ]],
  ['a_yard', [
    { id: 'v_yard_day', name: '徐牧家院子·日间默认视角', variantType: 'lighting_view', imageUrl: 'https://img/yard-day.png' },
    { id: 'v_yard_night', name: '徐牧家院子·夜晚默认视角', variantType: 'lighting_view', imageUrl: 'https://img/yard-night.png' },
  ]],
  ['a_shed', [
    { id: 'v_shed_day', name: '草棚·日间默认视角', variantType: 'lighting_view', imageUrl: 'https://img/shed-day.png' },
  ]],
  ['a_items', [
    { id: 'v_sickle', name: '镰刀', variantType: 'main', imageUrl: 'https://img/sickle.png', aliasNames: [] },
    { id: 'v_coins', name: '铜钱', variantType: 'main', imageUrl: 'https://img/coins.png', aliasNames: ['铜板'] },
    { id: 'v_quilt', name: '被褥', variantType: 'main', imageUrl: 'https://img/quilt.png', aliasNames: ['床被褥'] },
    { id: 'v_silver', name: '银锭', variantType: 'main', imageUrl: 'https://img/silver.png', aliasNames: ['银子'] },
  ]],
]);
const catalog = buildPromptCatalog(assets, variantsByAsset);

test('导出包：多集带集标记、提示词可读、清单含稳定 shotId 与内容哈希', () => {
  const episodes = [
    { id: 'ep1', episodeNo: 1, title: '第1集', shots: [
      { id: 's1', shotNo: 1, title: '夜院奉钱', durationSeconds: 12, prompt: '【整体设定】\n- 角色：(@姜采薇·居家劳作造型 | 姜采薇)\n\n第一镜正文' },
      { id: 's2', shotNo: 2, title: '空镜', durationSeconds: 3, prompt: '' },
    ] },
    { id: 'ep2', episodeNo: 2, title: '第2集 · 风起', shots: [
      { id: 's3', shotNo: 1, prompt: '\n\n第二集第一镜\r\n\r\n带换行\n\n' },
    ] },
  ];
  const pkg = buildPromptExportPackage({
    projectId: 'p1', projectTitle: '一品布衣', batchId: 'b1', exportedAt: '2026-12-26T13:00:00.000Z', episodes, catalog,
  });
  assert.equal(pkg.shotCount, 3);
  assert.equal(pkg.manifest.kind, PROMPT_TRANSFER_MANIFEST_KIND);
  assert.equal(pkg.manifest.projectId, 'p1');
  assert.deepEqual(pkg.manifest.episodes.map((e) => e.episodeNo), [1, 2]);
  assert.equal(pkg.manifest.episodes[0].shots[0].shotId, 's1');
  assert.equal(pkg.manifest.episodes[0].shots[0].promptHash, promptHash(episodes[0].shots[0].prompt));
  assert.equal(pkg.manifest.episodes[1].shots[0].shotId, 's3');
  assert.match(pkg.text, /# 格式版本：2/);
  assert.match(pkg.text, /# 项目：一品布衣/);
  assert.match(pkg.text, /# 范围：第 1-2 集 · 2 集 · 3 个分镜/);
  assert.match(pkg.text, /\[角色\] 徐牧：\(@徐牧·棍夫粗布短打造型 \| 徐牧\)、\(@徐牧·现代土木工程师造型 \| 徐牧\)/);
  assert.match(pkg.text, /\[物品\] 物品：\(@镰刀 \| 物品\)、\(@铜钱 \| 物品\)/);
  assert.doesNotMatch(pkg.text, /缺图造型/);
  assert.match(pkg.text, /=== 第 1 集 ===\n\n=== 分镜 No\. 1 ===\n【整体设定】/);
  assert.match(pkg.text, /=== 分镜 No\. 2 ===\n\n=== 第 2 集 · 第2集 · 风起 ===/);
  assert.ok(pkg.text.includes('带换行'));
});

test('括号资产名：repairPromptReferences/audit 不截断中英文括号标签', () => {
  const parenAssets = [
    { id: 'a_hall_a', name: '咖啡馆(内)', assetType: 'scene' },
    { id: 'a_hall_b', name: '咖啡馆（内）', assetType: 'scene' },
  ];
  const parenVariants = new Map([
    ['a_hall_a', [{ id: 'v_hall_a', name: '咖啡馆(内)·日间默认视角', variantType: 'lighting_view', imageUrl: 'https://img/hall-a.png' }]],
    ['a_hall_b', [{ id: 'v_hall_b', name: '咖啡馆（内）·夜间默认视角', variantType: 'lighting_view', imageUrl: 'https://img/hall-b.png' }]],
  ]);
  const parenCatalog = buildPromptCatalog(parenAssets, parenVariants);
  for (const tag of [
    '(@咖啡馆(内)·日间默认视角 | 咖啡馆(内))',
    '(@咖啡馆（内）·夜间默认视角 | 咖啡馆（内）)',
  ]) {
    const repaired = repairPromptReferences({ incomingPrompt: `画面：${tag} 内景。`, catalog: parenCatalog });
    assert.equal(repaired.unresolved.length, 0);
    assert.ok(repaired.prompt.includes(tag));
    const audited = auditPromptReferenceMatch({ prompt: repaired.prompt, catalog: parenCatalog });
    assert.equal(audited.length, 0);
  }
});

test('导出包：头部目录不出现时逐集正文仍完整，且不会残留伪 marker 行', () => {
  const pkg = buildPromptExportPackage({
    projectId: 'p1', projectTitle: '无图项目', episodes: [{ episodeNo: 3, title: '第3集', shots: [{ id: 's9', shotNo: 4, prompt: '镜头A' }] }], catalog: [],
  });
  assert.ok(pkg.text.includes('本项目暂无有图的可绑定资产变体'));
  const parsed = parsePromptImport(pkg.text);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.entries, [{ episodeNo: 3, shotNo: 4, prompt: '镜头A', line: parsed.entries[0].line }]);
  assert.equal((pkg.text.match(/=== 分镜 No\. 4 ===/g) || []).length, 1);
});

test('解析：兼容 WebUI 单集格式、BOM/CRLF，保留正文内换行并裁掉首尾空行', () => {
  const parsed = parsePromptImport('\uFEFF# 说明\r\n=== 分镜 No. 1 ===\r\n第一行\r\n\r\n第三行\r\n=== 分镜 No. 2 ===\r\n第二镜');
  assert.equal(parsed.ok, true);
  assert.equal(parsed.hasEpisodeHeader, false);
  assert.deepEqual(parsed.entries.map(({ episodeNo, shotNo, prompt }) => ({ episodeNo, shotNo, prompt })), [
    { episodeNo: null, shotNo: 1, prompt: '第一行\n\n第三行' },
    { episodeNo: null, shotNo: 2, prompt: '第二镜' },
  ]);
});

test('解析：多集文件回读与导出内容逐镜一致', () => {
  const episodes = [
    { episodeNo: 1, title: '第1集', shots: [{ id: 'a', shotNo: 1, prompt: '甲' }, { id: 'b', shotNo: 3, prompt: '丙\n\n丁' }] },
    { episodeNo: 2, title: '第2集', shots: [{ id: 'c', shotNo: 1, prompt: '乙' }] },
  ];
  const pkg = buildPromptExportPackage({ projectId: 'p', episodes, catalog });
  const parsed = parsePromptImport(pkg.text);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.hasEpisodeHeader, true);
  assert.deepEqual(parsed.entries.map(({ episodeNo, shotNo, prompt }) => ({ episodeNo, shotNo, prompt })), [
    { episodeNo: 1, shotNo: 1, prompt: '甲' },
    { episodeNo: 1, shotNo: 3, prompt: '丙\n\n丁' },
    { episodeNo: 2, shotNo: 1, prompt: '乙' },
  ]);
});

test('解析：重复分镜、重复集标记、缺标记、集标记混杂都给出错误', () => {
  assert.match(parsePromptImport('=== 分镜 No. 1 ===\nA\n=== 分镜 No. 1 ===\nB').errors.join('；'), /分镜 No\. 1.*重复/);
  assert.match(parsePromptImport('=== 第 1 集 ===\n=== 分镜 No. 1 ===\nA\n=== 第 1 集 ===\n=== 分镜 No. 2 ===\nB').errors.join('；'), /第 1 集的集标记重复/);
  assert.match(parsePromptImport('没有分隔行').errors.join('；'), /没有找到/);
  assert.match(parsePromptImport('=== 分镜 No. 1 ===\nA\n=== 第 2 集 ===\n=== 分镜 No. 2 ===\nB').errors.join('；'), /无法判断属于哪一集/);
});

test('参考图修复：全角括号/别名/缺省资产名规范成标准标签', () => {
  const incoming = '（＠徐牧·棍夫粗布短打造型｜徐牧）站在院中；(@铜板 | 物品) 在手；(@床被褥) 铺开；(@徐牧 / 棍夫粗布短打造型) 回头。';
  const result = repairPromptReferences({ incomingPrompt: incoming, catalog, boundRefs: [] });
  assert.match(result.prompt, /\(@徐牧·棍夫粗布短打造型 \| 徐牧\)/);
  assert.match(result.prompt, /\(@铜钱 \| 物品\)/);
  assert.match(result.prompt, /\(@被褥 \| 物品\)/);
  assert.ok(result.normalized.length >= 4);
  assert.equal(result.added.length, 0);
  assert.equal(dialogueDiff(incoming, result.prompt).changed, false);
});

test('参考图修复：旧提示词里的标签丢了会补回（角色/场景/物品），不改正文', () => {
  const current = '【整体设定】\n- 角色：(@姜采薇·居家劳作造型 | 姜采薇)\n- 角色：(@徐牧·棍夫粗布短打造型 | 徐牧)\n- 场景：(@徐牧家院子·夜晚默认视角 | 徐牧家院子)\n- 物品：(@铜钱 | 物品)\n\n姜采薇捧着铜钱站在院中，低声说：{奴家赚的，都会交给徐郎。}';
  const incoming = '【优化版】\n夜色里院子安静，姜采薇双手捧着铜钱站在青石地上，低声说：{奴家赚的，都会交给徐郎。}';
  const result = repairPromptReferences({ incomingPrompt: incoming, currentPrompt: current, catalog });
  assert.match(result.prompt, /^【参考图绑定】\n/);
  assert.match(result.prompt, /- 角色：\(@姜采薇·居家劳作造型 \| 姜采薇\)/);
  assert.match(result.prompt, /- 角色：\(@徐牧·棍夫粗布短打造型 \| 徐牧\)/);
  assert.match(result.prompt, /- 场景：\(@徐牧家院子·夜晚默认视角 \| 徐牧家院子\)/);
  assert.match(result.prompt, /- 物品：\(@铜钱 \| 物品\)/);
  assert.equal(result.added.filter((x) => x.reason === 'restored').length, 4);
  assert.ok(result.prompt.includes(incoming));
  assert.equal(dialogueDiff(current, result.prompt).changed, false);
  // 幂等：再次导入同一优化稿不会重复堆叠参考图块。
  const again = repairPromptReferences({ incomingPrompt: incoming, currentPrompt: result.prompt, catalog });
  assert.equal(again.prompt, result.prompt);
  assert.equal((again.prompt.match(/【参考图绑定】/g) || []).length, 1);
});

test('参考图修复：当前提示词缺标签时用变体 usedAssets 补回，角色多造型只取最常见的一个', () => {
  const boundRefs = [
    { assetId: 'a_jiang', assetName: '姜采薇', variantId: 'v_jiang_home', variantName: '姜采薇·居家劳作造型' },
    { assetId: 'a_jiang', assetName: '姜采薇', variantId: 'v_jiang_formal', variantName: '姜采薇·素色细绢襦裙造型' },
    { assetId: 'a_jiang', assetName: '姜采薇', variantId: 'v_jiang_home', variantName: '姜采薇·居家劳作造型' },
    { assetId: 'a_yard', assetName: '徐牧家院子', variantId: 'v_yard_night', variantName: '徐牧家院子·夜晚默认视角' },
    { assetId: 'a_items', assetName: '物品', variantId: 'v_sickle', variantName: '镰刀' },
  ];
  const result = repairPromptReferences({ incomingPrompt: '姜采薇握着镰刀站在院子里。', currentPrompt: '', catalog, boundRefs });
  assert.match(result.prompt, /\(@姜采薇·居家劳作造型 \| 姜采薇\)/);
  assert.doesNotMatch(result.prompt, /素色细绢/);
  assert.match(result.prompt, /\(@徐牧家院子·夜晚默认视角 \| 徐牧家院子\)/);
  assert.match(result.prompt, /\(@镰刀 \| 物品\)/);
  assert.equal(result.added.length, 3);
});

test('参考图修复：优化稿有意替换/移除旧场景、角色、物品时不再补回旧绑定；仍出现的漏标角色/物品会补回', () => {
  const current = [
    '【整体设定】',
    '- 角色：(@徐牧·棍夫粗布短打造型 | 徐牧)',
    '- 角色：(@姜采薇·居家劳作造型 | 姜采薇)',
    '- 场景：(@徐牧家院子·日间默认视角 | 徐牧家院子)',
    '- 物品：(@铜钱 | 物品)',
    '',
    '徐牧与姜采薇站在院中，铜钱落在青石地上。',
  ].join('\n');
  const swapped = [
    '【整体设定】',
    '- 角色：(@徐牧·棍夫粗布短打造型 | 徐牧)',
    '- 场景：(@草棚·日间默认视角 | 草棚)',
    '- 物品：(@银锭 | 物品)',
    '',
    '银锭掉在草棚地上，徐牧低头。',
  ].join('\n');
  const result = repairPromptReferences({ incomingPrompt: swapped, currentPrompt: current, catalog });
  assert.equal(result.added.length, 0, '被替换掉的旧场景、旧角色、旧物品不能补回');
  assert.doesNotMatch(result.prompt, /徐牧家院子|姜采薇|铜钱/);
  assert.match(result.prompt, /\(@草棚·日间默认视角 \| 草棚\)/);
  assert.match(result.prompt, /\(@银锭 \| 物品\)/);
  assert.equal(result.unresolved.length, 0);
  assert.equal(dialogueDiff(current, result.prompt).changed, false);
  const again = repairPromptReferences({ incomingPrompt: result.prompt, currentPrompt: result.prompt, catalog });
  assert.equal(again.prompt, result.prompt, '替换旧绑定后的提示词再次导入必须幂等');
  assert.equal(again.added.length, 0);

  // 旧角色仍在画面里出现、优化稿却漏了标签：保留历史绑定补回。
  const missingChar = [
    '【整体设定】',
    '- 角色：(@徐牧·棍夫粗布短打造型 | 徐牧)',
    '',
    '徐牧转头看向对面的姜采薇，姜采薇低头后退半步。',
  ].join('\n');
  const restored = repairPromptReferences({ incomingPrompt: missingChar, currentPrompt: current, catalog });
  assert.ok(restored.added.some((item) => item.tag.includes('姜采薇·居家劳作造型') && item.reason === 'restored'));
  assert.ok(restored.added.some((item) => item.tag.includes('徐牧家院子·日间默认视角') && item.reason === 'restored'));
  assert.ok(restored.added.some((item) => item.tag.includes('铜钱') && item.reason === 'restored'));

  // 旧物品仍被点名、优化稿只给了别的物品标签：补回旧物品；未被点名的旧物品不塞回。
  const stillCopper = [
    '【整体设定】',
    '- 角色：(@徐牧·棍夫粗布短打造型 | 徐牧)',
    '- 场景：(@徐牧家院子·日间默认视角 | 徐牧家院子)',
    '- 物品：(@银锭 | 物品)',
    '',
    '银锭放在桌上，徐牧掂起一枚铜钱看了看。',
  ].join('\n');
  const restoredItem = repairPromptReferences({ incomingPrompt: stillCopper, currentPrompt: current, catalog });
  assert.ok(restoredItem.added.some((item) => item.tag === '(@铜钱 | 物品)' && item.reason === 'restored'));
  assert.doesNotMatch(restoredItem.prompt, /【参考图绑定】[\s\S]*姜采薇/);

  // 优化稿完全没写标签、但正文已换成新角色/新物品：按正文补新，不把未再出现的旧角色/旧物品补回。
  const slimNew = '银锭放在院中，刀疤男低头看了一眼。';
  const regenerated = repairPromptReferences({ incomingPrompt: slimNew, currentPrompt: current, catalog });
  assert.equal(regenerated.added.some((item) => item.tag.includes('棍夫粗布短打造型') || item.tag.includes('居家劳作造型')), false);
  assert.equal(regenerated.added.some((item) => item.tag.includes('铜钱')), false);
  assert.ok(regenerated.added.some((item) => item.tag === '(@刀疤男·打手造型 | 刀疤男)'));
  assert.ok(regenerated.added.some((item) => item.tag === '(@银锭 | 物品)'));
  assert.ok(regenerated.added.some((item) => item.tag.includes('徐牧家院子')), '场景正文未出现新的完整场景变体时仍保留原场景绑定');
});

test('参考图修复：正文明确提到且唯一可确定的资产会自动补绑，物品可补多个', () => {
  const incoming = '近景：姜采薇换回居家劳作造型，拿起镰刀，桌上放着铜钱。';
  const result = repairPromptReferences({ incomingPrompt: incoming, currentPrompt: '', catalog });
  assert.match(result.prompt, /\(@姜采薇·居家劳作造型 \| 姜采薇\)/);
  assert.doesNotMatch(result.prompt, /素色细绢/);
  assert.match(result.prompt, /\(@镰刀 \| 物品\)/);
  assert.match(result.prompt, /\(@铜钱 \| 物品\)/);
  const addedTags = result.added.map((item) => item.tag).sort();
  assert.deepEqual(addedTags, [
    '(@姜采薇·居家劳作造型 | 姜采薇)',
    '(@铜钱 | 物品)',
    '(@镰刀 | 物品)',
  ].sort());
});

test('参考图修复：角色有多个可用造型又无法判断时只报候选，不猜造型', () => {
  const result = repairPromptReferences({ incomingPrompt: '徐牧走进院子，目光扫过四周。', currentPrompt: '', catalog });
  assert.equal(result.added.length, 0);
  assert.equal(result.ambiguousMentions.length, 1);
  assert.match(result.ambiguousMentions[0].assetName, /徐牧/);
  assert.equal(result.ambiguousMentions[0].candidates.length, 2);
  assert.match(result.prompt, /^徐牧走进院子/);
});

test('参考图修复：新提示词换了明确造型时保留新造型，不再叠回旧造型', () => {
  const current = '角色：(@徐牧·棍夫粗布短打造型 | 徐牧) 站在院中。';
  const incoming = '现代风格的徐牧·现代土木工程师造型站在院中。';
  const result = repairPromptReferences({ incomingPrompt: incoming, currentPrompt: current, catalog });
  assert.match(result.prompt, /\(@徐牧·现代土木工程师造型 \| 徐牧\)/);
  assert.doesNotMatch(result.prompt, /棍夫粗布短打造型/);
  assert.equal(result.rebound.length, 1);
  assert.match(result.rebound[0].from, /棍夫粗布短打造型/);
  assert.match(result.rebound[0].to, /现代土木工程师造型/);
});

test('参考图修复：只写造型短名也能准确换到新造型，不会回退旧造型', () => {
  const current = '角色：(@徐牧·棍夫粗布短打造型 | 徐牧) 站在院中。';
  const incoming = '角色：(@现代土木工程师造型 | 徐牧) 站在院中。';
  const result = repairPromptReferences({ incomingPrompt: incoming, currentPrompt: current, catalog });
  assert.equal(result.unresolved.length, 0);
  assert.match(result.prompt, /\(@徐牧·现代土木工程师造型 \| 徐牧\)/);
  assert.doesNotMatch(result.prompt, /棍夫粗布短打造型/);
  assert.equal(result.rebound.length, 1);
  assert.match(result.rebound[0].to, /现代土木工程师造型/);
});

test('参考图修复：明确写了不存在的造型名时报错，不能静默改成当前旧造型；只写资产正名可沿用旧绑定', () => {
  const current = '角色：(@徐牧·棍夫粗布短打造型 | 徐牧) 站在院中。';
  const wrong = repairPromptReferences({ incomingPrompt: '角色：(@徐牧·不存在的造型 | 徐牧) 站在院中。', currentPrompt: current, catalog });
  assert.equal(wrong.unresolved.length, 1);
  assert.equal(wrong.unresolved[0].status, 'variant-not-found');
  assert.ok(wrong.unresolved[0].candidates.some((tag) => tag.includes('现代土木工程师造型')));
  assert.match(wrong.prompt, /\(@徐牧·不存在的造型 \| 徐牧\)/, '不能偷偷替换成旧造型');

  const shorthand = repairPromptReferences({ incomingPrompt: '角色：(@徐牧 | 徐牧) 站在院中。', currentPrompt: current, catalog });
  assert.equal(shorthand.unresolved.length, 0);
  assert.match(shorthand.prompt, /\(@徐牧·棍夫粗布短打造型 \| 徐牧\)/, '只写资产名时可沿用当前有效绑定');
});

test('参考图修复：缺图变体/不存在的标签如实报告，不替换成猜测的变体', () => {
  const incoming = '(@徐牧·缺图造型 | 徐牧) 与 (@根本不存在 | 无名资产) 同框。';
  const result = repairPromptReferences({ incomingPrompt: incoming, catalog });
  const statuses = result.unresolved.map((item) => item.status).sort();
  assert.deepEqual(statuses, ['missing', 'variant-no-image']);
  assert.match(result.prompt, /\(@徐牧·缺图造型 \| 徐牧\)/);
  assert.match(result.prompt, /\(@根本不存在 \| 无名资产\)/);
});

test('参考图修复：关闭 restore/bind 时只做已有标签规范化', () => {
  const current = '(@姜采薇·居家劳作造型 | 姜采薇) 站在院中。';
  const incoming = '（＠姜采薇·居家劳作造型｜姜采薇）站在院中。';
  const result = repairPromptReferences({ incomingPrompt: incoming, currentPrompt: current, catalog, restoreMissing: false, bindMentions: false });
  assert.equal(result.prompt, '(@姜采薇·居家劳作造型 | 姜采薇)站在院中。');
  assert.equal(result.added.length, 0);
  assert.equal(result.normalized.length, 1);
});

test('参考图修复：台词、音效、画外音、负面提示词与泛化别名都不会误触发补绑', () => {
  const incoming = [
    '【分镜】姜采薇·居家劳作造型双手捧着铜钱站在院中。',
    '音效：远处传来镰刀落地声、被褥摩擦声。',
    '姜采薇低声说：{徐牧，把镰刀和被褥拿来。}',
    '牧哥的画外声音传来：把门关上。',
    '【负面提示词】禁止出现铜钱、镰刀、被褥、徐牧。',
  ].join('\n');
  const result = repairPromptReferences({ incomingPrompt: incoming, catalog });
  const added = result.added.map((item) => item.tag);
  assert.ok(added.includes('(@姜采薇·居家劳作造型 | 姜采薇)'), '画面里明确写出的完整造型应补绑');
  assert.ok(added.includes('(@铜钱 | 物品)'), '画面里真实出现的物品应补绑');
  assert.equal(added.includes('(@镰刀 | 物品)'), false, '只在音效/台词里提镰刀不应补绑');
  assert.equal(added.includes('(@被褥 | 物品)'), false, '只在台词/音效/负面里提被褥不应补绑');
  assert.equal(added.some((tag) => tag.includes('徐牧家院子')), false, '“院中/院子”泛化称呼不应补绑场景');
  assert.equal(added.some((tag) => tag.includes('| 徐牧)')), false, '只在台词/画外/别名里的徐牧不应补绑');
  assert.equal(result.ambiguousMentions.length, 0, '台词与画外音里提到多造型角色不应报候选');
  assert.ok(result.prompt.includes('{徐牧，把镰刀和被褥拿来。}'), '只补标签，不改台词');
  assert.ok(result.prompt.includes('音效：远处传来镰刀落地声、被褥摩擦声。'));
});

test('参考图修复：画内明确提到角色正名且只有一个可用造型时才补绑，多造型仍只报候选', () => {
  const unique = repairPromptReferences({ incomingPrompt: '近景：刀疤男推门而入，姜采薇·居家劳作造型后退半步。', catalog });
  assert.match(unique.prompt, /\(@刀疤男·打手造型 \| 刀疤男\)/);
  assert.match(unique.prompt, /\(@姜采薇·居家劳作造型 \| 姜采薇\)/);
  assert.equal(unique.ambiguousMentions.length, 0);
  // 仅用角色正名（多造型）时绝不猜造型。
  const ambiguous = repairPromptReferences({ incomingPrompt: '近景：姜采薇站在院门口，肩背绷紧。', catalog });
  assert.equal(ambiguous.added.some((item) => item.assetName === '姜采薇'), false);
  assert.ok(ambiguous.ambiguousMentions.some((item) => item.assetName === '姜采薇'));
});

test('参考图修复：目录排除带名字的历史候选/旧图快照，不把它们当成可绑定变体', () => {
  assert.equal(catalog.some((entry) => entry.variantId === 'v_xu_candidate_named'), false);
  assert.equal(catalog.some((entry) => entry.variantName === '徐牧·候选旧图'), false);
  const result = repairPromptReferences({ incomingPrompt: '(@徐牧·候选旧图 | 徐牧) 站在院中。', catalog });
  assert.equal(result.unresolved.length, 1);
  assert.equal(result.unresolved[0].status, 'variant-not-found');
  assert.equal(result.unresolved[0].candidates.some((tag) => tag.includes('候选旧图')), false);
  assert.equal(result.added.some((item) => item.variantName === '徐牧·候选旧图'), false);
});

test('导出包：头部包含可用目录、参考图核对说明和逐镜参考图诊断（缺绑/多造型/无效标签）', () => {
  const episodes = [{
    id: 'ep1', episodeNo: 1, title: '第1集',
    shots: [
      { id: 's1', shotNo: 1, title: '缺物品绑定', prompt: '【分镜】姜采薇·居家劳作造型握着镰刀站在院中。' },
      { id: 's2', shotNo: 2, title: '多造型待选', prompt: '【分镜】徐牧走进院中，目光扫过四周。' },
      { id: 's3', shotNo: 3, title: '无效旧标签', prompt: '【分镜】(@石碾 | 物品) 特写，(@姜采薇·居家劳作造型 | 姜采薇) 站在一旁。' },
    ],
  }];
  const pkg = buildPromptExportPackage({ projectId: 'p1', projectTitle: '一品布衣', episodes, catalog });
  const header = pkg.text.split('# ===== 以下为分镜提示词')[0];
  assert.match(header, /优先核对参考素材（重点）/);
  assert.match(header, /未解析或缺图的标签会阻止该分镜写入/);
  assert.match(header, /导出前参考图诊断/);
  assert.match(header, /第1集 分镜1：画面描述提到物品「镰刀」但尚未绑定.*导入时可自动补绑 \(@镰刀 \| 物品\)/);
  assert.match(header, /第1集 分镜2：画面描述提到角色「徐牧」但有多个可用变体，导入不会猜绑/);
  assert.match(header, /第1集 分镜3：现有标签 \(@石碾 \| 物品\) 无法解析（variant-not-found）.*导入会拦截/);
  assert.equal(parsePromptImport(pkg.text).entries.length, 3, '诊断注释不能干扰分镜正文解析');
});

test('canonicalPromptText/promptHash：CRLF 与首尾空行不影响哈希，正文改动会变', () => {
  assert.equal(canonicalPromptText('\r\n  第一行\r\n\r\n第二行  \r\n'), '  第一行\n\n第二行  ');
  assert.equal(promptHash('A\r\n\r\nB\r\n'), promptHash('\nA\n\nB'));
  assert.notEqual(promptHash('A\n\nB'), promptHash('A\n\nC'));
  assert.equal(PROMPT_TRANSFER_FILE_VERSION, 2);
});

test('auditPromptReferenceMatch：正文新增角色/道具/场景漏绑标签时阻断，绑定后通过', () => {
  const missing = auditPromptReferenceMatch({
    prompt: '【分镜时序】\n徐牧站在徐牧家院子中，手里拿着镰刀，面对刀疤男。\n音效：风声。',
    catalog,
  });
  const codes = missing.map((x) => `${x.assetName}:${x.code}`);
  assert.ok(codes.includes('徐牧:ambiguous-mention') || codes.includes('刀疤男:unbound-mention'));
  assert.ok(missing.some((x) => x.variantName === '镰刀' && x.code === 'unbound-mention'));
  assert.ok(codes.some((x) => x.startsWith('徐牧家院子:ambiguous-mention')));

  const ok = auditPromptReferenceMatch({
    prompt: '【整体设定】\n- 角色：(@徐牧·棍夫粗布短打造型 | 徐牧)\n- 角色：(@刀疤男·打手造型 | 刀疤男)\n- 场景：(@徐牧家院子·日间默认视角 | 徐牧家院子)\n- 物品：(@镰刀 | 物品)\n\n徐牧在院子里拿着镰刀面对刀疤男。\n音效：风声。',
    catalog,
  });
  assert.deepEqual(ok, []);
});

test('auditPromptReferenceMatch：台词/音效提到的名字不触发误报', () => {
  const issues = auditPromptReferenceMatch({
    prompt: '【分镜时序】\n刀疤男抬手。\n刀疤男：{徐牧，把镰刀放下！}\n音效：镰刀落地声。\n【负面提示词】\n不出现姜采薇。',
    catalog,
  });
  assert.deepEqual(issues.map((x) => `${x.assetName}:${x.code}`), ['刀疤男:unbound-mention']);
});

test('auditPromptReferenceMatch：明确提到某个造型时不因资产正名同时出现而误判多造型歧义', () => {
  const issues = auditPromptReferenceMatch({
    prompt: '【分镜时序】\n徐牧穿着棍夫粗布短打造型站在院中。',
    catalog,
  });
  const hit = issues.find((x) => x.assetName === '徐牧');
  assert.equal(hit?.code, 'unbound-mention');
  assert.deepEqual(hit?.candidates, ['(@徐牧·棍夫粗布短打造型 | 徐牧)']);
  assert.ok(!issues.some((x) => x.assetName === '徐牧' && x.code === 'ambiguous-mention'));
});

test('auditPromptReferenceMatch：已绑定旧造型但正文写了另一个造型时报告不匹配', () => {
  const issues = auditPromptReferenceMatch({
    prompt: '【整体设定】\n- 角色：(@徐牧·棍夫粗布短打造型 | 徐牧)\n\n徐牧换上了现代土木工程师造型站在院中。',
    catalog,
  });
  const hit = issues.find((x) => x.assetName === '徐牧');
  assert.equal(hit?.code, 'variant-mismatch');
  assert.deepEqual(hit?.candidates, ['(@徐牧·现代土木工程师造型 | 徐牧)']);
});

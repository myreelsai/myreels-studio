import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportPromptBatch, importPromptBatch, promptImportOptionsFromArgs } from '../lib/story/prompt-transfer-service.js';
import { parsePromptImport, promptHash } from '../lib/story/prompt-transfer.js';
import { dialogueDiff } from '../lib/story/shot-prompt-guard.js';

const BASE = 'https://fake.local';
const TOKEN = 'test-token';

const assets = [
  { id: 'a_xu', name: '徐牧', assetType: 'character', aliasNames: [] },
  { id: 'a_jiang', name: '姜采薇', assetType: 'character', aliasNames: [] },
  { id: 'a_yard', name: '徐牧家院子', assetType: 'scene', aliasNames: [] },
  { id: 'a_items', name: '物品', assetType: 'item', aliasNames: [] },
];
const variantFixtures = {
  a_xu: [
    { id: 'v_xu_gun', name: '徐牧·棍夫粗布短打造型', variantType: 'costume', imageUrl: 'https://img/xu-gun.png', aliasNames: [] },
    { id: 'v_xu_modern', name: '徐牧·现代土木工程师造型', variantType: 'costume', imageUrl: 'https://img/xu-modern.png', aliasNames: [] },
  ],
  a_jiang: [
    { id: 'v_jiang_home', name: '姜采薇·居家劳作造型', variantType: 'costume', imageUrl: 'https://img/jiang-home.png', aliasNames: [] },
  ],
  a_yard: [
    { id: 'v_yard_night', name: '徐牧家院子·夜晚默认视角', variantType: 'lighting_view', imageUrl: 'https://img/yard-night.png', aliasNames: [] },
  ],
  a_items: [
    { id: 'v_coins', name: '铜钱', variantType: 'main', imageUrl: 'https://img/coins.png', aliasNames: ['铜板'] },
    { id: 'v_sickle', name: '镰刀', variantType: 'main', imageUrl: 'https://img/sickle.png', aliasNames: [] },
    { id: 'v_lantern', name: '油灯', variantType: 'main', imageUrl: '', userFileId: 'uf-lantern-1', aliasNames: [] },
  ],
};

const originalS1 = [
  '【整体设定】',
  '- 角色：(@姜采薇·居家劳作造型 | 姜采薇)',
  '- 角色：(@徐牧·棍夫粗布短打造型 | 徐牧)',
  '- 场景：(@徐牧家院子·夜晚默认视角 | 徐牧家院子)',
  '- 物品：(@铜钱 | 物品)',
  '',
  '镜头1 姜采薇双手捧钱，低声说：{徐郎，奴家今日卖柴七担，赚了十四文钱。}',
  '镜头2 徐牧从院门走近。',
].join('\n');
const optimizedS1 = '优化后的夜景镜头：姜采薇双手捧着铜钱，低声说：{徐郎，奴家今日卖柴七担，赚了十四文钱。} 徐牧从院门走近，月光压低身影。';
const originalS2 = '(@镰刀 | 物品) 从手中滑落，砸在青石地上。';
const originalS3 = '(@徐牧·棍夫粗布短打造型 | 徐牧) 在院子里回头。';
const optimizedS3 = '优化后的镜头：徐牧在院中回头，衣角被夜风吹动。';

function jsonRes(status, obj) {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
}

function makeMock({ failIds = [], videoSchema = null } = {}) {
  const calls = [];
  const schema = videoSchema || {
    prompt: { maxLength: 4000 },
    images: { maxFiles: 8 },
    duration: { options: [{ value: 15 }] },
  };
  const shotsByEpisode = {
    ep1: [
      {
        id: 's1', episodeId: 'ep1', shotNo: 1, title: '夜院奉钱', durationSeconds: 12, prompt: originalS1,
        description: '短摘要1', metadata: { source: 'analyzer', keepMe: true },
        variants: [{ id: 'seg1', usedAssets: { characters: [{ assetId: 'a_jiang', variantId: 'v_jiang_home', variantName: '姜采薇·居家劳作造型', assetName: '姜采薇' }] } }],
      },
      { id: 's2', episodeId: 'ep1', shotNo: 2, title: '镰刀落地', durationSeconds: 3, prompt: originalS2, variants: [] },
    ],
    ep2: [
      { id: 's3', episodeId: 'ep2', shotNo: 1, title: '回头', durationSeconds: 4, prompt: originalS3, variants: [] },
    ],
  };
  const prev = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    const path = u.pathname;
    const method = String(init.method || 'GET').toUpperCase();
    let body = null;
    try { body = init.body ? JSON.parse(init.body) : null; } catch { body = init.body; }
    calls.push({ method, path, query: Object.fromEntries(u.searchParams), body });
    if (method === 'GET' && path === '/api/v1/story-projects/p1') {
      return jsonRes(200, { success: true, data: { id: 'p1', title: '一品布衣', metadata: { videoModelSlug: 'vid-test', defaultVideoModel: 'vid-test' } } });
    }
    if (method === 'GET' && path === '/api/v1/tools') {
      return jsonRes(200, { success: true, data: { items: [{ slug: 'vid-test', name: '测试视频模型', modelName: 'vid-test', userInputSchema: schema }] } });
    }
    if (method === 'GET' && path === '/api/v1/story-projects/p1/episodes') {
      const items = [
        { id: 'ep1', episodeNo: 1, title: '第1集', scriptAnalysisStatus: 'completed' },
        { id: 'ep2', episodeNo: 2, title: '第2集', scriptAnalysisStatus: 'completed' },
      ];
      return jsonRes(200, { success: true, data: { items, pagination: { total: items.length, hasMore: false } } });
    }
    if (method === 'GET' && path === '/api/v1/story-projects/p1/assets') {
      return jsonRes(200, { success: true, data: { items: assets, pagination: { total: assets.length, hasMore: false } } });
    }
    const variantMatch = path.match(/^\/api\/v1\/story-assets\/([^/]+)\/variants$/);
    if (method === 'GET' && variantMatch) {
      const items = variantFixtures[variantMatch[1]] || [];
      return jsonRes(200, { success: true, data: { items, pagination: { total: items.length, hasMore: false } } });
    }
    const shotsMatch = path.match(/^\/api\/v1\/story-episodes\/([^/]+)\/shots$/);
    if (method === 'GET' && shotsMatch) {
      const items = shotsByEpisode[shotsMatch[1]] || [];
      return jsonRes(200, { success: true, data: { items, pagination: { total: items.length, hasMore: false } } });
    }
    const updateMatch = path.match(/^\/api\/v1\/story-shots\/([^/]+)$/);
    if (method === 'PUT' && updateMatch) {
      const id = updateMatch[1];
      if (failIds.includes(id)) return jsonRes(400, { success: false, message: 'bad request' });
      for (const list of Object.values(shotsByEpisode)) {
        const shot = list.find((item) => item.id === id);
        if (shot) {
          Object.assign(shot, body || {});
          return jsonRes(200, { success: true, data: shot });
        }
      }
      return jsonRes(404, { success: false });
    }
    return jsonRes(404, { success: false, message: `unexpected ${method} ${path}` });
  };
  return {
    calls,
    shotsByEpisode,
    restore: () => { globalThis.fetch = prev; },
  };
}

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'myreels-prompt-transfer-'));
  return Promise.resolve(fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

function renderBatch(entries) {
  const lines = ['# MyReels.AI 批量分镜提示词（优化稿）'];
  const episodes = [...new Set(entries.map((entry) => entry.episodeNo))].sort((a, b) => a - b);
  for (const episodeNo of episodes) {
    lines.push('', `=== 第 ${episodeNo} 集 ===`);
    for (const entry of entries.filter((item) => item.episodeNo === episodeNo)) {
      lines.push('', `=== 分镜 No. ${entry.shotNo} ===`, entry.prompt);
    }
  }
  return `${lines.join('\n')}\n`;
}

function editedEntries(filePath, edits) {
  const parsed = parsePromptImport(readFileSync(filePath, 'utf8'));
  return parsed.entries.map((entry) => {
    const next = edits[`${entry.episodeNo}:${entry.shotNo}`];
    return next === undefined ? entry : { ...entry, prompt: next };
  });
}

test('工具参数默认值：不传 bindMentions 时仍启用保守补绑，显式 false 才关闭；dryRun 默认 true', () => {
  assert.deepEqual(promptImportOptionsFromArgs(undefined), {
    dryRun: true,
    allowDialogueChange: false,
    force: false,
    repairRefs: true,
    bindMentions: true,
  });
  assert.deepEqual(promptImportOptionsFromArgs({ dryRun: false, bindMentions: false }), {
    dryRun: false,
    allowDialogueChange: false,
    force: false,
    repairRefs: true,
    bindMentions: false,
  });
  assert.equal(promptImportOptionsFromArgs({ bindMentions: undefined }).bindMentions, true);
  assert.equal(promptImportOptionsFromArgs({ repairRefs: false }).repairRefs, false);
});

test('导出：写 TXT+同名清单，多集一次导出且只读不写故事台', async () => {
  const mock = makeMock();
  try {
    await withTempDir(async (dir) => {
      const outPath = join(dir, 'batch.txt');
      const result = await exportPromptBatch({
        base: BASE, token: TOKEN, projectId: 'p1', episodeNos: [1, 2], outPath, now: new Date('2026-12-26T13:00:00.000Z'),
      });
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.filePath, outPath);
      assert.equal(result.manifestPath, join(dir, 'batch.manifest.json'));
      assert.deepEqual(result.episodes, [1, 2]);
      assert.equal(result.shots, 3);
      assert.equal(result.catalogCount, 7);
      assert.equal(mock.calls.some((call) => call.method !== 'GET'), false);
      const raw = readFileSync(outPath, 'utf8');
      assert.ok(raw.startsWith('\uFEFF# MyReels.AI 批量分镜提示词'));
      const parsed = parsePromptImport(raw);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.entries.length, 3);
      assert.equal(mock.shotsByEpisode.ep1[0].prompt, originalS1, '导出不得改写故事台');
      const manifest = JSON.parse(readFileSync(result.manifestPath, 'utf8'));
      assert.equal(manifest.projectId, 'p1');
      assert.equal(manifest.episodes[0].shots[0].shotId, 's1');
      assert.equal(manifest.episodes[0].shots[0].promptHash, promptHash(originalS1));
      assert.match(raw, /\(@铜钱 \| 物品\)/);
    });
  } finally { mock.restore(); }
});

test('导入：默认 dryRun 预检不 PUT；dryRun=false 才写入；补回参考图标签且再次导入幂等', async () => {
  const mock = makeMock();
  try {
    await withTempDir(async (dir) => {
      const outPath = join(dir, 'batch.txt');
      const exported = await exportPromptBatch({ base: BASE, token: TOKEN, projectId: 'p1', episodeNos: [1, 2], outPath });
      assert.equal(exported.ok, true);
      const entries = editedEntries(outPath, {
        '1:1': optimizedS1,
        '1:2': originalS2,
        '2:1': optimizedS3,
      });
      writeFileSync(outPath, renderBatch(entries), 'utf8');

      const preview = await importPromptBatch({ base: BASE, token: TOKEN, filePath: outPath });
      assert.equal(preview.dryRun, true);
      assert.equal(preview.ok, true, JSON.stringify(preview));
      assert.equal(preview.matched, 3);
      assert.equal(preview.planned, 2);
      assert.equal(preview.unchanged, 1);
      assert.equal(preview.updated, 0);
      assert.equal(preview.refsAdded, 5);
      assert.equal(preview.shotsWithRefsRepaired.length, 2);
      assert.equal(mock.calls.some((call) => call.method === 'PUT'), false, 'dryRun 不能写故事台');
      assert.equal(mock.shotsByEpisode.ep1[0].prompt, originalS1);

      const applied = await importPromptBatch({ base: BASE, token: TOKEN, filePath: outPath, dryRun: false });
      assert.equal(applied.ok, true, JSON.stringify(applied));
      assert.equal(applied.dryRun, false);
      assert.equal(applied.updated, 2);
      assert.equal(applied.planned, 2);
      assert.equal(applied.failed.length, 0);
      const puts = mock.calls.filter((call) => call.method === 'PUT');
      assert.equal(puts.length, 2);
      const s1Put = puts.find((call) => call.path.endsWith('/s1'));
      assert.equal(s1Put.body.method, undefined);
      assert.equal(s1Put.body.description, s1Put.body.prompt);
      assert.match(s1Put.body.prompt, /^【参考图绑定】\n/);
      assert.match(s1Put.body.prompt, /- 角色：\(@姜采薇·居家劳作造型 \| 姜采薇\)/);
      assert.match(s1Put.body.prompt, /- 角色：\(@徐牧·棍夫粗布短打造型 \| 徐牧\)/);
      assert.match(s1Put.body.prompt, /- 场景：\(@徐牧家院子·夜晚默认视角 \| 徐牧家院子\)/);
      assert.match(s1Put.body.prompt, /- 物品：\(@铜钱 \| 物品\)/);
      assert.ok(s1Put.body.prompt.includes(optimizedS1));
      assert.equal(s1Put.body.metadata.keepMe, true, '原 metadata 字段必须保留');
      assert.equal(s1Put.body.metadata.videoPrompt, s1Put.body.prompt);
      assert.equal(s1Put.body.metadata.videoPromptSource, 'story_workbench_prompt_import');
      assert.equal(s1Put.body.metadata.storyWorkbenchDraftPrompt, s1Put.body.prompt.trim());
      assert.ok(s1Put.body.metadata.storyWorkbenchDraftPromptUpdatedAt);
      assert.equal(dialogueDiff(originalS1, s1Put.body.prompt).changed, false, '补标签不能改台词');
      const s3Put = puts.find((call) => call.path.endsWith('/s3'));
      assert.match(s3Put.body.prompt, /\(@徐牧·棍夫粗布短打造型 \| 徐牧\)/);
      assert.ok(s3Put.body.prompt.includes(optimizedS3));
      const s2Put = puts.find((call) => call.path.endsWith('/s2'));
      assert.equal(s2Put, undefined, '内容未变的分镜不应写入');

      const again = await importPromptBatch({ base: BASE, token: TOKEN, filePath: outPath, dryRun: false });
      assert.equal(again.ok, true, JSON.stringify(again));
      assert.equal(again.updated, 0);
      assert.equal(again.planned, 0);
      assert.equal(again.unchanged, 3);
      assert.equal(again.blocked.length, 0, '已导入并补好标签后再次导入应视为无需改动，而不是冲突');
      assert.equal(mock.calls.filter((call) => call.method === 'PUT').length, 2);
    });
  } finally { mock.restore(); }
});

test('导入：台词被改默认拦截且不写；用户明确同意后 allowDialogueChange=true 才放行', async () => {
  const mock = makeMock();
  try {
    await withTempDir(async (dir) => {
      const outPath = join(dir, 'dialogue.txt');
      await exportPromptBatch({ base: BASE, token: TOKEN, projectId: 'p1', episodeNos: [1], outPath });
      const changedDialogue = optimizedS1.replace('赚了十四文钱', '赚了二十文钱');
      const entries = editedEntries(outPath, { '1:1': changedDialogue, '1:2': originalS2 });
      writeFileSync(outPath, renderBatch(entries), 'utf8');
      const blocked = await importPromptBatch({ base: BASE, token: TOKEN, filePath: outPath, dryRun: false });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.updated, 0);
      assert.equal(blocked.blocked.length, 1);
      assert.match(blocked.blocked[0], /台词有改动.*已拒绝写入/);
      assert.match(blocked.blocked[0], /赚了二十文钱/);
      assert.equal(mock.calls.some((call) => call.method === 'PUT'), false);
      assert.equal(mock.shotsByEpisode.ep1[0].prompt, originalS1);

      const allowed = await importPromptBatch({ base: BASE, token: TOKEN, filePath: outPath, dryRun: false, allowDialogueChange: true });
      assert.equal(allowed.ok, true, JSON.stringify(allowed));
      assert.equal(allowed.updated, 1);
      assert.match(mock.shotsByEpisode.ep1[0].prompt, /赚了二十文钱/);
    });
  } finally { mock.restore(); }
});

test('导入：导出后故事台被并发修改默认拦截，force=true 才覆盖', async () => {
  const mock = makeMock();
  try {
    await withTempDir(async (dir) => {
      const outPath = join(dir, 'conflict.txt');
      await exportPromptBatch({ base: BASE, token: TOKEN, projectId: 'p1', episodeNos: [1], outPath });
      mock.shotsByEpisode.ep1[0].prompt = `${originalS1}\n外部并发修改。`;
      const entries = editedEntries(outPath, { '1:1': optimizedS1, '1:2': originalS2 });
      writeFileSync(outPath, renderBatch(entries), 'utf8');
      const blocked = await importPromptBatch({ base: BASE, token: TOKEN, filePath: outPath, dryRun: false });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.updated, 0);
      assert.equal(blocked.blocked.length, 1);
      assert.match(blocked.blocked[0], /哈希不一致.*force=true/);
      assert.equal(mock.calls.some((call) => call.method === 'PUT'), false);
      assert.match(mock.shotsByEpisode.ep1[0].prompt, /外部并发修改/);
      const forced = await importPromptBatch({ base: BASE, token: TOKEN, filePath: outPath, dryRun: false, force: true });
      assert.equal(forced.ok, true, JSON.stringify(forced));
      assert.equal(forced.updated, 1);
      assert.ok(mock.shotsByEpisode.ep1[0].prompt.includes(optimizedS1));
    });
  } finally { mock.restore(); }
});

test('导入：单集 WebUI 格式无清单也能按 projectId+episodeNo 匹配；缺上下文时阻断', async () => {
  const mock = makeMock();
  try {
    await withTempDir(async (dir) => {
      const filePath = join(dir, 'webui-single.txt');
      writeFileSync(filePath, `# MyReels.AI 单集分镜提示词\n# 集：第1集\n\n=== 分镜 No. 1 ===\n${optimizedS1}\n`, 'utf8');
      const noContext = await importPromptBatch({ base: BASE, token: TOKEN, filePath, dryRun: true });
      assert.equal(noContext.ok, false);
      assert.match(noContext.blockers.join('；'), /无法确定故事项目/);
      const ok = await importPromptBatch({ base: BASE, token: TOKEN, filePath, projectId: 'p1', episodeNo: 1, dryRun: true });
      assert.equal(ok.ok, true, JSON.stringify(ok));
      assert.deepEqual(ok.episodes, [1]);
      assert.equal(ok.totalEntries, 1);
      assert.equal(ok.matched, 1);
      assert.equal(ok.planned, 1);
      assert.equal(ok.refsAdded, 4);
    });
  } finally { mock.restore(); }
});

test('导入：清单按稳定 shotId 匹配，分镜在故事台被重新编号后仍能写回原镜头', async () => {
  const mock = makeMock();
  try {
    await withTempDir(async (dir) => {
      const outPath = join(dir, 'renumber.txt');
      await exportPromptBatch({ base: BASE, token: TOKEN, projectId: 'p1', episodeNos: [1], outPath });
      mock.shotsByEpisode.ep1[0].shotNo = 9;
      const entries = editedEntries(outPath, { '1:1': optimizedS1, '1:2': originalS2 });
      writeFileSync(outPath, renderBatch(entries), 'utf8');
      const result = await importPromptBatch({ base: BASE, token: TOKEN, filePath: outPath, dryRun: true });
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.matched, 2);
      assert.equal(result.planned, 1);
      assert.ok(result.shotsWithRefsRepaired.some((line) => line.includes('分镜1')));
    });
  } finally { mock.restore(); }
});

test('导入：部分 PUT 失败如实回报，其余已成功的分镜保留', async () => {
  const mock = makeMock({ failIds: ['s3'] });
  try {
    await withTempDir(async (dir) => {
      const outPath = join(dir, 'partial.txt');
      await exportPromptBatch({ base: BASE, token: TOKEN, projectId: 'p1', episodeNos: [1, 2], outPath });
      const entries = editedEntries(outPath, { '1:1': optimizedS1, '1:2': originalS2, '2:1': optimizedS3 });
      writeFileSync(outPath, renderBatch(entries), 'utf8');
      const result = await importPromptBatch({ base: BASE, token: TOKEN, filePath: outPath, dryRun: false });
      assert.equal(result.ok, false);
      assert.equal(result.planned, 2);
      assert.equal(result.updated, 1);
      assert.equal(result.failed.length, 1);
      assert.match(result.failed[0], /第2集 分镜1：写入失败（HTTP 400/);
      assert.ok(mock.shotsByEpisode.ep1[0].prompt.includes(optimizedS1));
      assert.equal(mock.shotsByEpisode.ep2[0].prompt, originalS3);
    });
  } finally { mock.restore(); }
});

test('导入：默认保守补绑会补齐画面里的完整造型与物品，台词/音效里的名字不误绑，可直接回写', async () => {
  const mock = makeMock();
  try {
    await withTempDir(async (dir) => {
      const outPath = join(dir, 'mentions.txt');
      mock.shotsByEpisode.ep1[1].prompt = [
        '【分镜】姜采薇·居家劳作造型双手捧着铜钱站在院中，镰刀靠在脚边。',
        '姜采薇低声说：{徐牧，把被褥拿来。}',
        '音效：远处传来徐牧的喊声。',
        '【负面提示词】不要出现被褥、徐牧。',
      ].join('\n');
      const exported = await exportPromptBatch({ base: BASE, token: TOKEN, projectId: 'p1', episodeNos: [1], outPath });
      assert.equal(exported.ok, true);
      const raw = readFileSync(outPath, 'utf8');
      assert.match(raw, /第1集 分镜2：画面描述提到物品「铜钱」但尚未绑定/);
      assert.match(raw, /第1集 分镜2：画面描述提到物品「镰刀」但尚未绑定/);
      assert.doesNotMatch(raw, /第1集 分镜2：.*被褥|第1集 分镜2：.*徐牧/);

      const preview = await importPromptBatch({ base: BASE, token: TOKEN, filePath: outPath });
      assert.equal(preview.ok, true, JSON.stringify(preview));
      assert.equal(preview.planned, 1);
      assert.equal(preview.unchanged, 1);
      assert.equal(preview.refsAdded, 3);
      assert.equal(preview.warnings.length, 0, '台词/音效/负面里的名字不能产生候选警告');
      assert.equal(mock.calls.some((call) => call.method === 'PUT'), false);

      const applied = await importPromptBatch({ base: BASE, token: TOKEN, filePath: outPath, dryRun: false });
      assert.equal(applied.ok, true, JSON.stringify(applied));
      assert.equal(applied.updated, 1);
      const s2Put = mock.calls.find((call) => call.method === 'PUT' && call.path.endsWith('/s2'));
      assert.ok(s2Put, '应写入补好参考图的分镜2');
      assert.match(s2Put.body.prompt, /\(@姜采薇·居家劳作造型 \| 姜采薇\)/);
      assert.match(s2Put.body.prompt, /\(@铜钱 \| 物品\)/);
      assert.match(s2Put.body.prompt, /\(@镰刀 \| 物品\)/);
      assert.doesNotMatch(s2Put.body.prompt, /\(@被褥 \| 物品\)|\(\@[^)]*\| 徐牧\)/);
      assert.ok(s2Put.body.prompt.includes('姜采薇低声说：{徐牧，把被褥拿来。}'));
      assert.equal(dialogueDiff(mock.shotsByEpisode.ep1[1].prompt, s2Put.body.prompt).changed, false);

      const again = await importPromptBatch({ base: BASE, token: TOKEN, filePath: outPath, dryRun: true });
      assert.equal(again.ok, true, JSON.stringify(again));
      assert.equal(again.planned, 0);
    });
  } finally { mock.restore(); }
});

test('导入：只有 userFileId 的在用变体视为有图，可作为参考图正常写入，不被误拦', async () => {
  const mock = makeMock();
  try {
    await withTempDir(async (dir) => {
      const outPath = join(dir, 'user-file-variant.txt');
      await exportPromptBatch({ base: BASE, token: TOKEN, projectId: 'p1', episodeNos: [1], outPath });
      const entries = editedEntries(outPath, {
        '1:2': '特写：桌上的油灯轻轻晃动，火苗压低。',
      });
      writeFileSync(outPath, renderBatch(entries), 'utf8');
      const preview = await importPromptBatch({ base: BASE, token: TOKEN, filePath: outPath, dryRun: true });
      assert.equal(preview.ok, true, JSON.stringify(preview));
      assert.equal(preview.planned, 1);
      assert.equal(preview.blocked.length, 0);
      assert.equal(preview.unresolvedRefs.length, 0);
      assert.ok(preview.shotsWithRefsRepaired.some((line) => line.includes('分镜2') && line.includes('油灯')));
    });
  } finally { mock.restore(); }
});

test('导入：即使分镜内容未改，已有无效/缺图标签也会被拦截并报告，不写回', async () => {
  const mock = makeMock();
  try {
    await withTempDir(async (dir) => {
      const outPath = join(dir, 'bad-existing-ref.txt');
      mock.shotsByEpisode.ep1[1].prompt = '(@石碾 | 物品) 特写，(@姜采薇·居家劳作造型 | 姜采薇) 站在一旁。';
      const exported = await exportPromptBatch({ base: BASE, token: TOKEN, projectId: 'p1', episodeNos: [1], outPath });
      assert.equal(exported.ok, true);
      const raw = readFileSync(outPath, 'utf8');
      assert.match(raw, /第1集 分镜2：现有标签 \(@石碾 \| 物品\) 无法解析（variant-not-found）.*导入会拦截/);

      const result = await importPromptBatch({ base: BASE, token: TOKEN, filePath: outPath, dryRun: false });
      assert.equal(result.ok, false);
      assert.equal(result.planned, 0);
      assert.equal(result.updated, 0);
      assert.equal(result.blocked.length, 1);
      assert.match(result.blocked[0], /参考图绑定无法解析.*\(@石碾 \| 物品\) — variant-not-found/);
      assert.ok(result.unresolvedRefs.some((line) => line.includes('石碾') && line.includes('variant-not-found')));
      assert.equal(mock.calls.some((call) => call.method === 'PUT'), false);
      assert.match(mock.shotsByEpisode.ep1[1].prompt, /\(@石碾 \| 物品\)/);
    });
  } finally { mock.restore(); }
});

test('导入：优化稿新增未知标签只拦截该分镜，其余分镜正常写入', async () => {
  const mock = makeMock();
  try {
    await withTempDir(async (dir) => {
      const outPath = join(dir, 'mix-valid-invalid.txt');
      await exportPromptBatch({ base: BASE, token: TOKEN, projectId: 'p1', episodeNos: [1], outPath });
      const entries = editedEntries(outPath, {
        '1:1': optimizedS1,
        '1:2': '(@不存在的人 | 角色) 推门而入，(@石碾 | 物品) 特写。',
      });
      writeFileSync(outPath, renderBatch(entries), 'utf8');
      const result = await importPromptBatch({ base: BASE, token: TOKEN, filePath: outPath, dryRun: false });
      assert.equal(result.ok, false);
      assert.equal(result.planned, 1);
      assert.equal(result.updated, 1);
      assert.equal(result.blocked.length, 1);
      assert.match(result.blocked[0], /分镜2.*参考图绑定无法解析/);
      assert.equal(result.unresolvedRefs.length, 2);
      assert.equal(mock.calls.filter((call) => call.method === 'PUT').length, 1);
      assert.ok(mock.shotsByEpisode.ep1[0].prompt.includes(optimizedS1));
      assert.equal(mock.shotsByEpisode.ep1[1].prompt, originalS2, '被拦截的分镜不能写入');
    });
  } finally { mock.restore(); }
});

test('导入：有效变体被换绑时在预检给出变更警告，不静默放行', async () => {
  const mock = makeMock();
  try {
    await withTempDir(async (dir) => {
      const outPath = join(dir, 'rebind.txt');
      await exportPromptBatch({ base: BASE, token: TOKEN, projectId: 'p1', episodeNos: [2], outPath });
      const entries = editedEntries(outPath, {
        '2:1': '优化后的镜头：(@徐牧·现代土木工程师造型 | 徐牧) 在院子里回头，衣角被夜风吹动。',
      });
      writeFileSync(outPath, renderBatch(entries), 'utf8');
      const preview = await importPromptBatch({ base: BASE, token: TOKEN, filePath: outPath, dryRun: true });
      assert.equal(preview.ok, true, JSON.stringify(preview));
      assert.equal(preview.planned, 1);
      assert.ok(preview.warnings.some((line) => /参考图已变更/.test(line) && /棍夫粗布短打造型/.test(line) && /现代土木工程师造型/.test(line)));
      assert.equal(mock.calls.some((call) => call.method === 'PUT'), false);
    });
  } finally { mock.restore(); }
});

test('导出：头部写明视频模型硬限制，并逐镜诊断超长提示词', async () => {
  const mock = makeMock({ videoSchema: { prompt: { maxLength: 120 }, images: { maxFiles: 4 }, duration: { options: [{ value: 15 }] } } });
  try {
    await withTempDir(async (dir) => {
      const outPath = join(dir, 'limits.txt');
      const exported = await exportPromptBatch({ base: BASE, token: TOKEN, projectId: 'p1', episodeNos: [1], outPath });
      assert.equal(exported.ok, true, JSON.stringify(exported));
      const raw = readFileSync(outPath, 'utf8');
      assert.match(raw, /# 生成硬限制：视频模型「测试视频模型」；提示词上限 120 字；单段时长上限 15s；参考图上限 4 张/);
      assert.match(raw, /第1集 分镜1：当前提示词 \d+ 字 > 模型上限 120 字；必须在优化稿中精简到 120 字以内/);
    });
  } finally { mock.restore(); }
});

test('导入：回写前校验模型硬约束，提示词超长或参考图数量超限都拒绝写入，且不写任何内容', async () => {
  // s1 原提示词已超长；s2 仅有一条短提示词但 schema 只允许 1 张参考图，修复后会绑角色+物品超限。
  const mock = makeMock({ videoSchema: { prompt: { maxLength: 80 }, images: { maxFiles: 1 }, duration: { options: [{ value: 15 }] } } });
  try {
    await withTempDir(async (dir) => {
      const outPath = join(dir, 'too-long.txt');
      await exportPromptBatch({ base: BASE, token: TOKEN, projectId: 'p1', episodeNos: [1], outPath });
      const entries = editedEntries(outPath, {
        '1:1': '短稿仍保留全部原台词：姜采薇说：{徐郎，奴家今日卖柴七担，赚了十四文钱。} 徐牧走近。',
        '1:2': '近景：姜采薇·居家劳作造型握着镰刀站在院中。',
      });
      writeFileSync(outPath, renderBatch(entries), 'utf8');
      const preview = await importPromptBatch({ base: BASE, token: TOKEN, filePath: outPath, dryRun: true });
      assert.equal(preview.ok, false);
      assert.equal(preview.planned, 0);
      assert.equal(preview.updated, 0);
      assert.equal(preview.blocked.length, 2);
      assert.ok(preview.blocked.every((line) => /修复参考图后仍不满足模型硬约束/.test(line)));
      assert.ok(preview.blocked.some((line) => /提示词 \d+ 字 > 模型上限 80/.test(line)));
      assert.ok(preview.blocked.some((line) => /参考图 2 张 > 模型上限 1/.test(line)));

      const applied = await importPromptBatch({ base: BASE, token: TOKEN, filePath: outPath, dryRun: false });
      assert.equal(applied.ok, false);
      assert.equal(applied.updated, 0);
      assert.equal(mock.calls.some((call) => call.method === 'PUT'), false);
      assert.equal(mock.shotsByEpisode.ep1[0].prompt, originalS1);
      assert.equal(mock.shotsByEpisode.ep1[1].prompt, originalS2);
    });
  } finally { mock.restore(); }
});

test('导入：文件里的分镜一个都匹配不上时不算成功，且不写入', async () => {
  const mock = makeMock();
  try {
    await withTempDir(async (dir) => {
      const filePath = join(dir, 'none.txt');
      writeFileSync(filePath, '=== 第 1 集 ===\n=== 分镜 No. 99 ===\n不存在的分镜\n', 'utf8');
      const result = await importPromptBatch({ base: BASE, token: TOKEN, filePath, projectId: 'p1', dryRun: false });
      assert.equal(result.ok, false);
      assert.equal(result.matched, 0);
      assert.equal(result.ignored.length, 1);
      assert.match(result.ignored[0], /当前集没有编号 99 的分镜/);
      assert.match(result.blockers.join('；'), /都没有匹配到当前故事台分镜/);
      assert.equal(mock.calls.some((call) => call.method === 'PUT'), false);
    });
  } finally { mock.restore(); }
});

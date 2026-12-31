// 预算与记账：主图也受预算约束、提交即记账、分析费用按任务只记一次。
// 平台接口全部 stub，状态写在临时目录，不提交真实任务、不扣点。
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import module from 'node:module';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const HOME = mkdtempSync(join(tmpdir(), 'myreels-budget-'));
const STORE = join(HOME, '.dsh', 'storages', 'myreels-studio');
mkdirSync(STORE, { recursive: true });
Object.assign(process.env, { USERPROFILE: HOME, HOME, MYREELS_RUNS_DIR: join(HOME, 'runs') });
module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/dsh-tools') return { url: 'data:text/javascript,export function defineTool(def){return def;}', shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
const BASE = 'https://fake.local';
const PRICE = 14;
const realFetch = globalThis.fetch;
const realSetTimeout = globalThis.setTimeout;
// 只加速轮询间隔（5/10/15/30 秒），不碰 20 秒请求超时。
globalThis.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, [5000, 10000, 15000, 30000].includes(ms) ? 1 : ms, ...args);

let world;
const json = (data, status = 200) => new Response(JSON.stringify({ success: status < 400, data }), { status, headers: { 'content-type': 'application/json' } });
const items = (list) => json({ items: list, pagination: { total: list.length, hasMore: false } });
globalThis.fetch = async (input, init = {}) => {
  const path = new URL(String(input)).pathname.replace('/api/v1', '');
  const method = String(init.method || 'GET').toUpperCase();
  const body = init.body ? JSON.parse(init.body) : null;
  await new Promise((resolve) => setImmediate(resolve));
  if (path === '/story-projects/p1') return json({ id: 'p1', metadata: world.metadata });
  if (path === '/story-projects/p1/assets' && method === 'GET') return items(world.assets);
  if (path === '/story-projects/p1/assets') { world.created += 1; world.assets.push({ id: 'new', ...body }); return json({ id: 'new', ...body }); }
  if (path === '/story-projects/p1/episodes') return items([]);
  if (path === '/tools') return items([{ id: 'tool-1', slug: 'img-1', serviceId: 's', modelName: 'img', name: '图片', estimatedCost: PRICE }]);
  if (path === '/story-projects/p1/assets/generate-batch') {
    const id = body.assetIds[0];
    if (world.failMain.has(id)) return json({}, 500);
    world.mains.push(id);
    world.onMain?.(id);
    return json({ items: [{ taskId: `main-${id}` }] });
  }
  if (path === '/story-projects/p1/assets/candidates/generate-batch') {
    world.draws += 1;
    if (!world.drawOk) return json({}, 500);
    const clientKey = body.candidates[0].clientKey;
    return json({ candidates: [{ clientKey, id: 'cand-1', variantId: 'cand-1' }], groups: [{ success: true, items: [{ clientKey, taskId: 'draw-1' }] }] });
  }
  if (path === '/story-scripts/sc1/analyze') return json({ task: { id: 'analysis-new' }, run: { status: 'queued' } });
  let m = /^\/story-asset-variants\/([^/]+)\/generate$/.exec(path);
  if (m) { world.variants.push(m[1]); await world.onVariant?.(m[1]); return json({ task: { id: `var-${m[1]}` } }); }
  m = /^\/story-assets\/([^/]+)\/variants$/.exec(path);
  if (m && method === 'POST') return json({ id: `v-${m[1]}` });
  if (m) return items([{ id: `v-${m[1]}`, name: '默认造型', prompt: '造型', status: 'active', ...(world.variants.includes(`v-${m[1]}`) ? { imageUrl: 'https://img/v.png', userFileId: 9 } : {}) }]);
  m = /^\/story-assets\/([^/]+)$/.exec(path);
  if (m && method === 'PUT') { world.mainPuts += 1; return json({ id: m[1], ...body }); }
  if (m) return json({ id: m[1], ...(world.mains.includes(m[1]) && !world.noImage ? { referenceImageUrl: world.fileIdOnly ? null : 'https://img/m.png', referenceUserFileId: 8 } : {}) });
  m = /^\/tasks\/([^/]+)$/.exec(path);
  if (m && world.taskStatus[m[1]]) return world.taskStatus[m[1]] === 'blind' ? json({}, 500) : world.taskStatus[m[1]] === 'gone' ? json({}, 404) : json({ status: world.taskStatus[m[1]] });
  if (m && m[1] !== 'stream') return m[1].startsWith('analysis') ? (world.analysis[m[1]] ? json(world.analysis[m[1]]) : json({}, 404)) : json({ status: 'completed' });
  if (path === '/story-workbench/generated-results/sync') return json({ syncStatus: 'synced' });
  return json({}, 404);
};

const people = (n) => Array.from({ length: n }, (_, i) => ({ id: `a${i + 1}`, name: `角色${i + 1}`, assetType: 'character', description: '描述', referenceImageUrl: null, referenceUserFileId: null }));
const writeRun = (runId, patch = {}) => writeFileSync(join(STORE, `${runId}.json`), JSON.stringify({ runId, schemaVersion: 1, projectId: 'p1', episodeId: 'e1', canvasProjectId: 1, settings: { assetReview: 'auto' }, stage: 'ANALYSIS_DONE', ...patch }));
const readRun = (runId) => JSON.parse(readFileSync(join(STORE, `${runId}.json`), 'utf8'));
const load = async (name) => (await import(`../lib/tools/${name}.js`)).default({});
const advance = await load('run-advance');
const assetAdd = await load('asset-add');
const assetMain = await load('asset-main');
const assetFix = await load('assetfix');
const waitTool = await load('wait');
const analysisRetry = await load('analysis-retry');
const { projectSpentPoints, updateRunState } = await import('../lib/core/state.js');
const { createBudget } = await import('../lib/core/spend.js');
const setBudget = (points) => { world.metadata.runBudgetPoints = points; };

beforeEach(() => {
  for (const name of readdirSync(STORE)) rmSync(join(STORE, name), { force: true });
  writeFileSync(join(STORE, 'auth.json'), JSON.stringify({ accessToken: 't', apiBaseUrl: BASE, loggedOut: false }));
  world = {
    assets: people(3), created: 0, mains: [], variants: [], draws: 0, failMain: new Set(), analysis: {}, taskStatus: {}, mainPuts: 0,
    metadata: {
      harnessSettingsRequired: false, imageModelSlug: 'img-1', assetReview: 'auto', imageParallelism: 10, canvasProjectId: 1, runBudgetPoints: 0,
      defaultCharacterTemplateSlug: '1', defaultSceneTemplateSlug: '2', defaultItemTemplateSlug: '3', defaultCreatureTemplateSlug: '4',
      defaultCharacterRatio: '9:16', defaultSceneRatio: '9:16', defaultItemRatio: '1:1', defaultCreatureRatio: '1:1',
    },
  };
  writeRun('run-one');
});
after(() => { globalThis.fetch = realFetch; globalThis.setTimeout = realSetTimeout; rmSync(HOME, { recursive: true, force: true }); });

test('补图：并发生成主图也不会超预算，被拦下时已花的点数照常记账', async () => {
  const r = await advance.execute({ runId: 'run-one', stage: 'assets', budgetPoints: 30 });
  assert.equal(r.stage, 'BLOCKED');
  assert.equal(world.mains.length, 2, '30 点只够 2 张主图');
  assert.equal(world.variants.length, 0);
  assert.equal(r.estimatedCost, 28);
  assert.equal(readRun('run-one').spentPoints, 28);
  assert.equal(r.blockers.filter((b) => b.includes('预算不足')).length, 2, '主图、变体各提示一次，不按资产刷屏');
  // 再调一次：累计花费已记住，一张都不会再提交
  world.assets.forEach((a) => { if (world.mains.includes(a.id)) a.referenceImageUrl = 'https://img/m.png'; });
  await advance.execute({ runId: 'run-one', stage: 'assets', budgetPoints: 30 });
  assert.equal(world.mains.length + world.variants.length, 2);
  assert.equal(readRun('run-one').spentPoints, 28);
});

test('补图：预算一开始就不够时一张都不提交；其它集的花费也算在内', async () => {
  writeRun('run-two', { spentPoints: 100 });
  const r = await advance.execute({ runId: 'run-one', stage: 'assets', budgetPoints: 110 });
  assert.equal(r.stage, 'BLOCKED');
  assert.equal(world.mains.length + world.variants.length, 0);
  assert.equal(readRun('run-one').spentPoints || 0, 0);
});

test('补图：预算充足时主图和变体各记一次；预算刚好够也能全部完成', async () => {
  const r = await advance.execute({ runId: 'run-one', stage: 'assets', budgetPoints: 6 * PRICE });
  assert.equal(r.stage, 'ASSETS_DONE', JSON.stringify(r.blockers));
  assert.deepEqual([world.mains.length, world.variants.length], [3, 3]);
  assert.equal(r.estimatedCost, 6 * PRICE);
  assert.equal(readRun('run-one').spentPoints, 6 * PRICE);
});

test('补图：主图提交失败不记账，也不会在没有垫图时生成该资产的变体；其它资产照常', async () => {
  world.failMain.add('a2');
  const r = await advance.execute({ runId: 'run-one', stage: 'assets' });
  assert.deepEqual(world.variants.sort(), ['v-a1', 'v-a3']);
  assert.equal(readRun('run-one').spentPoints, 4 * PRICE);
  assert.ok(r.blockers.some((b) => b.includes('角色2')));
});

test('单独补主图：受预算约束并记账', async () => {
  setBudget(30);
  const r = await assetMain.execute({ runId: 'run-one', action: 'ensure' });
  assert.equal(r.ok, false);
  assert.equal(world.mains.length, 2);
  assert.equal(readRun('run-one').spentPoints, 28);
});

test('补建资产：预算不够时不建空资产；够时主图和变体都记账；只建不出图不花钱', async () => {
  setBudget(20);
  const add = (generate) => assetAdd.execute({ runId: 'run-one', assetType: 'character', name: '田松', description: '官头', generate });
  const blocked = await add(true);
  assert.equal(blocked.ok, false);
  assert.equal(world.created + world.mains.length, 0);
  setBudget(28);
  assert.equal((await add(true)).ok, true);
  assert.equal(readRun('run-one').spentPoints, 28);
  world.assets = [];
  assert.equal((await add(false)).ok, true);
  assert.equal(readRun('run-one').spentPoints, 28);
});

test('资产修复：主图加抽卡超预算时一张都不出；后续失败时已出的主图仍记账', async () => {
  setBudget(20);
  const fix = () => assetFix.execute({ runId: 'run-one', assetName: '角色1', variantName: '默认造型', regenerate: true });
  assert.equal((await fix()).ok, false);
  assert.equal(world.mains.length + world.draws, 0);
  setBudget(28);
  const r = await fix();
  assert.equal(r.ok, false);
  assert.deepEqual([world.mains.length, world.draws], [1, 1], JSON.stringify(r.blockers));
  assert.equal(readRun('run-one').spentPoints, PRICE, '主图已扣点要记账；抽卡没提交成功不记');
});

test('剧本分析：按平台实际花费记账，多集共用一个任务只记一次', async () => {
  world.analysis['analysis-1'] = { status: 'completed', actualCost: 1.7384 };
  for (const id of ['run-one', 'run-two', 'run-three']) writeRun(id, { taskId: 'analysis-1', stage: 'ANALYSIS_SUBMITTED' });
  for (const id of ['run-one', 'run-two', 'run-three', 'run-one']) assert.equal((await waitTool.execute({ runId: id, timeoutSec: 5 })).done, true);
  assert.equal(projectSpentPoints('p1'), 174);
  assert.equal(readRun('run-two').stage, 'ANALYSIS_DONE', '记账不影响分析状态');
  // 重新分析是新任务，另记一笔；失败的任务平台不扣点，不记
  world.analysis['analysis-2'] = { status: 'completed', actualCost: 0.28 };
  world.analysis['analysis-3'] = { status: 'failed', actualCost: 0 };
  writeRun('run-four', { taskId: 'analysis-2' });
  writeRun('run-five', { taskId: 'analysis-3' });
  await waitTool.execute({ runId: 'run-four', timeoutSec: 5 });
  await waitTool.execute({ runId: 'run-five', timeoutSec: 5 });
  assert.equal(projectSpentPoints('p1'), 174 + 29, '0.28 在平台账单里是 29 点');
});

test('没等分析结果就直接补图：先补记分析花费再判断预算', async () => {
  world.analysis['analysis-1'] = { status: 'completed', actualCost: 1.7384 };
  writeRun('run-one', { taskId: 'analysis-1' });
  const r = await advance.execute({ runId: 'run-one', stage: 'assets', budgetPoints: 180 });
  assert.equal(r.stage, 'BLOCKED');
  assert.equal(world.mains.length, 0);
  assert.equal(readRun('run-one').spentPoints, 174);
});

test('主图没等到结果：再次调用只续查，不重复提交、不重复扣点；出图后继续生成变体', async () => {
  world.assets = people(1);
  world.noImage = true;
  world.taskStatus['main-a1'] = 'blind';
  for (let i = 0; i < 3; i += 1) {
    const r = await advance.execute({ runId: 'run-one', stage: 'assets', budgetPoints: 2 * PRICE });
    assert.equal(r.stage, 'BLOCKED');
    assert.ok(r.blockers.some((b) => b.includes('不会重复提交')), JSON.stringify(r.blockers));
  }
  assert.deepEqual([world.mains.length, world.variants.length, readRun('run-one').spentPoints], [1, 0, PRICE]);
  world.noImage = false;
  delete world.taskStatus['main-a1'];
  const done = await advance.execute({ runId: 'run-one', stage: 'assets', budgetPoints: 2 * PRICE });
  assert.equal(done.stage, 'ASSETS_DONE', JSON.stringify(done.blockers));
  assert.deepEqual([world.mains.length, world.variants.length, readRun('run-one').spentPoints], [1, 1, 2 * PRICE]);
  assert.deepEqual(readRun('run-one').pendingMains, {});
});

test('主图任务确认失败后，下次调用才重新提交', async () => {
  world.assets = people(1);
  world.noImage = true;
  world.taskStatus['main-a1'] = 'blind';
  await advance.execute({ runId: 'run-one', stage: 'assets' });
  world.taskStatus['main-a1'] = 'failed';
  await advance.execute({ runId: 'run-one', stage: 'assets' });
  assert.equal(world.mains.length, 2);
  assert.deepEqual(readRun('run-one').pendingMains, {}, '有最终结果的任务不再保留');
});

test('主图已就绪但暂时只有文件 id：同一次调用就继续生成变体', async () => {
  world.assets = people(1);
  world.fileIdOnly = true;
  const r = await advance.execute({ runId: 'run-one', stage: 'assets' });
  assert.equal(r.stage, 'ASSETS_DONE', JSON.stringify(r.blockers));
  assert.deepEqual([world.mains.length, world.variants.length], [1, 1]);
});

test('补主图、补建资产、资产修复：没经过 wait 也会先补记分析花费再判断预算', async () => {
  world.analysis['analysis-1'] = { status: 'completed', actualCost: 1.7384 };
  setBudget(180);
  for (const run of [
    () => assetMain.execute({ runId: 'run-one', action: 'ensure' }),
    () => assetAdd.execute({ runId: 'run-one', assetType: 'item', name: '良弓', description: '弓', generate: true }),
    () => assetFix.execute({ runId: 'run-one', assetName: '角色1', variantName: '默认造型', regenerate: true }),
  ]) {
    writeRun('run-one', { taskId: 'analysis-1' });
    assert.equal((await run()).ok, false);
    assert.equal(world.mains.length + world.variants.length + world.draws + world.created, 0);
    assert.equal(readRun('run-one').spentPoints, 174);
  }
});

test('重新提交分析：上一次的花费先记下来；还没完成的分析不按临时费用记账', async () => {
  world.analysis['analysis-1'] = { status: 'completed_with_errors', actualCost: 1.7384 };
  writeRun('run-one', { taskId: 'analysis-1', scriptId: 'sc1', scriptText: '第1集' });
  assert.equal((await analysisRetry.execute({ runId: 'run-one', confirm: true })).ok, true);
  assert.deepEqual([readRun('run-one').taskId, readRun('run-one').spentPoints], ['analysis-new', 174]);
  world.analysis['analysis-new'] = { status: 'processing', actualCost: 0.5 };
  setBudget(1);
  await assetMain.execute({ runId: 'run-one', action: 'ensure' });
  assert.equal(readRun('run-one').spentPoints, 174);
  world.analysis['analysis-new'] = { status: 'completed', actualCost: 1 };
  await waitTool.execute({ runId: 'run-one', timeoutSec: 5 });
  assert.equal(readRun('run-one').spentPoints, 274);
});

test('同一 run 补图期间另一个工具也在记账：两边的花费和记录都保留', async () => {
  world.assets = people(1);
  world.onVariant = () => updateRunState('run-one', (s) => ({ ...s, spentPoints: s.spentPoints + 100, candidateDraws: [{ candidateId: 'c1' }], analysisCharges: { x: 1 } }));
  await advance.execute({ runId: 'run-one', stage: 'assets' });
  const state = readRun('run-one');
  assert.equal(state.spentPoints, 100 + 2 * PRICE);
  assert.equal(state.stage, 'ASSETS_DONE');
  assert.deepEqual([state.candidateDraws.length, state.analysisCharges, state.generated.length], [1, { x: 1 }, 1]);
});

test('提交失败的主图退回预算，后面的资产还能用；资产修复抽卡提交成功即记账', async () => {
  const budget = createBudget(readRun('run-one'), PRICE);
  assert.equal(budget.reserve(PRICE).allow, true);
  assert.equal(budget.reserve(PRICE).allow, false);
  budget.release(PRICE);
  assert.equal(budget.reserve(PRICE).allow, true);
  // 并发 1：第一个提交失败，退回的额度给第二个
  world.metadata.imageParallelism = 1;
  world.failMain.add('a1');
  setBudget(PRICE);
  await assetMain.execute({ runId: 'run-one', action: 'ensure' });
  assert.deepEqual(world.mains, ['a2']);
  setBudget(0);
  world.drawOk = true;
  world.taskStatus['draw-1'] = 'failed';
  world.assets[2].referenceImageUrl = 'https://img/m.png';
  const r = await assetFix.execute({ runId: 'run-one', assetName: '角色3', variantName: '默认造型', regenerate: true });
  assert.equal(world.draws, 1, JSON.stringify(r.blockers));
  assert.equal(readRun('run-one').spentPoints, 2 * PRICE, JSON.stringify(r.blockers));
});

test('补主图、资产修复与 run_advance 共用续查：换着工具调用也不会重复提交主图', async () => {
  world.assets = people(1);
  world.noImage = true;
  world.taskStatus['main-a1'] = 'blind';
  const fix = () => assetFix.execute({ runId: 'run-one', assetName: '角色1', variantName: '默认造型', regenerate: true });
  await fix();
  await fix();
  await assetMain.execute({ runId: 'run-one', action: 'ensure' });
  await assetMain.execute({ runId: 'run-one', action: 'ensure' });
  await advance.execute({ runId: 'run-one', stage: 'assets' });
  assert.deepEqual([world.mains.length, world.draws, readRun('run-one').spentPoints], [1, 0, PRICE]);
});

test('主图任务在平台上查无记录、以其他状态结束或超过 6 小时：允许重新提交，不会永远卡住', async () => {
  for (const status of ['gone', 'error', 'completed_with_errors', 'expired']) {
    world.assets = people(1);
    world.mains = [];
    world.noImage = true;
    world.taskStatus['main-a1'] = 'blind';
    writeRun('run-one');
    await advance.execute({ runId: 'run-one', stage: 'assets' });
    assert.equal(world.mains.length, 1);
    if (status === 'expired') updateRunState('run-one', (s) => ({ ...s, pendingMains: { a1: { ...s.pendingMains.a1, submittedAt: new Date(Date.now() - 7 * 3600 * 1000).toISOString() } } }));
    else world.taskStatus['main-a1'] = status;
    world.onMain = () => { world.noImage = false; delete world.taskStatus['main-a1']; };
    const r = await advance.execute({ runId: 'run-one', stage: 'assets' });
    world.onMain = null;
    assert.equal(world.mains.length, 2, status);
    assert.equal(r.stage, 'ASSETS_DONE', status + JSON.stringify(r.blockers));
    world.variants = [];
  }
});

test('同一 run 并行补不同资产：各自的主图任务都记得住，之后不会重复提交', async () => {
  world.assets = people(2);
  world.noImage = true;
  Object.assign(world.taskStatus, { 'main-a1': 'blind', 'main-a2': 'blind' });
  await Promise.all(['角色1', '角色2'].map((assetName) => advance.execute({ runId: 'run-one', stage: 'assets', assetName })));
  assert.deepEqual(Object.keys(readRun('run-one').pendingMains).sort(), ['a1', 'a2']);
  await advance.execute({ runId: 'run-one', stage: 'assets' });
  assert.equal(world.mains.length, 2);
  assert.equal(readRun('run-one').spentPoints, 2 * PRICE);
});

test('换一集继续：同一资产的主图还在等结果时不会重复提交，出图后两集都能正常往下走', async () => {
  world.assets = people(1);
  world.noImage = true;
  world.taskStatus['main-a1'] = 'blind';
  writeRun('run-two', { episodeId: 'e2' });
  await advance.execute({ runId: 'run-one', stage: 'assets' });
  await advance.execute({ runId: 'run-two', stage: 'assets' });
  assert.equal(world.mains.length, 1);
  assert.equal(projectSpentPoints('p1'), PRICE);
  world.noImage = false;
  delete world.taskStatus['main-a1'];
  assert.equal((await advance.execute({ runId: 'run-two', stage: 'assets' })).stage, 'ASSETS_DONE');
  assert.deepEqual([world.mains.length, world.variants.length, projectSpentPoints('p1')], [1, 1, 2 * PRICE]);
  assert.deepEqual(readRun('run-one').pendingMains, {}, '由哪一集提交的记录都要清掉');
});

test('主图还没有结果时不拿造型图顶替；任务确认没出图后才回退', async () => {
  world.assets = people(1);
  world.noImage = true;
  world.variants = ['v-a1']; // 已有造型图
  world.taskStatus['main-a1'] = 'blind';
  const waiting = await assetMain.execute({ runId: 'run-one', action: 'ensure' });
  assert.equal(waiting.ok, false);
  assert.equal(world.mainPuts, 0);
  assert.ok(readRun('run-one').pendingMains.a1);
  world.taskStatus['main-a1'] = 'completed';
  const r = await assetMain.execute({ runId: 'run-one', action: 'ensure' });
  assert.deepEqual([r.ok, r.fallback, world.mainPuts, world.mains.length], [true, ['角色1'], 1, 1]);
});

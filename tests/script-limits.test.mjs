// 剧本存稿与长度上限：本机存全文、提交前按平台上限检查、多集重试不重复提交。
// 平台接口全部 stub，状态写在临时目录，不提交真实任务。
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import module from 'node:module';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { checkScriptLength, scriptLengthIssue } from '../lib/story/script-limits.js';
import { compareDirectorShots } from '../lib/story/script-format.js';

const HOME = mkdtempSync(join(tmpdir(), 'myreels-script-'));
const STORE = join(HOME, '.dsh', 'storages', 'myreels-studio');
mkdirSync(STORE, { recursive: true });
Object.assign(process.env, { USERPROFILE: HOME, HOME });
module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/dsh-tools') return { url: 'data:text/javascript,export function defineTool(def){return def;}', shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
const BASE = 'https://fake.local';
const realFetch = globalThis.fetch;
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, ms === 3000 ? 1 : ms, ...args); // 只加速轮询间隔

let world;
const json = (data, status = 200, extra = {}) => new Response(JSON.stringify({ success: status < 400, data, ...extra }), { status, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (input, init = {}) => {
  const path = new URL(String(input)).pathname.replace('/api/v1', '');
  const method = String(init.method || 'GET').toUpperCase();
  const body = init.body ? JSON.parse(init.body) : null;
  if (method !== 'GET') world.writes.push(path);
  if (path === '/users/me') return json({ id: 1, username: 't' });
  if (path === '/story-projects/p1') return json({ id: 'p1', title: '剧', metadata: world.metadata });
  if (path === '/story-projects/p1/episodes' && method === 'GET') return json({ items: world.episodes });
  if (path === '/story-projects/p1/episodes') { const ep = { id: `ep${body.episodeNo}`, episodeNo: body.episodeNo }; world.episodes.push(ep); return json(ep); }
  if (path === '/tools/story-analyzer-analysis') return json({ userInputSchema: { script_text: { maxLength: world.maxLength } } });
  const shots = /^\/story-episodes\/([^/]+)\/shots$/.exec(path);
  if (shots) return json({ items: world.shots?.[shots[1]] || [] });
  const scripts = /^\/story-episodes\/([^/]+)\/scripts$/.exec(path);
  if (scripts && method === 'GET' && world.offline) return json(null, 500);
  if (scripts && method === 'GET') return json({ items: world.platformScripts?.[scripts[1]] || [] });
  if (scripts) { world.scripts.push(body.rawText); return json({ id: 'sc1', ...(world.savedText === undefined ? {} : { rawText: world.savedText }) }); }
  if (path === '/story-scripts/sc1/analyze') {
    if (world.reject) return json(null, 400, { message: world.reject });
    if (world.lost) { world.analyzed.push(body); return json(null, 500); }
    if (world.noTask) return json({});
    if (world.busy?.()) return json(null, 409);
    world.analyzed.push(body);
    const taskId = `task-${world.analyzed.length}`;
    return json({ task: { id: taskId }, run: { status: 'queued' }, episodes: world.returned?.(taskId) || [] });
  }
  const task = /^\/tasks\/([^/]+)$/.exec(path);
  if (task) return json(world.tasks[task[1]] || { status: 'queued' });
  return json({}, 404);
};

const load = async (name) => (await import(`../lib/tools/${name}.js`)).default({});
const tools = Object.fromEntries(await Promise.all(['run-start', 'episode-add', 'episode-batch', 'analysis-confirm', 'analysis-retry', 'wait'].map(async (name) => [name, await load(name)])));
const check = await load('script-check');
const split = await load('script-split');
const runs = () => readdirSync(STORE).filter((n) => n.endsWith('.json') && n !== 'auth.json').map((n) => JSON.parse(readFileSync(join(STORE, n), 'utf8'))).sort((a, b) => a.episodeNo - b.episodeNo);
const episode = (no, chars) => {
  const head = `第${no}集\n\n【${no}-1 日 内 屋里】\n人物：甲\n△甲走进来。\n甲：`;
  return head + '话'.repeat(chars - head.length);
};

beforeEach(() => {
  for (const name of readdirSync(STORE)) rmSync(join(STORE, name), { force: true });
  writeFileSync(join(STORE, 'auth.json'), JSON.stringify({ accessToken: 't', apiBaseUrl: BASE, loggedOut: false }));
  world = { metadata: { harnessSettingsRequired: false, analysisReview: 'manual', canvasProjectId: 1, projectGroupId: 1 }, episodes: [], scripts: [], analyzed: [], tasks: {}, writes: [], maxLength: 200000 };
});
after(() => { globalThis.fetch = realFetch; globalThis.setTimeout = realSetTimeout; rmSync(HOME, { recursive: true, force: true }); });

test('单集上限 3 万字、整份上限 20 万字；多集合计超过 3 万不算超', () => {
  assert.equal(scriptLengthIssue(episode(1, 30000)), '');
  assert.match(scriptLengthIssue(episode(1, 30001)), /第1集约 30001 字，超过单集上限 30000/);
  assert.equal(scriptLengthIssue([1, 2, 3].map((n) => episode(n, 25000)).join('\n\n')), '');
  assert.match(scriptLengthIssue([episode(1, 100), episode(2, 31000), episode(3, 100)].join('\n\n')), /^第2集约/);
  assert.match(scriptLengthIssue(Array.from({ length: 8 }, (_, i) => episode(i + 1, 26000)).join('\n')), /剧本共 \d+ 字，超过一次提交的上限 200000 字/);
  assert.match(scriptLengthIssue('话'.repeat(30001)), /^剧本约/);
  assert.equal(scriptLengthIssue(episode(1, 30000).replaceAll('\n', '\r\n')), '', 'Windows 换行不多算字数');
});

test('各种分集写法都能识别，不误拦；场次号不当成分集', () => {
  const long = '话'.repeat(20000);
  for (const mark of [(n) => `第${'一二'[n - 1]}集`, (n) => `第 ${n} 集 开端`, (n) => `# 第${n}集`, (n) => `【第${n}集】`, (n) => `**第${n}集**`, (n) => `EP0${n}`, (n) => `Episode ${n}`, (n) => `${n}集`, (n) => `#${n}`, (n) => `第${n}話`, (n) => `=== 第${n}集 ===`, (n) => `- 第${n}集`, (n) => `> 第${n}集`, (n) => `「第${n}集」`, (n) => `〖第${n}集〗`, (n) => `第${'壹贰'[n - 1]}集`, (n) => `S01E0${n}`]) {
    for (const eol of ['\n', '\r\n', '\r']) assert.equal(scriptLengthIssue([1, 2].map((n) => `${mark(n)}${eol}${long}`).join(eol)), '', mark(1));
  }
  assert.notEqual(scriptLengthIssue(`EP01\n${long}\nEP001-SC002\n${long}`), '');
  for (const text of [`EP${' '.repeat(190000)}x`, `#${' '.repeat(190000)}x`, '第'.repeat(190000), `Ep 1${'0'.repeat(190000)}`]) {
    const started = performance.now();
    scriptLengthIssue(text);
    assert.ok(performance.now() - started < 500, '异常文本不能卡住进程');
  }
});

test('先建剧本、确认后再分析：超过 2 万字也提交全文', async () => {
  const script = episode(1, 29000);
  const added = await tools['episode-add'].execute({ projectId: 'p1', episodeNo: 1, script });
  assert.equal(added.analysisPending, true, JSON.stringify(added));
  assert.equal(world.analyzed.length, 0);
  const r = await tools['analysis-confirm'].execute({ runId: added.runId, confirm: true });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(world.analyzed[0].script_text, script);
});

test('超长剧本在建项目/建集之前就拦下，平台上不留空壳', async () => {
  const script = episode(1, 30001);
  const results = [
    await tools['run-start'].execute({ title: '新剧', script }),
    await tools['run-start'].execute({ title: '新剧', script, confirmProjectName: true }),
    await tools['episode-add'].execute({ projectId: 'p1', episodeNo: 1, script, confirmAnalysis: true }),
  ];
  for (const r of results) {
    assert.equal(r.ok, false);
    assert.ok(r.blockers.some((b) => b.includes('超过单集上限')), JSON.stringify(r));
    assert.ok(!r.settingsPending && !r.settingsQuestion && !r.runId, '没有创建项目，不能提示去项目设置');
  }
  for (const args of [{ episodes: [{ episodeNo: 1, script }] }, { batches: [{ fromEpisode: 1, toEpisode: 2, script: `${script}\n\n${episode(2, 100)}` }] }]) {
    const r = await tools['episode-batch'].execute({ projectId: 'p1', confirmAnalysis: true, ...args });
    assert.match(r.failed[0].error, /超过单集上限/);
  }
  assert.deepEqual(world.writes, []);
  assert.deepEqual(runs(), []);
});

test('新建项目仍先确认名称，包括没填剧名时', async () => {
  for (const title of ['新剧', '']) {
    const r = await tools['run-start'].execute({ title, script: episode(1, 100) });
    assert.equal(r.needsProjectNameConfirmation, true);
  }
});

test('平台拒绝时把原因带给用户', async () => {
  world.reject = '第 1 集超过单集上限';
  const r = await tools['episode-add'].execute({ projectId: 'p1', episodeNo: 1, script: episode(1, 100), confirmAnalysis: true });
  assert.ok(r.blockers.some((b) => b.includes('400') && b.includes('第 1 集超过单集上限')), JSON.stringify(r.blockers));
});

const submitBatch = async () => {
  const script = [1, 2, 3].map((n) => episode(n, 9000)).join('\n\n');
  world.episodes = [1, 2, 3].map((n) => ({ id: `ep${n}`, episodeNo: n }));
  const r = await tools['episode-batch'].execute({ projectId: 'p1', confirmAnalysis: true, batches: [{ fromEpisode: 1, toEpisode: 3, script }] });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.submitted.length, 3);
  return script;
};

test('多集一起分析失败后自动重试：提交全文且只重提一次，三集都跟到新任务', async () => {
  const script = await submitBatch();
  world.tasks = { 'task-1': { status: 'failed', errorMessage: 'R2 upload timeout' }, 'task-2': { status: 'completed' } };
  for (const run of runs()) assert.equal((await tools.wait.execute({ runId: run.runId, timeoutSec: 10, intervalSec: 3 })).status, 'completed');
  assert.equal(world.analyzed.length, 2);
  assert.equal(world.analyzed[1].script_text, script);
  assert.deepEqual(world.analyzed[1].finalParameters.episode_range, [1, 3]);
  assert.deepEqual(runs().map((r) => [r.taskId, r.stage]), Array(3).fill(['task-2', 'ANALYSIS_DONE']));
});

test('三集同时等待：平台回复“已有分析在跑”时继续等，不误报失败、不重复提交', async () => {
  await submitBatch();
  world.tasks = { 'task-1': { status: 'failed', errorMessage: 'R2 upload timeout' }, 'task-2': { status: 'completed' } };
  world.busy = () => world.analyzed.length >= 2;
  const results = await Promise.all(runs().map((run) => tools.wait.execute({ runId: run.runId, timeoutSec: 10, intervalSec: 3 })));
  assert.deepEqual(results.map((r) => r.status), ['completed', 'completed', 'completed']);
  assert.equal(world.analyzed.length, 2);
});

test('手动重新提交：全文、集数范围都保留；平台按集返回不同任务时各集各用各的', async () => {
  const script = await submitBatch();
  world.returned = (taskId) => [1, 2, 3].map((n) => ({ episodeNo: n, episodeTaskId: n === 3 ? `${taskId}-b` : taskId }));
  const r = await tools['analysis-retry'].execute({ runId: runs()[2].runId, confirm: true });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.taskId, 'task-2-b');
  assert.equal(world.analyzed[1].script_text, script);
  assert.deepEqual(world.analyzed[1].finalParameters.episode_range, [1, 3]);
  assert.deepEqual(runs().map((x) => x.taskId), ['task-2', 'task-2', 'task-2-b']);
});

const OLD = (patch = {}) => ({ runId: 'old-run-1', projectId: 'p1', episodeId: 'ep1', episodeNo: 1, scriptId: 'sc1', scriptText: episode(1, 29000).replaceAll('\n', '\r\n').slice(0, 20000), stage: 'ANALYSIS_PENDING', settings: {}, ...patch });
const save = (state) => writeFileSync(join(STORE, `${state.runId}.json`), JSON.stringify(state));

test('旧版本截断过的存稿：从平台恢复原文后再提交，三个入口都一样；恢复结果写回本机', async () => {
  const original = episode(1, 29000);
  world.platformScripts = { ep1: [{ id: 'other', rawText: '别的剧本' }, { id: 'sc1', rawText: original.replaceAll('\n', '\r\n') }] };
  for (const name of ['analysis-confirm', 'analysis-retry']) {
    save(OLD());
    assert.equal((await tools[name].execute({ runId: 'old-run-1', confirm: true })).ok, true, name);
    assert.equal(world.analyzed.at(-1).script_text, original);
    assert.equal(runs()[0].scriptText, original);
  }
  save(OLD({ taskId: 'task-x' }));
  world.tasks = { 'task-x': { status: 'failed', errorMessage: 'R2 upload timeout' }, 'task-3': { status: 'completed' } };
  assert.equal((await waitFor({ runId: 'old-run-1' })).status, 'completed');
  assert.equal(world.analyzed.at(-1).script_text, original);
});

test('平台上没有、或内容对不上时不提交残缺剧本，提示重新创建', async () => {
  for (const scripts of [{}, { ep1: [{ id: 'sc1', rawText: episode(1, 15000) }] }, { ep1: [{ id: 'sc1', rawText: `改过${episode(1, 29000)}` }] }]) {
    world.platformScripts = scripts;
    save(OLD());
    const r = await tools['analysis-confirm'].execute({ runId: 'old-run-1', confirm: true });
    assert.ok(r.blockers.some((b) => b.includes('不完整')), JSON.stringify(r));
    save(OLD({ taskId: 'task-x' }));
    world.tasks['task-x'] = { status: 'failed', errorMessage: 'R2 upload timeout' };
    const waited = await waitFor({ runId: 'old-run-1' });
    assert.deepEqual([waited.status, waited.done], ['failed', true]);
    assert.match(waited.earlyWarnings[0], /不完整/);
  }
  assert.equal(world.analyzed.length, 0);
});

test('新存稿带字数和摘要：内容被改动或损坏时从平台恢复；恰好 2 万字的剧本不受影响', async () => {
  const script = episode(2, 20000);
  const added = await tools['episode-add'].execute({ projectId: 'p1', episodeNo: 2, script });
  const [state] = runs();
  assert.deepEqual([state.scriptChars, state.scriptSha256.length], [20000, 64]);
  save({ ...state, scriptText: script.slice(0, 15000) });
  world.platformScripts = { ep2: [{ id: 'sc1', rawText: `${script}多出来的` }] };
  assert.equal((await tools['analysis-confirm'].execute({ runId: added.runId, confirm: true })).ok, false);
  world.platformScripts = { ep2: [{ id: 'sc1', rawText: script }] };
  const r = await tools['analysis-confirm'].execute({ runId: added.runId, confirm: true });
  assert.deepEqual([r.ok, r.scriptChars], [true, 20000]);
  assert.equal(world.analyzed[0].script_text, script);
  save({ ...state, taskId: '' });
  world.platformScripts = {};
  assert.equal((await tools['analysis-confirm'].execute({ runId: added.runId, confirm: true })).ok, true, '完整的存稿不依赖平台');
});

test('多集一起提交的存稿损坏：从第一集下面找到原文恢复，同批各集一起修好', async () => {
  const script = await submitBatch();
  for (const run of runs()) save({ ...run, scriptText: script.slice(0, 9000) });
  world.platformScripts = { ep1: [{ id: 'sc1', rawText: script }] };
  assert.equal((await tools['analysis-retry'].execute({ runId: runs()[2].runId, confirm: true })).ok, true);
  assert.equal(world.analyzed[1].script_text, script);
  assert.ok(runs().every((run) => run.scriptText === script));
});

test('换行口径统一：Windows 换行的文件，检查、拆集、存稿、提交的字数都一致', async () => {
  const script = episode(1, 500);
  const windows = `\uFEFF${script.replaceAll('\n', '\r\n')}`;
  for (const action of ['classify', 'validate']) {
    const [a, b] = [await check.execute({ action, script }), await check.execute({ action, script: windows })];
    assert.equal(a.stats.chars, 500);
    assert.deepEqual(a, b);
  }
  assert.deepEqual(await split.execute({ script }), await split.execute({ script: windows }));
  const added = await tools['episode-add'].execute({ projectId: 'p1', episodeNo: 1, script: windows, confirmAnalysis: true });
  assert.equal(added.ok, true);
  assert.deepEqual([world.scripts[0], world.analyzed[0].script_text, runs()[0].scriptText], [script, script, script]);
  const long = await check.execute({ action: 'validate', script: episode(1, 30001) });
  assert.equal(long.issues[0].level, 'warn');
  assert.match(long.issues[0].message, /超过单集上限/);
});

test('整份上限读平台当前的值；读不到时用内置值；短剧本不多发请求', async () => {
  const script = [1, 2, 3].map((n) => episode(n, 20000)).join('\n\n');
  assert.equal(await checkScriptLength(BASE, 't', script), '');
  world.maxLength = 50000;
  assert.match(await checkScriptLength(BASE, 't', script), /上限 50000 字/);
  world.maxLength = 300000;
  const long = Array.from({ length: 11 }, (_, n) => episode(n + 1, 20000)).join('\n\n');
  assert.equal(await checkScriptLength(BASE, 't', long), '');
  assert.match(await checkScriptLength(BASE, '', long), /上限 200000 字/);
});

test('平台保存的剧本和原文不一致时，不提交分析', async () => {
  world.savedText = episode(1, 80);
  const r = await tools['episode-add'].execute({ projectId: 'p1', episodeNo: 1, script: episode(1, 100), confirmAnalysis: true });
  assert.ok(r.blockers.some((b) => b.includes('平台保存的剧本与原文不一致')), JSON.stringify(r.blockers));
  assert.equal(world.analyzed.length, 0);
});

test('导演本分析后核对分镜数量、编号和总时长', async () => {
  const shot = (no, seconds, title = `分镜${no}`) => ({ shotNo: no, durationSeconds: seconds, title, prompt: '' });
  const source = ['## 分镜1｜00:00—00:17（17 秒）', '分镜2　00:17-00:39　22秒', '分镜3 | 0-15s', '分镜4 30秒'].join('\n画面：……\n');
  const good = [shot(1, 17), shot(2, 22), shot(3, 15), shot(4, 30)];
  assert.deepEqual(compareDirectorShots(source, good), []);
  assert.deepEqual(compareDirectorShots(source, []), [], '还没有分镜时不下结论');
  assert.match(compareDirectorShots(source, good.slice(0, 3)).join('；'), /写了 4 个分镜，平台生成了 3 个；平台没有对应的分镜 4；.*84 秒，平台为 54 秒/);
  assert.match(compareDirectorShots(source, [...good, shot(5, 9, '')]).join('；'), /生成了 5 个/);
  assert.match(compareDirectorShots('分镜1 5秒\n分镜3 5秒', [shot(1, 5), shot(2, 5)]).join(), /编号不连续（从分镜 3 开始）/);
  assert.deepEqual(compareDirectorShots('分镜7 5秒\n分镜8 5秒', [shot(1, 5, ''), shot(2, 5, '')]), [], '编号接着上一集往下排是正常的');
  assert.deepEqual(compareDirectorShots('分镜1\n分镜2', [shot(1, 5), shot(2, 9)]), [], '没标注时长就不比时长');

  // 走 wait：多集时只核对本集；普通本模式不核对
  const script = `第1集\n\n分镜1 5秒\n分镜2 5秒\n\n第2集\n\n${source}`;
  world.episodes = [1, 2].map((n) => ({ id: `ep${n}`, episodeNo: n }));
  world.metadata.scriptAnalyzerScriptMode = 2;
  const r = await tools['episode-batch'].execute({ projectId: 'p1', confirmAnalysis: true, batches: [{ fromEpisode: 1, toEpisode: 2, script }] });
  assert.equal(r.ok, true, JSON.stringify(r));
  world.tasks['task-1'] = { status: 'completed_with_errors' };
  world.shots = { ep1: [shot(1, 5), shot(2, 5)], ep2: good.slice(0, 3) };
  const director = (result) => (result.earlyWarnings || []).filter((w) => w.startsWith('导演本核对'));
  assert.equal(director(await waitFor(r.submitted[0])).length, 0);
  assert.match(director(await waitFor(r.submitted[1]))[0], /写了 4 个分镜，平台生成了 3 个/);
  world.metadata.scriptAnalyzerScriptMode = 0;
  assert.equal(director(await waitFor(r.submitted[1])).length, 0);

  // 单集任务里传了整部剧本：只核对本集；剧本里找不到本集时不下结论
  world.metadata.scriptAnalyzerScriptMode = 2;
  for (const [episodeNo, shots, warned] of [[1, [shot(1, 5), shot(2, 5)], false], [2, good, false], [2, good.slice(0, 2), true], [9, good, false]]) {
    const added = await tools['episode-add'].execute({ projectId: 'p1', episodeNo, script, confirmAnalysis: true });
    world.tasks[added.taskId] = { status: 'completed' };
    world.shots[`ep${episodeNo}`] = shots;
    assert.equal(director(await waitFor(added)).length > 0, warned, `第 ${episodeNo} 集`);
  }
});

const waitFor = (run, patch = {}) => tools.wait.execute({ runId: run.runId, timeoutSec: 10, intervalSec: 3, ...patch });

test('一次提交被平台拆成几个任务时不自动重提：其它集不会被重新分析；用户确认后重提则整批换新任务', async () => {
  world.returned = (taskId) => [1, 2, 3].map((n) => ({ episodeNo: n, episodeTaskId: n === 3 ? `${taskId}-b` : taskId }));
  await submitBatch();
  for (const first of ['completed', 'processing', 'failed']) {
    world.tasks = { 'task-1': { status: first, errorMessage: 'R2 upload timeout' }, 'task-1-b': { status: 'failed', errorMessage: 'R2 upload timeout' } };
    const r = await waitFor(runs()[2]);
    assert.deepEqual([r.status, r.done], ['failed', true]);
    assert.match(r.earlyWarnings[0], /另一个分析任务/);
  }
  await waitFor(runs()[0]);
  assert.equal(world.analyzed.length, 1);
  await tools['analysis-retry'].execute({ runId: runs()[2].runId, confirm: true });
  assert.deepEqual(runs().map((x) => x.taskId), ['task-2', 'task-2', 'task-2-b']);
});

test('平台回复已有分析在跑、之后也没有换新任务：只提交一次，说明原因，空闲后也不再自动重提', async () => {
  const added = await tools['episode-add'].execute({ projectId: 'p1', episodeNo: 1, script: episode(1, 100), confirmAnalysis: true });
  world.tasks['task-1'] = { status: 'failed', errorMessage: 'R2 upload timeout' };
  world.busy = () => true;
  const submits = () => world.writes.filter((p) => p.endsWith('/analyze')).length;
  const before = submits();
  for (const timeoutSec of [10, 10]) {
    const r = await waitFor(added, { timeoutSec });
    assert.deepEqual([r.status, r.done], ['failed', true]);
    assert.match(r.earlyWarnings[0], /已有分析在跑/);
  }
  world.busy = null;
  await waitFor(added);
  assert.equal(submits() - before, 1);
  // 用户明确要求时仍可手动重提，之后照常等待
  world.tasks['task-2'] = { status: 'completed' };
  assert.equal((await tools['analysis-retry'].execute({ runId: added.runId, confirm: true })).ok, true);
  assert.equal((await waitFor(added)).status, 'completed');
});

test('自动重提被平台拒绝时说明原因；时间不够再等一轮时也如实返回', async () => {
  const added = await tools['episode-add'].execute({ projectId: 'p1', episodeNo: 1, script: episode(1, 100), confirmAnalysis: true });
  world.tasks['task-1'] = { status: 'failed', errorMessage: 'R2 upload timeout' };
  world.reject = '余额不足';
  assert.match((await waitFor(added)).earlyWarnings[0], /余额不足/);
  world.reject = '';
  world.busy = () => true;
  const r = await waitFor(added, { timeoutSec: 5, intervalSec: 15 });
  assert.deepEqual([r.status, r.done], ['failed', true]);
  assert.match(r.earlyWarnings[0], /409/);
});

test('多集提交时项目正忙，之后走确认入口提交：仍带完整集数范围', async () => {
  world.busy = () => true;
  const script = [1, 2].map((n) => episode(n, 100)).join('\n\n');
  const r = await tools['episode-batch'].execute({ projectId: 'p1', confirmAnalysis: true, batches: [{ fromEpisode: 1, toEpisode: 2, script }] });
  assert.equal(r.submitted[0].analyzeStatus, 'conflict-pending', JSON.stringify(r));
  assert.ok(r.blockers.some((b) => b.includes('已有分析在跑') && b.includes('重复扣点')), JSON.stringify(r.blockers));
  world.busy = null;
  assert.equal((await tools['analysis-confirm'].execute({ runId: r.submitted[0].runId, confirm: true })).ok, true);
  assert.deepEqual(world.analyzed[0].finalParameters.episode_range, [1, 2]);
});

test('重新提交已被平台受理但响应丢了（5xx）：之后不再自动提交第二次', async () => {
  const added = await tools['episode-add'].execute({ projectId: 'p1', episodeNo: 1, script: episode(1, 100), confirmAnalysis: true });
  world.tasks['task-1'] = { status: 'failed', errorMessage: 'R2 upload timeout' };
  world.lost = true;
  await waitFor(added);
  world.lost = false;
  const r = await waitFor(added);
  assert.equal(world.analyzed.length, 2);
  assert.match(r.earlyWarnings[0], /没有得到明确结果/);
});

test('多集共用任务、重新提交后响应丢了：之后等待其它集也不会再提交', async () => {
  await submitBatch();
  world.tasks = { 'task-1': { status: 'failed', errorMessage: 'R2 upload timeout' } };
  world.lost = true;
  await waitFor(runs()[0]);
  world.lost = false;
  for (const run of runs()) assert.match((await waitFor(run)).earlyWarnings[0], /没有得到明确结果/);
  assert.equal(world.analyzed.length, 2);
});

test('拆成几个任务的批次手动重提：已完成任务的花费先入账，各记一次', async () => {
  world.returned = (taskId) => [1, 2, 3].map((n) => ({ episodeNo: n, episodeTaskId: n === 3 ? `${taskId}-b` : taskId }));
  await submitBatch();
  world.tasks = { 'task-1': { status: 'completed', actualCost: 5 }, 'task-1-b': { status: 'failed', errorMessage: 'x', actualCost: 0 }, 'task-2': { status: 'completed', actualCost: 2 }, 'task-2-b': { status: 'completed', actualCost: 1 } };
  assert.equal((await tools['analysis-retry'].execute({ runId: runs()[2].runId, confirm: true })).ok, true);
  for (const run of runs()) await waitFor(run);
  assert.equal(runs().reduce((sum, run) => sum + Number(run.spentPoints || 0), 0), 800);
});

test('手动重新提交的响应丢了：提醒先查看结果，之后等待各集都不会自动再提交；明确拒绝时不受影响', async () => {
  await submitBatch();
  world.tasks = { 'task-1': { status: 'failed', errorMessage: 'R2 upload timeout' } };
  world.reject = '余额不足';
  const rejected = await tools['analysis-retry'].execute({ runId: runs()[0].runId, confirm: true });
  assert.ok(rejected.blockers.some((b) => b.includes('余额不足')) && !rejected.blockers.some((b) => b.includes('可能已经受理')));
  assert.ok(runs().every((run) => run.analysisAutoRetryStopped === undefined));
  world.reject = '';
  world.lost = true;
  const lost = await tools['analysis-retry'].execute({ runId: runs()[0].runId, confirm: true });
  assert.ok(lost.blockers.some((b) => b.includes('可能已经受理')), JSON.stringify(lost));
  world.lost = false;
  for (const run of runs()) await waitFor(run);
  assert.equal(world.analyzed.length, 2);
});

test('两批旧存稿前 2 万字相同、结尾不同：恢复和重提只动自己那一批', async () => {
  const [oldScript, newScript] = ['旧结局', '新结局'].map((end) => `${episode(1, 15000)}\n\n${episode(2, 15000)}${end}`);
  const batch = (name, scriptId, taskId, script) => [1, 2].map((n) => OLD({ runId: `${name}-run-${n}`, episodeId: `ep${n}`, episodeNo: n, episodeRange: [1, 2], scriptId, taskId, scriptText: script.slice(0, 20000) }));
  [...batch('old', 'sc1', 'task-a', oldScript), ...batch('new', 'sc2', 'task-b', newScript)].forEach(save);
  world.episodes = [1, 2].map((n) => ({ id: `ep${n}`, episodeNo: n }));
  world.platformScripts = { ep1: [{ id: 'sc2', rawText: newScript }, { id: 'sc1', rawText: oldScript }] };
  assert.equal((await tools['analysis-retry'].execute({ runId: 'old-run-2', confirm: true })).ok, true);
  assert.equal(world.analyzed[0].script_text, oldScript);
  const byId = Object.fromEntries(runs().map((run) => [run.runId, run]));
  for (const n of [1, 2]) {
    assert.deepEqual([byId[`old-run-${n}`].taskId, byId[`old-run-${n}`].scriptText === oldScript], ['task-1', true]);
    assert.deepEqual([byId[`new-run-${n}`].taskId, byId[`new-run-${n}`].scriptText], ['task-b', newScript.slice(0, 20000)]);
  }
});

test('取回原文时平台读取失败：提示稍后重试，不让用户重建；恢复后可以继续', async () => {
  world.platformScripts = { ep1: [{ id: 'sc1', rawText: episode(1, 29000) }] };
  world.offline = true;
  save(OLD());
  const r = await tools['analysis-confirm'].execute({ runId: 'old-run-1', confirm: true });
  assert.ok(r.blockers.some((b) => b.includes('稍后重试') && !b.includes('重新创建')), JSON.stringify(r.blockers));
  world.offline = false;
  assert.equal((await tools['analysis-confirm'].execute({ runId: 'old-run-1', confirm: true })).ok, true);
});

test('旧版恰好 2 万字的完整剧本：与平台一致就能提交', async () => {
  const script = episode(1, 20000);
  world.platformScripts = { ep1: [{ id: 'sc1', rawText: script }] };
  save(OLD({ scriptText: script }));
  assert.equal((await tools['analysis-confirm'].execute({ runId: 'old-run-1', confirm: true })).ok, true);
  assert.equal(world.analyzed[0].script_text, script);
});

test('拆集：认带 # 的分集标题，场次号 EP01-SC01 不当成新的一集', async () => {
  const { episodes } = await split.execute({ script: '# EP01\n## EP01-SC01\n甲：一\n## EP01-SC02\n甲：二\n# 第2集\nEP02-SC01\n乙：三' });
  assert.deepEqual(episodes.map((e) => e.episodeNo), [1, 2]);
  const scenes = await split.execute({ script: '# 第1集\n## 第1集 第1场 客厅\n甲：一\n第一集·第二场\n甲：二\n# 第2集 第一次见面\n乙：三\n第3集 第一场雪\n丙：四' });
  assert.deepEqual(scenes.episodes.map((e) => [e.episodeNo, e.title]), [[1, ''], [2, '第一次见面'], [3, '第一场雪']]);

  // 开头的剧名、说明并入第一集，不多出一份
  for (const text of ['# 剧名\n说明文字\n\n# 第1集\n甲：一', '剧名\n说明文字\n第1集 第1场\n甲：一']) {
    const r = await split.execute({ script: text });
    assert.deepEqual(r.episodes.map((e) => e.episodeNo), [1]);
    assert.ok(r.episodes[0].preview.includes('说明文字') && r.episodes[0].preview.includes('甲：一'));
  }
  assert.deepEqual((await split.execute({ script: '# 剧名\n# 第5集\n甲：一\n# 第6集\n乙：二' })).episodes.map((e) => e.episodeNo), [5, 6]);

  // 没有集标题、集号只写在场次行里：按集号分集，不合并也不按场切碎
  for (const [a, b, c] of [['第1集 第1场', '第1集 第2场', '第2集 第1场'], ['EP01-SC01', 'EP01-SC02', 'EP02-SC01']]) {
    const r = await split.execute({ script: `${a}\n甲：一\n${b}\n甲：二\n${c}\n乙：三` });
    assert.deepEqual(r.episodes.map((e) => e.episodeNo), [1, 2], a);
    assert.ok(r.episodes[0].preview.includes(a) && r.episodes[0].preview.includes(b));
  }
});

test('集标题前带剧名等拿不准的写法：放行给平台判断；确实只有一集的超长剧本仍拦下', async () => {
  const body = '话'.repeat(9000);
  for (const mark of [(n) => `# 《剧名》第${n}集`, (n) => `剧名 第${n}集`, (n) => `Season 1 Episode ${n}`, (n) => `《剧名》EP0${n}`, (n) => `剧名 S01E0${n}`, (n) => `E0${n}`, (n) => `EP0${n}-SC01`, (n) => `EP0${n} - Scandal`, (n) => `《剧名》第${n}章`, (n) => `《剧名》（${n}）`, (n) => `Episode ${['One', 'Two', 'Three', 'Four'][n - 1]}`]) {
    const script = [1, 2, 3, 4].map((n) => `${mark(n)}\n分镜1｜00:00—00:30（30 秒）\n${body}`).join('\n\n');
    assert.equal(scriptLengthIssue(script, undefined, 4), '', mark(1));
    world.episodes = [1, 2, 3, 4].map((n) => ({ id: `ep${n}`, episodeNo: n }));
    const r = await tools['episode-batch'].execute({ projectId: 'p1', confirmAnalysis: true, batches: [{ fromEpisode: 1, toEpisode: 4, script }] });
    assert.equal(r.ok, true, JSON.stringify(r.failed));
    assert.equal((await tools['analysis-retry'].execute({ runId: r.submitted[0].runId, confirm: true })).ok, true, `重新提交 ${mark(1)}`);
  }
  assert.match(scriptLengthIssue([episode(1, 100), episode(2, 31000)].join('\n\n'), undefined, 2), /^第2集约/, '集数认全时照常检查');
  assert.match(scriptLengthIssue(`《剧名》第1集\n${'话'.repeat(31000)}`), /超过单集上限/);
});

test('首次提交被拒留下的空记录，不影响之后同一剧本的自动重试', async () => {
  world.reject = '余额不足';
  const script = [1, 2, 3].map((n) => episode(n, 9000)).join('\n\n');
  assert.equal((await tools['episode-batch'].execute({ projectId: 'p1', confirmAnalysis: true, batches: [{ fromEpisode: 1, toEpisode: 3, script }] })).ok, false);
  world.reject = '';
  await submitBatch();
  world.tasks = { 'task-1': { status: 'failed', errorMessage: 'R2 upload timeout' }, 'task-2': { status: 'completed' } };
  const run = runs().find((x) => x.taskId === 'task-1');
  assert.equal((await waitFor(run)).status, 'completed');
  assert.equal(world.analyzed.length, 2);
  assert.equal(runs().filter((x) => !x.taskId).length, 1, '空记录保持原样');
});

test('确认分析时响应丢了或没有返回任务编号：提醒先查看结果，不要马上再提交', async () => {
  const added = await tools['episode-add'].execute({ projectId: 'p1', episodeNo: 1, script: episode(1, 100) });
  world.lost = true;
  const r = await tools['analysis-confirm'].execute({ runId: added.runId, confirm: true });
  assert.ok(r.blockers.some((b) => b.includes('可能已经受理')), JSON.stringify(r.blockers));
  world.lost = false;
  world.noTask = true;
  const retried = await tools['analysis-retry'].execute({ runId: added.runId, confirm: true });
  assert.equal(retried.ok, false);
  assert.match(retried.blockers[0], /没有拿到任务编号；平台可能已经受理/);
});

test('script_check：单集超长只提醒（可能是集标题没认全），整份超限才算不通过', async () => {
  const { default: create } = await import('../lib/tools/script-check.js');
  const check = (script, action) => create({}).execute({ script, action });
  const normal = (title, n) => `${title}\n【1-1 日 内 客厅】\n人物：甲\n△甲进门。\n${'甲：你好。\n'.repeat(n)}`;
  const levels = (r) => (r.issues || []).filter((i) => i.code === 'too-long').map((i) => i.level);
  const unusual = ['One', 'Two', 'Three', 'Four'].map((n) => normal(`Episode ${n}`, 1500)).join('');
  assert.deepEqual(levels(await check(unusual, 'classify')), ['warn']);
  const base = await check(normal('第1集', 10), 'validate');
  const long = await check(normal('第1集', 6000), 'validate');
  assert.deepEqual([long.ok, levels(long)], [base.ok, ['warn']]);
  const total = await check(normal('第1集', 40000), 'validate');
  assert.deepEqual([total.ok, levels(total)], [false, ['error']]);
});

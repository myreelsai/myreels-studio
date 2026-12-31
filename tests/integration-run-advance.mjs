// 集成回归脚本：用假 MyReels API + stub defineTool 驱动真实的 run_advance / 只读检查工具 execute()。
// 运行：node tests/integration-run-advance.mjs（或 npm run test:integration）。
// 不发起真实生成/扣点；状态目录与登录态都在临时目录里，不读写真实 ~/.dsh。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import http from 'node:http';
import module from 'node:module';

const ROOT = mkdtempSync(join(tmpdir(), 'myreels-run-advance-it-'));
const HOME = join(ROOT, 'home');
rmSync(HOME, { recursive: true, force: true });
mkdirSync(join(HOME, '.dsh', 'storages', 'myreels-studio'), { recursive: true });
process.env.USERPROFILE = HOME;
process.env.HOME = HOME;

module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/dsh-tools') {
      return {
        url: 'data:text/javascript,export function defineTool(def){return def;}',
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const realSetTimeout = globalThis.setTimeout.bind(globalThis);
const realDateNow = Date.now.bind(Date);
let fakeOffset = 0;
function installFakeClock() {
  fakeOffset = 0;
  Date.now = () => realDateNow() + fakeOffset;
  globalThis.setTimeout = (fn, ms, ...args) => {
    const n = Number(ms) || 0;
    // 只加速滚动池的 30s 轮询 sleep；不能碰 httpJson 的 20s 请求超时定时器。
    if (n === 30000) {
      fakeOffset += 30000;
      return realSetTimeout(fn, 1, ...args);
    }
    return realSetTimeout(fn, n, ...args);
  };
}
function restoreFakeClock() {
  Date.now = realDateNow;
  globalThis.setTimeout = realSetTimeout;
  return fakeOffset;
}

// 3 秒静音 WAV（8kHz/8bit/单声道），用于音色时长检查。
const VOICE_WAV = (() => {
  const samples = 8000 * 3;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + samples, 4); header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(8000, 24); header.writeUInt32LE(8000, 28); header.writeUInt16LE(1, 32); header.writeUInt16LE(8, 34);
  header.write('data', 36); header.writeUInt32LE(samples, 40);
  return Buffer.concat([header, Buffer.alloc(samples, 128)]);
})();

const server = http.createServer(async (req, res) => {
  const send = (obj, status = 200) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = raw ? (() => { try { return JSON.parse(raw); } catch { return {}; } })() : {};
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  const w = world;
  try {
    if (req.method === 'GET' && p === '/api/v1/story-projects/p1') {
      return send({
        data: {
          id: 'p1',
          title: 'ITEST',
          metadata: {
            videoParallelism: w.vp,
            imageParallelism: 10,
            videoModelSlug: 'vid-1',
            imageModelSlug: 'img-1',
            assetReview: 'auto',
            defaultVideoRatio: '9:16',
          },
        },
      });
    }
    if (req.method === 'GET' && p === '/api/v1/tools') {
      return send({
        data: {
          items: [
            { id: 102, slug: 'img-1', name: 'ITEST Image', modelName: 'img-model', estimatedCost: 10, userInputSchema: {} },
            {
              id: 101,
              slug: 'vid-1',
              name: 'ITEST Video',
              modelName: 'vid-model',
              serviceId: 55,
              estimatedCost: 100,
              userInputSchema: w.videoSchemaOverride || {
                aspect_ratio: { type: 'string', default: '9:16' },
                duration: { options: [{ value: 5 }, { value: 10 }] },
                prompt: { maxLength: 4000 },
                images: { maxFiles: 4 },
              },
            },
          ],
        },
      });
    }
    if (req.method === 'GET' && p === '/api/v1/story-projects/p1/episodes') {
      return send({ data: { items: [{ id: 'ep1', episodeNo: 1, scriptAnalysisStatus: 'completed', status: 'ready' }] } });
    }
    if (req.method === 'GET' && p === '/api/v1/story-episodes/ep1/shots') {
      return send({ data: { items: w.shots } });
    }
    if (req.method === 'GET' && p === '/api/v1/story-projects/p1/assets') {
      return send({ data: { items: w.assets || [] } });
    }
    if (req.method === 'GET' && /^\/api\/v1\/story-assets\/[^/]+\/variants$/.test(p)) {
      const assetId = p.split('/')[4];
      w.variantActive += 1;
      w.variantMaxActive = Math.max(w.variantMaxActive, w.variantActive);
      w.variantCalls += 1;
      await wait(15);
      w.variantActive -= 1;
      return send({ data: { items: (w.variants && w.variants[assetId]) || [] } });
    }
    if (req.method === 'POST' && p === '/api/v1/story-episodes/ep1/shots/generate-video-batch') {
      const shotId = String((body.shotIds || [])[0] || '');
      w.posts += 1;
      const taskId = `tk-${shotId}-${w.posts}`;
      const rule = w.ruleForShot(shotId, w.posts);
      w.tasks[taskId] = { taskId, shotId, status: 'pending', polls: 0, rule };
      w.events.push(`submit:${shotId}`);
      w.postBodies.push(body);
      return send({ data: { items: [{ targetId: shotId, taskId }] } });
    }
    if (req.method === 'GET' && p.startsWith('/api/v1/tasks/')) {
      const taskId = p.slice('/api/v1/tasks/'.length);
      const task = w.tasks[taskId];
      if (!task) return send({ data: {} }, 404);
      task.polls += 1;
      if (task.rule === 'complete1') task.status = 'completed';
      else if (task.rule === 'complete2') { if (task.polls >= 2) task.status = 'completed'; }
      else if (task.rule === 'fail') task.status = 'failed';
      else if (task.rule === 'manual') { /* stays pending until world marks it */ }
      else task.status = task.rule === 'never' ? 'running' : task.status;
      return send({ data: { status: task.status, progress: task.status === 'completed' ? 100 : 10, resultUrls: [] } });
    }
    if (req.method === 'GET' && /^\/api\/v1\/story-shots\/[^/]+\/outputs$/.test(p)) {
      const shotId = p.split('/')[4];
      const items = Object.values(w.tasks)
        .filter((t) => t.shotId === shotId && t.status === 'completed')
        .map((t) => ({
          id: `out-${t.taskId}`,
          taskId: t.taskId,
          status: 'completed',
          url: `https://cdn.test/${t.taskId}.mp4`,
          thumbnailUrl: `https://cdn.test/${t.taskId}.jpg`,
          userFileId: `uf-${t.taskId}`,
        }));
      return send({ data: { items } });
    }
    if (req.method === 'PUT' && p.startsWith('/api/v1/story-shots/')) {
      const shotId = p.slice('/api/v1/story-shots/'.length);
      const shot = w.shots.find((s) => s.id === shotId);
      w.shotPuts.push({ shotId, body });
      if (shot) {
        shot.url = body.url || '';
        shot.thumbnailUrl = body.thumbnailUrl || '';
        shot.userFileId = body.userFileId || '';
        shot.taskId = body.taskId || '';
        shot.metadata = body.metadata || shot.metadata;
      }
      w.events.push(`settle:${shotId}`);
      return send({ data: { ok: true } });
    }
    if (req.method === 'POST' && p === '/api/v1/story-workbench/generated-results/sync') {
      w.syncBodies.push(body);
      return send({ success: true, data: { syncStatus: 'synced' } });
    }
      // 平台聚合 SSE 端点：本 mock 服务不实现流式响应，显式 404 让插件降级到 HTTP 轮询。
      if (req.method === 'POST' && p === '/api/v1/tasks/stream') {
        return send({ success: false, error: { code: 'SSE_NOT_AVAILABLE' } }, 404);
      }
    if (req.method === 'GET' && p === '/api/v1/user-files/download/901') return send({ data: `${BASE}/media/voice901.wav` });
    if (req.method === 'GET' && p === '/media/voice901.wav') {
      w.voiceDownloads = (w.voiceDownloads || 0) + 1;
      res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': VOICE_WAV.length });
      return res.end(VOICE_WAV);
    }
      w.unknown.push(`${req.method} ${req.url}`);
    return send({ error: 'not found', path: p }, 404);
  } catch (error) {
    w.unknown.push(`ERR ${req.method} ${req.url}: ${error?.stack || error}`);
    return send({ error: String(error?.message || error) }, 500);
  }
});

let world = null;
function resetWorld({ shots = 4, vp = 2, ruleForShot = () => 'complete1' } = {}) {
  world = {
    vp,
    ruleForShot,
    shots: Array.from({ length: shots }, (_, i) => ({
      id: `sh${i + 1}`,
      shotNo: i + 1,
      prompt: `镜头${i + 1}：测试画面`,
      description: '',
      durationSeconds: 5,
      url: '',
      thumbnailUrl: '',
      userFileId: '',
      taskId: '',
      metadata: { keep: `keep-${i + 1}` },
      outputs: {},
    })),
    tasks: {},
    events: [],
    unknown: [],
    posts: 0,
    shotPuts: [],
    postBodies: [],
    syncBodies: [],
    assets: [],
    variants: {},
    variantCalls: 0,
    variantActive: 0,
    variantMaxActive: 0,
    videoSchemaOverride: null,
  };
}

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const BASE = `http://127.0.0.1:${server.address().port}`;
const stateFile = join(HOME, '.dsh', 'storages', 'myreels-studio', 'run-it.json');
const authFile = join(HOME, '.dsh', 'storages', 'myreels-studio', 'auth.json');

function writeState(patch = {}) {
  const state = {
    runId: 'run-it',
    schemaVersion: 1,
    projectId: 'p1',
    projectTitle: 'ITEST',
    episodeId: 'ep1',
    episodeNo: 1,
    canvasProjectId: 3230,
    taskId: 'analysis-1',
    scriptText: '测试剧本',
    stage: 'ASSETS_DONE',
    settings: { aspect: '9:16', assetReview: 'auto', videoModelSlug: 'vid-1', imageModelSlug: 'img-1', budgetPoints: 100000, scriptProcessingMode: '2' },
    assetsConfirmed: true,
    assetsConfirmedBy: 'user',
    spentPoints: 0,
    shotTasks: [],
    shots: [],
    ...patch,
  };
  writeFileSync(stateFile, JSON.stringify(state, null, 2), 'utf8');
  return state;
}
function currentState() {
  return JSON.parse(readFileSync(stateFile, 'utf8'));
}

writeFileSync(authFile, JSON.stringify({ accessToken: 'itest-token', apiBaseUrl: BASE, loggedOut: false, updatedAt: new Date().toISOString() }), 'utf8');

// 相对本文件加载动态工具模块（@deepseek-ai/dsh-tools 由上面的 registerHooks 提供 stub）。
const { default: createTool } = await import('../lib/tools/run-advance.js');
const tool = createTool({});
const { default: createPreflight } = await import('../lib/tools/preflight.js');
const { default: createSnapshot } = await import('../lib/tools/snapshot.js');
const { default: createRefcheck } = await import('../lib/tools/refcheck.js');
const { default: createCoverage } = await import('../lib/tools/coverage.js');
const { default: createAssetAudit } = await import('../lib/tools/asset-audit.js');
const results = [];
function report(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

// ── Scenario 1: 4 shots, vp=2, all complete on first poll → back-to-back rolling pool ──
{
  resetWorld({ shots: 4, vp: 2, ruleForShot: () => 'complete1' });
  writeState();
  const r = await tool.execute({ runId: 'run-it', stage: 'shots' });
  const st = currentState();
  const ok = r.ok === true && r.stage === 'SHOTS_DONE' && r.generatedCount === 4
    && r.estimatedCost === 400
    && world.posts === 4 && world.shotPuts.length === 4
    && world.events.filter((e) => e.startsWith('submit:')).length === 4
    && st.shotsDone === true && st.stage === 'SHOTS_DONE'
    && st.spentPoints === 400
    && world.unknown.length === 0;
  report('S1 4 镜 vp=2 滚动完成', ok, `stage=${r.stage} gen=${r.generatedCount} posts=${world.posts} spent=${st.spentPoints} events=${world.events.join(',')} unknown=${world.unknown.join('|')} blockers=${JSON.stringify(r.blockers)}`);
  // backfill ordering: sh3 not submitted before sh1 settled
  const iSettle1 = world.events.indexOf('settle:sh1');
  const iSubmit3 = world.events.indexOf('submit:sh3');
  report('S1 补位顺序（sh3 在 sh1 收尾后提交）', iSettle1 >= 0 && iSubmit3 > iSettle1 && iSubmit3 < world.events.indexOf('settle:sh2') || iSubmit3 > iSettle1, `events=${world.events.join(',')}`);
  // metadata preserved on each PUT
  const keepOk = world.shotPuts.every((x) => x.body.metadata?.keep === `keep-${x.shotId.slice(2)}` && x.body.metadata?.selectedVideoOutputId);
  report('S1 分镜 metadata 保留', keepOk, JSON.stringify(world.shotPuts[0]?.body?.metadata));
  // no duplicate video submissions per shot
  report('S1 每镜仅提交一次', world.postBodies.every((b) => (b.shotIds || []).length === 1) && new Set(world.postBodies.map((b) => b.shotIds[0])).size === 4, `shotIds=${world.postBodies.map((b) => b.shotIds[0]).join(',')}`);
  const syncOk = world.syncBodies.length === 4 && world.syncBodies.every((b) => (
    b.targetType === 'shot_output'
    && b.storyProjectId === 'p1'
    && b.canvasProjectId === 3230
    && b.shotId && b.outputId && b.userFileId
    && b.outputType === 'video'
    && b.sourceRefType === 'story_shot_output'
    && b.sourceRefId === b.outputId
    && b.idempotencyKey === `p1:${b.taskId}:${b.outputId}:${b.userFileId}`
  ));
  report('S1 分镜完成后调用 generated-results/sync 写文件引用', syncOk, `sync=${world.syncBodies.length} sample=${JSON.stringify(world.syncBodies[0] || null)}`);
}

// ── Scenario 2: staggered completion: done #1 triggers backfill while #2 still running ──
{
  let submitSeq = 0;
  resetWorld({
    shots: 4,
    vp: 2,
    ruleForShot: () => {
      submitSeq += 1;
      return submitSeq === 2 ? 'complete2' : 'complete1'; // sh2 takes 2 polls; others 1
    },
  });
  writeState();
  const r = await tool.execute({ runId: 'run-it', stage: 'shots' });
  const ev = world.events.join(',');
  // Expected: submit sh1,sh2 → settle sh1 → submit sh3 → settle sh2,sh3 → submit sh4 → settle sh4
  const idxSettle1 = world.events.indexOf('settle:sh1');
  const idxSubmit3 = world.events.indexOf('submit:sh3');
  const idxSettle2 = world.events.indexOf('settle:sh2');
  const okOrder = idxSettle1 >= 0 && idxSubmit3 > idxSettle1 && idxSubmit3 < idxSettle2;
  report('S2 先完成 1 个即补位，不等另一个完成', r.ok === true && r.stage === 'SHOTS_DONE' && r.generatedCount === 4 && world.posts === 4 && okOrder, `events=${ev}`);
}

// ── Scenario 3: 3-min yield timeout, then resume same run without resubmitting ──
{
  resetWorld({ shots: 2, vp: 2, ruleForShot: () => 'never' });
  writeState();
  installFakeClock();
  let r1;
  let off1 = 0;
  try {
    r1 = await tool.execute({ runId: 'run-it', stage: 'shots' });
    off1 = restoreFakeClock();
  } catch (e) {
    restoreFakeClock();
    throw e;
  }
  const st1 = currentState();
  report('S3 默认约 3 分钟带进度返回 SHOTS_RUNNING', r1.ok === true && r1.stage === 'SHOTS_RUNNING' && world.posts === 2 && st1.stage === 'SHOTS_RUNNING' && st1.shotsDone !== true && off1 >= 140000 && off1 <= 200000,
    `stage=${r1.stage} ok=${r1.ok} fakeAdvance=${off1} posts=${world.posts} shotTasks=${JSON.stringify(st1.shotTasks)} blockers=${JSON.stringify(r1.blockers)} message=${r1.message || ''}`);
  report('S3 超时返回 running 任务且不重抽', Array.isArray(r1.tasks) && r1.tasks.length === 2 && r1.tasks.every((t) => t.status === 'running'), JSON.stringify(r1.tasks));
  // Platform finishes both tasks; second call should adopt & settle, no new POST
  for (const t of Object.values(world.tasks)) { t.status = 'completed'; t.rule = 'manual'; }
  const r2 = await tool.execute({ runId: 'run-it', stage: 'shots' });
  const st2 = currentState();
  const ok2 = r2.ok === true && r2.stage === 'SHOTS_DONE' && r2.generatedCount === 2
    && (r2.estimatedCost === 0 || r2.estimatedCost === undefined)
    && world.posts === 2 && world.shotPuts.length === 2
    && st2.shotsDone === true && st2.spentPoints === 200
    && world.shotPuts.every((x) => x.body.metadata?.keep === `keep-${x.shotId.slice(2)}`);
  report('S3 再次调用接手续查：不重复提交/扣点，metadata 保留', ok2, `stage=${r2.stage} gen=${r2.generatedCount} posts=${world.posts} putMeta=${JSON.stringify(world.shotPuts[0]?.body?.metadata)} st=${JSON.stringify({ shotTasks: st2.shotTasks, spent: st2.spentPoints })} blockers=${JSON.stringify(r2.blockers)}`);
}

// ── Scenario 4: resume + backfill leftover pending shot ──
{
  resetWorld({ shots: 3, vp: 2, ruleForShot: () => 'never' });
  writeState();
  installFakeClock();
  let r1;
  try {
    r1 = await tool.execute({ runId: 'run-it', stage: 'shots' });
  } finally {
    restoreFakeClock();
  }
  const stBefore = currentState();
  const ok1 = r1.ok === true && r1.stage === 'SHOTS_RUNNING' && world.posts === 2 && stBefore.shotTasks.length === 2;

  // Platform finishes both resumed tasks; third shot is still unsubmitted → resume should settle 2 and submit shot3 once.
  for (const t of Object.values(world.tasks)) { t.status = 'completed'; t.rule = 'manual'; }
  // New submission for shot3 completes on first poll
  world.ruleForShot = () => 'complete1';
  const r2 = await tool.execute({ runId: 'run-it', stage: 'shots' });
  const st2 = currentState();
  const shot3Posts = world.postBodies.filter((b) => b.shotIds[0] === 'sh3').length;
  const ok2 = ok1 && r2.ok === true && r2.stage === 'SHOTS_DONE' && r2.generatedCount === 3
    && r2.estimatedCost === 100
    && world.posts === 3 && shot3Posts === 1 && world.shotPuts.length === 3
    && st2.shotsDone === true && st2.spentPoints === 300;
  report('S4 续查时收尾已提交任务并补位剩余分镜', ok2, `r1=${r1.stage} r2=${r2.stage} gen=${r2.generatedCount} posts=${world.posts} events=${world.events.join(',')} blockers=${JSON.stringify(r2.blockers)}`);
}

// ── Scenario 5: wait=true keeps old long wait (40 min) ──
{
  resetWorld({ shots: 1, vp: 2, ruleForShot: () => 'never' });
  writeState();
  installFakeClock();
  let r;
  let off = 0;
  try {
    r = await tool.execute({ runId: 'run-it', stage: 'shots', wait: true });
    off = restoreFakeClock();
  } catch (e) {
    restoreFakeClock();
    throw e;
  }
  report('S5 wait=true 等待约 40 分钟并返回 SHOTS_RUNNING', r.ok === true && r.stage === 'SHOTS_RUNNING' && off >= 2350000 && off <= 2450000, `stage=${r.stage} fakeAdvance=${off}`);
}

// ── Scenario 6: failed task → SHOTS_PARTIAL + message, next call resubmits ──
{
  resetWorld({ shots: 1, vp: 2, ruleForShot: () => 'fail' });
  writeState();
  const r1 = await tool.execute({ runId: 'run-it', stage: 'shots' });
  const st1 = currentState();
  const ok1 = r1.ok === true && r1.stage === 'SHOTS_PARTIAL' && r1.generatedCount === 0
    && /1 个分镜生成失败/.test(String(r1.message || ''))
    && st1.shotsDone !== true && st1.shotTasks[0]?.status === 'failed';
  report('S6 失败任务返回 SHOTS_PARTIAL 并提示可重试', ok1, `stage=${r1.stage} ok=${r1.ok} msg=${r1.message || ''} shotTasks=${JSON.stringify(st1.shotTasks)} blockers=${JSON.stringify(r1.blockers)}`);
  world.ruleForShot = () => 'complete1';
  const r2 = await tool.execute({ runId: 'run-it', stage: 'shots' });
  const st2 = currentState();
  const ok2 = r2.ok === true && r2.stage === 'SHOTS_DONE' && world.posts === 2 && st2.shotsDone === true && st2.spentPoints === 200;
  report('S6 失败分镜下次调用重新提交并完成', ok2, `stage=${r2.stage} posts=${world.posts} spent=${st2.spentPoints}`);
}

// ── Scenario 7: 同项目另有 run 在跑 → 本 run 可用并发按项目上限扣减 ──
{
  resetWorld({ shots: 2, vp: 2, ruleForShot: () => 'complete1' });
  writeState();
  const otherState = join(HOME, '.dsh', 'storages', 'myreels-studio', 'run-other.json');
  writeFileSync(otherState, JSON.stringify({
    runId: 'run-other', schemaVersion: 1, projectId: 'p1', episodeId: 'ep1', episodeNo: 2, stage: 'SHOTS_PARTIAL',
    spentPoints: 0, shotTasks: [{ shotId: 'os1', taskId: 'tk-other-1', status: 'pending', submittedAt: new Date().toISOString() }],
  }), 'utf8');
  try {
    const r = await tool.execute({ runId: 'run-it', stage: 'shots' });
    const ev = world.events.join(',');
    // 项目另 1 个任务占名额 → 本 run 总并发额度 1：必须等 sh1 收尾后才提交 sh2，不能同时跑 2 个。
    const okOrder = ev === 'submit:sh1,settle:sh1,submit:sh2,settle:sh2';
    report('S7 其它 run 占名额时本 run 并发不超项目上限', r.ok === true && r.stage === 'SHOTS_DONE' && world.posts === 2 && okOrder, `events=${ev} blockers=${JSON.stringify(r.blockers)}`);
  } finally {
    rmSync(otherState, { force: true });
  }
}

// ── Scenario 8: 并发额度为 0 时仍接手收尾自己的 inflight，但不提交新任务 ──
{
  resetWorld({ shots: 2, vp: 1, ruleForShot: () => 'never' });
  writeState();
  installFakeClock();
  try {
    await tool.execute({ runId: 'run-it', stage: 'shots' });
  } finally {
    restoreFakeClock();
  }
  const afterFirst = world.posts;
  const firstSt = currentState();
  // 平台完成我们自己的任务；另一个 run 占满额度。
  for (const t of Object.values(world.tasks)) { t.status = 'completed'; t.rule = 'manual'; }
  world.ruleForShot = () => 'complete1';
  const otherState = join(HOME, '.dsh', 'storages', 'myreels-studio', 'run-other.json');
  writeFileSync(otherState, JSON.stringify({
    runId: 'run-other', schemaVersion: 1, projectId: 'p1', episodeId: 'ep1', episodeNo: 2, stage: 'SHOTS_PARTIAL',
    spentPoints: 0, shotTasks: [{ shotId: 'os1', taskId: 'tk-other-1', status: 'pending', submittedAt: new Date().toISOString() }],
  }), 'utf8');
  try {
    const r = await tool.execute({ runId: 'run-it', stage: 'shots' });
    const st = currentState();
    const ok = afterFirst === 1 && world.posts === 1
      && world.shotPuts.length === 1 && world.shotPuts[0].shotId === 'sh1'
      && st.shotTasks[0]?.status === 'completed' && st.shotsDone !== true
      && r.ok === false && r.stage === 'BLOCKED' && (r.blockers || []).some((b) => /项目视频并行数已满/.test(b));
    report('S8 并发额度为 0：收尾旧任务且不新提交', ok, `stage=${r.stage} posts=${world.posts} events=${world.events.join(',')} blockers=${JSON.stringify(r.blockers)} shotTasks=${JSON.stringify(st.shotTasks)}`);
  } finally {
    rmSync(otherState, { force: true });
  }
}

// ── Scenario 9: force 重抽（旧视频仍在）超时返回 SHOTS_RUNNING，不误报 SHOTS_DONE ──
{
  resetWorld({ shots: 1, vp: 2, ruleForShot: () => 'never' });
  world.shots[0].url = 'https://old.test/old.mp4';
  world.shots[0].outputs = { latestVideo: { status: 'completed', url: 'https://old.test/old.mp4' } };
  writeState({ shotRerolls: { 1: { count: 0, points: 0 } } });
  installFakeClock();
  let r1;
  try {
    r1 = await tool.execute({ runId: 'run-it', stage: 'shots', force: true });
  } finally {
    restoreFakeClock();
  }
  const st1 = currentState();
  const ok1 = r1.ok === true && r1.stage === 'SHOTS_RUNNING' && world.posts === 1
    && st1.stage === 'SHOTS_RUNNING' && st1.shotsDone === false
    && Number(st1.shotRerolls?.['1']?.count) === 1;
  report('S9 force 重抽超时优先返回 SHOTS_RUNNING（旧视频仍在）', ok1, `stage=${r1.stage} stateStage=${st1.stage} shotsDone=${st1.shotsDone} posts=${world.posts} tasks=${JSON.stringify(r1.tasks)} blockers=${JSON.stringify(r1.blockers)}`);
  for (const t of Object.values(world.tasks)) { t.status = 'completed'; t.rule = 'manual'; }
  const r2 = await tool.execute({ runId: 'run-it', stage: 'shots' });
  const st2 = currentState();
  const newUrl = world.shots[0].url || '';
  const ok2 = r2.ok === true && r2.stage === 'SHOTS_DONE' && world.posts === 1
    && (r2.estimatedCost === 0 || r2.estimatedCost === undefined)
    && world.shotPuts.length === 1 && /cdn\.test/.test(newUrl)
    && st2.shotsDone === true && st2.stage === 'SHOTS_DONE';
  report('S9 再次调用接手重抽任务并写回新视频', ok2, `stage=${r2.stage} url=${newUrl} posts=${world.posts} spent=${st2.spentPoints}`);
}

// ── Scenario 10: 历史超订（本 run 2 个在跑 + 其它 run 1 个，上限 2）时只收尾、不突破上限 ──
{
  resetWorld({ shots: 3, vp: 2, ruleForShot: () => 'never' });
  writeState();
  installFakeClock();
  try {
    await tool.execute({ runId: 'run-it', stage: 'shots' });
  } finally {
    restoreFakeClock();
  }
  const firstPosts = world.posts;
  // 平台完成本 run 的 2 个任务；另一个 run 仍占 1 个名额（合计 3 > 上限 2，属于历史超订）。
  for (const t of Object.values(world.tasks)) { t.status = 'completed'; t.rule = 'manual'; }
  world.ruleForShot = () => 'complete1';
  const otherState = join(HOME, '.dsh', 'storages', 'myreels-studio', 'run-other.json');
  writeFileSync(otherState, JSON.stringify({
    runId: 'run-other', schemaVersion: 1, projectId: 'p1', episodeId: 'ep1', episodeNo: 2, stage: 'SHOTS_PARTIAL',
    spentPoints: 0, shotTasks: [{ shotId: 'os1', taskId: 'tk-other-1', status: 'pending', submittedAt: new Date().toISOString() }],
  }), 'utf8');
  try {
    const r = await tool.execute({ runId: 'run-it', stage: 'shots' });
    const st = currentState();
    const ev = world.events.join(',');
    const ok = firstPosts === 2 && world.posts === 3 && r.ok === true && r.stage === 'SHOTS_DONE'
      && ev === 'submit:sh1,submit:sh2,settle:sh1,settle:sh2,submit:sh3,settle:sh3'
      && world.shotPuts.length === 3 && st.shotsDone === true && st.spentPoints === 300;
    report('S10 历史超订时先收尾旧任务、额度释放后只补位到项目上限', ok, `posts=${world.posts} events=${ev} blockers=${JSON.stringify(r.blockers)}`);
  } finally {
    rmSync(otherState, { force: true });
  }
}

// ── Scenario 11: 指定范围已完成≠整集完成：不能把整集 shotsDone 误标为 true ──
{
  resetWorld({ shots: 2, vp: 2, ruleForShot: () => 'complete1' });
  world.shots[0].url = 'https://old.test/sh1.mp4';
  world.shots[0].outputs = { latestVideo: { status: 'completed', url: 'https://old.test/sh1.mp4' } };
  writeState({ stage: 'ASSETS_DONE', shotsDone: false });
  const r1 = await tool.execute({ runId: 'run-it', stage: 'shots', shotNo: 1 });
  const st1 = currentState();
  const ok1 = r1.ok === true && r1.stage === 'SHOTS_PARTIAL' && world.posts === 0 && st1.shotsDone !== true
    && /没有待生成的分镜/.test(String(r1.message || ''));
  report('S11 只查已完成分镜时不清空/误标整集完成状态', ok1, `stage=${r1.stage} shotsDone=${st1.shotsDone} msg=${r1.message || ''} blockers=${JSON.stringify(r1.blockers)}`);
  const r2 = await tool.execute({ runId: 'run-it', stage: 'shots' });
  const st2 = currentState();
  const ok2 = r2.ok === true && r2.stage === 'SHOTS_DONE' && world.posts === 1 && st2.shotsDone === true;
  report('S11 去掉过滤后仍能继续生成缺失分镜', ok2, `stage=${r2.stage} posts=${world.posts} shotsDone=${st2.shotsDone}`);
}

// ── Scenario 12: state.shotsDone 陈旧为 true 但仍有分镜无视频 → 自愈继续生成缺失镜头 ──
{
  resetWorld({ shots: 2, vp: 2, ruleForShot: () => 'complete1' });
  world.shots[0].url = 'https://old.test/sh1.mp4';
  world.shots[0].outputs = { latestVideo: { status: 'completed', url: 'https://old.test/sh1.mp4' } };
  writeState({ shotsDone: true, stage: 'SHOTS_DONE' });
  const r = await tool.execute({ runId: 'run-it', stage: 'shots' });
  const st = currentState();
  const ok = r.ok === true && r.stage === 'SHOTS_DONE' && world.posts === 1
    && world.postBodies[0]?.shotIds?.[0] === 'sh2' && st.shotsDone === true && st.shotTasks.length === 1;
  report('S12 陈旧 shotsDone=true 不再阻止缺失分镜生成', ok, `stage=${r.stage} posts=${world.posts} shotIds=${world.postBodies.map((b) => b.shotIds?.[0]).join(',')} blockers=${JSON.stringify(r.blockers)}`);
}

// ── Scenario 13: 模型 schema 缺硬约束时不提交下单 ──
{
  resetWorld({ shots: 1, vp: 2, ruleForShot: () => 'complete1' });
  world.videoSchemaOverride = { aspect_ratio: { type: 'string', default: '9:16' }, prompt: { maxLength: 4000 }, images: { maxFiles: 4 } };
  // 换 token 后缀绕过 tools 目录 2 分钟缓存，让本次重新拉取 override 后的工具目录。
  writeFileSync(authFile, JSON.stringify({ accessToken: 'itest-token-s13', apiBaseUrl: BASE, loggedOut: false, updatedAt: new Date().toISOString() }), 'utf8');
  writeState();
  try {
    const r = await tool.execute({ runId: 'run-it', stage: 'shots' });
    const ok = r.ok === false && r.stage === 'BLOCKED' && world.posts === 0
      && (r.blockers || []).some((b) => /不支持时长控制/.test(b)) && /未下单/.test(String(r.message || ''));
    report('S13 模型缺时长约束时不提交下单', ok, `stage=${r.stage} ok=${r.ok} posts=${world.posts} msg=${r.message || ''} blockers=${JSON.stringify(r.blockers)}`);
  } finally {
    writeFileSync(authFile, JSON.stringify({ accessToken: 'itest-token', apiBaseUrl: BASE, loggedOut: false, updatedAt: new Date().toISOString() }), 'utf8');
  }
}

// ── Scenario 14: 只读检查工具在并行取数后结果正确、变体请求确实并发 ──
{
  resetWorld({ shots: 2, vp: 2, ruleForShot: () => 'complete1' });
  world.assets = Array.from({ length: 5 }, (_, i) => ({
    id: `a${i + 1}`,
    assetType: i === 0 ? 'character' : 'scene',
    name: `资产${i + 1}`,
    displayName: `资产${i + 1}`,
    description: `资产描述 ${i + 1}`,
    referenceImageUrl: `https://img.test/a${i + 1}.png`,
    status: 'ready',
    metadata: {},
  }));
  world.variants = {};
  for (let i = 1; i <= 5; i += 1) {
    world.variants[`a${i}`] = [{
      id: `a${i}v1`, name: '默认', prompt: `提示词 ${i}`, description: '', imageUrl: `https://img.test/a${i}v1.png`, status: 'ready', metadata: {},
    }];
  }
  writeState({ stage: 'SHOTS_DONE', shotsDone: true });

  const preflight = createPreflight({});
  const pre = await preflight.execute({ runId: 'run-it' });
  report('C1 preflight 并发行取数后结果正常', pre.ok === true && pre.summary && pre.summary.total > 0 && world.variantCalls >= 5 && world.variantMaxActive >= 2 && world.unknown.length === 0,
    `ok=${pre.ok} total=${pre.summary?.total} variantCalls=${world.variantCalls} maxActive=${world.variantMaxActive} blockers=${JSON.stringify(pre.blockers)} unknown=${world.unknown.join('|')}`);

  const snap = await createSnapshot({}).execute({ runId: 'run-it' });
  report('C2 snapshot 并发行取数后结果正常', snap.ok === true && snap.assets.length === 5 && snap.shots.length === 2 && world.unknown.length === 0,
    `ok=${snap.ok} assets=${snap.assets?.length} shots=${snap.shots?.length} blockers=${JSON.stringify(snap.blockers)} unknown=${JSON.stringify(world.unknown)}`);

  const ref = await createRefcheck({}).execute({ runId: 'run-it' });
  report('C3 refcheck 并发行取数后结果正常', ref.ok === true && ref.shots === 2 && Array.isArray(ref.issues) && world.unknown.length === 0,
    `ok=${ref.ok} shots=${ref.shots} tags=${ref.tags} issues=${ref.issues?.length} blockers=${JSON.stringify(ref.blockers)}`);

  const cov = await createCoverage({}).execute({ runId: 'run-it' });
  report('C4 coverage 并发行取数后结果正常', cov.ok === true && cov.assets === 5 && cov.variants === 5 && world.unknown.length === 0,
    `ok=${cov.ok} assets=${cov.assets} variants=${cov.variants} blockers=${JSON.stringify(cov.blockers)}`);

  const audit = await createAssetAudit({}).execute({ runId: 'run-it' });
  report('C5 asset_audit 并发行取数后结果正常', Array.isArray(audit.items) && audit.items.length === 5 && audit.summary?.variants === 5 && world.unknown.length === 0,
    `ok=${audit.ok} items=${audit.items?.length} summary=${JSON.stringify(audit.summary)} blockers=${JSON.stringify(audit.blockers)}`);
}

// ── Scenario 15: 显式分辨率与 videoParams 进入提交 payload ──
{
  resetWorld({ shots: 1, vp: 2, ruleForShot: () => 'complete1' });
  world.videoSchemaOverride = {
    aspect_ratio: { type: 'string', default: '9:16' },
    duration: { options: [{ value: 5 }, { value: 10 }] },
    resolution: {
      type: 'select', default: '480P',
      options: [{ value: '480P' }, { value: '720P' }, { value: '1080P' }],
    },
    sound: { type: 'select', default: true, options: [{ label: 'off', value: false }, { label: 'on', value: true }] },
    prompt: { maxLength: 4000 },
    images: { maxFiles: 4 },
  };
  writeFileSync(authFile, JSON.stringify({ accessToken: 'itest-token-s15', apiBaseUrl: BASE, loggedOut: false, updatedAt: new Date().toISOString() }), 'utf8');
  writeState();
  const r = await tool.execute({ runId: 'run-it', stage: 'shots', resolution: '720P', videoParams: { sound: false } });
  const body = world.postBodies[0] || {};
  const itemInput = body.generationItems?.[0]?.userInput || {};
  const taskInput = body.generationTaskConfig?.userInput || {};
  const ok = r.ok === true && r.stage === 'SHOTS_DONE' && r.resolution === '720P'
    && itemInput.resolution === '720P' && taskInput.resolution === '720P'
    && itemInput.sound === false && taskInput.sound === false
    && world.posts === 1 && world.unknown.length === 0;
  report('S15 显式分辨率/videoParams 进入真实 run_advance 提交 payload', ok,
    `stage=${r.stage} resolution=${r.resolution} item=${JSON.stringify({ resolution: itemInput.resolution, sound: itemInput.sound })} task=${JSON.stringify({ resolution: taskInput.resolution, sound: taskInput.sound })} posts=${world.posts} blockers=${JSON.stringify(r.blockers)}`);
}

// ── Scenario 16: 不支持的分辨率在提交前拦截，不产生任务/扣点 ──
{
  resetWorld({ shots: 1, vp: 2, ruleForShot: () => 'complete1' });
  world.videoSchemaOverride = {
    aspect_ratio: { type: 'string', default: '9:16' },
    duration: { options: [{ value: 5 }, { value: 10 }] },
    resolution: { type: 'select', default: '480P', options: [{ value: '480P' }, { value: '720P' }] },
    prompt: { maxLength: 4000 },
    images: { maxFiles: 4 },
  };
  writeFileSync(authFile, JSON.stringify({ accessToken: 'itest-token-s16', apiBaseUrl: BASE, loggedOut: false, updatedAt: new Date().toISOString() }), 'utf8');
  writeState();
  const r = await tool.execute({ runId: 'run-it', stage: 'shots', resolution: '1080P' });
  const ok = r.ok === false && r.stage === 'BLOCKED' && world.posts === 0
    && (r.blockers || []).some((b) => /分辨率 1080P/.test(b)) && /未下单/.test(String(r.message || ''));
  report('S16 非法分辨率在提交前拦截', ok,
    `stage=${r.stage} ok=${r.ok} posts=${world.posts} msg=${r.message || ''} blockers=${JSON.stringify(r.blockers)}`);
}

// ── Scenario 17: videoParams 未知字段/受保护字段拦截，不静默忽略 ──
{
  resetWorld({ shots: 1, vp: 2, ruleForShot: () => 'complete1' });
  world.videoSchemaOverride = {
    aspect_ratio: { type: 'string', default: '9:16' },
    duration: { options: [{ value: 5 }, { value: 10 }] },
    resolution: { type: 'select', default: '480P', options: [{ value: '480P' }, { value: '720P' }] },
    prompt: { maxLength: 4000 },
    images: { maxFiles: 4 },
  };
  writeFileSync(authFile, JSON.stringify({ accessToken: 'itest-token-s17', apiBaseUrl: BASE, loggedOut: false, updatedAt: new Date().toISOString() }), 'utf8');
  writeState();
  const r = await tool.execute({ runId: 'run-it', stage: 'shots', videoParams: { unknown_field: 1, resolution: '720P' } });
  const ok = r.ok === false && r.stage === 'BLOCKED' && world.posts === 0
    && (r.blockers || []).some((b) => /不支持参数 unknown_field/.test(b))
    && (r.blockers || []).some((b) => /不支持覆盖 resolution/.test(b));
  report('S17 videoParams 未知字段/受保护字段拦截', ok,
    `stage=${r.stage} ok=${r.ok} posts=${world.posts} blockers=${JSON.stringify(r.blockers)}`);
}

// ── Scenario 18: 续查/再次提交时不重复下载同一份音色样本（时长只测一次），参考音频照常注入 ──
{
  const { probeMediaDurationSecAsync } = await import('../lib/media/ffmpeg.js');
  const probeFile = join(ROOT, 'probe.wav');
  writeFileSync(probeFile, VOICE_WAV);
  if (!(await probeMediaDurationSecAsync(probeFile) > 0)) {
    report('S18 音色样本只下载一次', true, '本机没有 ffprobe，跳过');
  } else {
    const downloads = [];
    const injected = [];
    for (let i = 0; i < 2; i += 1) {
      resetWorld({ shots: 1, vp: 2, ruleForShot: () => 'complete1' });
      world.shots[0].prompt = '镜头1：庭院，徐牧：{你怎么回来了？}';
      world.assets = [{ id: 'a1', name: '徐牧', assetType: 'character', attributes: { voice: 'story-user-file:901', voiceName: '徐牧样本' } }];
      world.videoSchemaOverride = {
        aspect_ratio: { type: 'string', default: '9:16' },
        duration: { options: [{ value: 5 }, { value: 10 }] },
        prompt: { maxLength: 4000 },
        images: { maxFiles: 4 },
        audios: { maxFiles: 3, description: '参考音频，单段 2–45 秒' },
      };
      writeFileSync(authFile, JSON.stringify({ accessToken: `itest-token-s18-${i}`, apiBaseUrl: BASE, loggedOut: false, updatedAt: new Date().toISOString() }), 'utf8');
      writeState();
      await tool.execute({ runId: 'run-it', stage: 'shots' });
      downloads.push(world.voiceDownloads || 0);
      injected.push(JSON.stringify(world.postBodies[0] || {}).includes('voice901.wav'));
    }
    report('S18 音色样本只下载一次', downloads[0] === 1 && downloads[1] === 0 && injected.every(Boolean),
      `downloads=${downloads.join('/')} injected=${injected.join('/')}`);
  }
}

await new Promise((resolve) => server.close(resolve));
try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* 临时目录清理失败不影响测试结论 */ }
const failed = results.filter((x) => !x.ok);
console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} passed`);
if (failed.length) {
  console.log('FAILED:', failed.map((x) => x.name).join(' | '));
  process.exitCode = 1;
}

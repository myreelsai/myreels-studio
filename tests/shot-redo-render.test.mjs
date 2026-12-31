// 重做分镜后出片必须用新视频：离线端到端测试（stub 平台接口，真实 ffmpeg 出片，按画面颜色判断用的是哪一版）。
// 登录态、run state、产物目录都在临时目录里，不读写真实 ~/.dsh。没有 ffmpeg 的环境只跑不出片的用例。
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import module from 'node:module';
import childProcess, { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const ROOT = mkdtempSync(join(tmpdir(), 'myreels-redo-'));
const HOME = join(ROOT, 'home');
const RUNS = join(ROOT, 'runs');
const STORE = join(HOME, '.dsh', 'storages', 'myreels-studio');
mkdirSync(STORE, { recursive: true });
Object.assign(process.env, { USERPROFILE: HOME, HOME, MYREELS_RUNS_DIR: RUNS });
module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/dsh-tools') return { url: 'data:text/javascript,export function defineTool(def){return def;}', shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

// 拦下“用系统播放器打开”：只记录要打开的文件，测试时不真的弹播放器；ffmpeg 等照常执行。
const launched = [];
const realSpawn = childProcess.spawn;
childProcess.spawn = (cmd, args, opts) => {
  if (!['explorer.exe', 'open', 'xdg-open'].includes(cmd)) return realSpawn(cmd, args, opts);
  launched.push(args);
  return { on() {}, unref() {} };
};
module.syncBuiltinESMExports();

const API = 'https://api.myreels.tv';
const CDN = 'https://image.myreels.tv/private/1';
const RUN = 'aaaaaaaa-0000-4000-8000-0000000000aa';
writeFileSync(join(STORE, 'auth.json'), JSON.stringify({ accessToken: 't', apiBaseUrl: API, loggedOut: false, userId: 1 }));

const hasFfmpeg = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const clips = {};
const clip = (color, sec) => {
  const file = join(ROOT, `${color}-${sec}.mp4`);
  if (!existsSync(file)) {
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=${color}:s=90x160:d=${sec}:r=30`, '-f', 'lavfi', '-i', `anullsrc=r=44100:cl=mono:d=${sec}`, '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', file]);
  }
  // 纯色视频压缩后大小可能一样：追加不同长度的 free 块（合法 mp4 结构），保证每个颜色大小不同
  const pad = Buffer.alloc(8 + color.length * 16 + sec);
  pad.writeUInt32BE(pad.length, 0);
  pad.write('free', 4);
  return Buffer.concat([readFileSync(file), pad]);
};
if (hasFfmpeg) Object.assign(clips, { red: clip('red', 1), blue: clip('blue', 2), green: clip('green', 1), white: clip('white', 1) });
else Object.assign(clips, Object.fromEntries(['red', 'blue', 'green', 'white'].map((name, i) => [name, Buffer.alloc(1000 + i, i + 1)])));
const dominant = (file, at) => {
  const [r, g, b] = execFileSync('ffmpeg', ['-loglevel', 'error', '-ss', String(at), '-i', file, '-frames:v', '1', '-vf', 'crop=iw/4:ih/4,scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
  if (r > 180 && g > 180 && b > 180) return 'white';
  return r > g && r > b ? 'red' : b > g ? 'blue' : 'green';
};

const world = { shots: [], files: new Map(), gets: 0, heads: 0, failDownload: false, noLength: false };
/** 平台上第 no 镜的当前最新视频。 */
const setShot = (no, fileId, color, extra = {}) => {
  world.files.set(String(fileId), clips[color]);
  const shot = {
    id: `s${no}`, shotNo: no, durationSeconds: 1, prompt: `镜头1（0—1秒）：徐牧说：{第${no}句台词}`,
    outputs: { latestVideo: { status: 'completed', userFileId: String(fileId), url: `private/1/${fileId}.mp4`, ...extra } },
  };
  world.shots = [...world.shots.filter((s) => s.shotNo !== no), shot].sort((a, b) => a.shotNo - b.shotNo);
};
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input?.url || input));
  const json = (data, status = 200) => new Response(JSON.stringify({ data }), { status, headers: { 'content-type': 'application/json' } });
  if (url.origin === API) {
    if (/\/episodes$/.test(url.pathname) && world.episodes) return json({ items: world.episodes, pagination: { hasMore: false } });
    const episodeShots = /\/story-episodes\/([^/]+)\/shots$/.exec(url.pathname);
    if (episodeShots) return json({ items: world.shotsByEpisode ? world.shotsByEpisode[episodeShots[1]] || [] : world.shots, pagination: { hasMore: false } });
    if (url.pathname.endsWith('/media/url-token')) return json({ token: 'media-token' });
    const file = /\/user-files\/download\/(.+)$/.exec(url.pathname);
    if (file) return json(world.files.has(file[1]) ? `${CDN}/${file[1]}.mp4?token=x` : '');
    return json({}, 404);
  }
  const body = world.files.get(/\/([^/]+)\.mp4$/.exec(url.pathname)?.[1]);
  if (!body) return new Response('missing', { status: 404 });
  if (init.method === 'HEAD') { world.heads += 1; return new Response(null, { status: 200, headers: world.noLength ? {} : { 'content-length': String(body.length) } }); }
  world.gets += 1;
  if (world.failDownload) return new Response('busy', { status: 503 });
  return new Response(body, { status: 200, headers: { 'content-type': 'video/mp4' } });
};

const load = async (name) => (await import(`../lib/tools/${name}.js`)).default({});
const render = await load('render');
const finish = await load('finish');
const subtitles = await load('subtitles');
const { layoutOfState } = await import('../lib/storage/layout.js');
const { archiveExisting } = await import('../lib/episode/finish.js');
const { refreshLocalShots } = await import('../lib/episode/local-shots.js');
const state = { runId: RUN, projectId: 'p1', projectTitle: '重做测试', episodeId: 'ep1', episodeNo: 1, ownerKey: 'user:1', ownerUserId: '1', settings: { aspect: '9:16' } };
const layout = layoutOfState(state);
const shotFile = (no) => join(layout.shotsDir, `shot-${String(no).padStart(2, '0')}.mp4`);
const put = (no, color) => { mkdirSync(layout.shotsDir, { recursive: true }); writeFileSync(shotFile(no), clips[color]); };
const isColor = (no, color) => readFileSync(shotFile(no)).equals(clips[color]);
const sync = () => refreshLocalShots({ base: API, token: 't', shotsDir: layout.shotsDir, shots: world.shots });
const archivedShots = () => (existsSync(join(layout.shotsDir, 'history')) ? readdirSync(join(layout.shotsDir, 'history')) : []);
const resetCounters = () => Object.assign(world, { gets: 0, heads: 0 });

after(() => { globalThis.fetch = realFetch; rmSync(ROOT, { recursive: true, force: true }); });
beforeEach(() => {
  rmSync(RUNS, { recursive: true, force: true });
  world.shots = [];
  world.files.clear();
  Object.assign(world, { failDownload: false, noLength: false });
  resetCounters();
  writeFileSync(join(STORE, `${RUN}.json`), JSON.stringify(state));
});

test('重做某一镜后重新出片：render 用新视频，只重下这一镜，旧视频归档', { skip: !hasFfmpeg }, async () => {
  setShot(1, 11, 'red');
  setShot(2, 12, 'green');
  const first = await render.execute({ runId: RUN });
  assert.equal(first.ok, true, JSON.stringify(first.blockers));
  assert.deepEqual([dominant(first.path, 0.5), dominant(first.path, 1.5)], ['red', 'green']);
  resetCounters();
  assert.deepEqual((await render.execute({ runId: RUN })).warnings || [], []);
  assert.equal(world.gets + world.heads, 0, '没有重做时不产生任何视频流量');

  setShot(1, 21, 'blue'); // 第 1 镜重做，新视频更长
  const again = await render.execute({ runId: RUN });
  assert.equal(world.gets, 1, '只重下重做的那一镜');
  assert.deepEqual([dominant(again.path, 1), dominant(again.path, 2.5)], ['blue', 'green']);
  assert.match(again.warnings.join('\n'), /镜 1 .*最新视频/);
  assert.equal(archivedShots().length, 1);
  assert.ok(readFileSync(join(layout.shotsDir, 'history', archivedShots()[0])).equals(clips.red));
  resetCounters();
  await render.execute({ runId: RUN });
  assert.equal(world.gets + world.heads, 0, '更新后不再重复下载');
});

test('重做后不经 render、直接 finish：成片、时长和检查单都按新视频', { skip: !hasFfmpeg }, async () => {
  setShot(1, 11, 'red');
  setShot(2, 12, 'green');
  await render.execute({ runId: RUN });
  setShot(2, 22, 'blue');
  const done = await finish.execute({ runId: RUN, final: true });
  assert.equal(done.ok, true, JSON.stringify(done.blockers));
  assert.deepEqual([dominant(done.video, 0.5), dominant(done.video, 2)], ['red', 'blue']);
  assert.ok(Math.abs(done.durationSec - 3) < 0.4, `时长 ${done.durationSec}`);
  assert.match(done.warnings.join('\n'), /镜 2 .*最新视频/);
  assert.equal(JSON.parse(readFileSync(done.repairPath, 'utf8')).shots[1].durationSec > 1.5, true);
});

test('断句方案写了具体时间、而分镜后来换过视频：提示重新确认；没写时间不提示', { skip: !hasFfmpeg }, async () => {
  setShot(1, 11, 'red');
  await render.execute({ runId: RUN });
  const planFile = join(layout.episodeDir, `${layout.epName}.subtitle-plan.json`);
  const plan = (times) => writeFileSync(planFile, JSON.stringify({ splits: [{ shotNo: 1, index: 0, parts: ['第1句', '台词'], times }] }));
  const warned = async () => ((await finish.execute({ runId: RUN })).warnings || []).some((w) => /断句方案/.test(w));
  plan([{ start: 0, end: 0.5 }, { start: 0.5, end: 1 }]);
  assert.equal(await warned(), false, '方案比视频新：正常');
  const past = new Date(Date.now() - 3600_000);
  setShot(1, 21, 'blue');
  utimesSync(planFile, past, past);
  assert.equal(await warned(), true);
  const otherPlan = join(layout.episodeDir, 'other-plan.json');
  writeFileSync(otherPlan, JSON.stringify({ splits: [{ shotNo: 1, index: 0, parts: ['第1句', '台词'], times: [{ start: 0, end: 0.4 }, { start: 0.4, end: 0.9 }] }] }));
  assert.equal((await subtitles.execute({ runId: RUN, planJson: otherPlan })).ok, true);
  assert.equal(await warned(), true, '用了另一份方案，本集 plan 文件并没有被确认，提示要保留');
  assert.equal((await subtitles.execute({ runId: RUN })).ok, true, '按提示重跑 subtitles 确认');
  assert.equal(await warned(), false, '重跑 subtitles 后提示应消失');
  plan([]);
  utimesSync(planFile, past, past);
  assert.equal(await warned(), false);
});

test('整集没有台词：照常出片（不带字幕），不会因为空字幕报错', { skip: !hasFfmpeg }, async () => {
  setShot(1, 11, 'red');
  world.shots[0].prompt = '空镜：远山与落日';
  await render.execute({ runId: RUN });
  const done = await finish.execute({ runId: RUN, final: true });
  assert.equal(done.ok, true, JSON.stringify(done.blockers));
  assert.equal(done.subtitleBurned, false);
  assert.equal(dominant(done.video, 0.5), 'red');
});

test('字幕断句分析也先换成最新视频', { skip: !hasFfmpeg }, async () => {
  setShot(1, 11, 'red');
  await render.execute({ runId: RUN });
  setShot(1, 21, 'blue');
  const res = await subtitles.execute({ runId: RUN });
  assert.equal(res.ok, true, JSON.stringify(res.blockers));
  assert.ok(isColor(1, 'blue'));
  assert.match(res.warnings.join('\n'), /镜 1 .*最新视频/);
});

test('手动替换过的文件不覆盖，只提示；平台再换新视频也一样', async () => {
  setShot(1, 11, 'red');
  put(1, 'red');
  await sync(); // 与平台一致 → 记下来源
  put(1, 'white'); // 用户手动换成自己剪过的
  for (const [fileId, color] of [[11, 'red'], [21, 'blue']]) {
    setShot(1, fileId, color);
    const { refreshed, warnings } = await sync();
    assert.deepEqual(refreshed, []);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /镜 1 .*没有自动替换/);
    assert.ok(isColor(1, 'white'), '用户的文件必须原样保留');
  }
  assert.equal(world.gets, 0);
  assert.deepEqual(archivedShots(), []);
});

test('旧版下载、没有来源记录的文件：与平台一致就补记，之后重做能自动更新；不一致只提示', async () => {
  setShot(1, 11, 'red');
  setShot(2, 12, 'green');
  put(1, 'red');
  put(2, 'white');
  const first = await sync();
  assert.deepEqual(first.refreshed, []);
  assert.equal(first.warnings.length, 1);
  assert.match(first.warnings[0], /镜 2 /);
  assert.equal(world.gets, 0, '只比对大小，不下载');
  setShot(1, 21, 'blue');
  assert.deepEqual((await sync()).refreshed, [1]);
  assert.ok(isColor(1, 'blue') && isColor(2, 'white'));
});

test('新视频下载失败：保留本地旧视频并明确提示，恢复后下次自动更新', { skip: !hasFfmpeg }, async () => {
  setShot(1, 11, 'red');
  put(1, 'red');
  await sync();
  setShot(1, 21, 'blue');
  world.failDownload = true;
  const failed = await sync();
  assert.deepEqual(failed.refreshed, []);
  assert.match(failed.warnings[0], /镜 1 .*失败.*旧视频/);
  assert.ok(isColor(1, 'red') && archivedShots().length === 0);
  world.failDownload = false;
  world.files.set('21', Buffer.from('<html>403 Forbidden</html>'));
  assert.match((await sync()).warnings[0], /失败/, '错误页不能当成视频');
  assert.ok(isColor(1, 'red'));
  const faststart = join(ROOT, 'faststart.mp4');
  if (hasFfmpeg && !existsSync(faststart)) execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=90x160:d=4:r=30', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono:d=4', '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', faststart]);
  const fast = hasFfmpeg ? readFileSync(faststart).subarray(0, Math.floor(statSync(faststart).size * 0.8)) : Buffer.from([0, 0, 0, 8, 1, 2, 3, 4]);
  for (const bad of [Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]), clips.blue.subarray(0, Math.floor(clips.blue.length / 2)), fast]) {
    world.files.set('21', bad);
    assert.match((await sync()).warnings[0], /失败/, '状态 200 的损坏/截断数据不能替换旧视频');
    assert.ok(isColor(1, 'red') && archivedShots().length === 0);
  }
  world.files.set('21', clips.blue);
  assert.deepEqual((await sync()).refreshed, [1]);
  assert.ok(isColor(1, 'blue'));
});

test('新视频下载卡住：超时后保留旧视频并提示，不会让出片一直等', async () => {
  setShot(1, 11, 'red');
  put(1, 'red');
  await sync();
  setShot(1, 21, 'blue');
  const online = globalThis.fetch;
  globalThis.fetch = (input, init = {}) => {
    if (/\/21\.mp4\?/.test(String(input?.url || input))) {
      return new Promise((resolve, reject) => { init.signal?.addEventListener('abort', () => reject(new Error('aborted'))); });
    }
    return online(input, init);
  };
  const keepAlive = setInterval(() => {}, 200);
  try {
    const started = Date.now();
    const res = await refreshLocalShots({ base: API, token: 't', shotsDir: layout.shotsDir, shots: world.shots, downloadTimeoutMs: 80 });
    assert.ok(Date.now() - started < 5000, '不应一直等下去');
    assert.match(res.warnings[0], /失败/);
    assert.ok(isColor(1, 'red'));
  } finally {
    clearInterval(keepAlive);
    globalThis.fetch = online;
  }
});

test('重做还没完成、平台没有视频、拿不到大小、有分段目录：都沿用本地文件，不误报', async () => {
  for (const no of [1, 2, 3, 4]) { setShot(no, 10 + no, 'red'); put(no, 'white'); }
  setShot(1, 21, 'blue', { status: 'processing' });
  world.shots[1].outputs = {};
  world.files.delete('13');
  mkdirSync(join(layout.shotsDir, 'shot-04'));
  assert.deepEqual(await sync(), { refreshed: [], warnings: [] });
  world.noLength = true;
  world.shots = [];
  setShot(1, 11, 'red');
  assert.deepEqual(await sync(), { refreshed: [], warnings: [] });
  assert.deepEqual(await refreshLocalShots({ base: API, token: '', shotsDir: '', shots: undefined }), { refreshed: [], warnings: [] });
});

test('重做后同时开 render 和 finish（并发出片）：只下载一次，旧视频归档不丢', { skip: !hasFfmpeg }, async () => {
  setShot(1, 11, 'red');
  await render.execute({ runId: RUN });
  resetCounters();
  setShot(1, 21, 'blue');
  const [a, b] = await Promise.all([render.execute({ runId: RUN }), finish.execute({ runId: RUN, final: true })]);
  assert.equal(world.gets, 1, '新视频只下载一次');
  assert.ok(isColor(1, 'blue'));
  assert.equal(archivedShots().length, 1);
  assert.ok(readFileSync(join(layout.shotsDir, 'history', archivedShots()[0])).equals(clips.red), '重做前的旧视频要保留');
  assert.match([...(a.warnings || []), ...(b.warnings || [])].join('\n'), /镜 1 重做过/);
});

test('分镜列表里同一镜重复出现（翻页期间变过）：只处理一次、只下载一次', async () => {
  setShot(1, 11, 'red');
  put(1, 'red');
  await sync();
  setShot(1, 21, 'blue');
  world.shots = [world.shots[0], { ...world.shots[0] }];
  assert.deepEqual((await sync()).refreshed, [1]);
  assert.equal(world.gets, 1);
  assert.equal(archivedShots().length, 1);
});

test('排队期间文件被用户移走：只跳过这一镜，不抛错', async () => {
  for (let no = 1; no <= 6; no += 1) { setShot(no, 10 + no, 'red'); put(no, 'red'); }
  await sync();
  for (let no = 1; no <= 6; no += 1) setShot(no, 20 + no, 'blue');
  const online = globalThis.fetch;
  let removed = false;
  globalThis.fetch = async (input, init) => {
    if (!removed && /\/2[0-9]\.mp4\?/.test(String(input?.url || input))) { removed = true; rmSync(shotFile(6)); }
    return online(input, init);
  };
  try {
    const res = await sync();
    assert.equal(world.gets, 5, '其余 5 镜照常更新');
    assert.ok(isColor(1, 'blue'));
    assert.equal(existsSync(shotFile(6)), false);
    assert.ok(!res.warnings.some((w) => /镜 6/.test(w)), '被移走的镜按缺镜处理，不算更新失败');
  } finally {
    globalThis.fetch = online;
  }
});

test('同一秒内多次归档不会互相覆盖（旧成片与旧分镜都保留）', () => {
  const dir = join(ROOT, 'arch');
  const hist = join(dir, 'history');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const names = [];
  for (const body of ['first', 'second', 'third']) {
    const file = join(dir, 'ep01.mp4');
    writeFileSync(file, body);
    names.push(archiveExisting(file, dir, 'ep01'));
  }
  assert.equal(new Set(names).size, 3);
  assert.deepEqual(readdirSync(hist).map((n) => readFileSync(join(hist, n), 'utf8')).sort(), ['first', 'second', 'third']);
});

test('分段分镜点播放：只写预览专用文件，不生成 shot-XX.mp4 改变出片输入', { skip: !hasFfmpeg }, async () => {
  const { ensureShotFile } = await import('../lib/episode/local-shots.js');
  setShot(1, 11, 'red');
  mkdirSync(join(layout.shotsDir, 'shot-01'), { recursive: true });
  writeFileSync(join(layout.shotsDir, 'shot-01', 'seg-01.mp4'), clips.red);
  const got = await ensureShotFile({ base: API, token: 't', shotsDir: layout.shotsDir, shot: world.shots[0] });
  assert.equal(got.error, '');
  assert.ok(got.file.endsWith('.shot-preview-01.mp4'), got.file);
  assert.equal(existsSync(join(layout.shotsDir, 'shot-01.mp4')), false, '不能生成 shot-01.mp4 覆盖分段输入');
  assert.ok(existsSync(join(layout.shotsDir, 'shot-01', 'seg-01.mp4')));
  const { localShotFiles } = await import('../lib/episode/finish.js');
  assert.ok(!localShotFiles(layout.shotsDir).some((x) => x.includes('shot-preview')), '出片/字幕不应把预览文件当成分镜');
  resetCounters();
  await ensureShotFile({ base: API, token: 't', shotsDir: layout.shotsDir, shot: world.shots[0] });
  assert.equal(world.gets, 0, '没重做过：再点播放直接用，不重复下载');
  setShot(1, 21, 'blue');
  const redone = await ensureShotFile({ base: API, token: 't', shotsDir: layout.shotsDir, shot: world.shots[0] });
  assert.ok(readFileSync(redone.file).equals(clips.blue), '平台重做后换成新视频');
});

test('预览跨集点播放：第 1 集用第 1 集的 shots 目录，不会打开第 9 集的同名分镜', async () => {
  const { shotsDirForEpisode } = await import('../lib/episode/local-shots.js');
  const ep9State = { ...state, episodeNo: 9, episodeId: 'ep9', runId: RUN };
  const dir1 = shotsDirForEpisode(ep9State, 1);
  const dir9 = shotsDirForEpisode(ep9State, 9);
  assert.ok(dir1.replace(/\\/g, '/').endsWith('/素材/ep01/shots'), dir1);
  assert.ok(dir9.replace(/\\/g, '/').endsWith('/素材/ep09/shots'), dir9);
  assert.equal(shotsDirForEpisode(ep9State, 0), dir9, '没传集号时沿用 run 所在集');
});

test('预览点播放走真实路由：第 9 集的预览里点第 1 集，打开的是第 1 集的视频', { skip: !hasFfmpeg }, async () => {
  const { apply } = await import('../lib/index.js');
  let route = null;
  apply({ inject(names, fn) { if (names.includes('webServer')) fn({ webServer: { register(def) { route = def; return () => {}; } } }); } }, {});
  writeFileSync(join(STORE, `${RUN}.json`), JSON.stringify({ ...state, episodeNo: 9, episodeId: 'stale-ep9' }));
  world.files.set('11', clips.red);
  world.files.set('91', clips.blue);
  const shotOf = (id) => ({ id, shotNo: 1, outputs: { latestVideo: { status: 'completed', userFileId: id } } });
  world.episodes = [{ id: 'ep1', episodeNo: 1 }, { id: 'ep9', episodeNo: 9 }];
  world.shotsByEpisode = { ep1: [shotOf('11')], ep9: [shotOf('91')] };
  const open = async (query) => {
    launched.length = 0;
    const out = { status: 0, body: '' };
    const res = { writeHead(status) { out.status = status; }, setHeader() {}, end(body) { out.body += body || ''; } };
    const req = { method: 'GET', url: `/plugins/myreels-studio/open-media?runId=${RUN}&${query}`, headers: {} };
    assert.equal(route.auth(req), 'required', '播放接口必须有会话');
    await route.handler(req, res);
    return { ...out, file: launched[0]?.at(-1) || '' };
  };
  try {
    const ep1 = await open('episodeNo=1&shotNo=1&rid=om1');
    assert.equal(ep1.status, 200, ep1.body);
    assert.ok(readFileSync(ep1.file).equals(clips.red));
    assert.match(ep1.file.replace(/\\/g, '/'), /ep01\/shots\/shot-01\.mp4$/);
    assert.match(ep1.body, /rid:"om1",ok:true/);
    // DSH 重启后默认产物目录变了：仍用预览页所在目录里的本地文件，平台文件已删除也能播放
    const { previewRootQuery } = await import('../lib/core/preview-capability.js');
    const pageRoot = join(ROOT, 'other-workspace', 'myreels-runs');
    const kept = join(layoutOfState({ ...state, episodeNo: 1 }, pageRoot).shotsDir, 'shot-02.mp4');
    mkdirSync(join(kept, '..'), { recursive: true });
    writeFileSync(kept, clips.green);
    world.shotsByEpisode.ep1.push({ ...shotOf('404'), shotNo: 2 });
    const local = await open(`episodeNo=1&shotNo=2&${previewRootQuery(RUN, pageRoot)}`);
    assert.equal(local.status, 200, local.body);
    assert.equal(local.file, kept);
    // 目录被改过（签名不符）就不采用；这时本机没有、平台也没有，要说清楚原因
    const forged = await open(`episodeNo=1&shotNo=2&${previewRootQuery(RUN, 'X:/elsewhere').replace(/root=[^&]+/, `root=${encodeURIComponent(pageRoot)}`)}`);
    assert.equal(forged.status, 502);
    assert.match(forged.body, /平台上的视频文件已不存在/);
    assert.equal(launched.length, 0);
    // 成片同理
    const film = join(layoutOfState({ ...state, episodeNo: 1 }, pageRoot).finalDir, 'ep01.mp4');
    mkdirSync(join(film, '..'), { recursive: true });
    writeFileSync(film, clips.green);
    assert.equal((await open(`file=${encodeURIComponent(film)}`)).status, 403);
    assert.equal((await open(`file=${encodeURIComponent(film)}&${previewRootQuery(RUN, pageRoot)}`)).file, film);
    const ep9 = await open('episodeNo=9&shotNo=1');
    assert.ok(readFileSync(ep9.file).equals(clips.blue));
    for (const [query, status] of [['episodeNo=1&shotNo=7', 404], ['episodeNo=5&shotNo=1', 404], ['episodeNo=1&shotNo=abc', 400]]) {
      const bad = await open(query);
      assert.equal(bad.status, status, query);
      assert.equal(launched.length, 0, '出错时不能打开任何文件');
    }
  } finally {
    delete world.episodes;
    delete world.shotsByEpisode;
  }
});

test('预览点分镜播放：本地没有这一镜就下载并记来源，已有则直接用；平台重做后自动换新', { skip: !hasFfmpeg }, async () => {
  const { ensureShotFile } = await import('../lib/episode/local-shots.js');
  setShot(1, 11, 'red');
  const first = await ensureShotFile({ base: API, token: 't', shotsDir: layout.shotsDir, shot: world.shots[0] });
  assert.equal(first.error, '');
  assert.ok(isColor(1, 'red'));
  assert.equal(world.gets, 1);
  resetCounters();
  const second = await ensureShotFile({ base: API, token: 't', shotsDir: layout.shotsDir, shot: world.shots[0] });
  assert.equal(second.file, first.file);
  assert.equal(world.gets + world.heads, 0, '本地已有且没重做：不再下载');
  setShot(1, 21, 'blue');
  await ensureShotFile({ base: API, token: 't', shotsDir: layout.shotsDir, shot: world.shots[0] });
  assert.ok(isColor(1, 'blue'));
});

test('来源记录损坏或缺失不影响出片前检查', async () => {
  setShot(1, 11, 'red');
  put(1, 'red');
  writeFileSync(join(layout.shotsDir, '.sources.json'), '{坏掉的 json');
  assert.deepEqual(await sync(), { refreshed: [], warnings: [] });
  setShot(1, 21, 'blue');
  assert.deepEqual((await sync()).refreshed, [1], '重新记下来源后恢复自动更新');
  copyFileSync(shotFile(1), join(ROOT, 'copy.mp4'));
  assert.equal(statSync(join(ROOT, 'copy.mp4')).size, clips.blue.length);
});

// 预览 / 媒体代理 / assetcheck 的流量与安全行为测试。
// 外部网络全部 stub：统计真实发出的媒体请求数和被读走的字节数，而不是断言源码长什么样。
// 登录态、run state、产物目录都在临时目录里，不读写真实 ~/.dsh。
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import vm from 'node:vm';
import module from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const ROOT = mkdtempSync(join(tmpdir(), 'myreels-traffic-'));
const HOME = join(ROOT, 'home');
const RUNS = join(ROOT, 'runs');
const STORE = join(HOME, '.dsh', 'storages', 'myreels-studio');
mkdirSync(STORE, { recursive: true });
process.env.USERPROFILE = HOME;
process.env.HOME = HOME;
process.env.MYREELS_RUNS_DIR = RUNS;

module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/dsh-tools') {
      return { url: 'data:text/javascript,export function defineTool(def){return def;}', shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const API = 'https://api.myreels.tv';
const CDN = 'https://image.myreels.tv/private/100081';
const PLATFORM_TOKEN = 'plat-secret-token';
const PID = '11111111-aaaa-4aaa-8aaa-111111111111';
const RUN_A = 'aaaaaaaa-0000-4000-8000-000000000001';
const RUN_B = 'bbbbbbbb-0000-4000-8000-000000000002';
const KB = 1024;
const MB = 1024 * 1024;

const world = { files: new Map(), assets: [], variants: new Map(), shots: [], downloads: new Map(), media: new Map(), tokenCalls: 0 };

const addFile = (pathname, size, extra = {}) => world.files.set(pathname, { size, ...extra });
const mediaStat = (pathname) => {
  if (!world.media.has(pathname)) world.media.set(pathname, { requests: 0, bytes: 0, aborted: 0, cancelled: 0 });
  return world.media.get(pathname);
};
const mediaRequests = (filter = () => true) => [...world.media.entries()].filter(([path]) => filter(path)).reduce((sum, [, s]) => sum + s.requests, 0);
const resetStats = () => { world.media.clear(); world.tokenCalls = 0; };

function mediaResponse(url, init) {
  const stat = mediaStat(url.pathname);
  stat.requests += 1;
  const file = world.files.get(url.pathname);
  const makeBody = (length) => {
    let left = length;
    let ref = null;
    init.signal?.addEventListener('abort', () => {
      stat.aborted += 1;
      try { ref?.error(new DOMException('aborted', 'AbortError')); } catch { /* already closed */ }
    });
    return new ReadableStream({
      start(controller) { ref = controller; },
      async pull(controller) {
        if (left <= 0) { controller.close(); return; }
        await new Promise((resolve) => setImmediate(resolve));
        const size = Math.min(64 * KB, left);
        left -= size;
        stat.bytes += size;
        controller.enqueue(new Uint8Array(size).fill(7));
      },
      cancel() { stat.cancelled += 1; },
    }, { highWaterMark: 0 });
  };
  if (!file || file.status) return new Response(makeBody(200), { status: file?.status || 404, headers: { 'content-type': 'application/xml' } });
  if (file.bodyOf) return new Response(file.bodyOf(url), { status: 200, headers: { 'content-type': 'image/png' } });
  if (file.body) return new Response(file.body, { status: 200, headers: { 'content-type': file.type || 'application/octet-stream' } });
  const headers = { 'content-type': file.type || 'application/octet-stream', 'accept-ranges': 'bytes' };
  const range = /^bytes=(\d+)-(\d*)$/.exec(new Headers(init.headers || {}).get('range') || '');
  if (String(init.method || 'GET').toUpperCase() === 'HEAD') {
    return new Response(null, { status: 200, headers: { ...headers, 'content-length': String(file.size) } });
  }
  if (range) {
    const start = Number(range[1]);
    const end = range[2] ? Number(range[2]) : file.size - 1;
    return new Response(makeBody(end - start + 1), {
      status: 206,
      headers: { ...headers, 'content-length': String(end - start + 1), 'content-range': `bytes ${start}-${end}/${file.size}` },
    });
  }
  return new Response(makeBody(file.size), { status: 200, headers: file.noLength ? headers : { ...headers, 'content-length': String(file.size) } });
}

const json = (data, status = 200) => new Response(JSON.stringify({ data }), { status, headers: { 'content-type': 'application/json' } });
const items = (list) => json({ items: list, pagination: { total: list.length, hasMore: false } });

function apiResponse(url) {
  const path = url.pathname;
  if (path === '/api/v1/media/url-token') { world.tokenCalls += 1; return json({ token: PLATFORM_TOKEN }); }
  if (path === '/api/v1/users/me') return json({ id: 100081, username: 'tester' });
  if (path === `/api/v1/story-projects/${PID}`) return json({ id: PID, title: '流量测试', metadata: {} });
  if (path === `/api/v1/story-projects/${PID}/episodes`) return items([{ id: 'ep1', episodeNo: 1 }, { id: 'ep2', episodeNo: 2 }]);
  if (path === `/api/v1/story-projects/${PID}/assets`) return items(world.assets);
  const variants = /^\/api\/v1\/story-assets\/([^/]+)\/variants$/.exec(path);
  if (variants) return items(world.variants.get(variants[1]) || []);
  const shots = /^\/api\/v1\/story-episodes\/([^/]+)\/shots$/.exec(path);
  if (shots) return items(shots[1] === 'ep1' ? world.shots : []);
  const download = /^\/api\/v1\/user-files\/download\/(\d+)$/.exec(path);
  if (download) return json(world.downloads.get(download[1]) || '');
  return json({}, 404);
}

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
  if (url.hostname === '127.0.0.1') return realFetch(input, init);
  if (url.origin === API) return apiResponse(url);
  if (/github|npmjs/i.test(url.hostname)) return new Response('', { status: 404 });
  return mediaResponse(url, init);
};

const writeAuth = (patch = {}) => writeFileSync(join(STORE, 'auth.json'), JSON.stringify({
  accessToken: 'test-token', apiBaseUrl: API, loggedOut: false, userId: 100081, username: 'tester', ...patch,
}), 'utf8');
const writeRun = (runId, episodeNo, patch = {}) => writeFileSync(join(STORE, `${runId}.json`), JSON.stringify({
  runId, schemaVersion: 1, projectId: PID, projectTitle: '流量测试', episodeId: `ep${episodeNo}`, episodeNo,
  ownerKey: 'user:100081', ownerUserId: '100081', stage: 'ASSETS_DONE', settings: {}, createdAt: '2026-01-01T00:00:00.000Z', ...patch,
}), 'utf8');

const character = (id, name, originalSize, patch = {}) => {
  addFile(`/private/100081/${id}.webp`, 40 * KB, { type: 'image/webp' });
  addFile(`/private/100081/${id}.png`, originalSize, { type: 'image/png' });
  return { id, name, assetType: 'character', referenceImageUrl: `${CDN}/${id}.png`, attributes: {}, ...patch };
};

const { buildPreview } = await import('../lib/tools/preview.js');
const { pruneMediaCache, readCacheFile, isTextResponse } = await import('../lib/story/preview-media-cache.js');
const { signPreviewCapability, signPreviewMediaCapability } = await import('../lib/core/preview-capability.js');
const { default: createAssetcheck } = await import('../lib/tools/assetcheck.js');
const { apply } = await import('../lib/index.js');

let route = null;
apply({ inject(names, fn) { if (names.includes('webServer')) fn({ webServer: { register(def) { route = def; return () => {}; } } }); } }, {});
const server = http.createServer(async (req, res) => {
  // DSH 的 webServer：auth 返回 required 时要有会话 cookie，这里用测试头模拟。
  if (route.auth(req) !== 'anonymous' && !req.headers['x-test-session']) { res.statusCode = 401; res.end(); return; }
  await route.handler(req, res);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const ORIGIN = `http://127.0.0.1:${server.address().port}`;
const SESSION = { headers: { 'x-test-session': '1' } };

after(() => {
  server.closeAllConnections?.();
  server.close();
  globalThis.fetch = realFetch;
  rmSync(ROOT, { recursive: true, force: true });
});

beforeEach(() => {
  rmSync(RUNS, { recursive: true, force: true });
  world.files.clear();
  world.assets = [];
  world.variants.clear();
  world.shots = [];
  world.downloads.clear();
  resetStats();
  writeAuth();
  writeRun(RUN_A, 1);
  writeRun(RUN_B, 2);
});

const htmlOf = (runId, name = 'assets.html') => readFileSync(join(RUNS, '.previews', runId, name), 'utf8');
const mediaLink = (runId, url) => `/plugins/myreels-studio/preview-media?${new URLSearchParams({ runId, cap: signPreviewMediaCapability(runId, url), url })}`;
const filesUnder = (dir) => (existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String) : []);

// ───────── 预览构建 ─────────

test('同项目换一集重建预览：缩略图、原图、音色都复用共享缓存，不再请求 CDN', async () => {
  world.assets = [
    character('c1', '徐牧', 1 * MB, { attributes: { voice: 'story-user-file:901', voiceName: '样本' } }),
    character('c2', '姜采薇', 1 * MB),
    character('c3', '司虎', 1 * MB),
  ];
  addFile('/private/100081/voice901.mp3', 100 * KB, { type: 'audio/mpeg' });
  world.downloads.set('901', `${CDN}/voice901.mp3?token=${PLATFORM_TOKEN}`);

  assert.equal((await buildPreview({}, { runId: RUN_A, scope: 'all' })).ok, true);
  assert.equal(mediaRequests(), 7, '首次：3 张缩略图 + 3 张原图 + 1 段音色');
  resetStats();

  assert.equal((await buildPreview({}, { runId: RUN_B, scope: 'all' })).ok, true);
  assert.deepEqual([...world.media.keys()], [], '第二集不应再有任何媒体请求');
  const html = htmlOf(RUN_B);
  assert.equal((html.match(/class="zoom-full"/g) || []).length, 3, '原图仍然内嵌，可点击放大');
  assert.match(html, /<audio controls preload="metadata" src="data:audio\/mpeg;base64,/, '内嵌音频不耗流量，照旧显示时长');
});

test('小页面装不下的原图：看到大小就放弃，不下载完再丢掉', async () => {
  world.assets = [character('b1', '大图一', 20 * MB), character('b2', '大图二', 20 * MB), character('b3', '无长度', 20 * MB)];
  world.files.get('/private/100081/b3.png').noLength = true;
  assert.equal((await buildPreview({}, { runId: RUN_A, scope: 'all' })).ok, true);
  assert.ok(mediaStat('/private/100081/b1.png').bytes <= 128 * KB, `b1 读了 ${mediaStat('/private/100081/b1.png').bytes} 字节`);
  assert.ok(mediaStat('/private/100081/b2.png').bytes <= 128 * KB, `b2 读了 ${mediaStat('/private/100081/b2.png').bytes} 字节`);
  assert.ok(mediaStat('/private/100081/b3.png').bytes <= 8 * MB + 128 * KB, '没有 content-length 时最多读到预算为止');
  const html = htmlOf(RUN_A);
  assert.equal((html.match(/class="zoom-full"/g) || []).length, 0);
  assert.equal((html.match(/data-full="\/plugins\/myreels-studio\/preview-media\?/g) || []).length, 3, '放不下的改为点击时经代理加载');
  // 用户在面板点开过大图后，原图已在本地缓存：重建页面也不能因此突破内嵌预算
  assert.equal((await (await fetch(ORIGIN + mediaLink(RUN_A, `${CDN}/b1.png`))).arrayBuffer()).byteLength, 20 * MB);
  await buildPreview({}, { runId: RUN_A, scope: 'all' });
  assert.equal((htmlOf(RUN_A).match(/class="zoom-full"/g) || []).length, 0);
});

test('原图内嵌预算按累计计算，重建结果与首次一致', async () => {
  world.assets = [character('p1', '甲', 5 * MB), character('p2', '乙', 5 * MB), character('p3', '丙', 2 * MB)];
  const embedded = () => (htmlOf(RUN_A).match(/class="zoom-full"/g) || []).length;
  await buildPreview({}, { runId: RUN_A, scope: 'all' });
  assert.equal(embedded(), 2, '5MB + 2MB 放得下，第二张 5MB 放不下');
  await buildPreview({}, { runId: RUN_A, scope: 'all' });
  assert.equal(embedded(), 2);
});

test('预览 HTML 不含平台媒体 token，包括第三方图床与公有音色', async () => {
  world.assets = [
    character('t1', '公有音色', 20 * MB, { attributes: { voice: 'https://gen.myreels.ai/public/voice.mp3', voiceName: '公有' } }),
    { id: 't2', name: '外链图', assetType: 'character', referenceImageUrl: 'https://cdn.partner.example/pic.png', attributes: {} },
  ];
  world.shots = [
    { id: 's1', shotNo: 1, title: '分镜 1', durationSeconds: 5, outputs: { latestVideo: { url: `${CDN}/s1.mp4`, thumbnailUrl: `${CDN}/s1.png` } } },
    { id: 's2', shotNo: 2, title: '分镜 2', durationSeconds: 5, outputs: { latestVideo: { url: `${CDN}/s2.mp4` } } },
  ];
  for (const scope of ['all', 'shots']) {
    await buildPreview({}, { runId: RUN_A, scope });
    const html = htmlOf(RUN_A);
    assert.ok(!html.includes(PLATFORM_TOKEN), `scope=${scope} 的 HTML 泄露了媒体 token`);
    assert.doesNotMatch(html, /[?&](?:amp;)?token=/);
    assert.match(html, /<audio controls preload="none" src="https:\/\/gen\.myreels\.ai\/public\/voice\.mp3"/);
    const [video, noPoster] = [...html.matchAll(/<video [^>]*>/g)].map(([tag]) => tag);
    assert.match(noPoster, /controls preload="metadata" src="\/plugins\/myreels-studio\/preview-media\?[^"]*s2\.mp4"/, '没有封面时照旧取首帧，不显示黑框');
    assert.match(video, /controls preload="none" poster="\/plugins\/myreels-studio\/preview-media\?[^"]*s1\.webp" src="\/plugins\/myreels-studio\/preview-media\?[^"]*s1\.mp4"/);
  }
});

test('大页面缩略图临时失败：卡片仍可点开看原图，构建时不拉完整原图；确实没有缩略图时只回退一次', async () => {
  world.assets = Array.from({ length: 30 }, (_, i) => character(`g${i}`, `角色${i}`, 6 * MB));
  world.files.get('/private/100081/g3.webp').status = 503;
  await buildPreview({}, { runId: RUN_A, scope: 'all' });
  assert.equal(mediaRequests((path) => path.endsWith('.png')), 0, '大页面不应回退下载原图');
  const figure = htmlOf(RUN_A).split('<figure').find((part) => part.includes('缩略图暂不可用'));
  assert.ok(figure, '失败的卡片要有文字提示');
  assert.match(figure, /<img [^>]*src="\/plugins\/myreels-studio\/preview-media\?[^"]*g3\.webp"/);
  assert.match(figure, /data-full="\/plugins\/myreels-studio\/preview-media\?[^"]*g3\.png"/);

  // 平台明确没有这张 .webp（404）：回退原图显示，且之后重建、换集都不再重复下载
  world.files.delete('/private/100081/g3.webp');
  for (const runId of [RUN_A, RUN_B]) {
    await buildPreview({}, { runId, scope: 'all' });
    assert.ok(!htmlOf(runId).includes('缩略图暂不可用'));
  }
  assert.equal(mediaStat('/private/100081/g3.png').requests, 1);
  assert.equal(mediaRequests((path) => path.endsWith('.png')), 1);
});

test('旧版留下的 preview-data.json（外链地址里混有 token）不会被复用到新页面', async () => {
  world.assets = [character('o1', '新数据', 200 * KB)];
  const dir = join(RUNS, '.previews', RUN_A);
  mkdirSync(dir, { recursive: true });
  const stale = `https://cdn.partner.example/pic.png?token=${PLATFORM_TOKEN}`;
  writeFileSync(join(dir, 'preview-data.json'), JSON.stringify({
    at: new Date().toISOString(), runId: RUN_A, voiceCards: [], shotCards: [],
    assetCards: [{ name: '旧数据', type: 'character', cards: [{ label: '主图', src: stale, full: stale }], candidates: [], candidateCount: 0 }],
  }));
  await buildPreview({}, { runId: RUN_A, scope: 'shots' });
  const html = htmlOf(RUN_A);
  assert.ok(!html.includes(PLATFORM_TOKEN));
  assert.match(html, /新数据/);
});

test('同一预览正在构建时再次调用：返回的页面包含调用前刚新增的资产', async () => {
  world.assets = [character('w1', '旧资产', 200 * KB)];
  const first = buildPreview({}, { runId: RUN_A, scope: 'all' });
  while (!mediaRequests()) await new Promise((resolve) => setImmediate(resolve)); // 第一次已读完资产列表、开始下载
  world.assets = [...world.assets, character('w2', '新资产', 200 * KB)];
  await Promise.all([first, buildPreview({}, { runId: RUN_A, scope: 'all' }).then(() => assert.match(htmlOf(RUN_A), /新资产/))]);
});

test('只靠查询参数区分的外链图不串图；没有图片地址只有文件 id 的资产也用缩略图', async () => {
  const link = (id) => `https://cdn.partner.example/image?id=${id}`;
  world.assets = [1, 2].map((id) => ({ id: `x${id}`, name: `外链${id}`, assetType: 'character', referenceImageUrl: link(id), attributes: {} }));
  world.assets.push({ id: 'x3', name: '只有文件', assetType: 'character', referenceUserFileId: 55, attributes: {} });
  world.downloads.set('55', `${CDN}/f55.png?token=${PLATFORM_TOKEN}`);
  addFile('/private/100081/f55.webp', 30 * KB, { type: 'image/webp' });
  addFile('/private/100081/f55.png', 20 * MB, { type: 'image/png' });
  const imageOf = (id) => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, id]);
  world.files.set('/image', { size: 1, bodyOf: (url) => imageOf(Number(url.searchParams.get('id'))) });
  for (const runId of [RUN_A, RUN_B]) {
    await buildPreview({}, { runId, scope: 'all' });
    const html = htmlOf(runId);
    for (const id of [1, 2]) assert.ok(html.includes(imageOf(id).toString('base64')), `${runId} 缺少外链${id}`);
    assert.match(html, /src="data:image\/webp;base64,/);
  }
  assert.ok(mediaStat('/private/100081/f55.png').bytes <= 256 * KB, '不应下载完整原图当缩略图');
});

test('旧版按 run 存放的缓存不再读取：里面的坏图、坏音频不会带进新页面和其它集', async () => {
  world.assets = [character('u1', '甲', 20 * MB, { attributes: { voice: 'story-user-file:901', voiceName: '样本' } })];
  addFile('/private/100081/voice901.mp3', 50 * KB, { type: 'audio/mpeg' });
  world.downloads.set('901', `${CDN}/voice901.mp3?token=${PLATFORM_TOKEN}`);
  const old = join(RUNS, '.previews', RUN_A);
  mkdirSync(join(old, 'thumbs'), { recursive: true });
  const bad = Buffer.from('<html>502</html>').toString('base64');
  writeFileSync(join(old, 'thumbs', 'u1.webp'), '<html>502</html>');
  writeFileSync(join(old, 'voice-embed-cache.json'), JSON.stringify({ '/private/100081/voice901.mp3': { dataUrl: `data:audio/mpeg;base64,${bad}`, at: '2026-01-01T00:00:00.000Z' } }));
  for (const runId of [RUN_A, RUN_B]) {
    await buildPreview({}, { runId, scope: 'all' });
    assert.ok(!htmlOf(runId).includes(bad), runId);
  }
  assert.equal(mediaRequests((path) => /\.(webp|mp3)$/.test(path)), 2, '各重新下载一次后由两集共用');
});

test('两集同时构建：同一文件只下载一次；缓存目录不可写时预览和看图照常', async () => {
  world.assets = [character('q1', '甲', 1 * MB), character('q2', '乙', 2 * MB)];
  await Promise.all([buildPreview({}, { runId: RUN_A, scope: 'all' }), buildPreview({}, { runId: RUN_B, scope: 'all' })]);
  assert.deepEqual([...world.media.values()].map((stat) => stat.requests), [1, 1, 1, 1]);

  rmSync(join(RUNS, '.preview-media-cache'), { recursive: true, force: true });
  writeFileSync(join(RUNS, '.preview-media-cache'), '占位文件，使缓存目录无法创建');
  assert.equal((await buildPreview({}, { runId: RUN_A, scope: 'all' })).ok, true);
  assert.equal((htmlOf(RUN_A).match(/class="zoom-full"/g) || []).length, 2);
  const res = await fetch(ORIGIN + mediaLink(RUN_A, `${CDN}/q1.png`));
  assert.equal(res.status, 200);
  assert.equal((await res.arrayBuffer()).byteLength, 1 * MB);
});

const scriptStartingWith = (html, prefix) => {
  const start = html.indexOf(`<script>${prefix}`);
  assert.ok(start >= 0, `找不到脚本 ${prefix}`);
  return html.slice(start + 8, html.indexOf('</script>', start));
};

test('点开图片只出现一层浮层：灯箱接管时不再同时展开原生放大', async () => {
  world.assets = [character('l1', '灯箱', 20 * MB)];
  await buildPreview({}, { runId: RUN_A, scope: 'all' });
  const html = htmlOf(RUN_A);
  const full = /data-full="([^"]+)"/.exec(html)[1].replace(/&amp;/g, '&');
  const noop = { add() {}, remove() {}, contains: (name) => name === 'single' };
  const handlers = {};
  const img = {
    dataset: { full }, src: 'data:image/webp;base64,AA', complete: true, naturalWidth: 10,
    closest: (selector) => ({ classList: noop, querySelector: () => null, selector }),
    addEventListener: (name, fn) => { handlers[name] = fn; },
  };
  const nodes = {
    lightbox: { classList: noop, style: {}, addEventListener() {} },
    'lightbox-img': { complete: false }, 'lightbox-loading': { innerHTML: '' },
  };
  vm.runInNewContext(scriptStartingWith(html, "document.querySelectorAll('a[href^="), {
    document: { querySelectorAll: (selector) => (selector.includes('.thumb img') ? [img] : []), getElementById: (id) => nodes[id] },
  });
  let prevented = false;
  handlers.click({ preventDefault() { prevented = true; } });
  assert.equal(nodes.lightbox.style.display, 'flex');
  assert.equal(nodes['lightbox-img'].src, full);
  assert.equal(prevented, true, '必须阻止 <details> 展开，否则会叠两层');
});

test('文档预览里保留“去资产预览看原图/视频”的提示，面板里才移除', async () => {
  world.assets = [character('h1', '提示', 20 * MB)];
  await buildPreview({}, { runId: RUN_A, scope: 'all' });
  const code = scriptStartingWith(htmlOf(RUN_A), '(()=>{');
  const run = (protocol) => {
    let removed = 0;
    vm.runInNewContext(code, {
      location: { protocol, hash: '' }, history: {},
      document: { querySelectorAll: (selector) => (selector === '.zhint' ? [{ remove() { removed += 1; } }] : []) },
    });
    return removed;
  };
  assert.equal(run('http:'), 1);
  assert.equal(run('dsh-app:'), 1);
  assert.equal(run('blob:'), 0, '文档交互预览里代理地址打不开，提示必须留着');
  assert.equal(run('file:'), 0);
});

// ───────── 缓存清理 ─────────

test('共享缓存超限时先删最久没用的；正在用的不会被挤掉，超过 30 天没用的删掉', () => {
  const dir = join(ROOT, 'prune');
  mkdirSync(dir, { recursive: true });
  const age = (name, hours) => { const at = new Date(Date.now() - hours * 3600 * 1000); utimesSync(join(dir, name), at, at); };
  for (const [name, hours] of [['h5', 5], ['h4', 4], ['h3', 3], ['h2', 2]]) { writeFileSync(join(dir, name), Buffer.alloc(100, 1)); age(name, hours); }
  assert.equal(readCacheFile(join(dir, 'h5')).length, 100); // 最旧，但刚被用到
  pruneMediaCache(dir, { maxBytes: 250 });
  assert.deepEqual(readdirSync(dir).sort(), ['h2', 'h5']);
  // 大项目一次就用到超过上限的文件：全部保留，否则每次重建都会反复重下
  for (let i = 0; i < 20; i += 1) writeFileSync(join(dir, `now${i}`), Buffer.alloc(100, 1));
  pruneMediaCache(dir, { maxBytes: 250 });
  assert.equal(readdirSync(dir).filter((name) => name.startsWith('now')).length, 20);
  for (const name of readdirSync(dir)) if (name !== 'now0') rmSync(join(dir, name));
  age('now0', 29 * 24);
  pruneMediaCache(dir);
  assert.deepEqual(readdirSync(dir), ['now0']);
  age('now0', 31 * 24);
  pruneMediaCache(dir);
  assert.deepEqual(readdirSync(dir), []);
});

test('只把真正的媒体写进持久缓存：网页、JSON、纯文字提示都不算', () => {
  for (const text of ['<!doctype html>', '\ufeff  <html>', '{"error":1}', 'Service Unavailable', '服务暂时不可用，请稍后再试。'.repeat(5), 'ok']) assert.equal(isTextResponse(Buffer.from(text)), true, text);
  const gbkPage = Buffer.concat([Buffer.from('<html><title>'), Buffer.from([0xcd, 0xf8, 0xd2, 0xb3, 0xb4, 0xed, 0xce, 0xf3])]); // GBK：网页错误
  assert.equal(isTextResponse(gbkPage), true, '非 UTF-8 编码的网页也要认出来');
  for (const head of [
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d], [0xff, 0xd8, 0xff, 0xe0, 0, 0x10], [...Buffer.from('RIFF'), 0x24, 0x9c, 0, 0, ...Buffer.from('WEBPVP8 ')],
    [...Buffer.from('GIF89a'), 0x20, 0x03, 0x58, 0x02], [...Buffer.from('ID3'), 3, 0, 0, 0, 0], [0xff, 0xfb, 0x90, 0x64], [0, 0, 0, 0x20, ...Buffer.from('ftypavif')],
  ]) assert.equal(isTextResponse(Buffer.from(head)), false, Buffer.from(head).toString('latin1'));
});

// ───────── 媒体代理 ─────────

test('面板重复打开：同一张图只回源一次，媒体 token 也只取一次', async () => {
  addFile('/private/100081/o1.png', 3 * MB, { type: 'image/png' });
  addFile('/private/100081/o2.png', 1 * MB, { type: 'image/png' });
  for (let i = 0; i < 3; i += 1) {
    const res = await fetch(ORIGIN + mediaLink(RUN_A, `${CDN}/o1.png`));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/png');
    assert.equal((await res.arrayBuffer()).byteLength, 3 * MB);
  }
  const burst = await Promise.all(Array.from({ length: 5 }, () => fetch(ORIGIN + mediaLink(RUN_A, `${CDN}/o2.png`)).then((r) => r.arrayBuffer())));
  assert.ok(burst.every((body) => body.byteLength === 1 * MB));
  // 换一集看同一张图也不再回源
  assert.equal((await (await fetch(ORIGIN + mediaLink(RUN_B, `${CDN}/o1.png`))).arrayBuffer()).byteLength, 3 * MB);
  assert.equal(mediaStat('/private/100081/o1.png').requests, 1);
  assert.equal(mediaStat('/private/100081/o2.png').requests, 1);
  assert.ok(world.tokenCalls <= 1, `媒体 token 取了 ${world.tokenCalls} 次`);
});

test('文件名含中文/空格/特殊字符时，页面里的地址能原样取到图；断网后仍能看已缓存的图', async () => {
  const name = encodeURIComponent('ai_input_1_小 狼(1)+a&b=c%.png');
  world.assets = [{ id: 'n1', name: '小狼', assetType: 'character', referenceImageUrl: `${CDN}/${name}`, attributes: {} }];
  addFile(new URL(`${CDN}/${name}`).pathname, 20 * MB, { type: 'image/png' });
  addFile(new URL(`${CDN}/${name}`).pathname.replace(/\.png$/, '.webp'), 40 * KB, { type: 'image/webp' });
  await buildPreview({}, { runId: RUN_A, scope: 'all' });
  const link = /data-full="([^"]+)"/.exec(htmlOf(RUN_A))[1].replace(/&amp;/g, '&');
  assert.equal((await (await fetch(ORIGIN + link)).arrayBuffer()).byteLength, 20 * MB);

  const online = globalThis.fetch;
  let attempts = 0;
  globalThis.fetch = async (input, init) => {
    if (String(input?.url || input).startsWith('http://127.0.0.1')) return realFetch(input, init);
    attempts += 1;
    throw new TypeError('fetch failed');
  };
  writeAuth({ accessToken: 'token-after-refresh' }); // 登录令牌已轮换：不能为了已缓存的图再去取媒体 token
  try {
    assert.equal((await (await fetch(ORIGIN + link)).arrayBuffer()).byteLength, 20 * MB);
    assert.equal(attempts, 0, '已缓存的图不应发起任何网络请求');
  } finally {
    globalThis.fetch = online;
  }
});

const redirectOf = async (link, init = {}) => {
  const res = await fetch(ORIGIN + link, { ...init, redirect: 'manual' });
  return { status: res.status, location: res.headers.get('location') || '', body: (await res.arrayBuffer()).byteLength };
};

test('视频/音频：校验后跳转到签名地址由浏览器直接取，本机不转发也不落盘', async () => {
  // 桌面端（dsh-app: 协议）转发会丢掉 Content-Length，经本机转发正文会让播放器无法拖动
  addFile('/private/100081/v1.mp4', 4 * MB, { type: 'video/mp4' });
  for (const [name, init] of [['v1.mp4', {}], ['v1.mp4', { headers: { Range: 'bytes=100-' } }], ['v1.mp4', { method: 'HEAD' }], ['voice.mp3', {}]]) {
    assert.deepEqual(await redirectOf(mediaLink(RUN_A, `${CDN}/${name}`), init), { status: 302, location: `${CDN}/${name}?token=${PLATFORM_TOKEN}`, body: 0 });
  }
  assert.equal(mediaRequests(), 0);
  assert.deepEqual(filesUnder(join(RUNS, '.preview-media-cache')), []);
});

test('不属于当前账号的 run：交给平台判断权限，不读写本地共享缓存', async () => {
  writeRun(RUN_A, 1, { ownerKey: 'user:999', ownerUserId: '999' });
  addFile('/private/100081/other.png', 10 * KB, { type: 'image/png' });
  const res = await redirectOf(mediaLink(RUN_A, `${CDN}/other.png`));
  assert.equal(res.status, 302);
  assert.ok(res.location.startsWith(`${CDN}/other.png?token=`));
  assert.equal(mediaRequests(), 0);
  assert.deepEqual(filesUnder(join(RUNS, '.preview-media-cache')), []);
});

test('上游失败或返回错误页时不缓存，并释放响应体；恢复后能正常取到', async () => {
  const link = ORIGIN + mediaLink(RUN_A, `${CDN}/late.png`);
  assert.equal((await fetch(link)).status, 404);
  const stat = mediaStat('/private/100081/late.png');
  assert.ok(stat.cancelled + stat.aborted >= 1, '失败响应体要取消，避免占住连接');
  // 状态码 200 但内容是错误页/JSON：不能当成图片存下来，否则会一直显示坏图
  for (const body of ['<!doctype html><title>502</title>', '{"error":"expired"}', 'Service Unavailable']) {
    addFile('/private/100081/late.png', body.length, { body });
    assert.equal((await fetch(link, { redirect: 'manual' })).status, 302, body);
  }
  assert.deepEqual(filesUnder(join(RUNS, '.preview-media-cache')).filter((name) => name.endsWith('.png')), []);
  addFile('/private/100081/late.png', 10 * KB, { type: 'image/png' });
  const ok = await fetch(link);
  assert.equal(ok.status, 200);
  assert.equal((await ok.arrayBuffer()).byteLength, 10 * KB);
});

test('本机连不上 CDN 时图片也改为跳转，让浏览器自己取（例如只有浏览器走了系统代理）', async () => {
  const online = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (String(input?.url || input).startsWith(CDN)) throw new TypeError('fetch failed');
    return online(input, init);
  };
  try {
    assert.deepEqual(await redirectOf(mediaLink(RUN_A, `${CDN}/far.png`)), { status: 302, location: `${CDN}/far.png?token=${PLATFORM_TOKEN}`, body: 0 });
  } finally {
    globalThis.fetch = online;
  }
});

test('代理拒绝：无令牌、改地址、换 run、非平台媒体、退出登录', async () => {
  addFile('/private/100081/safe.png', 10 * KB, { type: 'image/png' });
  const good = mediaLink(RUN_A, `${CDN}/safe.png`);
  assert.equal((await fetch(ORIGIN + good)).status, 200);
  assert.equal((await fetch(ORIGIN + good.replace(/cap=[^&]+&/, ''))).status, 401);
  assert.equal((await fetch(ORIGIN + good.replace('safe.png', 'other.png'))).status, 401);
  assert.equal((await fetch(ORIGIN + good.replace(RUN_A, RUN_B))).status, 401);
  assert.equal((await fetch(ORIGIN + good.replace(/cap=[^&]+&/, `cap=${signPreviewCapability(RUN_A)}&`))).status, 401, '页面令牌不能拿来取媒体');
  for (const url of ['https://cdn.partner.example/pic.png', 'https://image.myreels.tv.evil.example/private/1/x.png', 'http://127.0.0.1:9/private/100081/x.png', '不是地址']) {
    assert.equal((await fetch(ORIGIN + mediaLink(RUN_A, url))).status, 400, url);
  }
  writeAuth({ accessToken: '', loggedOut: true });
  assert.equal((await fetch(ORIGIN + good)).status, 401, '退出登录后不能再从本地缓存取图');
});

test('打开已生成的预览：能力令牌放行页面，内部数据文件不可读，不产生媒体请求', async () => {
  world.assets = [character('m1', '面板', 1 * MB)];
  await buildPreview({}, { runId: RUN_A, scope: 'all' });
  resetStats();
  const entry = await fetch(`${ORIGIN}/plugins/myreels-studio/project-preview?projectId=${PID}&embed=1`, { ...SESSION, redirect: 'manual' });
  assert.equal(entry.status, 302);
  const location = entry.headers.get('location');
  const page = await fetch(ORIGIN + location);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<figure/);
  assert.equal((await fetch(ORIGIN + location.replace(/cap=[^&#]+/, ''))).status, 401);
  assert.equal((await fetch(ORIGIN + location.replace('assets.html', 'preview-data.json'), SESSION)).status, 404);
  assert.equal(mediaRequests(), 0);
});

test('复用已生成的页面前会验证媒体链接：快过期或密钥已变时重建，而不是给出打不开图的旧页', async () => {
  world.assets = [character('e1', '旧页面', 20 * MB)];
  const file = join(RUNS, '.previews', RUN_A, 'assets.html');
  const open = async () => (await fetch(`${ORIGIN}/plugins/myreels-studio/project-preview?projectId=${PID}`, { ...SESSION, redirect: 'manual' })).status;
  await buildPreview({}, { runId: RUN_A, scope: 'all' });
  assert.equal(await open(), 302, '有效页面直接复用');
  const html = readFileSync(file, 'utf8');
  writeFileSync(file, html.replace(/cap=(\d+)\.[\w-]+/g, 'cap=$1.signed-by-another-secret'));
  assert.equal(await open(), 200, '签名对不上：进入重建流程');
  const almostExpired = signPreviewMediaCapability(RUN_A, `${CDN}/e1.png`, 60_000); // 签名有效，只剩 1 分钟
  writeFileSync(file, html.replace(/cap=\d+\.[\w-]+/g, `cap=${almostExpired}`));
  assert.equal(await open(), 200, '快过期：进入重建流程');
});

test('外链图地址自带已过期的 token 时，刚生成的页面仍能直接打开，不会一直重建', async () => {
  const jwt = [{ alg: 'none' }, { exp: 1 }].map((part) => Buffer.from(JSON.stringify(part)).toString('base64url')).concat('sig').join('.');
  world.assets = [{ id: 'j1', name: '外链', assetType: 'character', referenceImageUrl: `https://cdn.partner.example/pic.png?token=${jwt}`, attributes: {} }];
  await buildPreview({}, { runId: RUN_A, scope: 'all' });
  assert.ok(htmlOf(RUN_A).includes(jwt), '外链自己的参数要原样保留');
  assert.equal((await fetch(`${ORIGIN}/plugins/myreels-studio/project-preview?projectId=${PID}`, { ...SESSION, redirect: 'manual' })).status, 302);
});

test('分镜封面在平台上已不存在：文档预览里显示纯色底和“播放”，不放坏图', async () => {
  addFile('/private/100081/ok.webp', 10 * KB, { type: 'image/webp' });
  const shot = (no, name) => ({ id: `s${no}`, shotNo: no, title: name, outputs: { latestVideo: { status: 'completed', url: `private/100081/${name}.mp4`, thumbnailUrl: `private/100081/${name}.webp` } } });
  world.shots = [shot(1, 'ok'), shot(2, 'gone')];
  await buildPreview({}, { runId: RUN_A, scope: 'all' });
  const links = [...htmlOf(RUN_A).matchAll(/<a class="(shot-play[^"]*)"[^>]*>(<img src="([^"]{0,20}))?/g)].map((m) => [m[1], m[3] || '']);
  assert.equal(links.length, 2);
  assert.deepEqual(links[0], ['shot-play', 'data:image/webp;base']);
  assert.deepEqual(links[1], ['shot-play shot-play-noposter', '']);
});

test('项目没有剧名时也能生成预览', async () => {
  writeRun(RUN_A, 1, { projectTitle: '' });
  world.assets = [character('nt', '无剧名', 100 * KB)];
  assert.equal((await buildPreview({}, { runId: RUN_A, scope: 'all' })).ok, true);
  assert.match(htmlOf(RUN_A), /项目「项目」→【资产预览】/);
});

test('预览文件不在当前产物目录（换工作区/被清理）：有令牌或会话时现场重建，匿名请求不触发', async () => {
  world.assets = [character('r1', '重建', 1 * MB)];
  const path = `/plugins/myreels-studio/preview/${RUN_A}/assets.html`;
  const built = () => existsSync(join(RUNS, '.previews', RUN_A, 'assets.html'));
  assert.equal((await fetch(ORIGIN + path)).status, 401);
  assert.equal((await fetch(`${ORIGIN}${path}?cap=${signPreviewCapability(RUN_B)}`)).status, 401, '别的 run 的令牌不行');
  assert.equal(built(), false);
  assert.equal(mediaRequests(), 0);
  const pages = await Promise.all([1, 2].map(() => fetch(`${ORIGIN}${path}?cap=${signPreviewCapability(RUN_A)}`)));
  for (const page of pages) {
    assert.equal(page.status, 200);
    assert.match(await page.text(), /<figure/);
  }
  assert.equal(mediaRequests(), 2, '并发打开只构建一次：1 张缩略图 + 1 张原图');
  rmSync(join(RUNS, '.previews'), { recursive: true, force: true });
  assert.equal((await fetch(ORIGIN + path, SESSION)).status, 200);
  assert.equal((await fetch(`${ORIGIN}${path.replace('assets.html', 'nope.html')}`, SESSION)).status, 404);
});

test('删除 run：还有其它集时保留共享缓存，删掉最后一个时一并清理', async () => {
  world.assets = [character('d1', '待删', 1 * MB)];
  world.variants.set('d1', [{ id: 'dv1', name: '默认造型', userFileId: 71 }]);
  world.downloads.set('71', `${CDN}/d1.png?token=${PLATFORM_TOKEN}`);
  await buildPreview({}, { runId: RUN_A, scope: 'all' });
  await createAssetcheck({}).execute({ runId: RUN_A });
  const shared = () => filesUnder(RUNS).filter((name) => /^\.(?:preview-media-cache|assetcheck-cache)[\\/]/.test(name) && name.includes(PID) && /\.(?:webp|png)$/.test(name));
  assert.ok(shared().length >= 3, `缓存文件：${shared().join(', ')}`);
  const drop = (runId) => fetch(`${ORIGIN}/plugins/myreels-studio/runs/${runId}/local`, { method: 'DELETE', ...SESSION });
  assert.equal((await drop(RUN_A)).status, 200);
  assert.ok(shared().length >= 3, '项目还有第 2 集，共享缓存要留着');
  assert.equal((await drop(RUN_B)).status, 200);
  assert.deepEqual(shared(), []);
});

// ───────── assetcheck ─────────

test('资产检查：重复执行、换一集执行都不再下载原图', async () => {
  world.assets = [{ id: 'k1', name: '徐牧', assetType: 'character', attributes: {} }];
  world.variants.set('k1', [{ id: 'kv1', name: '日常', userFileId: 81 }, { id: 'kv2', name: '战甲', userFileId: 82 }, { id: 'kv3', name: '日常旧图', userFileId: 81 }]);
  for (const id of ['81', '82']) {
    addFile(`/private/100081/k${id}.png`, 2 * MB, { type: 'image/png' });
    world.downloads.set(id, `${CDN}/k${id}.png?token=${PLATFORM_TOKEN}`);
  }
  const tool = createAssetcheck({});
  const first = await tool.execute({ runId: RUN_A });
  assert.equal(mediaRequests(), 2, '两个变体共用同一文件也只下载一次');
  assert.ok(first.variants.every((v) => existsSync(v.imagePath)));
  // 用户改过本集目录里的图：检查结果必须仍是平台原图，且不影响其它集
  writeFileSync(first.variants[0].imagePath, '用户改过的图');
  resetStats();
  await tool.execute({ runId: RUN_A });
  assert.equal(readFileSync(first.variants[0].imagePath).length, 2 * MB);
  const other = await tool.execute({ runId: RUN_B });
  assert.equal(mediaRequests(), 0);
  assert.ok(filesUnder(RUNS).every((name) => !name.endsWith('.json') || name.includes('.previews')), '不在素材目录里留多余文件');
  assert.ok(other.variants.every((v) => existsSync(v.imagePath) && v.imagePath !== first.variants[0].imagePath));

  // 平台上换了图（userFileId 变化）必须重新下载，不能一直用旧图
  world.variants.set('k1', [{ id: 'kv1', name: '日常', userFileId: 83 }, { id: 'kv2', name: '战甲', userFileId: 82 }]);
  addFile('/private/100081/k83.png', 3 * MB, { type: 'image/png' });
  world.downloads.set('83', `${CDN}/k83.png?token=${PLATFORM_TOKEN}`);
  await tool.execute({ runId: RUN_A });
  assert.deepEqual([...world.media.keys()], ['/private/100081/k83.png']);
});

test('资产检查：下载到错误页时不进缓存，下次检查自动恢复，其它集不受影响', async () => {
  world.assets = [{ id: 'k1', name: '徐牧', assetType: 'character', attributes: {} }];
  world.variants.set('k1', [{ id: 'kv1', name: '日常', userFileId: 81 }]);
  world.downloads.set('81', `${CDN}/k81.png?token=${PLATFORM_TOKEN}`);
  const tool = createAssetcheck({});
  addFile('/private/100081/k81.png', 1, { body: '<html>稍后再试</html>' });
  await tool.execute({ runId: RUN_A });
  addFile('/private/100081/k81.png', 1 * MB, { type: 'image/png' });
  for (const runId of [RUN_A, RUN_B]) {
    const { variants } = await tool.execute({ runId });
    assert.equal(readFileSync(variants[0].imagePath).length, 1 * MB, runId);
  }
  assert.equal(mediaRequests(), 2, '错误页一次 + 正常图一次');

  // 换成新图时遇到错误页，再切回旧图：不能把错误页当成旧图返回
  world.variants.set('k1', [{ id: 'kv1', name: '日常', userFileId: 82 }]);
  world.downloads.set('82', `${CDN}/k82.png?token=${PLATFORM_TOKEN}`);
  addFile('/private/100081/k82.png', 1, { body: '{"error":"busy"}' });
  await tool.execute({ runId: RUN_A });
  world.variants.set('k1', [{ id: 'kv1', name: '日常', userFileId: 81 }]);
  const { variants } = await tool.execute({ runId: RUN_A });
  assert.equal(readFileSync(variants[0].imagePath).length, 1 * MB);
});

import test from 'node:test';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { previewMediaDir, assetCheckCacheDir, mediaCachePath, createSingleFlight } from '../lib/story/preview-media-cache.js';

// 能力令牌会在状态目录写本机密钥：先把主目录指到临时目录再导入，不碰真实 ~/.dsh。
const HOME = mkdtempSync(join(tmpdir(), 'myreels-film-preview-'));
process.env.USERPROFILE = HOME;
process.env.HOME = HOME;
const { signPreviewCapability, verifyPreviewCapability, signPreviewMediaCapability, verifyPreviewMediaCapability, previewCapabilityExpiryMs } = await import('../lib/core/preview-capability.js');
test.after(() => rmSync(HOME, { recursive: true, force: true }));

test('资产预览【成片】页在显著位置说明只展示本地成片、不含剪辑文件', () => {
  const source = readFileSync(new URL('../lib/tools/preview.js', import.meta.url), 'utf8');
  assert.match(source, /【成片】页只显示 MyReels 本地生成的成片，不显示剪辑后的文件/);
  assert.match(source, /<\/strong>；剪映等剪辑软件导出的文件不会自动同步到这里，请到其保存目录查看。/);
  assert.doesNotMatch(source, /本页只扫描 MyReels 项目「成片」目录中的本地成片/);
  assert.ok(!source.includes('以剪映导出时显示的保存位置、实际文件路径为准'));
  assert.doesNotMatch(source, /film-scope-note strong\{display:block/);
  assert.match(source, /<div class="film-scope-note" role="note">/);
  assert.match(source, /\$\{filmScopeNotice\}\$\{filmDocHint\}\$\{finalHtml\}/);
  assert.match(source, /\.film-scope-note\{[^}]*border:2px solid #f59e0b/);
});

test('成片卡片显示原视频首帧，点击由本地播放器打开且不内嵌视频', () => {
  const source = readFileSync(new URL('../lib/tools/preview.js', import.meta.url), 'utf8');
  assert.match(source, /成片只显示原视频首帧；点击由本地默认播放器打开原文件，不把视频内嵌进 HTML/);
  assert.match(source, /'-i', row\.file, '-frames:v', '1', '-vf', 'scale=480:-1'/);
  assert.ok(!source.includes("'-ss', '1'"));
  assert.ok(!source.includes('data:video/mp4;base64'));
  assert.ok(!source.includes('embeddedFilmOf'));
  assert.ok(!source.includes('EMBED_FILM_BUDGET_BYTES'));
  assert.ok(!source.includes('embeddedFilmCount'));
  assert.match(source, /\/plugins\/myreels-studio\/open-media\?runId=/);
  assert.match(source, /data-open-run=/);
  assert.match(source, /class="fposter"/);
  assert.match(source, /class="fplaybadge">播放<\/span>/);
  assert.doesNotMatch(source, /class="fplay"/);
  assert.match(source, /const media = posterHtml;/);
  assert.match(source, /缩略图和音色已内嵌；原图、分镜视频、音色绑定请到左栏【MyReels Studio】/);
  assert.match(source, /打开失败：HTTP/);
  assert.match(source, /成片显示原视频首帧；点击播放由本地默认播放器打开原画质文件，文件路径见各卡片。/);
  assert.match(source, /\.films\{display:grid;grid-template-columns:repeat\(auto-fill,minmax\(220px,1fr\)\);gap:14px\}/);
  assert.match(source, /\.film\{display:flex;flex-direction:column;min-width:0;background:#fff;border:1px solid #e5e7eb;border-radius:10px;padding:10px\}/);
  assert.match(source, /const LOCAL_FINAL_FILM_RE = \/\^ep\\d\+\(\?:\\\.nosub\)\?\\\.mp4\$\/i;/);
  assert.match(source, /if \(LOCAL_FINAL_FILM_RE\.test\(name\)\) addFilm\(join\(dir, name\), '成片'\);/);
});

test('成片页“播放”：面板走 fetch；聊天文档预览（blob）用绝对地址调本地播放器并回显结果', async () => {
  const source = readFileSync(new URL('../lib/tools/preview.js', import.meta.url), 'utf8');
  const m = /const filmScript = `([\s\S]*?)`;/.exec(source);
  assert.ok(m);
  // m[1] 是源码里模板字符串的原文：按模板规则展开转义，得到实际发到页面的脚本
  const code = vm.runInNewContext('`' + m[1] + '`', {}).replace(/^<script>/, '').replace(/<\/script>$/, '');
  const open = async (protocol, href) => {
    const listeners = {};
    const created = [];
    const st = { textContent: '' };
    const anchor = {
      href,
      addEventListener: (type, fn) => { listeners['anchor:' + type] = fn; },
      getAttribute: () => href,
      closest: () => ({ querySelector: () => st }),
    };
    const document = {
      querySelectorAll: (sel) => (sel.includes('data-open-run') ? [anchor] : []),
      createElement: (tag) => {
        const el = { tag, style: {}, remove() { el.removed = true; } };
        created.push(el);
        return el;
      },
      body: { appendChild: () => {} },
    };
    const location = { protocol, href: protocol === 'blob:' ? 'blob:http://127.0.0.1:50542/6a1b-uuid' : protocol === 'dsh-app:' ? 'dsh-app://app/x' : protocol === 'file:' ? 'file:///E:/preview/assets.html' : 'http://127.0.0.1:50542/x' };
    const calls = [];
    const fetchImpl = (url, opts) => { calls.push({ url, opts }); return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true }) }); };
    const ctx = { document, location, window: null, fetch: fetchImpl, setTimeout, clearTimeout, encodeURIComponent, Date, String, Boolean };
    ctx.window = { addEventListener: (type, fn) => { listeners['window:' + type] = fn; }, fetch: fetchImpl, location };
    vm.runInNewContext(code, ctx);
    let prevented = false;
    listeners['anchor:click']({ preventDefault() { prevented = true; } });
    await new Promise((r) => setImmediate(r));
    return { prevented, listeners, created, st, calls };
  };
  const href = '/plugins/myreels-studio/open-media?runId=aaaaaaaa&file=E%3A%5Cep02.mp4';
  // 面板 / http：直接 fetch 相对地址
  const http = await open('http:', href);
  assert.equal(http.prevented, true);
  assert.equal(http.calls.length, 1);
  assert.equal(http.calls[0].url, href);
  assert.equal(http.calls[0].opts.method, 'POST');
  assert.equal(http.st.textContent, '已调用本地播放器');
  // blob（DSH 聊天右侧交互预览）：相对地址用不了，改用 blob URL 里的源站拼绝对地址，放进隐藏 iframe
  const blob = await open('blob:', href);
  assert.equal(blob.calls.length, 0);
  const frame = blob.created.find((el) => el.tag === 'iframe');
  assert.ok(frame && !frame.removed);
  const frameUrl = new URL(frame.src);
  assert.equal(frameUrl.origin, 'http://127.0.0.1:50542');
  assert.equal(frameUrl.pathname, '/plugins/myreels-studio/open-media');
  assert.equal(frameUrl.searchParams.get('file'), 'E:' + String.fromCharCode(92) + 'ep02.mp4');
  assert.match(frameUrl.searchParams.get('rid'), /^om\d+/);
  blob.listeners['window:message']({ data: { type: 'myreels-open-media', rid: frameUrl.searchParams.get('rid'), ok: true } });
  assert.equal(blob.st.textContent, '已调用本地播放器');
  assert.equal(frame.removed, true);
  // 分镜首次播放要先下载：等结果期间不能提前收掉 iframe，重复点不会再发一次，失败原因要显示出来
  const shot = await open('blob:', '/plugins/myreels-studio/open-media?runId=aaaaaaaa&episodeNo=1&shotNo=2');
  shot.listeners['anchor:click']({ preventDefault() {} });
  const shotFrames = shot.created.filter((el) => el.tag === 'iframe');
  assert.equal(shotFrames.length, 1);
  assert.match(shot.st.textContent, /首次播放需要先下载/);
  await new Promise((r) => setTimeout(r, 5300));
  assert.ok(!shotFrames[0].removed, '下载超过 5 秒时仍要等结果');
  shot.listeners['window:message']({ data: { type: 'myreels-open-media', rid: new URL(shotFrames[0].src).searchParams.get('rid'), ok: false, message: '下载分镜视频失败' } });
  assert.equal(shot.st.textContent, '下载分镜视频失败');
  // 响应页加载完却没有回传（例如 401 页面）：很快给出提示，不会一直停在“正在准备”
  const silent = await open('blob:', '/plugins/myreels-studio/open-media?runId=aaaaaaaa&episodeNo=1&shotNo=2');
  silent.created.find((el) => el.tag === 'iframe').onload();
  await new Promise((r) => setTimeout(r, 1700));
  assert.match(silent.st.textContent, /没有收到播放结果/);
  // 直接打开本地文件：不 fetch、不建 iframe，只提示
  const local = await open('file:', href);
  assert.equal(local.calls.length, 0);
  assert.equal(local.created.length, 0);
  assert.match(local.st.textContent, /不能调用本地播放器/);
  // 静态文档预览（不执行脚本）里给出提示
  assert.match(source, /class="zhint filmDocHint"/);
  assert.match(source, /class="shot-grid"/);
  assert.match(source, /data-open-shot=/);
  assert.match(source, /html\.panel-mode \.shot-play\{display:none\}/);
  assert.match(source, /shot-playbadge/);
  assert.match(source, /const shotPosterData = new Map\(\)/);
  const indexSource = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
  assert.match(indexSource, /myreels-open-media/);
});

test('本地播放器打开接口校验登录、项目归属和成片目录', () => {
  const source = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
  assert.match(source, /url\.pathname === '\/plugins\/myreels-studio\/open-media'/);
  assert.match(source, /from '\.\/core\/open-media\.js'/);
  assert.match(source, /targetState = readRunState\(runId\)/);
  assert.match(source, /localRunVisible\(targetState, viewer\)/);
  assert.match(source, /只能打开本项目成片目录中的视频/);
  assert.match(source, /OPENABLE_MEDIA_EXTENSIONS\.includes\(extname\(file\)\.toLowerCase\(\)\)/);
  assert.match(source, /isAllowedMediaPath\(filePath, \[\.\.\.allowedDirs\]\)/);
  assert.match(source, /openWithSystemPlayer\(filePath\)/);
  assert.match(source, /无效的 runId/);
});

test('成片预览页版本升级到 16，旧缓存会重建显示新布局', () => {
  const previewSource = readFileSync(new URL('../lib/tools/preview.js', import.meta.url), 'utf8');
  const indexSource = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
  assert.match(previewSource, /<meta name="myreels-preview-version" content="24">/);
  assert.match(indexSource, /name="myreels-preview-version" content="24"/);
});

test('媒体缓存按项目共享；目录名不会逃出缓存根，文件名区分目录与格式', () => {
  const root = join('E:', 'myreels-runs');
  assert.equal(previewMediaDir(root, 'project-1'), join(root, '.preview-media-cache', 'project-1'));
  assert.notEqual(previewMediaDir(root, 'project-1'), previewMediaDir(root, 'project-2'));
  // 删除 run 时会按这个目录递归清理，异常 projectId 绝不能指到上级目录
  for (const id of ['..', '../..', '.', '', '/', 'a/../..']) {
    assert.ok(previewMediaDir(root, id).startsWith(join(root, '.preview-media-cache') + (process.platform === 'win32' ? '\\' : '/')), id);
    assert.ok(assetCheckCacheDir(root, id).length > join(root, '.assetcheck-cache').length + 1, id);
  }
  const at = (url) => mediaCachePath('cache', url);
  const base = 'https://image.myreels.tv/private/100081/ai_input_很长很长很长很长很长很长很长很长很长很长很长很长很长很长的名字';
  assert.equal(at(`${base}.png?token=a`), at(`${base}.png?token=b`), '换 token 仍命中同一份缓存');
  assert.notEqual(at(`${base}.png`), at(`${base}.webp`));
  assert.notEqual(at('https://image.myreels.tv/private/1/a.png'), at('https://image.myreels.tv/private/2/a.png'));
  assert.notEqual(at('https://cdn.partner.example/image?id=1'), at('https://cdn.partner.example/image?id=2'), '只靠参数区分的外链图不能共用缓存');
  assert.equal(at('不是地址'), '');
});

test('同 key 并发预览/媒体下载只执行一次', async () => {
  const singleFlight = createSingleFlight();
  let calls = 0;
  const worker = () => new Promise((resolve) => setTimeout(() => { calls += 1; resolve('ok'); }, 20));
  const [a, b] = await Promise.all([singleFlight('same-key', worker), singleFlight('same-key', worker)]);
  assert.equal(a, 'ok');
  assert.equal(b, 'ok');
  assert.equal(calls, 1);
  await singleFlight('same-key', () => Promise.resolve('second'));
  assert.equal(calls, 1);
});

test('预览能力令牌绑定 runId 且会过期，不能跨 run 复用', () => {
  const runId = '11111111-2222-3333-4444-555555555555';
  const cap = signPreviewCapability(runId, 60_000);
  assert.ok(cap);
  assert.equal(verifyPreviewCapability(cap, runId), true);
  assert.equal(verifyPreviewCapability(cap, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'), false);
  assert.equal(verifyPreviewCapability(cap, ''), false);
  assert.equal(verifyPreviewCapability('bad', runId), false);
  assert.ok(previewCapabilityExpiryMs(cap) > Date.now());
  const expired = signPreviewCapability(runId, -1000);
  assert.equal(verifyPreviewCapability(expired, runId), false);
  const mediaUrl = 'https://image.myreels.tv/private/100081/a.png';
  const mediaCap = signPreviewMediaCapability(runId, mediaUrl, 60_000);
  assert.equal(verifyPreviewMediaCapability(mediaCap, runId, mediaUrl), true);
  assert.equal(verifyPreviewMediaCapability(mediaCap, runId, 'https://image.myreels.tv/private/100081/b.png'), false);
  assert.equal(verifyPreviewCapability(mediaCap, runId), false);
});

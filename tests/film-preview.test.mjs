import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('资产预览【成片】页在显著位置说明只展示本地成片、不含剪辑文件', () => {
  const source = readFileSync(new URL('../lib/tools/preview.js', import.meta.url), 'utf8');
  assert.match(source, /【成片】页只显示 MyReels 本地生成的成片，不显示剪辑后的文件/);
  assert.match(source, /<\/strong>；剪映等剪辑软件导出的文件不会自动同步到这里，请到其保存目录查看。/);
  assert.doesNotMatch(source, /本页只扫描 MyReels 项目「成片」目录中的本地成片/);
  assert.ok(!source.includes('以剪映导出时显示的保存位置、实际文件路径为准'));
  assert.doesNotMatch(source, /film-scope-note strong\{display:block/);
  assert.match(source, /<div class="film-scope-note" role="note">/);
  assert.match(source, /\$\{filmScopeNotice\}\$\{finalHtml\}/);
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
  assert.match(source, /点击首帧上的“播放”由系统默认播放器打开原文件/);
  assert.match(source, /打开失败：HTTP/);
  assert.match(source, /成片显示原视频首帧；点击播放由本地默认播放器打开原画质文件，文件路径见各卡片。/);
  assert.match(source, /\.films\{display:grid;grid-template-columns:repeat\(auto-fill,minmax\(220px,1fr\)\);gap:14px\}/);
  assert.match(source, /\.film\{display:flex;flex-direction:column;min-width:0;background:#fff;border:1px solid #e5e7eb;border-radius:10px;padding:10px\}/);
  assert.match(source, /const LOCAL_FINAL_FILM_RE = \/\^ep\\d\+\(\?:\\\.nosub\)\?\\\.mp4\$\/i;/);
  assert.match(source, /if \(LOCAL_FINAL_FILM_RE\.test\(name\)\) addFilm\(join\(dir, name\), '成片'\);/);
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

test('成片预览页版本升级到 12，旧缓存会重建显示新布局', () => {
  const previewSource = readFileSync(new URL('../lib/tools/preview.js', import.meta.url), 'utf8');
  const indexSource = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
  assert.match(previewSource, /<meta name="myreels-preview-version" content="12">/);
  assert.match(indexSource, /name="myreels-preview-version" content="12"/);
});

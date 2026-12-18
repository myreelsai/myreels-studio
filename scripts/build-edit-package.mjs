#!/usr/bin/env node
/**
 * 生成「剪映素材包」：把一集的分镜素材、字幕、清单整理到一个目录，
 * 供人在剪映里一次性拖入 + 导入字幕（不回写成片，也不依赖草稿格式）。
 *
 * 用法：
 *   node scripts/build-edit-package.mjs <runId>
 *   node scripts/build-edit-package.mjs <runId> --out D:\some\dir
 *
 * 产物（默认 <产物根>/<剧名>/epNN/edit-package/）：
 *   README.md        进剪映的操作步骤
 *   epNN.srt         按本地视频实际时长缩放后的字幕
 *   manifest.json    镜头顺序、绝对路径、时长、是否缺镜
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { configOf } from '../lib/config.js';
import { readRunState } from '../lib/core/state.js';
import { loginToken, credentialsOf } from '../lib/core/auth.js';
import { httpJson } from '../lib/core/http.js';
import { layoutOfState } from '../lib/storage/layout.js';
import { probeVideoDurationSec } from '../lib/media/ffmpeg.js';
import { parseShotCuesDetailed, scaleCues, buildSrt, auditCues } from '../lib/story/subtitle.js';

function arg(name, fallback = '') {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const runId = process.argv[2];
if (!runId) {
  console.error('用法: node scripts/build-edit-package.mjs <runId> [--out <dir>]');
  process.exit(2);
}

const config = configOf({});
const state = readRunState(runId);
if (!state) {
  console.error(`找不到 run: ${runId}`);
  process.exit(1);
}
const layout = layoutOfState(state);
const shotsDir = layout?.shotsDir || '';
const epName = layout?.epName || `ep${state.episodeNo}`;
const outDir = arg('out') || join(layout?.episodeDir || '.', 'edit-package');
mkdirSync(outDir, { recursive: true });

const base = config.apiBaseUrl;
const token = await loginToken(base, credentialsOf(config));
if (!token) {
  console.error('登录态无效，请先完成 MyReels SSO 登录');
  process.exit(1);
}

const res = await httpJson(`${base}/api/v1/story-episodes/${state.episodeId}/shots`, { token });
const items = (res.json?.data?.items || []).slice().sort((a, b) => a.shotNo - b.shotNo);
if (!items.length) {
  console.error(`该集没有分镜（HTTP ${res.status}）`);
  process.exit(1);
}

const localFiles = existsSync(shotsDir)
  ? readdirSync(shotsDir).filter((f) => /^shot-\d+\.mp4$/.test(f)).sort()
  : [];
const fileOf = (shotNo) => {
  const name = `shot-${String(shotNo).padStart(2, '0')}.mp4`;
  return localFiles.includes(name) ? join(shotsDir, name) : '';
};

const cues = [];
const manifest = [];
let offset = 0;
let missing = 0;
const warnings = [];
const formats = {};

for (const shot of items) {
  const file = fileOf(shot.shotNo) || fileOf(shot.shotNoLabel) || '';
  const parsed = parseShotCuesDetailed(shot.prompt || '');
  formats[parsed.format] = (formats[parsed.format] || 0) + 1;
  const duration = file ? Number(probeVideoDurationSec(file)) || 0 : 0;
  if (!file) missing += 1;
  const audit = auditCues(parsed.cues, {
    shotDurationSec: duration,
    scriptText: String(shot.scriptExcerpt || ''),
  });
  for (const issue of audit.issues) {
    if (issue.level === 'warn') warnings.push(`镜 ${shot.shotNo}: ${issue.code} ${issue.message}`);
  }
  manifest.push({
    shotNo: shot.shotNo,
    file: file || null,
    exists: Boolean(file),
    durationSec: Number(duration.toFixed(3)),
    scriptDurationSec: Number(shot.durationSeconds) || 0,
    cueCount: parsed.cues.length,
    format: parsed.format,
  });
  if (file && duration > 0 && parsed.cues.length) {
    const span = parsed.span > 0 ? parsed.span : Math.max(...parsed.cues.map((c) => c.end), 0.001);
    for (const cue of scaleCues(parsed.cues, duration, span)) {
      cues.push({ start: cue.start + offset, end: cue.end + offset, text: cue.text });
    }
    offset += duration;
  }
}

const srtPath = join(outDir, `${epName}.srt`);
writeFileSync(srtPath, buildSrt(cues), 'utf8');

const ordered = manifest.filter((m) => m.exists);
const readme = [
  `# ${state.projectTitle} · ${epName} · 剪映素材包`,
  '',
  `- 镜头数：${items.length}（本地素材 ${ordered.length}，缺 ${missing}）`,
  `- 字幕：${cues.length} 条（${srtPath.split(/[\\/]/).pop()}）`,
  `- 总时长：${offset.toFixed(1)} 秒`,
  '',
  '## 进剪映的步骤（约 30 秒）',
  '',
  '1. 打开剪映专业版 → 新建草稿。',
  '2. 在资源管理器里打开 '+shotsDir+'，按文件名排序（shot-01 … 升序）。',
  '3. 全选全部 `shot-*.mp4`，一次拖入剪映时间线（剪映会按选择顺序依次排开）。',
  '4. 选中字幕面板 → 「导入字幕」→ 选择本目录的 `.srt`，检查时间轴是否对齐。',
  '5. 做精修（花字、转场、BGM、调色），导出到：',
  `   \`${join(layout?.episodeDir || '', `${epName}.mp4`)}\``,
  '',
  '## 素材清单（按时间线顺序）',
  '',
  '| # | 文件 | 时长(s) | 字幕条数 |',
  '| --- | --- | --- | --- |',
  ...manifest.map((m) => `| ${m.shotNo} | ${m.exists ? m.file.split(/[\\/]/).pop() : '缺失'} | ${m.durationSec || '-'} | ${m.cueCount} |`),
  '',
  warnings.length ? '## 注意' : '## 注意',
  '',
  warnings.length ? warnings.map((w) => `- ${w}`).join('\n') : '- 无告警',
  '',
].join('\n');
writeFileSync(join(outDir, 'README.md'), readme, 'utf8');
writeFileSync(join(outDir, 'manifest.json'), JSON.stringify({
  runId,
  episodeId: state.episodeId,
  episodeNo: state.episodeNo,
  projectTitle: state.projectTitle,
  shotsDir,
  shots: manifest,
  subtitle: srtPath,
  formats,
  warnings,
  totalDurationSec: Number(offset.toFixed(3)),
}, null, 2), 'utf8');

console.log(`edit-package -> ${outDir}`);
console.log(`shots=${items.length} local=${ordered.length} missing=${missing} cues=${cues.length} duration=${offset.toFixed(1)}s`);
console.log(`formats=${JSON.stringify(formats)} warnings=${warnings.length}`);
console.log(`srt=${srtPath}`);
if (warnings.length) console.log(warnings.slice(0, 5).join('\n'));
#!/usr/bin/env node
/**
 * 一集「成片 + 修复便利包」一键产出。
 *
 * 目标：插件尽量直接出成片；只有个别问题才进剪映，所以把"定位问题所需的一切"
 * 都摆在同一个目录里。
 *
 * 产物（<产物根>/<剧名>/epNN/）：
 *   epNN.mp4            自动成片（归一化 + 拼接 + 烧字幕）
 *   epNN.review.md      时间码索引 + 字幕清单 + 质检标记（人看）
 *   epNN.repair.json    问题清单（机器可读，供重渲染/定点修）
 *   edit-package/       需要剪映精修时的素材包（素材 + srt + 操作说明）
 *
 * 用法：
 *   node scripts/build-episode.mjs <runId> [--font-size 11] [--wrap 13] [--no-subtitle] [--skip-render]
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRunState } from '../lib/core/state.js';
import { layoutOfState } from '../lib/storage/layout.js';
import { probeVideoDurationSec } from '../lib/media/ffmpeg.js';

const here = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const runId = argv[0];
if (!runId) {
  console.error('用法: node scripts/build-episode.mjs <runId> [--font-size N] [--wrap N] [--no-subtitle] [--skip-render]');
  process.exit(2);
}
const opt = (name, fallback = '') => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const hasFlag = (name) => argv.includes(`--${name}`);

const state = readRunState(runId);
if (!state) {
  console.error(`找不到 run: ${runId}`);
  process.exit(1);
}
const layout = layoutOfState(state);
const epName = layout?.epName || `ep${state.episodeNo}`;
const episodeDir = layout.episodeDir;
const node = process.execPath;
const env = { ...process.env };

// 1) 素材包（同时生成精确 srt 与 manifest）
execFileSync(node, [join(here, 'build-edit-package.mjs'), runId], { stdio: 'inherit', env });
const packDir = join(episodeDir, 'edit-package');
const srtPath = join(packDir, `${epName}.srt`);
const manifestPath = join(packDir, 'manifest.json');
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

// 2) 成片（归一化 + 拼接 + 烧字幕）
const finalMode = hasFlag('final');
const outPath = finalMode ? (layout.finalPath || join(episodeDir, `${epName}.mp4`)) : join(episodeDir, `${epName}.preview.mp4`);
if (finalMode && existsSync(outPath) && !hasFlag('skip-render')) {
  const historyDir = join(episodeDir, 'history');
  mkdirSync(historyDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  renameSync(outPath, join(historyDir, `${epName}.${stamp}.mp4`));
  console.log(`已归档旧成片 -> history/${epName}.${stamp}.mp4`);
}
if (!hasFlag('skip-render')) {
  const args = [join(here, 'render-preview.mjs'), runId, '--out', outPath, '--srt', srtPath,
    '--font-size', opt('font-size', '11'), '--margin-v', opt('margin-v', '80'), '--wrap', opt('wrap', '13')];
  if (hasFlag('no-subtitle')) args.push('--no-subtitle');
  execFileSync(node, args, { stdio: 'inherit', env });
}

// 3) 修复便利包：时间码索引 + 问题清单
const cues = parseSrt(existsSync(srtPath) ? readFileSync(srtPath, 'utf8') : '');
let cursor = 0;
const rows = manifest.shots.map((shot) => {
  const start = cursor;
  const end = cursor + (Number(shot.durationSec) || 0);
  cursor = end;
  const shotCues = cues.filter((c) => c.start >= start - 0.01 && c.start < end - 0.01);
  return { ...shot, startSec: start, endSec: end, cues: shotCues };
});

const totalSec = Number(manifest.totalDurationSec) || cursor;
const issues = [];
for (const shot of rows) {
  if (!shot.exists) issues.push({ level: 'blocker', shotNo: shot.shotNo, code: 'missing-file', detail: '本地缺少分镜素材' });
  if (Number(shot.cueCount) === 0) issues.push({ level: 'warn', shotNo: shot.shotNo, code: 'no-dialogue', detail: '该镜没有解析到台词' });
  if (shot.durationSec && shot.scriptDurationSec && Math.abs(shot.durationSec - shot.scriptDurationSec) > 1.5) {
    issues.push({ level: 'warn', shotNo: shot.shotNo, code: 'duration-drift', detail: `实际 ${shot.durationSec}s vs 脚本 ${shot.scriptDurationSec}s` });
  }
}

const tc = (sec) => {
  const s = Math.max(0, Number(sec) || 0);
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
};

const review = [
  `# ${state.projectTitle} · ${epName} · 成片检查单`,
  '',
  `- 成片：\`${outPath}\`${existsSync(outPath) ? `（${(statSync(outPath).size / 1048576).toFixed(1)} MB / ${probeVideoDurationSec(outPath).toFixed(1)}s）` : '（未渲染）'}`,
  `- 字幕：${cues.length} 条（${srtPath}）`,
  `- 镜头：${rows.filter((r) => r.exists).length}/${rows.length} 有素材，总时长 ${totalSec.toFixed(1)}s`,
  `- 问题：blocker ${issues.filter((i) => i.level === 'blocker').length} 条 / warn ${issues.filter((i) => i.level === 'warn').length} 条`,
  '',
  '## 镜头时间码（进剪映时直接跳到 mm:ss 定位）',
  '',
  '| 镜号 | 成片时间码 | 时长 | 字幕 | 首句台词 |',
  '| --- | --- | --- | --- | --- |',
  ...rows.map((r) => `| ${r.shotNo} | ${tc(r.startSec)}–${tc(r.endSec)} | ${r.durationSec || '-'}s | ${r.cues.length} | ${(r.cues[0]?.text || '').slice(0, 24)} |`),
  '',
  '## 问题清单',
  '',
  issues.length ? issues.map((i) => `- [${i.level}] 镜 ${i.shotNo} · ${i.code}：${i.detail}`).join('\n') : '- 无',
  '',
  '## 需要进剪映修的时候',
  '',
  `1. 打开 \`${join(episodeDir, 'shots')}\`，全选 shot-*.mp4 拖入剪映`,
  `2. 字体/字幕若要改，导入 \`${srtPath}\`（或用上面的时间码定位到具体位置）`,
  `3. 修完导出覆盖 \`${outPath}\``,
  '',
  '> 若只是某一镜画面有问题，优先让 Agent 重抽该镜并重渲染，不要在剪映里硬修。',
  '',
].join('\n');
writeFileSync(join(episodeDir, `${epName}.review.md`), review, 'utf8');
writeFileSync(join(episodeDir, `${epName}.repair.json`), JSON.stringify({
  runId,
  episodeId: state.episodeId,
  episodeNo: state.episodeNo,
  projectTitle: state.projectTitle,
  finalVideo: existsSync(outPath) ? outPath : null,
  subtitle: srtPath,
  shotsDir: join(episodeDir, 'shots'),
  totalDurationSec: Number(totalSec.toFixed(3)),
  cueCount: cues.length,
  issues,
  shots: rows.map((r) => ({
    shotNo: r.shotNo,
    startSec: Number(r.startSec.toFixed(3)),
    endSec: Number(r.endSec.toFixed(3)),
    durationSec: r.durationSec,
    file: r.file,
    cues: r.cues.map((c) => ({ start: Number(c.start.toFixed(3)), end: Number(c.end.toFixed(3)), text: c.text })),
  })),
}, null, 2), 'utf8');

console.log(`\nreview -> ${join(episodeDir, `${epName}.review.md`)}`);
console.log(`repair -> ${join(episodeDir, `${epName}.repair.json`)}`);

function parseSrt(text) {
  return String(text || '').trim().split(/\r?\n\r?\n/).map((block) => {
    const lines = block.split(/\r?\n/);
    const time = lines.find((l) => l.includes('-->')) || '';
    const [a, b] = time.split('-->').map((s) => s.trim());
    return {
      start: srtTimeToSec(a),
      end: srtTimeToSec(b),
      text: lines.slice(lines.indexOf(time) + 1).join(' '),
    };
  }).filter((c) => c.text);
}
function srtTimeToSec(value) {
  const m = /(\d+):(\d+):(\d+)[,.](\d+)/.exec(String(value || ''));
  if (!m) return 0;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000;
}
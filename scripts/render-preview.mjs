#!/usr/bin/env node
/**
 * 把一集的分镜素材合成为「审核版」成片（带烧录字幕），不经过插件工具，
 * 因此不受 run 归属校验限制，可直接对已有素材跑。
 *
 * 用法：
 *   node scripts/render-preview.mjs <runId> [--out <file>] [--srt <file>]
 *                                            [--font-size 18] [--margin-v 80] [--no-subtitle]
 *
 * 产物默认：<产物根>/<剧名>/epNN/epNN.preview.mp4
 * 流程：逐镜归一化(1080x1920/30fps) → concat →（可选）烧字幕
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { configOf } from '../lib/config.js';
import { readRunState } from '../lib/core/state.js';
import { layoutOfState } from '../lib/storage/layout.js';
import { runFfmpeg, probeVideoDurationSec, buildSubtitleFilter } from '../lib/media/ffmpeg.js';

const argv = process.argv.slice(2);
const runId = argv[0];
if (!runId) {
  console.error('用法: node scripts/render-preview.mjs <runId> [--out file] [--srt file] [--font-size N] [--margin-v N] [--no-subtitle]');
  process.exit(2);
}
const opt = (name, fallback = '') => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const hasFlag = (name) => argv.includes(`--${name}`);

const cfg = configOf({});
const state = readRunState(runId);
if (!state) {
  console.error(`找不到 run: ${runId}`);
  process.exit(1);
}
const layout = layoutOfState(state);
const epName = layout?.epName || `ep${state.episodeNo}`;
const shotsDir = layout?.shotsDir || '';
const files = existsSync(shotsDir)
  ? readdirSync(shotsDir).filter((f) => /^shot-\d+\.mp4$/.test(f)).sort().map((f) => join(shotsDir, f))
  : [];
if (!files.length) {
  console.error(`没有可用分镜素材：${shotsDir}`);
  process.exit(1);
}

const outPath = opt('out') || join(layout.episodeDir, `${epName}.preview.mp4`);
const srtDefault = join(layout.episodeDir, `${epName}.srt`);
const srtPackaged = join(layout.episodeDir, 'edit-package', `${epName}.srt`);
const srtPath = opt('srt') || (existsSync(srtDefault) ? srtDefault : (existsSync(srtPackaged) ? srtPackaged : srtDefault));
const fontSize = Number(opt('font-size', '18')) || 18;
const marginV = Number(opt('margin-v', '80')) || 80;
const withSubtitle = !hasFlag('no-subtitle') && existsSync(srtPath);
// libass 的 WrapStyle 属于脚本级字段，force_style 改不动；直接在 SRT 里按字数换行。
function wrapSrt(text, maxChars) {
  const limit = Math.max(6, Number(maxChars) || 18);
  return text.split(/\r?\n\r?\n/).map((block) => {
    const lines = block.split(/\r?\n/);
    const body = lines.slice(2).join('');
    if (!body) return block;
    const chars = Array.from(body);
    const out = [];
    for (let i = 0; i < chars.length; i += limit) out.push(chars.slice(i, i + limit).join(''));
    return [...lines.slice(0, 2), ...out].join('\n');
  }).join('\n\n');
}


mkdirSync(dirname(outPath), { recursive: true });
const dir = mkdtempSync(join(tmpdir(), 'myreels-preview-'));
let burnSrt = srtPath;
if (withSubtitle) {
  const wrapped = wrapSrt(readFileSync(srtPath, 'utf8'), Number(opt('wrap', '18')));
  burnSrt = join(dir, 'wrapped.srt');
  writeFileSync(burnSrt, wrapped, 'utf8');
}
const { width, height, fps } = cfg.render;
const started = Date.now();
try {
  const normalized = [];
  const videoFilter = [
    `scale=${width}:${height}:force_original_aspect_ratio=decrease`,
    `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`,
    `fps=${fps}`,
  ].join(',');
  files.forEach((source, index) => {
    const target = join(dir, `norm-${String(index).padStart(3, '0')}.mp4`);
    const duration = probeVideoDurationSec(source);
    const args = ['-y', '-i', source, '-map', '0:v:0', '-map', '0:a?', '-vf', videoFilter];
    if (Number.isFinite(duration) && duration > 0) args.push('-t', String(duration));
    args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ar', '48000', target);
    runFfmpeg(args);
    normalized.push(target);
    console.log(`  normalize ${index + 1}/${files.length} ${source.split(/[\\/]/).pop()} ${Number(duration).toFixed(1)}s`);
  });

  const listFile = join(dir, 'list.txt');
  writeFileSync(listFile, normalized.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join('\n'), 'utf8');
  const joined = join(dir, 'joined.mp4');
  runFfmpeg(['-y', '-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', joined]);
  console.log('  concat done');

  if (withSubtitle) {
    const filter = buildSubtitleFilter(burnSrt, { fontSize, marginV });
    runFfmpeg(['-y', '-i', joined, '-vf', filter, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-c:a', 'aac', outPath], 600000);
    console.log('  subtitle burned');
  } else {
    runFfmpeg(['-y', '-i', joined, '-c', 'copy', outPath]);
  }

  if (!existsSync(outPath)) throw new Error('ffmpeg 未产出文件');
  const sizeMb = Number((statSync(outPath).size / 1048576).toFixed(1));
  const duration = Number(probeVideoDurationSec(outPath)) || 0;
  console.log(`done -> ${outPath}`);
  console.log(`  ${sizeMb} MB / ${duration.toFixed(1)}s / ${((Date.now() - started) / 1000).toFixed(1)}s 耗时 / 字幕=${withSubtitle ? srtPath : '无'}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
/**
 * 一集「成片 + 修复便利包」的落地实现，供 myreels_finish 工具与脚本共用。
 *
 * 设计取向（用户口径）：插件尽量直接出成片；剪映只用于修补个别问题，
 * 因此同时产出「检查单（人看）」与「修复清单（机器可读）」。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runFfmpeg, probeVideoDurationSec, buildSubtitleFilter } from '../media/ffmpeg.js';
import { parseShotCuesDetailed, scaleCues, buildSrt, auditCues } from '../story/subtitle.js';

/** 按字数给 SRT 换行（libass 的 WrapStyle 属于脚本级字段，force_style 改不动）。 */
export function wrapSrt(text, maxChars = 13) {
  const limit = Math.max(4, Number(maxChars) || 13);
  return String(text || '')
    .split(/\r?\n\r?\n/)
    .map((block) => {
      const lines = block.split(/\r?\n/);
      const body = lines.slice(2).join('');
      if (!body) return block;
      const chars = Array.from(body);
      const out = [];
      for (let i = 0; i < chars.length; i += limit) out.push(chars.slice(i, i + limit).join(''));
      return [...lines.slice(0, 2), ...out].join('\n');
    })
    .join('\n\n');
}

export function srtTimeToSec(value) {
  const m = /(\d+):(\d+):(\d+)[,.](\d+)/.exec(String(value || ''));
  if (!m) return 0;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000;
}

export function parseSrt(text) {
  return String(text || '')
    .trim()
    .split(/\r?\n\r?\n/)
    .map((block) => {
      const lines = block.split(/\r?\n/);
      const timeIndex = lines.findIndex((l) => l.includes('-->'));
      if (timeIndex < 0) return null;
      const [a, b] = lines[timeIndex].split('-->').map((s) => s.trim());
      return { start: srtTimeToSec(a), end: srtTimeToSec(b), text: lines.slice(timeIndex + 1).join(' ') };
    })
    .filter((cue) => cue && cue.text);
}

/** 把每镜的实际时长累加成成片时间码索引，并挂上该镜的字幕。 */
export function buildTimecodeIndex(shots, cues) {
  let cursor = 0;
  const rows = [];
  for (const shot of shots) {
    const duration = Number(shot.durationSec) || 0;
    const start = cursor;
    const end = cursor + duration;
    const shotCues = cues.filter((c) => c.start >= start - 0.02 && c.start < end - 0.02);
    rows.push({ ...shot, startSec: start, endSec: end, cues: shotCues });
    cursor = end;
  }
  return { rows, totalSec: cursor };
}

export function formatClock(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
}

/** 逐镜解析台词 → 全局 cue（时间轴按本地视频实际时长缩放）。 */
export function buildEpisodeCues(shots, { includeNarration = false } = {}) {
  const cues = [];
  const formats = {};
  const warnings = [];
  let offset = 0;
  for (const shot of shots) {
    const parsed = parseShotCuesDetailed(shot.prompt || '', { includeNarration });
    formats[parsed.format] = (formats[parsed.format] || 0) + 1;
    const audit = auditCues(parsed.cues, {
      shotDurationSec: Number(shot.durationSec) || 0,
      scriptText: String(shot.scriptExcerpt || ''),
    });
    for (const issue of audit.issues) {
      if (issue.level === 'warn') warnings.push(`镜 ${shot.shotNo}: ${issue.code} ${issue.message}`);
    }
    if (!parsed.cues.length || !(Number(shot.durationSec) > 0)) continue;
    const span = parsed.span > 0 ? parsed.span : Math.max(...parsed.cues.map((c) => c.end), 0.001);
    for (const cue of scaleCues(parsed.cues, Number(shot.durationSec), span)) {
      cues.push({ start: cue.start + offset, end: cue.end + offset, text: cue.text });
    }
    offset += Number(shot.durationSec) || 0;
  }
  return { cues, formats, warnings, totalSec: offset };
}

/** 逐镜归一化 + concat +（可选）烧字幕 → 输出文件。 */
export function renderEpisode(files, outPath, { cfg, srtPath = '', fontSize = 11, marginV = 80, marginH = 60, wrap = 13 } = {}) {
  mkdirSync(dirname(outPath), { recursive: true });
  const dir = mkdtempSync(join(tmpdir(), 'myreels-finish-'));
  const { width, height, fps } = cfg.render;
  try {
    const videoFilter = [
      `scale=${width}:${height}:force_original_aspect_ratio=decrease`,
      `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`,
      `fps=${fps}`,
    ].join(',');
    const normalized = [];
    files.forEach((source, index) => {
      const target = join(dir, `norm-${String(index).padStart(3, '0')}.mp4`);
      const duration = probeVideoDurationSec(source);
      const args = ['-y', '-i', source, '-map', '0:v:0', '-map', '0:a?', '-vf', videoFilter];
      if (Number.isFinite(duration) && duration > 0) args.push('-t', String(duration));
      args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ar', '48000', target);
      runFfmpeg(args);
      normalized.push(target);
    });
    const listFile = join(dir, 'list.txt');
    writeFileSync(listFile, normalized.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join('\n'), 'utf8');
    const joined = join(dir, 'joined.mp4');
    runFfmpeg(['-y', '-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', joined]);

    let burned = false;
    if (srtPath && existsSync(srtPath)) {
      const wrappedPath = join(dir, 'wrapped.srt');
      writeFileSync(wrappedPath, wrapSrt(readFileSync(srtPath, 'utf8'), wrap), 'utf8');
      const filter = buildSubtitleFilter(wrappedPath, { fontSize, marginV, marginH });
      runFfmpeg(['-y', '-i', joined, '-vf', filter, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-c:a', 'aac', outPath], 900000);
      burned = true;
    } else {
      runFfmpeg(['-y', '-i', joined, '-c', 'copy', outPath]);
    }
    if (!existsSync(outPath)) throw new Error('ffmpeg 未产出文件');
    return {
      outPath,
      burned,
      sizeMb: Number((statSync(outPath).size / 1048576).toFixed(1)),
      durationSec: Number(probeVideoDurationSec(outPath)) || 0,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}


/** 归档旧成片，避免 --final 覆盖时丢历史。 */
export function archiveExisting(outPath, episodeDir, epName) {
  if (!existsSync(outPath)) return '';
  const historyDir = join(episodeDir, 'history');
  mkdirSync(historyDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const target = join(historyDir, `${epName}.${stamp}.mp4`);
  renameSync(outPath, target);
  return target;
}

export function localShotFiles(shotsDir) {
  if (!existsSync(shotsDir)) return [];
  return readdirSync(shotsDir)
    .filter((f) => /^shot-\d+\.mp4$/.test(f))
    .sort()
    .map((f) => join(shotsDir, f));
}
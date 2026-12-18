import { execFileSync, spawnSync } from 'node:child_process';

export function runFfmpeg(args, timeout = 180000) {
  execFileSync('ffmpeg', args, { timeout, stdio: 'pipe' });
}

export function detectBlackFrameCount(file) {
  try {
    const r = spawnSync('ffmpeg', ['-hide_banner', '-i', file, '-vf', 'blackframe=amount=95:threshold=24', '-f', 'null', '-'], { encoding: 'utf8' });
    const err = String(r.stderr || '');
    return (err.match(/black_start/g) || []).length;
  } catch {
    return 0;
  }
}

export function parseFreezeSeconds(log) {
  const matches = String(log || '').match(/freeze_duration:\s*([\d.]+)/g) || [];
  return matches.reduce((sum, line) => sum + Number(line.split(':')[1]), 0);
}

export function detectFreezeSeconds(file) {
  try {
    const r = spawnSync('ffmpeg', ['-hide_banner', '-i', file, '-vf', 'freezedetect=noise=-30dB:d=1', '-f', 'null', '-'], { encoding: 'utf8' });
    return parseFreezeSeconds(r.stderr);
  } catch {
    return 0;
  }
}

export function buildSubtitleFilter(srtPath, { fontSize = 18, marginV = 80, marginH = 60, fontName = '', bold = false, outline = 2.6, shadow = 0 } = {}) {
  const normalized = String(srtPath).replace(/\\/g, '/').replace(/:/g, '\\:');
  // WrapStyle=0 让长句按画面宽度自动换行；MarginL/R 留出左右安全区，
  // 否则默认不换行，长字幕会被画面左右裁掉。
  const style = [
    ...(fontName ? [`FontName=${fontName}`] : []),
    `FontSize=${fontSize}`,
    `Bold=${bold ? -1 : 0}`,
    `Outline=${outline}`,
    `Shadow=${shadow}`,
    'BorderStyle=1',
    `MarginV=${marginV}`,
    `MarginL=${marginH}`,
    `MarginR=${marginH}`,
    'WrapStyle=0',
    'Alignment=2',
  ].join(',');
  return `subtitles='${normalized}':force_style='${style}'`;
}

export function probeDurationSec(file) {
  try {
    const d = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file], { encoding: 'utf8' });
    return Number(String(d).trim());
  } catch {
    return NaN;
  }
}

/** Video stream duration; format duration can include an audio tail after apad. */
export function probeVideoDurationSec(file) {
  try {
    const d = execFileSync('ffprobe', [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=duration',
      '-of', 'default=nw=1:nk=1',
      file,
    ], { encoding: 'utf8' });
    const value = Number(String(d).trim());
    if (Number.isFinite(value) && value > 0) return value;
  } catch {
    /* fall back to format duration */
  }
  return probeDurationSec(file);
}

/** 解析 ffmpeg silencedetect 日志，返回「有声段」区间（秒）。 */
export function parseSpeechSpans(log, totalSec) {
  const text = String(log || '');
  const starts = [...text.matchAll(/silence_start:\s*(-?[\d.]+)/g)].map((m) => Number(m[1]));
  const ends = [...text.matchAll(/silence_end:\s*([\d.]+)/g)].map((m) => Number(m[1]));
  const total = Number(totalSec) || 0;
  const spans = [];
  let cursor = 0;
  for (let i = 0; i < starts.length; i += 1) {
    const silenceStart = Math.max(0, starts[i]);
    if (silenceStart > cursor + 0.05) spans.push([cursor, silenceStart]);
    cursor = ends[i] ?? total;
  }
  if (total > 0 && cursor < total - 0.05) spans.push([cursor, total]);
  // 过滤过短的碎片
  return spans.filter(([a, b]) => b - a >= 0.2);
}

/** 检测某条视频里的有声段（用来把字幕卡在真正的语音区间）。 */
export function detectSpeechSpans(file, { noiseDb = -30, minSilenceSec = 0.3 } = {}) {
  try {
    const r = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-af', `silencedetect=noise=${noiseDb}dB:d=${minSilenceSec}`, '-f', 'null', '-'], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
    const log = String(r.stderr || '');
    const durMatch = log.match(/Duration:\s*(\d+):(\d+):([\d.]+)/);
    const total = durMatch ? Number(durMatch[1]) * 3600 + Number(durMatch[2]) * 60 + Number(durMatch[3]) : 0;
    return parseSpeechSpans(log, total);
  } catch {
    return [];
  }
}

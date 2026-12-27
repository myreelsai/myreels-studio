import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { withLocalSlot } from '../core/local-slots.js';

export function runFfmpeg(args, timeout = 180000) {
  execFileSync('ffmpeg', args, { timeout, stdio: 'pipe' });
}

/** 异步 ffmpeg：不阻塞事件循环，经过跨会话本地并发槽位。 */
export async function runFfmpegAsync(args, timeout = 180000) {
  return withLocalSlot('ffmpeg', () => new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error); else resolve();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      // 正常会等 close（确保进程真正退出后才释放槽位）；close 丢失时兜底。
      setTimeout(() => finish(new Error(`ffmpeg timeout ${timeout}ms`)), 3000).unref?.();
    }, timeout);
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk) => { stderr = (stderr + chunk).slice(-2 * 1024 * 1024); });
    child.on('error', (error) => finish(error));
    child.on('close', (code) => {
      if (timedOut) finish(new Error(`ffmpeg timeout ${timeout}ms: ${stderr.slice(-1200)}`));
      else if (code === 0) finish(null);
      else finish(new Error(`ffmpeg exited ${code}: ${stderr.slice(-1200)}`));
    });
  }));
}

function runFfmpegCaptureAsync(args, timeout = 180000) {
  return withLocalSlot('ffmpeg', () => new Promise((resolve) => {
    const child = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    let settled = false;
    let timedOut = false;
    const finish = (value) => { if (settled) return; settled = true; resolve(value); };
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      // 若 close 事件异常丢失，兜底结束，避免永久占用 ffmpeg 槽位。
      setTimeout(() => finish(null), 3000).unref?.();
    }, timeout);
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk) => { stderr = (stderr + chunk).slice(-2 * 1024 * 1024); });
    child.on('error', () => { clearTimeout(timer); finish(null); });
    child.on('close', (code) => { clearTimeout(timer); finish(timedOut || code !== 0 ? null : stderr); });
  }));
}

export async function detectBlackFrameCountAsync(file) {
  const log = await runFfmpegCaptureAsync(['-hide_banner', '-i', file, '-vf', 'blackframe=amount=95:threshold=24', '-f', 'null', '-']);
  if (log === null) return null;
  return parseBlackFrameCount(log);
}

export async function detectFreezeSecondsAsync(file) {
  const log = await runFfmpegCaptureAsync(['-hide_banner', '-i', file, '-vf', 'freezedetect=noise=-30dB:d=1', '-f', 'null', '-']);
  if (log === null) return null;
  return parseFreezeSeconds(log, await probeVideoDurationSecAsync(file));
}

export async function probeVideoDurationSecAsync(file) {
  return withLocalSlot('ffmpeg', () => new Promise((resolve) => {
    const child = spawn('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=duration:format=duration', '-of', 'json', file], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    let settled = false;
    let timedOut = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      setTimeout(() => finish(0), 3000).unref?.();
    }, 30000);
    child.stdout?.on('data', (chunk) => { out += String(chunk); });
    child.on('error', () => finish(0));
    child.on('close', () => {
      if (timedOut) { finish(0); return; }
      try {
        const parsed = JSON.parse(out || '{}');
        const streamValue = Number(parsed?.streams?.[0]?.duration);
        const formatValue = Number(parsed?.format?.duration);
        const value = Number.isFinite(streamValue) && streamValue > 0 ? streamValue : formatValue;
        finish(Number.isFinite(value) && value > 0 ? value : 0);
      } catch { finish(0); }
    });
  }));
}

/** 探测任意媒体（音频/视频）容器时长；用于校验参考音频是否满足模型约束。 */
export async function probeMediaDurationSecAsync(file) {
  return withLocalSlot('ffmpeg', () => new Promise((resolve) => {
    const child = spawn('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'json', file], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    let settled = false;
    let timedOut = false;
    const finish = (value) => { if (settled) return; settled = true; clearTimeout(timer); resolve(value); };
    const timer = setTimeout(() => { timedOut = true; try { child.kill('SIGKILL'); } catch { /* ignore */ } setTimeout(() => finish(0), 3000).unref?.(); }, 30000);
    child.stdout?.on('data', (chunk) => { out += String(chunk); });
    child.on('error', () => finish(0));
    child.on('close', () => {
      if (timedOut) { finish(0); return; }
      try { const v = Number(JSON.parse(out || '{}')?.format?.duration); finish(Number.isFinite(v) && v > 0 ? v : 0); } catch { finish(0); }
    });
  }));
}

export function detectBlackFrameCount(file) {
  try {
    const r = spawnSync('ffmpeg', ['-hide_banner', '-i', file, '-vf', 'blackframe=amount=95:threshold=24', '-f', 'null', '-'], { encoding: 'utf8' });
    return parseBlackFrameCount(r.stderr);
  } catch {
    return 0;
  }
}

export function parseBlackFrameCount(log) {
  const text = String(log || '');
  const legacy = (text.match(/black_start/g) || []).length;
  if (legacy) return legacy;
  // 新版 ffmpeg blackframe 只输出逐帧 pblack 行；amount=95 已过滤，这里再校验阈值。
  return [...text.matchAll(/pblack:(\d+)/g)].filter((m) => Number(m[1]) >= 95).length;
}

export function parseFreezeSeconds(log, duration = 0) {
  let sum = 0;
  let activeStart = null;
  for (const match of String(log || '').matchAll(/freeze_(start|duration):\s*([\d.]+)/g)) {
    const value = Number(match[2]);
    if (match[1] === 'start') activeStart = value;
    else {
      sum += Number.isFinite(value) ? value : 0;
      activeStart = null;
    }
  }
  // 冻结持续到文件结尾时只有 freeze_start、没有 freeze_duration：按总时长补算。
  if (activeStart !== null && Number.isFinite(duration) && duration > activeStart) sum += duration - activeStart;
  return sum;
}

export function detectFreezeSeconds(file) {
  try {
    const r = spawnSync('ffmpeg', ['-hide_banner', '-i', file, '-vf', 'freezedetect=noise=-30dB:d=1', '-f', 'null', '-'], { encoding: 'utf8' });
    return parseFreezeSeconds(r.stderr, probeVideoDurationSec(file));
  } catch {
    return 0;
  }
}

export function buildSubtitleFilter(srtPath, { fontSize = 18, marginV = 80, marginH = 60, fontName = '', bold = false, outline = 0, shadow = 0 } = {}) {
  const escQuote = (value) => String(value).replace(/'/g, "'\\''");
  const normalized = escQuote(String(srtPath).replace(/\\/g, '/').replace(/:/g, '\\:'));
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
  ].map(escQuote).join(',');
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

/**
 * 用离线 ASR 的时间戳给字幕对时：文字仍以剧本为准，只借 ASR 的时间。
 *
 * 为什么需要它：能量检测（silencedetect）只能看出「有声音」，音乐、环境音、
 * 呼吸声都会被当成说话，导致字幕比人声早出。ASR 给出的是真正的词/字时间。
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const ASR_SCRIPT = join(HERE, '../../scripts/asr_words.py');
const DEBUG = process.env.MYREELS_ASR_DEBUG === '1';

/** 把一镜转成 16k 单声道 wav（必要时）。 */
function extractWav(file, wavPath) {
  execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-i', file, '-vn', '-ac', '1', '-ar', '16000', wavPath], { timeout: 120000 });
}

/**
 * 取一镜的 ASR 词时间戳，结果按文件指纹缓存，重复渲染不再跑模型。
 * 返回 [{ word, start, end }]；失败返回 []。
 */
export function transcribeShot(file, { cacheDir = '', model = 'small', lang = '' } = {}) {
  if (!file || !existsSync(file)) return [];
  let cachePath = '';
  if (cacheDir) {
    mkdirSync(cacheDir, { recursive: true });
    const stamp = `${statSync(file).size}-${Math.round(statSync(file).mtimeMs)}-${lang || 'auto'}-${model}`;
    cachePath = join(cacheDir, `${file.split(/[\\/]/).pop()}.${stamp}.json`);
    if (existsSync(cachePath)) {
      try {
        return JSON.parse(readFileSync(cachePath, 'utf8')).words || [];
      } catch { /* 缓存坏了就重跑 */ }
    }
  }
  const wavPath = join(cacheDir || tmpdir(), `asr-${process.pid}-${Date.now()}-${file.split(/[\\/]/).pop()}.wav`);
  try {
    extractWav(file, wavPath);
    const python = process.env.MYREELS_PYTHON || 'python';
    const r = spawnSync(python, [ASR_SCRIPT, wavPath, model, lang || ''], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 900000 });
    if (DEBUG) console.error('[asr]', file, 'status=', r.status, String(r.stderr || '').slice(-500));
    if (r.status !== 0) return [];
    const payload = JSON.parse(String(r.stdout || '{}'));
    const words = (payload.words || []).map(([word, start, end]) => ({ word: String(word), start: Number(start), end: Number(end) }));
    if (cachePath) writeFileSync(cachePath, JSON.stringify({ file, model, lang, words }, null, 0), 'utf8');
    return words;
  } catch (error) {
    if (DEBUG) console.error('[asr] failed', String(error?.message || error));
    return [];
  } finally {
    try { unlinkSync(wavPath); } catch { /* ignore */ }
  }
}

/** 把词时间戳摊平成「字符 → 时间」。 */
export function wordsToCharTimes(words) {
  const out = [];
  for (const word of words) {
    const chars = Array.from(word.word);
    const span = Math.max(0.001, word.end - word.start);
    chars.forEach((ch, index) => {
      out.push({
        ch,
        start: word.start + (span * index) / chars.length,
        end: word.start + (span * (index + 1)) / chars.length,
      });
    });
  }
  return out;
}

/**
 * 把「已知台词」和「ASR 识别结果」按字符做顺序对齐，得到每个台词字符的时间。
 * 台词是我们信任的文本，ASR 只提供时间锚点，识别错的字会被跳过。
 */
export function alignCharsToAsr(text, words) {
  const asr = wordsToCharTimes(words);
  const target = Array.from(String(text || '').replace(/\s+/g, ''));
  if (!target.length || !asr.length) return [];
  const times = new Array(target.length).fill(null);
  let cursor = 0;
  for (let i = 0; i < target.length; i += 1) {
    const ch = target[i];
    let hit = -1;
    for (let look = cursor; look < Math.min(asr.length, cursor + 8); look += 1) {
      if (asr[look].ch === ch) {
        hit = look;
        break;
      }
    }
    if (hit < 0) {
      // 找不到就复用上一个时间锚点，继续往后对
      times[i] = i > 0 ? times[i - 1] : { start: asr[0].start, end: asr[0].start };
      continue;
    }
    times[i] = { start: asr[hit].start, end: asr[hit].end };
    cursor = hit + 1;
  }
  return times;
}

/**
 * 按 ASR 时间重排一镜内的 cue：每条字幕的起止 = 它第一个字到最后一个字的时间。
 * 对齐失败的方向会被夹到镜头时长内，保证不会出现负时长。
 */
export function alignCuesByAsr(cues, words, shotDuration, { minDuration = 0.4 } = {}) {
  if (!cues.length || !words.length) return cues;
  const fullText = cues.map((c) => c.text).join('');
  const times = alignCharsToAsr(fullText, words);
  if (!times.length || times.some((t) => !t)) return cues;
  const duration = Number(shotDuration) || (times[times.length - 1]?.end ?? 0);
  const out = [];
  let cursor = 0;
  for (const cue of cues) {
    const len = Array.from(cue.text).length;
    const first = times[cursor];
    const last = times[Math.min(cursor + len - 1, times.length - 1)];
    cursor += len;
    if (!first || !last) {
      out.push(cue);
      continue;
    }
    const start = Math.max(0, Math.min(first.start, duration));
    let end = Math.max(start + minDuration, Math.min(last.end, duration));
    if (end - start < minDuration) end = Math.min(duration, start + minDuration);
    out.push({ ...cue, start, end });
  }
  // 保证单调不重叠
  for (let i = 1; i < out.length; i += 1) {
    if (out[i].start < out[i - 1].end - 0.02) out[i].start = out[i - 1].end;
    if (out[i].end <= out[i].start) out[i].end = out[i].start + 0.2;
  }
  return out;
}
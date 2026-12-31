/**
 * 一集「成片 + 修复便利包」的落地实现，供 myreels_finish 工具与脚本共用。
 *
 * 设计取向（用户口径）：插件尽量直接出成片；剪映只用于修补个别问题，
 * 因此同时产出「检查单（人看）」与「修复清单（机器可读）」。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync, mkdtempSync, rmSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runFfmpeg, runFfmpegAsync, probeVideoDurationSec, probeVideoDurationSecAsync, buildSubtitleFilter, detectSpeechSpans } from '../media/ffmpeg.js';
import { transcribeShot, transcribeShotAsync, alignCuesByAsr } from './asr.js';
import { splitJaTexts } from './ja.js';
import { parseShotCuesDetailed, scaleCues, buildSrt, auditCues } from '../story/subtitle.js';
import { mapConcurrent } from '../core/util.js';

/** 按字数给 SRT 换行（libass 的 WrapStyle 属于脚本级字段，force_style 改不动）。 */
/** 从字幕文本判断语言：日文假名优先，其次汉字，最后拉丁。 */
export function detectSubtitleLang(text) {
  const s = String(text || '');
  if (/[\u3040-\u309F\u30A0-\u30FF]/.test(s)) return 'ja';
  if (/[\u4E00-\u9FFF]/.test(s)) return 'zh';
  if (/[A-Za-z]/.test(s)) return 'en';
  return 'zh';
}

/** 按语言选字体（可被配置覆盖）。 */
export function pickSubtitleFont(lang, fonts = {}) {
  const table = {
    zh: fonts.zh || 'Microsoft YaHei',
    ja: fonts.ja || 'Yu Gothic',
    en: fonts.en || 'Arial',
  };
  return table[lang] || table.zh;
}


/** 不限行数的自然换行（中日按字数、英文按词）。 */
export function wrapRows(body, limit, lang) {
  const text = String(body || '').trim();
  if (!text) return [];
  if (lang === 'en') {
    const words = text.split(/\s+/).filter(Boolean);
    const rows = [];
    let current = '';
    for (const word of words) {
      const next = current ? current + ' ' + word : word;
      if (current && next.length > limit) {
        rows.push(current);
        current = word;
      } else {
        current = next;
      }
    }
    if (current) rows.push(current);
    return rows;
  }
  if (lang === 'ja') {
    const rowsJa = splitJaTexts([text], limit, limit)[0];
    if (Array.isArray(rowsJa) && rowsJa.length) return rowsJa;
  }
  const PUNCT = '，。！？；：、…—）】」』,.!?;:';
  const JA_PARTICLE = 'はがをにでとへものやかねよさなただからまでよりほどってれば';
  const isKata = (ch) => ch >= 'ァ' && ch <= 'ヶ';
  const isKanji = (ch) => /[\u4E00-\u9FFF]/.test(ch || '');
  const chars = Array.from(text);
  const rows = [];
  let rest = chars;
  while (rest.length > limit) {
    let cut = -1;
    let bestScore = -Infinity;
    for (let c = Math.max(2, limit - 7); c <= limit; c += 1) {
      const prev = rest[c - 1];
      const head = rest[c];
      if (!prev || !head) continue;
      let score = c / limit;
      if (PUNCT.includes(prev)) score += 6;
      if (lang === 'ja') {
        if (JA_PARTICLE.includes(prev)) score += 2;
        if (JA_SMALL.includes(head) || head === 'ー' || head === 'ん' || head === 'ン') score -= 7;
        if (isKata(prev) && isKata(head)) score -= 7;
        if (isKanji(prev) && isKanji(head)) score -= 3;
      } else if (isKanji(prev) && isKanji(head)) {
        score -= 1;
      }
      if (score > bestScore) {
        bestScore = score;
        cut = c;
      }
    }
    if (cut < 0) cut = limit;
    rows.push(rest.slice(0, cut).join(''));
    rest = rest.slice(cut);
  }
  if (rest.length) rows.push(rest.join(''));
  return rows;
}

/**
 * 单条字幕排版：最多 maxLines 行；超过就自动缩小字号再排，
 * 返回 { rows, fontSize }，由调用方决定是否加 {\fsNN} 覆盖标签。
 */

/** 把行首标点挪到上一行末尾，避免「。家里…」这种断法。 */
function fixRowPunct(rows) {
  const HEAD = '，。！？；：、…—,.!?;:';
  const out = rows.map((row) => row);
  for (let i = 1; i < out.length; i += 1) {
    while (out[i] && HEAD.includes(out[i][0])) {
      out[i - 1] += out[i][0];
      out[i] = out[i].slice(1);
    }
  }
  return out.filter((row) => row.length > 0);
}


const JA_SMALL = 'ぁぃぅぇぉゃゅょっゎァィゥェォャュョッヮ';
/** 日文断行微调：不把小假名、长音符、拨音、片假名词切到下一行开头。 */
function adjustJaCut(chars, cut, limit) {
  const isKata = (ch) => ch >= 'ァ' && ch <= 'ヶ';
  let pos = cut;
  for (let guard = 0; guard < 4; guard += 1) {
    const head = chars[pos];
    if (!head) break;
    const prev = chars[pos - 1];
    const badHead = JA_SMALL.includes(head) || head === 'ー' || head === 'ん' || head === 'ン';
    const kataRun = isKata(prev) && isKata(head);
    if (!badHead && !kataRun) break;
    pos -= 1;
    if (pos <= Math.max(2, limit - 8)) break;
  }
  return pos > 0 ? pos : cut;
}

export function fitBlock(body, { wrap = 13, maxLines = 2, lang = 'zh', fontSize = 10, minFontSize = 8 } = {}) {
  const base = Number(fontSize) || 10;
  const cap = Math.max(1, Number(maxLines) || 3);
  const baseLimit = lang === 'en' ? Math.max(8, Math.round((Number(wrap) || 13) * 2.2)) : Math.max(4, Number(wrap) || 13);
  const text = String(body || '').trim();
  const chars = Array.from(text).length;
  if (!chars) return { rows: [], fontSize: base };
  // 字号阶梯：先按基础字号排；装不下就逐档缩小（字号越小、每行能放的字越多）
  for (let size = base; size >= Math.max(6, minFontSize); size -= 1) {
    const limit = Math.max(4, Math.round((baseLimit * base) / size));
    const rows = wrapRows(text, limit, lang);
    if (rows.length <= cap) return { rows: fixRowPunct(rows), fontSize: size };
    // 标点回退导致多出一行时，先用同字号硬排（保住字号，优先不缩小）
    if (lang !== 'en') {
      const hard = [];
      for (let i = 0; i < chars; i += limit) hard.push(text.slice(i, i + limit));
      if (hard.length <= cap) return { rows: fixRowPunct(hard), fontSize: size };
    }
  }
  // 最小字号也装不下：按字数硬切，保证不超过行数上限
  if (lang === 'en') {
    // 英文按词折行，词宽不确定：逐步放宽行宽直到行数达标
    let lim = Math.max(4, Math.ceil(chars / cap));
    let rows = wrapRows(text, lim, lang);
    while (rows.length > cap && lim < chars) {
      lim += 1;
      rows = wrapRows(text, lim, lang);
    }
    if (rows.length > cap) {
      const step = Math.max(4, Math.ceil(chars / cap));
      rows = [];
      for (let i = 0; i < chars; i += step) rows.push(text.slice(i, i + step));
    }
    return { rows: fixRowPunct(rows), fontSize: Math.max(6, minFontSize) };
  }
  const hardLimit = Math.max(4, Math.ceil(chars / cap));
  const hardRows = [];
  for (let i = 0; i < chars; i += hardLimit) hardRows.push(text.slice(i, i + hardLimit));
  return { rows: fixRowPunct(hardRows), fontSize: Math.max(6, minFontSize) };
}

export function wrapSrt(text, maxChars = 13, maxLines = 2, lang = 'zh', fontSize = 10) {
  const limit = Math.max(4, Number(maxChars) || 13);
  const lineCap = Math.max(1, Number(maxLines) || 3);
  const base = Number(fontSize) || 10;
  const lineLimit = lang === 'en' ? Math.max(8, Math.round(limit * 2.2)) : Math.max(4, limit);
  const capacity = Math.max(1, lineLimit * lineCap);
  const fmt = (sec) => {
    const ms = Math.max(0, Math.round((Number(sec) || 0) * 1000));
    const h = Math.floor(ms / 3600000);
    const m = Math.floor((ms % 3600000) / 60000);
    const s = Math.floor((ms % 60000) / 1000);
    const r = ms % 1000;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(r).padStart(3, '0')}`;
  };
  const out = [];
  let index = 0;
  for (const block of String(text || '').split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/);
    const timeAt = lines.findIndex((l) => l.includes('-->'));
    if (timeAt < 0) { out.push(block); continue; }
    const [a, b] = lines[timeAt].split('-->').map((s) => s.trim());
    const body = lines.slice(timeAt + 1).join(' ').trim();
    if (!body) { out.push(block); continue; }
    const start = srtTimeToSec(a);
    const end = Math.max(start, srtTimeToSec(b));
    const chars = Array.from(body);
    // 一行最多可安全显示的字符数 * 最大行数 = 单条字幕可承载上限。
    // 超过上限的自动拆成多条顺序字幕，按字数比例分配时间，避免硬压成两行超宽文字被屏幕截断。
    // 断句由 Agent 通过 epNN.subtitle-plan.json 决定；代码只在没有方案且单条字幕
    // 超过物理显示容量时做机械溢出保护，不做任何语义/标点断句判断。
    const chunks = splitOverflowChunks(body, capacity);
    const totalChars = chunks.reduce((n, c) => n + Array.from(c).length, 0) || 1;
    let acc = 0;
    chunks.forEach((chunk, i) => {
      const fitted = fitBlock(chunk, { wrap: limit, maxLines: lineCap, lang, fontSize: base });
      // 避免第二行只剩 1–2 个字（如「……酒坛子 / 里。」），在不超行宽的前提下从上一行借一字平衡。
      if (fitted.rows.length > 1) {
        const last = Array.from(fitted.rows[fitted.rows.length - 1]);
        const prev = Array.from(fitted.rows[fitted.rows.length - 2]);
        const target = Math.ceil((last.length + prev.length) / 2);
        const punctuation = '，。！？；：、…—,.!?;:';
        let guard = 0;
        while (last.length < target - 1 && prev.length > target && prev.length > 4 && guard < 12 && !punctuation.includes(prev[prev.length - 1])) {
          last.unshift(prev.pop());
          guard += 1;
        }
        if (guard > 0) {
          fitted.rows[fitted.rows.length - 2] = prev.join('');
          fitted.rows[fitted.rows.length - 1] = last.join('');
        }
      }
      const prefix = fitted.fontSize < base ? `{\\fs${fitted.fontSize}}` : '';
      const t0 = i === 0 ? start : start + ((end - start) * acc) / totalChars;
      acc += Array.from(chunk).length;
      const t1 = i === chunks.length - 1 ? end : start + ((end - start) * acc) / totalChars;
      const safeEnd = Math.max(t0, t1);
      index += 1;
      out.push(`${index}\n${fmt(t0)} --> ${fmt(safeEnd)}\n${prefix}${fitted.rows.join('\n')}`);
    });
  }
  return out.join('\n\n');
}

/** 仅用于防止画面截断的机械溢出保护；不做句子/标点/词边界判断（语义断句由 Agent 的 subtitle-plan 决定）。 */
function splitOverflowChunks(body, capacity) {
  const chars = Array.from(String(body || '').trim());
  const limit = Math.max(1, Number(capacity) || 1);
  if (chars.length <= limit) return [chars.join('')];
  const out = [];
  for (let i = 0; i < chars.length; i += limit) out.push(chars.slice(i, i + limit).join(''));
  return out;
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


/**
 * 一镜内的字幕对时：ASR 词时间优先，其次能量检测，都没有就保留线性时间。
 */
function alignShotCues(cues, shot, duration, options = {}) {
  const { alignMode = 'asr', asrModel = 'auto', asrCacheDir = '', lang = '', splitAtPauses = false } = options;
  if (!cues.length || !shot?.file || alignMode === 'none') return cues;
  if (alignMode === 'asr') {
    const lineLang = lang && lang !== 'auto' ? lang : detectSubtitleLang(cues.map((c) => c.text).join(''));
    const model = asrModel && asrModel !== 'auto' ? asrModel : (lineLang === 'ja' ? 'medium' : 'small');
    const words = transcribeShot(shot.file, { cacheDir: asrCacheDir, model, lang: lineLang });
    if (words.length) return alignCuesByAsr(cues, words, duration);
  }
  const spans = detectSpeechSpans(shot.file);
  if (!spans.length) return cues;
  const aligned = alignCuesToSpeech(cues, spans, duration);
  // 断句由 Agent 决定：这里默认只对时，不按停顿硬切（切点常落在词中间）
  return splitAtPauses ? splitCuesAtPauses(aligned, spans, duration) : aligned;
}

async function alignShotCuesAsync(cues, shot, duration, options = {}) {
  const { alignMode = 'asr', asrModel = 'auto', asrCacheDir = '', lang = '', splitAtPauses = false } = options;
  if (!cues.length || !shot?.file || alignMode === 'none') return cues;
  if (alignMode === 'asr') {
    const lineLang = lang && lang !== 'auto' ? lang : detectSubtitleLang(cues.map((c) => c.text).join(''));
    const model = asrModel && asrModel !== 'auto' ? asrModel : (lineLang === 'ja' ? 'medium' : 'small');
    const words = await transcribeShotAsync(shot.file, { cacheDir: asrCacheDir, model, lang: lineLang });
    if (words.length) return alignCuesByAsr(cues, words, duration);
  }
  const spans = detectSpeechSpans(shot.file);
  if (!spans.length) return cues;
  const aligned = alignCuesToSpeech(cues, spans, duration);
  return splitAtPauses ? splitCuesAtPauses(aligned, spans, duration) : aligned;
}

export function alignCuesToSpeech(cues, spans, shotDuration, { minDuration = 0.5 } = {}) {
  if (!cues.length || !spans.length) return cues;
  const usable = spans
    .map(([a, b]) => [Math.max(0, a), Math.min(shotDuration || b, b)])
    .filter(([a, b]) => b - a > 0.15);
  if (!usable.length) return cues;
  const speechTotal = usable.reduce((n, [a, b]) => n + (b - a), 0);
  const chars = cues.map((c) => Math.max(1, Array.from(c.text).length));
  const charTotal = chars.reduce((n, v) => n + v, 0);
  // 累计字符比例 → 语音时间轴上的位置
  const speechAt = (fraction) => {
    let remaining = Math.min(Math.max(fraction, 0), 1) * speechTotal;
    for (const [a, b] of usable) {
      const len = b - a;
      if (remaining <= len) return a + remaining;
      remaining -= len;
    }
    return usable[usable.length - 1][1];
  };
  let acc = 0;
  const out = cues.map((cue, index) => {
    const start = speechAt(acc / charTotal);
    acc += chars[index];
    const end = speechAt(acc / charTotal);
    const finalEnd = end - start < minDuration ? Math.min(start + minDuration, shotDuration || end) : end;
    const boundedEnd = Math.min(shotDuration || Infinity, Math.max(finalEnd, start + 0.2));
    return { ...cue, start, end: Math.min(boundedEnd, shotDuration || boundedEnd) };
  });
  return out;
}

/**
 * 停顿切分：一条字幕如果跨了多个有声段（中间有明显停顿），
 * 就按「语音时间里的字符位置」在最接近的标点处切开，
 * 让字幕只在有人说话的时候出现，而不是一直挂着。
 */
export function splitCuesAtPauses(cues, spans, shotDuration, { minPauseSec = 0.6, minChars = 4 } = {}) {
  if (!spans.length) return cues;
  const PUNCT = '，。！？；：、…—';
  const out = [];
  for (const cue of cues) {
    const chars = Array.from(cue.text);
    const inside = spans
      .map(([a, b]) => [Math.max(a, cue.start), Math.min(b, cue.end)])
      .filter(([a, b]) => b - a > 0.05);
    if (inside.length < 2 || chars.length < minChars * 2) {
      out.push(cue);
      continue;
    }
    const speechTotal = inside.reduce((n, [a, b]) => n + (b - a), 0);
    const cuts = [];
    let accSpeech = 0;
    for (let i = 0; i < inside.length - 1; i += 1) {
      accSpeech += inside[i][1] - inside[i][0];
      const gap = inside[i + 1][0] - inside[i][1];
      if (gap >= minPauseSec) {
        const ratio = accSpeech / speechTotal;
        cuts.push({ ratio, at: inside[i][1], resume: inside[i + 1][0] });
      }
    }
    if (!cuts.length) {
      out.push(cue);
      continue;
    }
    let cursorChar = 0;
    let cursorTime = cue.start;
    let placed = 0;
    for (const cut of cuts) {
      const target = Math.round(chars.length * cut.ratio);
      if (target - placed < minChars || chars.length - target < minChars) continue;
      // 在目标位置附近找标点
      let cutChar = -1;
      for (let offset = 0; offset <= 3 && cutChar < 0; offset += 1) {
        for (const pos of [target - offset, target + offset]) {
          if (pos > placed && pos < chars.length && PUNCT.includes(chars[pos - 1])) {
            cutChar = pos;
            break;
          }
        }
      }
      if (cutChar < 0) cutChar = target;
      const piece = chars.slice(placed, cutChar).join('');
      if (piece.trim()) {
        out.push({ ...cue, start: cursorTime, end: cut.at, text: piece });
        placed = cutChar;
        cursorTime = cut.resume;
      }
    }
    const rest = chars.slice(placed).join('');
    if (rest.trim()) out.push({ ...cue, start: cursorTime, end: cue.end, text: rest });
  }
  return out;
}

/** 按标点把长台词切成若干块，块长不超过 maxChars（优先停在标点处）。 */
export function splitTextChunks(text, maxChars = 26, minChars = 4) {
  const limit = Math.max(6, Number(maxChars) || 26);
  const min = Math.max(1, Number(minChars) || 4);
  const raw = String(text || '').trim();
  if (raw.length <= limit) return [raw];
  // 断句点保留在句尾，便于读起来自然
  const clauses = raw.match(/[^，。！？；：、…—]+[，。！？；：、…—]?/g) || [raw];
  const chunks = [];
  let current = '';
  for (const clause of clauses) {
    if (!current) {
      current = clause;
      continue;
    }
    if (Array.from(current).length + Array.from(clause).length <= limit) {
      current += clause;
      continue;
    }
    chunks.push(current);
    current = clause;
  }
  if (current) chunks.push(current);
  // 超长单句硬切
  const hardened = [];
  for (const chunk of chunks) {
    let rest = chunk;
    while (Array.from(rest).length > limit) {
      const chars = Array.from(rest);
      hardened.push(chars.slice(0, limit).join(''));
      rest = chars.slice(limit).join('');
    }
    if (rest) hardened.push(rest);
  }
  // 末尾过短就并回上一块，避免只闪几个字
  if (hardened.length > 1 && Array.from(hardened[hardened.length - 1]).length < min) {
    const tail = hardened.pop();
    hardened[hardened.length - 1] += tail;
  }
  return hardened;
}

/**
 * 把长 cue 切分成多条顺序显示的字幕（时间按字数比例分配），
 * 避免一句话占满屏幕。短句保持原样。
 */
export function splitLongCues(cues, { maxChars = 26, minChars = 4 } = {}) {
  const out = [];
  for (const cue of cues) {
    const chunks = splitTextChunks(cue.text, maxChars, minChars);
    if (chunks.length <= 1) {
      out.push(cue);
      continue;
    }
    const span = Math.max(0, cue.end - cue.start);
    const total = chunks.reduce((n, c) => n + Array.from(c).length, 0) || 1;
    let cursor = cue.start;
    chunks.forEach((chunk, index) => {
      const ratio = Array.from(chunk).length / total;
      const end = index === chunks.length - 1 ? cue.end : cursor + span * ratio;
      out.push({ ...cue, start: cursor, end, text: chunk, splitOf: cue.text, splitIndex: index + 1 });
      cursor = end;
    });
  }
  return out;
}
/** 屏幕容量事实：每行多少字、最多几行，由字号/行宽推出来，不写死断句策略。 */
export function screenFit({ fontSize = 10, wrap = 13, maxLines = 2 } = {}) {
  return { fontSize, wrap, maxLines, maxChars: Math.max(4, Number(wrap) || 13) * Math.max(1, Number(maxLines) || 2) };
}

/**
 * 只读事实：每条字幕多少字、预计占几行、是否超过屏幕容量、可用时长与语速。
 * 是否切分、怎么切分由 Agent 判断；代码只给数据。
 */
export function analyzeSubtitleFit(shots, { fontSize = 10, wrap = 13, maxLines = 2 } = {}) {
  const fit = screenFit({ fontSize, wrap, maxLines });
  const items = [];
  let offset = 0;
  for (const shot of shots) {
    const parsed = parseShotCuesDetailed(shot.prompt || '');
    const shotDuration = Number(shot.durationSec) || 0;
    if (!(shotDuration > 0)) continue;
    if (!parsed.cues.length) { offset += shotDuration; continue; }
    const span = parsed.span > 0 ? parsed.span : Math.max(...parsed.cues.map((c) => c.end), 0.001);
    scaleCues(parsed.cues, Number(shot.durationSec), span).forEach((cue, index) => {
      const chars = Array.from(cue.text).length;
      const lines = Math.ceil(chars / fit.wrap);
      const duration = Math.max(0.01, cue.end - cue.start);
      items.push({
        shotNo: shot.shotNo,
        index,
        startSec: Number((offset + cue.start).toFixed(3)),
        endSec: Number((offset + cue.end).toFixed(3)),
        durationSec: Number(duration.toFixed(3)),
        chars,
        lines,
        charsPerSec: Number((chars / duration).toFixed(2)),
        overLimit: lines > fit.maxLines,
        text: cue.text,
      });
    });
    offset += Number(shot.durationSec) || 0;
  }
  return { fit, items, overLimit: items.filter((i) => i.overLimit) };
}

/**
 * 最短显示时长兜底：ASR 对齐后常出现 0.1–0.5s 的「闪一下」，人眼读不完。
 * 规则（硬约束，不涉及语义）：不足 minSec 时先顺延结束时间（不压到下一句），
 * 仍不够就把文字并入相邻一条，保证内容不丢。
 */
export function enforceMinCueDuration(cues, { minSec = 0.9, gap = 0.04, borrowFromNext = 2.5 } = {}) {
  const list = (cues || []).map((c) => ({ ...c }));
  const short = [];
  for (let i = 0; i < list.length; i += 1) {
    const cue = list[i];
    const next = list[i + 1];
    if (cue.end - cue.start >= minSec) continue;
    // 1) 先顺延到下一句之前
    const limit = next ? Math.max(cue.start, next.start - gap) : Infinity;
    const wanted = Math.min(cue.start + minSec, limit);
    if (wanted > cue.end) cue.end = wanted;
    // 2) 还不够：若下一句时长富余（>=borrowFromNext），从它起点借时间（文字不动）
    if (cue.end - cue.start < minSec - 0.001 && next) {
      const needed = minSec - (cue.end - cue.start);
      const nextDur = next.end - next.start;
      if (nextDur - needed >= borrowFromNext) {
        cue.end = Math.min(cue.end + needed, next.end - borrowFromNext);
        next.start = Math.max(cue.end + gap, next.start - needed);
      }
    }
    if (cue.end - cue.start < minSec - 0.001) {
      short.push({ startSec: Number(cue.start.toFixed(2)), durationSec: Number((cue.end - cue.start).toFixed(2)), text: cue.text });
    }
  }
  return { cues: list, short };
}

/**
 * 语种一致性审计（只报事实，不删改）：项目是日语时，字幕里出现「有汉字、无假名」的句子，
 * 多半是编剧把动作/中文写进了花括号。交给 Agent 决定改剧本还是保持。
 */
export function auditCueLanguage(cues, lang = 'auto') {
  const issues = [];
  const kana = /[\u3040-\u30ff]/;
  const han = /[\u4e00-\u9fff]/;
  (cues || []).forEach((cue, index) => {
    const text = String(cue.text || '');
    if (!text) return;
    // 只在日语项目里抓「简体中文特有字」：避免把「3時間前 熊本」这类纯汉字日文误报
    const simpOnly = /[没这那们个说时后头脸视线饲养员黄帽装备设预订啪唰]/;
    if (lang === 'ja' && !kana.test(text) && han.test(text) && simpOnly.test(text) && Array.from(text).length >= 4) {
      issues.push({ level: 'warn', code: 'lang-mismatch', index: index + 1, text, message: `第 ${index + 1} 条字幕没有日文假名，疑似动作描述或中文台词：${text.slice(0, 30)}` });
    }
    if (/^[（(].*[）)]$/.test(text.trim()) || /^(音效|状态|场景参考图)[：:]/.test(text.trim())) {
      issues.push({ level: 'warn', code: 'action-leak', index: index + 1, text, message: `第 ${index + 1} 条字幕疑似镜头/音效描述：${text.slice(0, 30)}` });
    }
  });
  return issues;
}

/**
 * 应用 Agent 给出的断句方案。
 * plan: { splits: [{ shotNo, index, parts: ['前半句，','后半句。'] , times?: [{start,end}] }] }
 * 时间默认按字数比例在该句原区间内分配；也接受 times 显式指定（秒，相对成片）。
 */
export function applySubtitlePlan(shots, plan, { fontSize = 10, wrap = 13, maxLines = 2, alignMode = 'asr', asrModel = 'auto', asrCacheDir = '', minCueSec = 0.9 } = {}) {
  const alignOpts = { alignMode, asrModel, asrCacheDir, splitAtPauses: false };
  const fit = screenFit({ fontSize, wrap, maxLines });
  const splits = new Map();
  const problems = [];
  for (const entry of plan?.splits || []) {
    const parts = (entry.parts || []).map((p) => String(p || '').trim()).filter(Boolean);
    if (parts.length < 2) continue;
    const key = `${entry.shotNo}:${entry.index}`;
    if (splits.has(key)) problems.push(`重复的断句项：${key}`);
    for (const part of parts) {
      const lines = Math.ceil(Array.from(part).length / fit.wrap);
      if (lines > fit.maxLines) problems.push(`${key} 的第 ${parts.indexOf(part) + 1} 段仍有 ${lines} 行，超过 ${fit.maxLines} 行`);
    }
    splits.set(key, { parts, times: Array.isArray(entry.times) ? entry.times : null });
  }

  const cues = [];
  const applied = [];
  let offset = 0;
  for (const shot of shots) {
    const parsed = parseShotCuesDetailed(shot.prompt || '');
    const shotDuration = Number(shot.durationSec) || 0;
    if (!(shotDuration > 0)) continue;
    if (!parsed.cues.length) { offset += shotDuration; continue; }
    const duration = Number(shot.durationSec);
    const span = parsed.span > 0 ? parsed.span : Math.max(...parsed.cues.map((c) => c.end), 0.001);
    let scaled = scaleCues(parsed.cues, duration, span);
    scaled = alignShotCues(scaled, shot, duration, alignOpts);
    // 先按 Agent 方案断句（索引与原始 cue 一一对应），再做停顿时长切分
    const shotCues = [];
    scaled.forEach((cue, index) => {
      const key = `${shot.shotNo}:${index}`;
      const split = splits.get(key);
      if (!split) {
        shotCues.push({ start: cue.start, end: cue.end, text: cue.text });
        return;
      }
      const spanSec = Math.max(0.01, cue.end - cue.start);
      const total = split.parts.reduce((n, part) => n + Array.from(part).length, 0) || 1;
      let cursor = cue.start;
      split.parts.forEach((part, partIndex) => {
        const explicit = split.times && split.times[partIndex];
        const startAt = explicit ? Number(explicit.start) - offset : cursor;
        const endAt = explicit
          ? Number(explicit.end) - offset
          : (partIndex === split.parts.length - 1 ? cue.end : cursor + spanSec * (Array.from(part).length / total));
        shotCues.push({ start: startAt, end: endAt, text: part });
        cursor = endAt;
      });
      applied.push(key);
    });

    const finalCues = shotCues;
    for (const cue of finalCues) cues.push({ start: cue.start + offset, end: cue.end + offset, text: cue.text });
    offset += duration;
  }
  const unused = [...splits.keys()].filter((k) => !applied.includes(k));
  for (const key of unused) problems.push(`断句项找不到对应台词：${key}`);
  const adjusted = Number(minCueSec) > 0 ? enforceMinCueDuration(cues, { minSec: Number(minCueSec) }) : { cues, short: [] };
  for (const s of adjusted.short) problems.push(`过短字幕（${s.durationSec}s）：${s.text.slice(0, 24)}`);
  return { cues: adjusted.cues, applied, problems, shortCues: adjusted.short };
}


export function buildEpisodeCues(shots, { includeNarration = false, maxChars = 26, minChars = 4, splitMode = 'none', alignMode = 'asr', asrModel = 'auto', asrCacheDir = '', minCueSec = 0.9, splitAtPauses = false } = {}) {
  const cues = [];
  const alignOpts = { alignMode, asrModel, asrCacheDir, splitAtPauses };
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
    const shotDuration = Number(shot.durationSec) || 0;
    if (!(shotDuration > 0)) continue;
    if (!parsed.cues.length) { offset += shotDuration; continue; }
    const span = parsed.span > 0 ? parsed.span : Math.max(...parsed.cues.map((c) => c.end), 0.001);
    let base = scaleCues(parsed.cues, Number(shot.durationSec), span);
    base = alignShotCues(base, shot, Number(shot.durationSec), alignOpts);
    // 默认不切分：怎么断句由 Agent 决定，这里只做「超过屏幕容量」的兜底（显式开启）
    const langOfCues = detectSubtitleLang(base.map((c) => c.text).join(''));

    const scaled = splitMode === 'fallback' ? splitLongCues(base, { maxChars, minChars }) : base;
    for (const cue of scaled) {
      cues.push({ start: cue.start + offset, end: cue.end + offset, text: cue.text });
    }
    offset += Number(shot.durationSec) || 0;
  }
  const adjusted = Number(minCueSec) > 0 ? enforceMinCueDuration(cues, { minSec: Number(minCueSec) }) : { cues, short: [] };
  const finalCues = adjusted.cues;
  if (adjusted.short.length) {
    warnings.push(`short-cue 第 ${adjusted.short.length} 条字幕不足 ${minCueSec}s（最短 ${Math.min(...adjusted.short.map((c) => c.durationSec))}s），建议合并或改写：${adjusted.short.slice(0, 3).map((c) => c.text.slice(0, 16)).join(' / ')}`);
  }
  for (const issue of auditCueLanguage(finalCues, detectSubtitleLang(finalCues.map((c) => c.text).join('')))) {
    warnings.push(`${issue.code} ${issue.message}`);
  }
  return { cues: finalCues, formats, warnings, totalSec: offset, shortCues: adjusted.short };
}

/** 异步并行版字幕对时：镜头间并发（ASR 由全局本地槽位限流），结果与同步版一致。 */
export async function buildEpisodeCuesAsync(shots, { includeNarration = false, maxChars = 26, minChars = 4, splitMode = 'none', alignMode = 'asr', asrModel = 'auto', asrCacheDir = '', minCueSec = 0.9, splitAtPauses = false } = {}) {
  const alignOpts = { alignMode, asrModel, asrCacheDir, splitAtPauses };
  const formats = {};
  const warnings = [];
  let offset = 0;
  const tasks = [];
  for (const shot of shots) {
    const parsed = parseShotCuesDetailed(shot.prompt || '', { includeNarration });
    formats[parsed.format] = (formats[parsed.format] || 0) + 1;
    const audit = auditCues(parsed.cues, { shotDurationSec: Number(shot.durationSec) || 0, scriptText: String(shot.scriptExcerpt || '') });
    for (const issue of audit.issues) if (issue.level === 'warn') warnings.push(`镜 ${shot.shotNo}: ${issue.code} ${issue.message}`);
    const duration = Number(shot.durationSec) || 0;
    if (duration > 0) {
      if (parsed.cues.length) {
        const span = parsed.span > 0 ? parsed.span : Math.max(...parsed.cues.map((c) => c.end), 0.001);
        tasks.push({ shot, offset, duration, base: scaleCues(parsed.cues, duration, span) });
      }
      offset += duration;
    }
  }
  const aligned = await Promise.all(tasks.map(async (task) => ({
    ...task,
    cues: await alignShotCuesAsync(task.base, task.shot, task.duration, alignOpts),
  })));
  const cues = [];
  for (const task of aligned) {
    const scaled = splitMode === 'fallback' ? splitLongCues(task.cues, { maxChars, minChars }) : task.cues;
    for (const cue of scaled) cues.push({ start: cue.start + task.offset, end: cue.end + task.offset, text: cue.text });
  }
  const adjusted = Number(minCueSec) > 0 ? enforceMinCueDuration(cues, { minSec: Number(minCueSec) }) : { cues, short: [] };
  const finalCues = adjusted.cues;
  if (adjusted.short.length) warnings.push(`short-cue 第 ${adjusted.short.length} 条字幕不足 ${minCueSec}s（最短 ${Math.min(...adjusted.short.map((c) => c.durationSec))}s），建议合并或改写：${adjusted.short.slice(0, 3).map((c) => c.text.slice(0, 16)).join(' / ')}`);
  for (const issue of auditCueLanguage(finalCues, detectSubtitleLang(finalCues.map((c) => c.text).join('')))) warnings.push(`${issue.code} ${issue.message}`);
  return { cues: finalCues, formats, warnings, totalSec: offset, shortCues: adjusted.short };
}

export async function applySubtitlePlanAsync(shots, plan, { fontSize = 10, wrap = 13, maxLines = 2, alignMode = 'asr', asrModel = 'auto', asrCacheDir = '', minCueSec = 0.9 } = {}) {
  const alignOpts = { alignMode, asrModel, asrCacheDir, splitAtPauses: false };
  const fit = screenFit({ fontSize, wrap, maxLines });
  const splits = new Map();
  const problems = [];
  for (const entry of plan?.splits || []) {
    const parts = (entry.parts || []).map((p) => String(p || '').trim()).filter(Boolean);
    if (parts.length < 2) continue;
    const key = `${entry.shotNo}:${entry.index}`;
    if (splits.has(key)) problems.push(`重复的断句项：${key}`);
    for (const part of parts) {
      const lines = Math.ceil(Array.from(part).length / fit.wrap);
      if (lines > fit.maxLines) problems.push(`${key} 的第 ${parts.indexOf(part) + 1} 段仍有 ${lines} 行，超过 ${fit.maxLines} 行`);
    }
    splits.set(key, { parts, times: Array.isArray(entry.times) ? entry.times : null });
  }
  let offset = 0;
  const tasks = [];
  for (const shot of shots) {
    const parsed = parseShotCuesDetailed(shot.prompt || '');
    const duration = Number(shot.durationSec) || 0;
    if (duration > 0) {
      if (parsed.cues.length) {
        const span = parsed.span > 0 ? parsed.span : Math.max(...parsed.cues.map((c) => c.end), 0.001);
        tasks.push({ shot, offset, duration, scaled: scaleCues(parsed.cues, duration, span) });
      }
      offset += duration;
    }
  }
  const aligned = await Promise.all(tasks.map(async (task) => ({ ...task, aligned: await alignShotCuesAsync(task.scaled, task.shot, task.duration, alignOpts) })));
  const cues = [];
  const applied = [];
  for (const task of aligned) {
    const shotOffset = task.offset;
    for (const [index, cue] of task.aligned.entries()) {
      const key = `${task.shot.shotNo}:${index}`;
      const split = splits.get(key);
      if (!split) { cues.push({ start: cue.start + shotOffset, end: cue.end + shotOffset, text: cue.text }); continue; }
      const spanSec = Math.max(0.01, cue.end - cue.start);
      const total = split.parts.reduce((n, part) => n + Array.from(part).length, 0) || 1;
      let cursor = cue.start;
      split.parts.forEach((part, partIndex) => {
        const explicit = split.times && split.times[partIndex];
        const startAt = explicit ? Number(explicit.start) - shotOffset : cursor;
        const endAt = explicit ? Number(explicit.end) - shotOffset : (partIndex === split.parts.length - 1 ? cue.end : cursor + spanSec * (Array.from(part).length / total));
        cues.push({ start: startAt + shotOffset, end: endAt + shotOffset, text: part });
        cursor = endAt;
      });
      applied.push(key);
    }
  }
  for (const key of [...splits.keys()].filter((k) => !applied.includes(k))) problems.push(`断句项找不到对应台词：${key}`);
  const adjusted = Number(minCueSec) > 0 ? enforceMinCueDuration(cues, { minSec: Number(minCueSec) }) : { cues, short: [] };
  for (const s of adjusted.short) problems.push(`过短字幕（${s.durationSec}s）：${s.text.slice(0, 24)}`);
  return { cues: adjusted.cues, applied, problems, shortCues: adjusted.short };
}

/** 逐镜归一化 + concat +（可选）烧字幕 → 输出文件。 */

/**
 * 按画幅取字幕档位：竖屏 9:16 / 横屏 16:9 / 方屏 1:1。
 * 字号、每行字数、边距都随画面尺寸换算，避免横屏字幕小得看不清或贴边。
 */
export function resolveRenderProfile({ aspect = '9:16', cfg = {} } = {}) {
  const base = cfg.render || {};
  const a = String(aspect || '9:16').replace(/\s/g, '');
  if (a === '16:9') {
    return {
      aspect: '16:9', width: 1920, height: 1080, fps: base.fps || 30,
      fontSize: base.subtitleFontSizeLandscape ?? 12,
      wrap: base.subtitleWrapLandscape ?? 20,
      maxLines: base.subtitleMaxLines ?? 2,
      maxChars: base.subtitleMaxCharsLandscape ?? 40,
      marginV: base.subtitleMarginVLandscape ?? 30,
      marginH: base.subtitleMarginHLandscape ?? 120,
    };
  }
  if (a === '1:1') {
    return {
      aspect: '1:1', width: base.height || 1080, height: base.height || 1080, fps: base.fps || 30,
      fontSize: base.subtitleFontSizeSquare ?? 10,
      wrap: base.subtitleWrapSquare ?? 16,
      maxLines: base.subtitleMaxLines ?? 2,
      maxChars: base.subtitleMaxCharsSquare ?? 32,
      marginV: base.subtitleMarginVSquare ?? 50,
      marginH: base.subtitleMarginHSquare ?? 80,
    };
  }
  return {
    aspect: '9:16',
    width: base.width || 1080, height: base.height || 1920, fps: base.fps || 30,
    fontSize: base.subtitleFontSize ?? 10,
    wrap: base.subtitleWrap ?? 13,
    maxLines: base.subtitleMaxLines ?? 2,
    maxChars: base.subtitleMaxChars ?? 26,
    marginV: base.subtitleMarginV ?? 90,
    marginH: base.subtitleMarginH ?? 60,
  };
}

export function renderEpisode(files, outPath, { cfg, srtPath = '', fontSize = 10, marginV = 90, marginH = 60, wrap = 13, fontName = '', fonts = {}, lang = 'auto', bold = true, outline = 0, shadow = 0, width = 0, height = 0 } = {}) {
  mkdirSync(dirname(outPath), { recursive: true });
  const dir = mkdtempSync(join(tmpdir(), 'myreels-finish-'));
  const fps = cfg.render.fps || 30;
  const outWidth = Number(width) || cfg.render.width;
  const outHeight = Number(height) || cfg.render.height;
  try {
    const videoFilter = [
      `scale=${outWidth}:${outHeight}:force_original_aspect_ratio=decrease`,
      `pad=${outWidth}:${outHeight}:(ow-iw)/2:(oh-ih)/2`,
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
      // libass 在 8.3 短路径（WANG-S~1）下打不开临时文件，写到输出目录旁边
      const wrappedPath = join(dirname(outPath), `.burn-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.srt`);
      const srtText = readFileSync(srtPath, 'utf8');
      const resolvedLang = lang && lang !== 'auto' ? lang : detectSubtitleLang(srtText);
      writeFileSync(wrappedPath, wrapSrt(srtText, wrap, cfg?.render?.subtitleMaxLines || 3, resolvedLang, fontSize), 'utf8');
      const resolvedFont = fontName || pickSubtitleFont(resolvedLang, { ...(cfg?.render?.subtitleFonts || {}), ...fonts });
      const filter = buildSubtitleFilter(wrappedPath, { fontSize, marginV, marginH, fontName: resolvedFont, bold, outline, shadow });
      try {
        runFfmpeg(['-y', '-i', joined, '-vf', filter, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-c:a', 'aac', outPath], 900000);
        burned = true;
      } finally {
        try { unlinkSync(wrappedPath); } catch { /* 临时文件清理失败不影响成片 */ }
      }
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

/** 异步版整集渲染：不阻塞其他会话；逐镜归一化按全局 ffmpeg 槽位受限并行。 */
export async function renderEpisodeAsync(files, outPath, { cfg, srtPath = '', fontSize = 10, marginV = 90, marginH = 60, wrap = 13, fontName = '', fonts = {}, lang = 'auto', bold = true, outline = 0, shadow = 0, width = 0, height = 0, concurrency = 4, noSubtitlePath = '' } = {}) {
  mkdirSync(dirname(outPath), { recursive: true });
  const dir = mkdtempSync(join(tmpdir(), 'myreels-finish-'));
  const fps = cfg.render.fps || 30;
  const outWidth = Number(width) || cfg.render.width;
  const outHeight = Number(height) || cfg.render.height;
  try {
    const videoFilter = [
      `scale=${outWidth}:${outHeight}:force_original_aspect_ratio=decrease`,
      `pad=${outWidth}:${outHeight}:(ow-iw)/2:(oh-ih)/2`,
      `fps=${fps}`,
    ].join(',');
    const normalized = await mapConcurrent(files, Math.max(1, Math.min(8, Number(concurrency) || 4)), async (source, index) => {
      const target = join(dir, `norm-${String(index).padStart(3, '0')}.mp4`);
      const duration = await probeVideoDurationSecAsync(source);
      const args = ['-y', '-i', source, '-map', '0:v:0', '-map', '0:a?', '-vf', videoFilter];
      if (Number.isFinite(duration) && duration > 0) args.push('-t', String(duration));
      args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ar', '48000', target);
      await runFfmpegAsync(args, 900000);
      return target;
    });
    const listFile = join(dir, 'list.txt');
    writeFileSync(listFile, normalized.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join('\n'), 'utf8');
  const joined = join(dir, 'joined.mp4');
  await runFfmpegAsync(['-y', '-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', joined], 300000);
  // 额外保留一份无字幕成片：直接从归一化拼接结果复制，不重复编码、不修改带字幕成片。
  if (noSubtitlePath) {
    mkdirSync(dirname(noSubtitlePath), { recursive: true });
    copyFileSync(joined, noSubtitlePath);
  }
    let burned = false;
    if (srtPath && existsSync(srtPath)) {
      const wrappedPath = join(dirname(outPath), `.burn-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.srt`);
      const srtText = readFileSync(srtPath, 'utf8');
      const resolvedLang = lang && lang !== 'auto' ? lang : detectSubtitleLang(srtText);
      writeFileSync(wrappedPath, wrapSrt(srtText, wrap, cfg?.render?.subtitleMaxLines || 3, resolvedLang, fontSize), 'utf8');
      const resolvedFont = fontName || pickSubtitleFont(resolvedLang, { ...(cfg?.render?.subtitleFonts || {}), ...fonts });
      const filter = buildSubtitleFilter(wrappedPath, { fontSize, marginV, marginH, fontName: resolvedFont, bold, outline, shadow });
      try {
        await runFfmpegAsync(['-y', '-i', joined, '-vf', filter, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-c:a', 'aac', outPath], 900000);
        burned = true;
      } finally {
        try { unlinkSync(wrappedPath); } catch { /* ignore */ }
      }
    } else {
      await runFfmpegAsync(['-y', '-i', joined, '-c', 'copy', outPath], 300000);
    }
    if (!existsSync(outPath)) throw new Error('ffmpeg 未产出文件');
    return { outPath, burned, sizeMb: Number((statSync(outPath).size / 1048576).toFixed(1)), durationSec: Number(probeVideoDurationSec(outPath)) || 0 };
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
  // 同一秒内多次归档（并发出片、重做后同时开 render 与 finish）不能互相覆盖：重名就加序号。
  let target = join(historyDir, `${epName}.${stamp}.mp4`);
  for (let n = 2; existsSync(target); n += 1) target = join(historyDir, `${epName}.${stamp}-${n}.mp4`);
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

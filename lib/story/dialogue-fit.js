const KANA_CHAR = /[\u3040-\u30ff]/g;
const CJK_CHAR = /[\u3400-\u9fff]/g;
const LATIN_WORD = /[A-Za-z]+(?:['’-][A-Za-z]+)*/g;

/** 按语言的经验语速（中文字/秒、日文字/秒、英文词/秒）。 */
export const SPEECH_RATES = {
  zh: 4.5,
  ja: 7,
  en: 2.6,
  unknown: 4.5,
};

export function detectLanguage(text) {
  const source = String(text || '');
  const kana = (source.match(KANA_CHAR) || []).length;
  const cjk = (source.match(CJK_CHAR) || []).length;
  const latin = (source.match(/[A-Za-z]/g) || []).length;
  if (kana > 0 && kana * 2 >= cjk) return 'ja';
  if (cjk > 0) return 'zh';
  if (latin > 0) return 'en';
  return 'unknown';
}

/**
 * 从分镜提示词里提取台词。Analyzer 产出的分镜通常用 {...} 包台词，
 * 也兼容 “...” / "..." / 「...」，并去重。
 */
export function extractDialogueLines(prompt) {
  const source = String(prompt || '');
  const lines = [];
  const add = (value) => {
    const text = String(value || '').replace(/\s+/g, ' ').trim();
    if (text.length >= 2 && !lines.includes(text)) lines.push(text);
  };
  for (const match of source.matchAll(/\{([^{}]{2,})\}/g)) add(match[1]);
  for (const match of source.matchAll(/｛([^｛｝]{2,})｝/g)) add(match[1]);
  // 直引号在分镜视觉描述里常被用来强调词句（如 "徐"字布标）；仅把同一行、
  // 长度合理的成对直引号当台词，避免跨很长正文误配成一段“台词”。
  for (const match of source.matchAll(/"([^"\r\n]{2,200})"/g)) add(match[1]);
  for (const match of source.matchAll(/“([^”\r\n]{2,500})”/g)) add(match[1]);
  for (const match of source.matchAll(/「([^」]{2,})」/g)) add(match[1]);
  for (const match of source.matchAll(/『([^』]{2,})』/g)) add(match[1]);
  return lines;
}

export function countSpeechUnits(text, lang = '') {
  const source = String(text || '');
  const kana = (source.match(KANA_CHAR) || []).length;
  const cjk = (source.match(CJK_CHAR) || []).length;
  const words = (source.match(LATIN_WORD) || []).length;
  const resolved = lang || detectLanguage(source);
  // 日文按假名 1 拍、汉字约 1.4 拍（汉字通常 2–3 mora），中文按汉字逐字，英文按单词。
  const rawUnits = resolved === 'en' ? words : (resolved === 'ja' ? kana + cjk * 1.4 : kana + cjk);
  const units = Number(rawUnits.toFixed(1));
  return { lang: resolved, kana, cjk, words, units };
}

export function estimateSpeechSeconds(text, { lang = '', charsPerSecond = 0, rates = null } = {}) {
  const counted = countSpeechUnits(text, lang);
  const override = Number(charsPerSecond);
  const custom = rates && Number(rates[counted.lang]) > 0 ? Number(rates[counted.lang]) : 0;
  const rate = override > 0 ? override : (custom || SPEECH_RATES[counted.lang] || SPEECH_RATES.unknown);
  const seconds = counted.units > 0 ? counted.units / rate : 0;
  return { ...counted, rate, seconds: Number(seconds.toFixed(2)) };
}

export function auditDialogueFit(shot, { lang = '', charsPerSecond = 0, rates = null } = {}) {
  const prompt = String(shot?.prompt || shot?.description || '');
  const duration = Number(shot?.durationSeconds) || 0;
  const lines = extractDialogueLines(prompt);
  const estimate = estimateSpeechSeconds(lines.join('\n'), { lang, charsPerSecond, rates });
  const overflowSec = duration > 0 ? Math.max(0, estimate.seconds - duration) : 0;
  return {
    shotNo: Number(shot?.shotNo) || 0,
    duration,
    lines,
    lang: estimate.lang,
    units: estimate.units,
    rate: estimate.rate,
    seconds: estimate.seconds,
    suggestedDurationSec: Math.ceil(estimate.seconds),
    overflowSec: Number(overflowSec.toFixed(1)),
    fits: duration > 0 ? estimate.seconds <= duration + 0.3 : true,
  };
}

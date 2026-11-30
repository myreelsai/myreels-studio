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
  for (const match of source.matchAll(/[“"]([^”"]{2,})[”"]/g)) add(match[1]);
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

export function estimateSpeechSeconds(text, { lang = '', charsPerSecond = 0 } = {}) {
  const counted = countSpeechUnits(text, lang);
  const override = Number(charsPerSecond);
  const rate = override > 0 ? override : (SPEECH_RATES[counted.lang] || SPEECH_RATES.unknown);
  const seconds = counted.units > 0 ? counted.units / rate : 0;
  return { ...counted, rate, seconds: Number(seconds.toFixed(2)) };
}

/**
 * 超长时生成给 ask_user_question 的确认项：先问「是否同意修改台词」。
 * 同意也只代表用户可以接受改台词，具体压缩文案仍需用户确认后再写回。
 */
export function buildDialogueFitQuestion(fit) {
  const spoken = fit?.lines?.length
    ? `台词约 ${fit.units} 字，按 ${fit.rate}/秒约需 ${fit.seconds}s，当前分镜 ${fit.duration}s（超出 ${fit.overflowSec}s，建议至少 ${fit.suggestedDurationSec}s）`
    : `估计台词约需 ${fit?.seconds}s，当前分镜 ${fit?.duration}s（超出 ${fit?.overflowSec}s）`;
  return {
    header: '台词超出分镜时长',
    question: `分镜 ${fit?.shotNo}：${spoken}。是否同意修改台词？`,
    options: [
      { label: '同意修改台词', description: '我给出压缩后的台词，再请你确认具体文案后写回；不会擅自改剧情' },
      { label: `不同意，延长分镜/换更长模型（建议 ≥${fit?.suggestedDurationSec}s）`, description: '保留原台词，只调整分镜时长或换支持更长单段的模型' },
      { label: '不同意，拆成两镜', description: '保留原台词，拆成前后两段分镜分别生成' },
      { label: '不同意，保持原样', description: '接受台词可能听不清的风险，不做修改' },
    ],
  };
}

export function auditDialogueFit(shot, { lang = '', charsPerSecond = 0 } = {}) {
  const prompt = String(shot?.prompt || shot?.description || '');
  const duration = Number(shot?.durationSeconds) || 0;
  const lines = extractDialogueLines(prompt);
  const estimate = estimateSpeechSeconds(lines.join('\n'), { lang, charsPerSecond });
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

/**
 * 字幕 cue 解析：把「分镜提示词」里的台词抽成带时间码的 cue。
 *
 * 支持两种提示词格式：
 *   1) 导演本（当前平台默认）：
 *        镜头 2（4.8-12s｜近景·低机位仰拍…）
 *        周沉压着怒气…，周沉：{これはテスト用の台詞で…}；林岚只给前景肩背…
 *   2) 旧格式（0-3 秒：… "台词"）
 *
 * 文字只取引号/花括号里的台词，**不把动作描述当字幕**；
 * 没有台词的分镜返回空 cue（除非显式 includeNarration）。
 */

const DIRECTOR_HEAD = /镜头\s*(\d+)\s*[（(]\s*([\d.]+)\s*[-–—~至]\s*([\d.]+)\s*(?:秒|s)/gi;
const LEGACY_RANGE = /(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?)\s*(?:秒|s)\s*[：:]\s*([\s\S]*?)(?=(?:\d+(?:\.\d+)?)\s*-\s*(?:\d+(?:\.\d+)?)\s*(?:秒|s)\s*[：:]|$)/g;

const QUOTE_PATTERNS = [
  Object.assign(/\{([^{}]+)\}/g, { kind: 'brace' }),
  /“([^“”]+)”/g,
  /"([^"]+)"/g,
  /「([^」]+)」/g,
  /『([^』]+)』/g,
];

// 这些行属于镜头说明，不能当字幕
const META_LINE = /^\s*(?:【|音效|状态|画面|焦点|画内|机位|镜头|负面提示词|分镜时序|整体设定|场景锚点)/;
const ACTION_WORDS = /(△|镜头|机位|近景|中景|远景|全景|特写|过肩|画内|焦点|音效|状态|慢推|快推|仰拍|俯拍|平移|变焦)/;
// 台词花括号里常混入编剧注释，如（冲突升级：…）【制造危机感】（指着天）——这些不是台词
const ANNOTATION_RE = /[（(【〔\[][^）)】〕\]]*[）)】〕\]]/g;

function clean(text) {
  let value = String(text || '');
  // Analyzer 的台词花括号里常混入 △ 动作描述（可能出现在台词后或下一位说话人前）；
  // 动作不是台词，绝不能烧进字幕。
  value = value.replace(/△[^△]*?(?=(?:[A-Za-z\u4e00-\u9fa5·]{1,12}(?:（[^）]*）)?[：:])|$)/g, ' ');
  // 同一花括号里可能包含多位说话人的台词：去掉行首及句间的“角色（情绪）：”说话人标签，只保留台词正文。
  value = value.replace(/(^|[。！？；\s])([A-Za-z\u4e00-\u9fa5·]{1,12})(?:（[^）]*）)?[：:]\s*/g, '$1');
  return value
    .replace(/^[\s，,。.；;、]+|[\s，,。.；;、]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripMetaLines(text) {
  return String(text || '')
    .split(/\r?\n/)
    .filter((line) => line.trim() && !META_LINE.test(line))
    .join('\n');
}

function extractQuoted(text) {
  const found = [];
  for (const pattern of QUOTE_PATTERNS) {
    const re = new RegExp(pattern.source, 'g');
    let m;
    while ((m = re.exec(text))) {
      const rawText = m[1];
      const annotations = [...String(rawText).matchAll(ANNOTATION_RE)].map((x) => x[0].trim());
      const text = clean(String(rawText).replace(ANNOTATION_RE, ''));
      found.push({ index: m.index, text, rawLength: m[0].length, annotations, kind: pattern.kind });
    }
  }
  // 花括号是导演本的台词边界：一旦存在，其余引号（含嵌套「」）都不再单独计数
  const braces = found.filter((item) => item.kind === 'brace');
  if (braces.length) return braces.sort((a, b) => a.index - b.index);
  found.sort((a, b) => a.index - b.index);
  const out = [];
  for (const item of found) {
    if (!item.text) continue;
    // 被前一段完整包住的内层引号（如 {…「…」…}）不重复计入
    const inside = out.some((prev) => item.index >= prev.index && item.index < prev.index + (prev.rawLength || prev.text.length));
    if (inside) continue;
    out.push(item);
  }
  return out;
}

function sectionEndIndex(text, from) {
  const match = /\n\s*【[^】]{2,}】/.exec(text.slice(from));
  return match ? from + match.index : -1;
}

function directorBlocks(text) {
  const heads = [];
  const re = new RegExp(DIRECTOR_HEAD.source, 'gi');
  let m;
  while ((m = re.exec(text))) {
    heads.push({ index: m.index, headEnd: re.lastIndex, no: Number(m[1]), start: Number(m[2]), end: Number(m[3]) });
  }
  return heads;
}

function bodyStartOf(text, head) {
  // 跳过「镜头 N（4.8-12s｜近景…）」这段标题，到右括号为止
  const window = text.slice(head.headEnd, head.headEnd + 240);
  const close = window.search(/[）)]/);
  return close >= 0 ? head.headEnd + close + 1 : head.headEnd;
}

function parseDirector(text) {
  // 只认第一个镜头之后、下一个 【…】 段落之前的镜头头（防止负面提示词里出现的“镜头 9”被误解析）
  const all = directorBlocks(text);
  if (!all.length) return null;
  const limit = sectionEndIndex(text, all[0].index);
  const heads = limit < 0 ? all : all.filter((head) => head.index < limit);
  if (!heads.length) return null;
  const blocks = [];
  for (let i = 0; i < heads.length; i += 1) {
    const head = heads[i];
    const bodyStart = bodyStartOf(text, head);
    let bodyEnd = i + 1 < heads.length ? heads[i + 1].index : text.length;
    const section = sectionEndIndex(text, bodyStart);
    if (section >= 0 && section < bodyEnd) bodyEnd = section;
    const body = stripMetaLines(text.slice(bodyStart, bodyEnd));
    blocks.push({ no: head.no, start: head.start, end: head.end, body, quotes: extractQuoted(body) });
  }
  return blocks;
}

function parseLegacy(text) {
  const blocks = [];
  const re = new RegExp(LEGACY_RANGE.source, 'g');
  let m;
  while ((m = re.exec(text))) {
    const rawBody = String(m[3] || '');
    const cut = rawBody.search(/\n\s*【[^】]{2,}】/);
    const body = stripMetaLines(cut >= 0 ? rawBody.slice(0, cut) : rawBody).trim();
    blocks.push({ no: blocks.length + 1, start: Number(m[1]), end: Number(m[2]), body, quotes: extractQuoted(body) });
  }
  return blocks.length ? blocks : null;
}

/** 脚本侧时间轴长度（= 最后一个镜头子时段的结束），用于把脚本时间映射到视频实际时长。 */
function spanOf(blocks) {
  if (!blocks.length) return 0;
  const first = Math.min(...blocks.map((b) => b.start));
  return Math.max(...blocks.map((b) => b.end)) - first;
}

function cuesFromBlocks(blocks, { includeNarration = false } = {}) {
  const cues = [];
  for (const block of blocks) {
    const dialogue = block.quotes.map((q) => q.text).filter(Boolean);
    const annotations = block.quotes.flatMap((q) => q.annotations || []);
    if (dialogue.length) {
      const cue = { start: block.start, end: block.end, text: dialogue.join(' ') };
      if (annotations.length) cue.annotations = annotations;
      cues.push(cue);
      continue;
    }
    if (includeNarration && block.body.trim()) {
      cues.push({ start: block.start, end: block.end, text: clean(block.body) });
    }
  }
  if (!cues.length) return [];
  const minStart = Math.min(...cues.map((c) => c.start));
  return cues.map((c) => ({ ...c, start: c.start - minStart, end: c.end - minStart }));
}

function fallbackQuotes(text, { includeNarration = false } = {}) {
  const quotes = extractQuoted(stripMetaLines(text));
  if (quotes.length) return [{ start: 0, end: 3, text: quotes.map((q) => q.text).join(' ') }];
  if (includeNarration) {
    const body = clean(stripMetaLines(text));
    if (body) return [{ start: 0, end: 3, text: body }];
  }
  return [];
}

/**
 * 解析分镜提示词，返回 { format, blocks, cues }。
 * format: 'director'（导演本）| 'legacy'（0-3 秒）| 'fallback'（仅引号兜底）| 'none'
 */
export function parseShotCuesDetailed(prompt, { includeNarration = false } = {}) {
  const text = String(prompt || '');
  if (!text.trim()) return { format: 'none', blocks: [], cues: [] };
  const director = parseDirector(text);
  if (director) return { format: 'director', blocks: director, cues: cuesFromBlocks(director, { includeNarration }), span: spanOf(director) };
  const legacy = parseLegacy(text);
  if (legacy) return { format: 'legacy', blocks: legacy, cues: cuesFromBlocks(legacy, { includeNarration }), span: spanOf(legacy) };
  const cues = fallbackQuotes(text, { includeNarration });
  return { format: cues.length ? 'fallback' : 'none', blocks: [], cues, span: cues.length ? Math.max(...cues.map((c) => c.end)) : 0 };
}

export function parseShotCues(prompt, options = {}) {
  return parseShotCuesDetailed(prompt, options).cues;
}

export function scaleCues(cues, videoDuration, scriptSpan) {
  const span = Number(scriptSpan) > 0 ? Number(scriptSpan) : Math.max(...cues.map((c) => c.end), 1);
  const scale = Number(videoDuration) > 0 ? Number(videoDuration) / span : 1;
  return cues.map((c) => ({ start: c.start * scale, end: c.end * scale, text: c.text }));
}

function normalizeForCompare(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[^\p{L}\p{N}]/gu, '');
}

/**
 * 字幕自检：只回报事实，不修改、不阻断。
 * @returns {{ count: number, issues: Array<{level: string, code: string, message: string}>, matched: number, unmatched: number }}
 */
export function auditCues(cues, { shotDurationSec = 0, scriptText = '' } = {}) {
  const issues = [];
  const list = Array.isArray(cues) ? cues : [];
  if (!list.length) {
    issues.push({ level: 'info', code: 'no-dialogue', message: '本镜没有解析到台词（无引号内容）' });
    return { count: 0, issues, matched: 0, unmatched: 0 };
  }
  let matched = 0;
  let unmatched = 0;
  const script = normalizeForCompare(scriptText);
  list.forEach((cue, index) => {
    const text = String(cue.text || '');
    if (!text) {
      issues.push({ level: 'warn', code: 'empty-text', message: `第 ${index + 1} 条字幕为空` });
      return;
    }
    if (!(cue.end > cue.start)) {
      issues.push({ level: 'warn', code: 'negative-duration', message: `第 ${index + 1} 条字幕时间异常：${cue.start}-${cue.end}` });
    }
    if (shotDurationSec > 0 && cue.end > shotDurationSec + 0.3) {
      issues.push({ level: 'warn', code: 'timing-overflow', message: `第 ${index + 1} 条字幕结束于 ${cue.end}s，超出镜头时长 ${shotDurationSec}s` });
    }
    if (Array.isArray(cue.annotations) && cue.annotations.length) {
      issues.push({ level: 'info', code: 'annotation', message: `第 ${index + 1} 条字幕剔除了 ${cue.annotations.length} 处编剧注释：${cue.annotations[0].slice(0, 24)}` });
    }
    if (ACTION_WORDS.test(text)) {
      issues.push({ level: 'warn', code: 'action-leak', message: `第 ${index + 1} 条字幕疑似混入镜头描述：${text.slice(0, 40)}` });
    }
    if (script) {
      const target = normalizeForCompare(text);
      if (target && script.includes(target)) matched += 1;
      else {
        unmatched += 1;
        issues.push({ level: 'info', code: 'script-mismatch', message: `第 ${index + 1} 条字幕未在剧本原文中找到：${text.slice(0, 40)}` });
      }
    }
  });
  for (let i = 1; i < list.length; i += 1) {
    if (list[i].start < list[i - 1].end - 1e-6) {
      issues.push({ level: 'info', code: 'overlap', message: `第 ${i} 与第 ${i + 1} 条字幕时间重叠` });
    }
  }
  return { count: list.length, issues, matched, unmatched };
}

export function buildSrt(cues) {
  const fmt = (sec) => {
    const s = Math.max(0, Number(sec) || 0);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const rest = s % 60;
    const ss = Math.floor(rest);
    const ms = Math.round((rest - ss) * 1000);
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
  };
  return cues
    .filter((c) => c.text && c.end > c.start)
    .map((c, i) => `${i + 1}\n${fmt(c.start)} --> ${fmt(c.end)}\n${c.text}\n`)
    .join('\n');
}

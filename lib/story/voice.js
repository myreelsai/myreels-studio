import { httpJson } from '../core/http.js';
import { parseReferenceTags } from './reference-tags.js';
import { pluginTaskTitle } from './task-title.js';
import { submitAssetGenerateBatch } from './client.js';

/** 平台音色库接口（共享音色库，返回预置音色 + 试听音频地址）。 */
export const VOICE_LIBRARY_PATH = '/api/v1/wiki/voices';

export const AGE_BANDS = ['儿童', '少年', '青年', '中年', '老年'];

/** 生成的音色样本时长范围（秒）：太短听不出音色，太长没必要（音色只是参考音频，不是剧情台词）。 */
export const VOICE_SAMPLE_MIN_SEC = 5;
export const VOICE_SAMPLE_MAX_SEC = 10;
/** 样本朗读文本的收尾句：不含剧情信息，只负责把样本垫到足够的朗读长度（正常语速约 7~10 秒）。 */
const VOICE_SAMPLE_TAIL = '很高兴认识你，希望我们以后合作愉快，一起把这件事做好。';
const VOICE_SAMPLE_MIN_CHARS = 26;

function speechCharCount(text) {
  return String(text || '').replace(/\[[^\]]*\]/g, '').replace(/[\s\p{P}\p{S}]/gu, '').length;
}

/** 按角色名生成音色样本的朗读文本（长度固定：正常语速约 7~10 秒，偏长的再由时长上限裁剪）。 */
export function buildVoiceSampleText(name = '') {
  const who = String(name || '').trim() || '这个角色';
  return `你好，我是${who}。${VOICE_SAMPLE_TAIL}`;
}

/** 调用方给了样本朗读文本时：有效字数不够会被模型读得太短，自动补上收尾句；未给则用默认模板。 */
export function ensureVoiceSampleText(text = '', name = '') {
  const raw = String(text || '').trim();
  if (!raw) return buildVoiceSampleText(name);
  if (speechCharCount(raw) >= VOICE_SAMPLE_MIN_CHARS) return raw;
  const head = /[。！？.!?…”"]$/.test(raw) ? raw : `${raw}。`;
  return `${head}${VOICE_SAMPLE_TAIL}`;
}

/** 语言 → Accept-Language（音色库按语言取翻译）。 */
export function acceptLanguage(lang) {
  const value = String(lang || '').trim().toLowerCase();
  if (value.startsWith('ja')) return 'ja-JP,ja;q=0.9,zh;q=0.5';
  if (value.startsWith('en')) return 'en-US,en;q=0.9,zh;q=0.5';
  return 'zh-CN,zh;q=0.9';
}

/**
 * 音色标题里的版本号：`知性女声-中年_v3` → { base: '知性女声-中年', version: 3 }。
 * 无版本后缀按 0 处理（基础版），方便"优先新版本"排序而不误删基础版。
 */
export function parseVoiceTitle(title) {
  const raw = String(title || '').trim();
  const match = raw.match(/^(.*?)[\s_-]*[vV](\d+)$/);
  if (!match) return { title: raw, base: raw, version: 0 };
  return { title: raw, base: match[1].trim() || raw, version: Number(match[2]) || 0 };
}

/** 从标签里取性别（女声 / 男声），取不到给空串，交给 Agent 判断。 */
export function voiceGenderOf(tags) {
  const list = (Array.isArray(tags) ? tags : []).map((t) => String(t));
  if (list.some((t) => t.includes('女声') || t.includes('女性'))) return '女';
  if (list.some((t) => t.includes('男声') || t.includes('男性'))) return '男';
  return '';
}

function ageBandOfNumber(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '';
  if (n <= 10) return '儿童';
  if (n <= 17) return '少年';
  if (n <= 30) return '青年';
  if (n <= 50) return '中年';
  return '老年';
}

const AGE_BOUNDS = { 儿童: [0, 10], 少年: [11, 17], 青年: [18, 30], 中年: [31, 50], 老年: [51, 200] };

function bandsOfRange(low, high) {
  const from = Math.min(Number(low), Number(high));
  const to = Math.max(Number(low), Number(high));
  return AGE_BANDS.filter((band) => {
    const [start, end] = AGE_BOUNDS[band];
    return end >= from && start <= to;
  });
}

function ageBandOfTag(tag) {
  const text = String(tag || '');
  const bands = [];
  // 「中老年」不是一个连续词（中间夹了"老"），单独识别成"中年 + 老年"。
  if (text.includes('中老年')) bands.push('中年', '老年');
  const range = text.match(/(\d+)\s*(?:to|-|~|–)\s*(\d+)/i);
  const plus = text.match(/(\d+)\s*(?:plus|以上|\+)/i);
  if (range) bands.push(...bandsOfRange(Number(range[1]), Number(range[2])));
  else if (plus) bands.push(...bandsOfRange(Number(plus[1]), 200));
  else {
    for (const band of AGE_BANDS) if (text.includes(band)) bands.push(band);
  }
  return [...new Set(bands)];
}

/** 音色标签里的年龄档（儿童 / 少年 / 青年 / 中年 / 老年）。 */
export function voiceAgeBandsOf(tags) {
  const bands = [];
  for (const tag of Array.isArray(tags) ? tags : []) bands.push(...ageBandOfTag(tag));
  return [...new Set(bands)];
}

/** 角色属性里的年龄（`20岁` / `25-35岁`）→ 年龄档列表，取不到给空数组。 */
export function characterAgeBands(ageText) {
  const numbers = [...String(ageText || '').matchAll(/(\d+)/g)].map((m) => Number(m[1])).filter(Number.isFinite);
  if (!numbers.length) return [];
  return numbers.length > 1
    ? bandsOfRange(Math.min(...numbers), Math.max(...numbers))
    : [ageBandOfNumber(numbers[0])].filter(Boolean);
}

/** 角色年龄的数值区间（`25-35岁` → [25,35]，`20岁` → [20,20]），取不到给 null。 */
export function characterAgeRange(ageText) {
  const numbers = [...String(ageText || '').matchAll(/(\d+)/g)].map((m) => Number(m[1])).filter(Number.isFinite);
  if (!numbers.length) return null;
  return [Math.min(...numbers), Math.max(...numbers)];
}

function rangesOfTag(tag) {
  const text = String(tag || '');
  const out = [];
  const range = text.match(/(\d+)\s*(?:to|-|~|–)\s*(\d+)/i);
  const plus = text.match(/(\d+)\s*(?:plus|以上|\+)/i);
  if (range) out.push([Number(range[1]), Number(range[2])]);
  else if (plus) out.push([Number(plus[1]), 200]);
  else {
    if (text.includes('中老年')) out.push([31, 200]);
    for (const band of AGE_BANDS) if (text.includes(band)) out.push([...AGE_BOUNDS[band]]);
  }
  return out;
}

/** 音色标签的年龄数值区间（用于按数值算重叠，而不是粗档位）。 */
export function voiceAgeRangesOf(tags) {
  const ranges = [];
  for (const tag of Array.isArray(tags) ? tags : []) ranges.push(...rangesOfTag(tag));
  return ranges;
}

/**
 * 年龄接近度：按数值区间算重叠。
 * 有重叠 → +2；无重叠但差 ≤5 岁 → 0；差得远 → −1；任一侧没有年龄信息 → 0。
 */
export function ageAffinity(characterRange, voiceRanges) {
  if (!characterRange || !Array.isArray(voiceRanges) || !voiceRanges.length) return { score: 0, overlap: null };
  let best = -Infinity;
  let overlap = false;
  for (const [from, to] of voiceRanges) {
    const hit = Math.min(characterRange[1], to) - Math.max(characterRange[0], from);
    if (hit >= 0) {
      overlap = true;
      best = Math.max(best, 2);
      continue;
    }
    const gap = Math.max(from - characterRange[1], characterRange[0] - to);
    best = Math.max(best, gap <= 5 ? 0 : -1);
  }
  return { score: best === -Infinity ? 0 : best, overlap };
}

function readVoiceAssets(voice) {
  const assets = Array.isArray(voice?.voiceAssets) ? voice.voiceAssets : [];
  const urls = assets
    .map((asset) => String(asset?.url || '').trim())
    .filter((url) => /^https?:\/\//i.test(url));
  return urls;
}

function readVoiceList(payload) {
  const data = payload?.data;
  if (Array.isArray(data?.voices)) return data.voices;
  if (Array.isArray(data?.items)) return data.items;
  if (Array.isArray(payload?.voices)) return payload.voices;
  return [];
}

/** 音色库归一化：标题/版本/性别/年龄档/试听音频。 */
export function normalizeVoiceLibrary(payload) {
  return readVoiceList(payload)
    .map((voice) => {
      const title = String(voice?.title || '').trim();
      const parsed = parseVoiceTitle(title);
      const tags = (Array.isArray(voice?.tags) ? voice.tags : []).map((t) => String(t)).filter(Boolean);
      const urls = readVoiceAssets(voice);
      return {
        pageId: Number(voice?.pageId ?? voice?.id ?? 0) || 0,
        title,
        base: parsed.base,
        version: parsed.version,
        tags,
        gender: voiceGenderOf(tags),
        ageBands: voiceAgeBandsOf(tags),
        ageRanges: voiceAgeRangesOf(tags),
        url: urls[0] || '',
        summary: String(voice?.summary || ''),
      };
    })
    .filter((voice) => voice.pageId && voice.title);
}

/** 同一 base 只保留最高版本（音色库 v1/v2/v3 并存时优先新版本）；新版本没有音频时回退到有音频的最高版本。 */
export function latestVoiceVersions(voices) {
  const byBase = new Map();
  for (const voice of Array.isArray(voices) ? voices : []) {
    const entry = byBase.get(voice.base) || { newest: null, withAudio: null };
    if (!entry.newest || voice.version > entry.newest.version) entry.newest = voice;
    if (voice.url && (!entry.withAudio || voice.version > entry.withAudio.version)) entry.withAudio = voice;
    byBase.set(voice.base, entry);
  }
  return [...byBase.values()].map((entry) => entry.withAudio || entry.newest);
}

export function characterProfile(asset) {
  const attributes = asset?.attributes && typeof asset.attributes === 'object' ? asset.attributes : {};
  return {
    assetId: String(asset?.id || ''),
    name: String(asset?.displayName || asset?.name || '').trim(),
    assetName: String(asset?.name || '').trim(),
    gender: String(attributes.gender || '').trim(),
    age: String(attributes.age || '').trim(),
    identity: String(attributes.identity || '').trim(),
    role: String(attributes.role || '').trim(),
    occupation: String(attributes.occupation || '').trim(),
    personality: String(attributes.personality || attributes.personalityTraits || '').trim(),
    background: String(attributes.background || attributes.backgroundStory || '').trim(),
    appearance: String(attributes.appearance || attributes.appearanceDescription || asset?.description || '').trim(),
  };
}

/**
 * 影响音色的角色特质 → 音色库标签词汇（按平台音色库的实际 tag 词表整理）。
 * 只做"文本里出现该特质 → 建议这类音色标签"的提示，不下结论；与性别/年龄一起排序，最终仍由 Agent 选。
 */
const TRAIT_RULES = [
  { label: '温柔', when: /温柔|温顺|柔和|体贴|治愈|和善|软糯/, tags: ['温柔', '温柔体贴', '温柔治愈', '温和'] },
  { label: '怯懦', when: /怯懦|胆小|羞怯|内向|害羞|畏缩|拘谨/, tags: ['害羞', '害羞内向', '温柔'] },
  { label: '阴毒', when: /阴狠|狠毒|蛇蝎|阴险|狡诈|歹毒|恶毒|毒辣/, tags: ['阴险', '阴险狡诈', '蛇蝎', '反派', '阴森'] },
  { label: '凶悍', weight: 2, when: /凶悍|粗横|凶恶|彪悍|蛮横|暴力|打手/, tags: ['粗暴', '凶', '阴险', '反派'] },
  { label: '干练', when: /干练|果断|精明|强势|主事|掌事|执掌|利落/, tags: ['干练', '干练果断', '强势干练', '专业干练', '强势', '职场'] },
  { label: '憨厚', when: /憨厚|老实|朴实|忠厚|木讷/, tags: ['温柔暖男', '温暖', '朴实', '憨厚'] },
  { label: '沉稳', when: /沉稳|冷静|克制|沉着|稳重|内敛|隐忍/, tags: ['沉稳', '冷静', '稳重', '沉稳内敛', '沉稳权威', '理性'] },
  { label: '沧桑', when: /沧桑|饱经|苍老|老成|风霜|暮年/, tags: ['沧桑', '沧桑深沉', '沧桑感慨'] },
  { label: '慈祥', when: /慈祥|慈爱|和蔼|温厚|慈悲/, tags: ['慈祥', '慈祥温和', '慈悲', '关怀'] },
  { label: '活泼', when: /活泼|开朗|欢快|跳脱|阳光|元气/, tags: ['活泼', '活泼开朗', '阳光开朗', '元气', '轻快'] },
  { label: '俏皮', when: /俏皮|可爱|调皮|古灵精怪/, tags: ['俏皮', '可爱', '活泼调皮', '俏皮可爱', '甜美可爱'] },
  { label: '冷酷', when: /冷酷|冷漠|高冷|冷艳|清冷|高傲|孤傲/, tags: ['冷酷', '冷漠', '冷艳', '高傲', '冷淡', '清冷'] },
  { label: '少年感', when: /少年|少女|青春|稚气|年少/, tags: ['少年', '少女', '少年感', '青年'] },
  { label: '成熟', when: /成熟|稳重|御姐|大姐|老练/, tags: ['成熟', '御姐', '御姐强势', '成熟稳重'] },
  { label: '磁性', when: /磁性|低沉|浑厚|低音|沙哑/, tags: ['磁性', '低沉', '磁性男声', '磁性故事感'] },
  { label: '甜美', when: /甜美|甜|软萌|萝莉|娇憨/, tags: ['甜美', '甜美可爱', '清纯甜美', '萝莉', '糖度'] },
  { label: '知性', when: /知性|书卷|文雅|学霸|温文尔雅|博学|斯文/, tags: ['知性', '知性专业', '温文尔雅', '学霸', '书生气质'] },
  { label: '贵气', weight: 3, when: /皇帝|帝王|王爷|皇后|贵妃|公主|尊贵|贵气|王府|宫廷/, tags: ['皇帝', '帝王', '王爷', '皇后', '贵妃', '高贵', '公主', '尊贵', '端庄', '妩媚'] },
  { label: '反派', when: /反派|恶人|奸|走狗|打手|匪|贼/, tags: ['反派', '阴险', '阴森'] },
  { label: '专业', when: /工程师|医生|教师|律师|记者|教授|白领|职场|专业|经理|官员|大臣|丞相|军师|谋士/, tags: ['专业', '知性专业', '职场', '权威', '正式'] },
  { label: '太监', weight: 3, when: /太监|宦官/, tags: ['太监', '尖细'] },
  { label: '侍从', weight: 3, when: /侍卫|护卫|随从|丫鬟|婢女|仆人|忠心|恭顺/, tags: ['侍卫', '丫鬟', '恭敬', '忠诚'] },
  { label: '侠义', weight: 3, when: /侠客|武林|剑客|江湖|道士|和尚|僧人|寺庙/, tags: ['侠客', '武林', '道士', '和尚', '豪迈'] },
  { label: '旁白', weight: 3, when: /旁白|画外音|解说|叙述者/, tags: ['旁白', '叙述'] },
];

function characterVoiceText(profile) {
  // 外形（appearance）描述的是长相/服饰，容易误命中"利落/英气"这类词，不参与音色特质。
  return [profile?.role, profile?.personality, profile?.occupation, profile?.identity,
    profile?.background, profile?.name].filter(Boolean).join(' ');
}

/** 角色身上与音色相关的特质标签（只做提示，Agent 可无视）。 */
export function voiceTraitsOf(character) {
  const text = characterVoiceText(character);
  if (!text) return { labels: [], tags: [] };
  const matched = TRAIT_RULES.filter((rule) => rule.when.test(text));
  const tags = [...new Set(matched.flatMap((rule) => rule.tags))];
  return { labels: matched.map((rule) => rule.label), tags };
}

function traitHitsOf(voice, character) {
  const text = characterVoiceText(character);
  if (!text) return { labels: [], score: 0 };
  const tags = (voice?.tags || []).map((tag) => String(tag));
  const hits = TRAIT_RULES
    .filter((rule) => rule.when.test(text) && rule.tags.some((hint) => tags.some((tag) => tag.includes(hint))));
  return {
    labels: hits.map((rule) => rule.label),
    // 身份向的特质（太监/侍卫/王侯/武林）权重 2，性格向权重 1；总分封顶 3，避免盖过性别（±2）与年龄档（±1）。
    score: Math.min(3, hits.reduce((sum, rule) => sum + (Number(rule.weight) || 1), 0)),
  };
}

/** 严肃角色不该配搞笑音色：角色文本里没有搞笑/活泼类描述时，对纯搞笑标签扣分。 */
function comedyPenalty(voice, character) {
  const text = characterVoiceText(character);
  if (/搞笑|滑稽|幽默|风趣|活泼|调皮/.test(text)) return 0;
  const tags = (voice?.tags || []).map((tag) => String(tag));
  const isComedy = tags.includes('搞笑') || /^搞笑/.test(String(voice?.title || ''));
  return isComedy ? -1 : 0;
}

/** 剧情角色配旁白/播音/解说腔会出戏：非旁白角色遇到这类标签扣分（旁白角色反而加权）。 */
function narratorPenalty(voice, character) {
  const text = characterVoiceText(character);
  if (/旁白|画外音|解说|叙述/.test(text)) return 0;
  const tags = (voice?.tags || []).map((tag) => String(tag));
  const title = String(voice?.title || '');
  const isNarrator = tags.includes('旁白')
    || /旁白|播音|解说|纪录片|有声书|新闻/.test(title)
    || tags.some((tag) => /旁白|播音|解说|纪录片|有声书/.test(tag));
  return isNarrator ? -1 : 0;
}

/**
 * 角色候选音色：性别、年龄档、性格/身份特质（特质只作排序加分与理由，不结论）、版本新旧。
 * 返回每个 base 的最新版本，性别明显不符的排到后面（不直接删，避免库不全时无候选）。
 */
export function voiceCandidatesForCharacter(voices, character, { limit = 5 } = {}) {
  const gender = String(character?.gender || '').trim();
  const ageRange = characterAgeRange(character?.age);
  const pool = latestVoiceVersions(voices).map((voice) => {
    const genderMatch = gender && voice.gender ? voice.gender === gender : null;
    // 年龄：按数值区间算重叠（比粗档位准），`50plus岁` 这类标签不会误配 30 岁角色。
    const age = ageAffinity(ageRange, voice.ageRanges);
    const ageScore = age.score;
    const ageMatch = age.overlap;
    const reasons = [];
    if (genderMatch === true) reasons.push(`性别匹配（${voice.gender}）`);
    else if (genderMatch === false) reasons.push('性别不符');
    else reasons.push('性别未标注');
    if (ageMatch === true) reasons.push(`年龄档接近（${voice.ageBands.join('/')}）`);
    else if (ageScore < 0) reasons.push(`年龄档不同（${voice.ageBands.join('/')}）`);
    else if (voice.ageBands.length) reasons.push(`年龄档 ${voice.ageBands.join('/')}`);
    const traitHits = traitHitsOf(voice, character);
    if (traitHits.labels.length) reasons.push(`特质匹配（${traitHits.labels.join('/')}）`);
    const penalty = comedyPenalty(voice, character);
    if (penalty) reasons.push('搞笑音色与角色气质不符');
    const narrator = narratorPenalty(voice, character);
    if (narrator) reasons.push('旁白/播音腔不适合剧情角色');
    reasons.push(voice.version > 0 ? `版本 v${voice.version}` : '基础版');
    return {
      pageId: voice.pageId,
      title: voice.title,
      base: voice.base,
      version: voice.version,
      gender: voice.gender,
      ageBands: voice.ageBands,
      tags: voice.tags,
      url: voice.url,
      reason: reasons.join('；'),
      _score: (genderMatch === true ? 2 : genderMatch === false ? -1 : 0) + ageScore + traitHits.score + penalty + narrator,
    };
  });
  pool.sort((a, b) => b._score - a._score || b.version - a.version || a.title.localeCompare(b.title, 'zh-Hans-CN'));
  return pool.slice(0, Math.max(1, Number(limit) || 5)).map(({ _score, ...rest }) => rest);
}

const HTTP_URL = /^https?:\/\//i;
const VOICE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{5,}$/;
const MEDIA_HOST = /^image\.myreels\.(?:ai|tv)$/i;
const PRIVATE_MEDIA_PATH = /^\/private\/\d+\//;

/** 平台私有媒体地址（/private/<userId>/）必须带签名/凭证才能访问，不能直接交给播放器。 */
export function isPrivateMediaUrl(url) {
  try {
    const parsed = new URL(String(url || ''));
    return MEDIA_HOST.test(parsed.hostname) && PRIVATE_MEDIA_PATH.test(parsed.pathname);
  } catch {
    return false;
  }
}

/**
 * 角色已绑定的音色：attributes.voice 可能是音频 URL、平台音色 ID 或纯文字描述。
 * 与 WebUI 的判定一致：URL → audio_url；ID 形态 → voice_id；其余 → description。
 */
export function resolveAssetVoice(asset) {
  const attributes = asset?.attributes && typeof asset.attributes === 'object' ? asset.attributes : {};
  const voice = String(attributes.voice || attributes.voiceBinding || '').trim();
  const voiceName = String(attributes.voiceName || attributes.voice_name || '').trim();
  let fileId = Number(attributes.voiceFileId || attributes.voice_file_id || 0) || 0;
  // WebUI 上传的音色会写成 `story-user-file:<id>`（不一定带 voiceFileId），这里还原成文件 id 好在生成前签名。
  const fileRef = voice.match(/^story-user-file:(\d+)$/i);
  if (fileRef) fileId = Number(fileRef[1]) || fileId;
  if (!voice && !fileId) return null;
  const mode = fileRef || HTTP_URL.test(voice) || fileId ? 'audio_url' : VOICE_ID.test(voice) ? 'voice_id' : 'description';
  return {
    voice: fileRef ? '' : voice,
    voiceName: voiceName || (fileId ? `user-file:${fileId}` : ''),
    fileId,
    mode,
  };
}

/**
 * 生成时能直接当参考音频用的地址。
 * 私有媒体（/private/）即使有 URL 也必须重新签名，所以只有"公有 URL 且没有 fileId"才直接返回。
 */
export function voiceAudioUrl(resolved) {
  if (!resolved || resolved.mode !== 'audio_url') return '';
  if (resolved.fileId) return '';
  const url = String(resolved.voice || '').trim();
  if (!HTTP_URL.test(url) || isPrivateMediaUrl(url)) return '';
  return url;
}

/** 生成/绑定后可播放的音频地址：公有 URL 直接用；用户文件必须签名，签不出来说明文件已丢失。 */
export async function resolvePlayableVoiceUrl(base, token, resolved) {
  if (!resolved) return { url: '', missing: false };
  if (resolved.fileId) {
    const url = await signedUserFileUrl(base, token, resolved.fileId).catch(() => '');
    return { url, missing: !url };
  }
  if (resolved.mode === 'audio_url' && HTTP_URL.test(resolved.voice) && !isPrivateMediaUrl(resolved.voice)) {
    return { url: resolved.voice, missing: false };
  }
  return { url: '', missing: false };
}

const signedFileCache = new Map();
const SIGNED_FILE_TTL_MS = 5 * 60 * 1000;

/**
 * 用户上传文件的可播放地址：私有媒体必须走 `/user-files/download/:id` 换带 token 的地址，
 * 直接把 `image.myreels.ai/private/...` 交给 <audio>/模型会 401。
 */
export async function signedUserFileUrl(base, token, fileId) {
  const id = Number(fileId || 0) || 0;
  if (!id) return '';
  const key = `${base}|${id}`;
  const hit = signedFileCache.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.url;
  const r = await httpJson(`${base}/api/v1/user-files/download/${id}`, { token });
  const url = typeof r?.json?.data === 'string' ? r.json.data.trim() : '';
  if (url) signedFileCache.set(key, { url, expiresAt: Date.now() + SIGNED_FILE_TTL_MS });
  return url;
}

const DIALOGUE_BLOCK = /\{([^{}]+)\}|｛([^｛｝]+)｝|[“"]([^”"]{2,})[”"]|「([^」]{2,})」/g;
const SPEAKER_WITH_PAREN = /([^\s，。；：:（）(){}【】、《》]{1,12})\s*[（(][^（）()]{0,60}[）)]\s*[：:]\s*$/;
const SPEAKER_PLAIN = /([^\s，。；：:（）(){}【】、《》]{1,12})\s*[：:]\s*$/;
// WebUI 风格：说话人写成参考标签「(@变体 | 角色) 说：」/「（@角色）说：」/「(@变体 | 角色)：」
// （如林夏的信：镜头1（0—5秒｜(@深灰外套白内搭日常造型 | 林夏) 说：{你怎么回来了？}）
const SPEAKER_TAG_TAIL = /^\s*(?:[（(][^（）()]{0,60}[）)])?\s*[^\s，。；：:（）(){}【】、《》]{0,6}\s*[：:]\s*$/;

function matchCharacterByName(token, characters, body, start) {
  const name = String(token || '').trim();
  if (!name) return null;
  const scored = [];
  for (const character of characters) {
    for (const candidate of [character.name, character.assetName]) {
      if (!candidate) continue;
      let tokenScore = Infinity;
      if (candidate === name) tokenScore = -2;
      // 「杀婆」是「杀婆子」的简称：名字前缀相同，长度越接近越可能是同一个人。
      else if (candidate.startsWith(name) || name.startsWith(candidate)) tokenScore = Math.abs(candidate.length - name.length);
      else if (candidate.includes(name) || name.includes(candidate)) tokenScore = 3 + Math.abs(candidate.length - name.length);
      if (tokenScore === Infinity) continue;
      const index = body.lastIndexOf(candidate, start);
      const distance = index >= 0 ? start - index : Infinity;
      scored.push({ character, tokenScore, distance });
    }
  }
  if (!scored.length) return null;
  scored.sort((a, b) => a.tokenScore - b.tokenScore || a.distance - b.distance);
  const best = scored[0];
  // 名字离台词太远（>200 字）不认作发声者，交给"沿用上一个说话人"，避免张冠李戴。
  return best.distance <= 200 ? best.character : null;
}

/**
 * 从分镜提示词里按「角色名（情绪/动作）：{台词}」提取本镜发声角色（按首次出现排序）。
 * 只读分镜正文，跳过【负面提示词】段，避免把"不得出现的人物"当成发声角色；
 * 定位不到说话人时沿用上一个说话人。
 */
export function parseShotSpeakers(prompt, characters) {
  const source = String(prompt || '');
  const body = source.split('【负面提示词】')[0] || source;
  const speakers = [];
  const seen = new Set();
  let last = null;
  for (const match of body.matchAll(DIALOGUE_BLOCK)) {
    const text = String(match[1] || match[2] || match[3] || match[4] || '').trim();
    if (text.length < 2) continue;
    const start = Number(match.index) || 0;
    const before = body.slice(Math.max(0, start - 80), start);
    const tagsBefore = parseReferenceTags(before, { requireSeparator: false });
    const tagMatch = tagsBefore.length && SPEAKER_TAG_TAIL.test(before.slice(tagsBefore[tagsBefore.length - 1].end))
      ? tagsBefore[tagsBefore.length - 1]
      : null;
    const tagToken = tagMatch ? String(tagMatch.asset || tagMatch.variant || '').trim() : '';
    const token = tagToken || (before.match(SPEAKER_WITH_PAREN) || before.match(SPEAKER_PLAIN) || [])[1] || '';
    const character = matchCharacterByName(token, characters, body, start) || last;
    if (!character) continue;
    last = character;
    if (seen.has(character.assetId)) continue;
    seen.add(character.assetId);
    speakers.push({ character, line: text, token });
  }
  return speakers;
}

/**
 * 本集分镜里"出场"的角色：参考图标签点名的角色 + 台词发声角色。
 * 只覆盖真正会出现在画面/台词里的角色，避免为没出场的角色强行绑定音色。
 */
export function charactersInShots(shots, assets) {
  const characterAssets = (assets || []).filter((asset) => String(asset?.assetType || '') === 'character');
  const searchable = characterAssets.map((asset) => ({ ...characterProfile(asset), asset }));
  const byName = new Map();
  const normalize = (value) => String(value || '').replace(/\s+/g, '').toLowerCase();
  for (const character of searchable) {
    byName.set(normalize(character.name), character);
    byName.set(normalize(character.assetName), character);
  }
  const present = new Map();
  for (const shot of shots || []) {
    const prompt = String(shot?.prompt || shot?.description || '');
    for (const tag of parseReferenceTags(prompt, { requireSeparator: false })) {
      const hit = byName.get(normalize(tag.asset)) || byName.get(normalize(tag.variant.split('·')[0]));
      if (hit) present.set(hit.assetId, hit);
    }
    for (const speaker of parseShotSpeakers(prompt, searchable)) present.set(speaker.character.assetId, speaker.character);
  }
  return [...present.values()];
}

/**
 * 生成分镜前的音色门禁：本集分镜出场角色必须都已绑定音色。
 * 只回报事实与名单，是否绑定、绑哪一个由 Agent 决定。
 */
export function voiceGate({ shots = [], assets = [] } = {}) {
  const referenced = charactersInShots(shots, assets);
  const unboundInShots = referenced.filter((character) => !resolveAssetVoice(character.asset));
  const allCharacters = (assets || []).filter((asset) => String(asset?.assetType || '') === 'character');
  const unboundAll = allCharacters.filter((asset) => !resolveAssetVoice(asset));
  return {
    referenced: referenced.map((character) => character.name),
    unboundInShots: unboundInShots.map((character) => character.name),
    unboundInShotIds: unboundInShots.map((character) => character.assetId),
    unboundAll: unboundAll.map((asset) => String(asset.displayName || asset.name || asset.id)),
    blocked: unboundInShots.length > 0,
  };
}

// 与 WebUI 提交版一致的自动音色参考指令格式。
const AUTO_VOICE_REFERENCE_PATTERNS = [
  // 旧版自动指令：「【角色名】声音参考<<<audioN>>>，口型与<<<audioN>>>同步」
  /【[^】\n]{0,80}】\s*声音参考\s*<<<audio_?\d+>>>\s*[，,]?\s*口型与\s*<<<audio_?\d+>>>\s*同步[，,]?/g,
  // 当前 WebUI 提交版指令：「音频参考：角色名的台词配音使用<<<audioN>>>中的音色。」
  /音频参考\s*[：:]\s*[^。\n]{1,100}的台词配音使用\s*<<<audio_?\d+>>>\s*中的音色[。.]?/g,
];

/**
 * 去掉旧数据里被回存下来的自动音色参考指令（与 WebUI stripStoryAutoVoiceReferenceInstructions 同口径），
 * 避免提交时与新注入的「音频参考：…<<<audioN>>>…」重复或编号错位；没有旧指令时原样返回，不做其它改写。
 */
export function stripAutoVoiceReferenceInstructions(prompt) {
  const source = String(prompt ?? '');
  let text = source;
  for (const pattern of AUTO_VOICE_REFERENCE_PATTERNS) text = text.replace(pattern, ' ');
  if (text === source) return source;
  // 替换成空格后，整行只剩空白的行（原来是被剥掉的自动指令行）直接去掉，避免首帧行/正文之间留下“空格空行”；
  // 正文里用户原有的空行（line === ''）保留，不改变正文结构。
  return text
    .split('\n')
    .filter((line) => line === '' || line.trim() !== '')
    .join('\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/**
 * 把音色参考指令块插入提示词，位置与 WebUI resolveStoryPromptReferencesForSubmission 对齐：
 * · 提示词以「首帧使用…的画面…」行开头（WebUI 的首帧预埋行）→ 指令排在首帧行之后、正文之前；
 * · 否则作为顶层生成指令放在最前面（不追加到末尾，避免被优化器并进对白或当尾部参考音频）。
 * 返回的块本身由 planShotVoice 生成（多角色用空格连接的一句句「音频参考：…」）。
 */
export function insertVoicePromptBlock(prompt, block) {
  const text = String(prompt || '');
  const voice = String(block || '').trim();
  if (!voice) return text;
  if (!text) return voice;
  const firstLineEnd = text.indexOf('\n');
  const firstLine = firstLineEnd === -1 ? text : text.slice(0, firstLineEnd);
  if (firstLine.trim().startsWith('首帧使用') && firstLine.includes('的画面')) {
    const body = firstLineEnd === -1 ? '' : text.slice(firstLineEnd + 1);
    return [firstLine, voice, body].filter(Boolean).join('\n');
  }
  return `${voice}\n${text}`;
}

/**
 * 单镜音色方案：发声角色的参考音频（≤ 模型 schema 上限）+ 与 WebUI 提交版一致的音色映射指令；
 * 指令形如「音频参考：角色名的台词配音使用<<<audioN>>>中的音色。」，由 payload 前置到提示词开头；
 * 每个角色独立占一个 audio 槽位（即使共用同一音色文件也不去重），保证 <<<audioN>>> 与 audios 下标一一对应；
 * 提示词超模型上限时只加音频不加文字（事实回报给 Agent）。
 */
export function planShotVoice(shot, { assets = [], schema = null, prompt = '', voiceUrls = null } = {}) {
  const characters = (assets || [])
    .filter((asset) => String(asset?.assetType || '') === 'character')
    .map(characterProfile)
    .map((profile) => ({
      ...profile,
      asset: (assets || []).find((asset) => String(asset?.id) === profile.assetId),
    }));
  const speakers = parseShotSpeakers(shot?.prompt || shot?.description || '', characters);
  // 单数 `audio` 字段只能放一段；`audios` 按模型 maxFiles。
  const audioField = schema?.audios ? 'audios' : schema?.audio ? 'audio' : '';
  const hasAudioField = Boolean(audioField);
  const audioLimit = audioField === 'audio' ? 1 : (Number(schema?.audios?.maxFiles) || 3);
  // 只有首帧/尾帧字段、没有参考图字段的模型：首尾帧与参考音频互斥，音频会被丢弃，直接退回文字音色。
  const firstFrameOnly = Boolean(schema && !schema.images && !schema.reference_images && (schema.image1 || schema.image2));
  const canAudio = hasAudioField && !firstFrameOnly;
  const audios = [];
  const audioMapped = [];
  const textMapped = [];
  const unbound = [];
  const capped = [];
  for (const speaker of speakers) {
    const resolved = resolveAssetVoice(speaker.character.asset);
    // 用户上传的音色（voiceFileId）需要每次生成前换成新的签名地址。
    const signedUrl = String(voiceUrls?.get?.(speaker.character.assetId) || '').trim();
    const rawUrl = signedUrl || voiceAudioUrl(resolved);
    // 只接受 http(s)：setSchemaAudios 也会做同样的过滤，保证提示词 token 编号与 audios 数组下标不会错位。
    const url = /^https?:\/\//i.test(rawUrl) ? rawUrl : '';
    if (!resolved) {
      unbound.push(speaker.character.name);
      continue;
    }
    if (url && canAudio) {
      if (audios.length < audioLimit) {
        // 与 WebUI 一致：每个角色单独一条参考音频、不去重，<<<audioN>>> 的下标就是 audios 数组下标。
        // 指令里的角色名与 WebUI 的 characterName 同源：用资产名（asset.name），没有才退回展示名。
        audios.push(url);
        audioMapped.push({ name: speaker.character.assetName || speaker.character.name, index: audios.length });
      } else {
        capped.push(speaker.character.name);
      }
      continue;
    }
    // 音频模式但模型用不了参考音频时，不要把人声文件地址当文字塞进提示词。
    const label = resolved.mode === 'audio_url' ? (resolved.voiceName || '') : (resolved.voiceName || resolved.voice);
    if (label) textMapped.push({ name: speaker.character.name, text: label });
  }

  // WebUI 提交版格式：每个带角色的参考音频一句，空格连接，整体前置到提示词开头。
  const audioBlock = audioMapped
    .map((item) => `音频参考：${item.name}的台词配音使用<<<audio${item.index}>>>中的音色。`)
    .join(' ');
  const blockParts = [];
  if (audioBlock) blockParts.push(audioBlock);
  if (textMapped.length) {
    blockParts.push(`【音色】${textMapped.map((item) => `${item.name}=${item.text}`).join('；')}`);
  }
  const block = blockParts.join('\n');
  const maxLength = Number(schema?.prompt?.maxLength) || 0;
  const bodyPrompt = String(prompt || '');
  const nextPrompt = insertVoicePromptBlock(bodyPrompt, block);
  const promptSkipped = Boolean(block) && maxLength > 0 && nextPrompt.length > maxLength;

  return {
    audios: canAudio ? audios : [],
    promptBlock: promptSkipped ? '' : block,
    audioVoice: textMapped.length ? textMapped.map((item) => `${item.name}：${item.text}`).join('\n') : '',
    facts: {
      speakers: speakers.map((speaker) => speaker.character.name),
      audios: canAudio ? audios.length : 0,
      textOnly: textMapped.length,
      capped,
      unbound,
      promptSkipped,
      overflow: promptSkipped ? nextPrompt.length - maxLength : 0,
      noAudioCapability: Boolean(block) && !hasAudioField,
      firstFrameOnly: hasAudioField && firstFrameOnly && speakers.length > 0,
    },
  };
}

export async function fetchVoiceLibrary(base, token, { lang = 'zh' } = {}) {
  const r = await httpJson(`${base}${VOICE_LIBRARY_PATH}`, {
    token,
    headers: { 'Accept-Language': acceptLanguage(lang) },
  });
  const voices = normalizeVoiceLibrary(r.json || {});
  return { status: r.status, ok: r.status === 200, voices, error: r.status === 200 ? '' : String(r.text || '').slice(0, 200) };
}

export async function bindAssetVoice(base, token, assetId, { voice, voiceName, voiceFileId = 0 }) {
  const body = { voice: String(voice || '').trim() };
  if (String(voiceName || '').trim()) body.voiceName = String(voiceName).trim();
  const fileId = Number(voiceFileId || 0) || 0;
  if (fileId) body.voiceFileId = fileId;
  const r = await httpJson(`${base}/api/v1/story-assets/${assetId}/voice-binding`, { method: 'POST', token, body });
  return { ok: r.status >= 200 && r.status < 300, status: r.status, text: String(r.text || '').slice(0, 200) };
}

/** 预览页「生成音色」用的音频模型优先级（项目设置里的 defaultVoiceModel 优先）。 */
const VOICE_TOOL_PREFERENCE = ['seed-tts-3.0', 'seed-tts-2.0', 'qwen3-tts-instruct-flash', 'inworld-voices-design'];

/** 时长由提示词控制的“音频生成”模型（如 seed-audio-1.0）：会生成音乐/音效，不适合拿来做音色样本。 */
function isPromptControlledAudioTool(tool) {
  const modelName = String(tool?.modelName || '');
  if (/^seed-tts|qwen|inworld/i.test(modelName)) return false;
  return /^seed-audio/i.test(modelName)
    || /时长.*提示词|总时长/.test(String(tool?.userInputSchema?.prompt?.description || ''));
}

/** 从工具列表里选音频（t2a）模型：项目默认 → 已知可用 → 第一个 t2a；音色样本优先真正的 TTS（人声）模型。 */
export function findVoiceTool(tools, metadata) {
  const all = (Array.isArray(tools) ? tools : []).filter((tool) => (Array.isArray(tool?.tags) ? tool.tags : []).includes('t2a'));
  const ttsOnly = all.filter((tool) => !isPromptControlledAudioTool(tool));
  const list = ttsOnly.length ? ttsOnly : all;
  if (!list.length) return null;
  const meta = metadata && typeof metadata === 'object' ? metadata : {};
  const refs = [meta.defaultVoiceModel, meta.voiceModelSlug].map((value) => String(value || '').trim()).filter(Boolean);
  for (const ref of refs) {
    const hit = list.find((tool) => [tool.id, tool.slug, tool.modelName, tool.name].some((value) => String(value || '').trim() === ref));
    if (hit) return hit;
  }
  for (const modelName of VOICE_TOOL_PREFERENCE) {
    const hit = list.find((tool) => String(tool.modelName || '') === modelName);
    if (hit) return hit;
  }
  return list[0];
}

async function doubaoSpeakers(base, token, modelName) {
  const path = modelName === 'seed-tts-3.0' ? '/api/v1/data/doubao/ttslib/v3' : '/api/v1/data/doubao/ttslib';
  const r = await httpJson(`${base}${path}`, { token }).catch(() => null);
  const speakers = r?.json?.Result?.Speakers || r?.json?.data?.Speakers || [];
  return (Array.isArray(speakers) ? speakers : []).filter((speaker) => {
    const resource = String(speaker?.ResourceID || '');
    return !resource || resource === modelName;
  });
}

// 角色特征 → 音色描述里常见的词（只做加分，不改变性别/年龄/语言的优先级）。
const VOICE_TRAIT_HINTS = [
  { when: /温柔|温顺|和善|体贴/, words: ['温柔', '治愈', '温润', '暖心'] },
  { when: /怯懦|胆小|内向|害羞|腼腆/, words: ['腼腆', '温柔', '轻声', '柔和', '安静'] },
  { when: /憨厚|老实|朴实|木讷|忠厚/, words: ['憨厚', '朴实', '真诚', '邻家', '亲切', '清爽', '干净'] },
  { when: /沉稳|冷静|稳重|内敛/, words: ['沉稳', '稳重', '理性', '沉静'] },
  { when: /活泼|开朗|阳光|元气/, words: ['阳光', '活泼', '元气', '开朗', '朝气', '爽朗'] },
  { when: /成熟|干练|强势/, words: ['成熟', '干练', '理性', '大气'] },
  { when: /沧桑|苍老|老成|年长/, words: ['沧桑', '低沉', '沙哑', '厚重'] },
  { when: /阴狠|阴险|凶悍|狠毒|反派/, words: ['阴冷', '低沉', '沙哑', '压迫', '冷酷'] },
  { when: /贵气|皇帝|王爷|公主|皇后|宫廷/, words: ['贵气', '大气', '端庄', '尊贵', '宫廷'] },
  { when: /知性|书卷|文雅/, words: ['知性', '儒雅', '书卷', '温润'] },
  { when: /少年|少女|青春|稚气|年轻|年纪最小/, words: ['少年', '少女', '青涩', '清爽', '元气', '朝气'] },
  { when: /磁性|低沉|浑厚/, words: ['磁性', '低沉', '浑厚'] },
];

/** 按角色性别/年龄挑一个中文音色（Doubao 音色库）；优先中文音色，没有才退回其他语言。 */
export function pickDoubaoSpeaker(speakers, character) {
  // “男性/女性”按“男/女”匹配；“男女皆有/不限”不限定性别。
  const gender = /^\s*(男(?!女)|女)/.exec(String(character?.gender || ''))?.[1] || '';
  const bands = characterAgeBands(character?.age);
  const ageRange = characterAgeRange(character?.age);
  // 用角色特征（性格/身份/描述）挑更贴合的预置音色，例如“老实木讷的年轻雇工”优先选邻家/少年感男声。
  const traitText = [character?.personality, character?.role, character?.identity, character?.occupation, character?.appearance]
    .filter(Boolean).join(' ');
  const traitWords = [...new Set(VOICE_TRAIT_HINTS.filter((hint) => hint.when.test(traitText)).flatMap((hint) => hint.words))];
  const harsh = /阴狠|阴险|凶悍|狠毒|反派|霸道|强势|威严|帝王|霸气/.test(traitText);
  const scored = (Array.isArray(speakers) ? speakers : []).map((speaker) => {
    const languages = (Array.isArray(speaker?.Languages) ? speaker.Languages : []).map((item) => String(item?.Language || '').toLowerCase());
    const zh = languages.length === 0 ? 1 : languages.some((lang) => lang.startsWith('zh')) ? 1 : 0;
    const speakerGender = String(speaker?.Gender || '');
    const genderScore = !gender || !speakerGender ? 0 : speakerGender.includes(gender) ? 2 : -1;
    const speakerAge = String(speaker?.Age || '');
    const ageScore = bands.length && speakerAge && bands.some((band) => speakerAge.includes(band)) ? 1 : 0;
    const description = String(speaker?.Description || '');
    const speakerText = `${speaker?.Name || ''} ${description}`;
    const traitScore = traitWords.reduce((n, word) => n + (speakerText.includes(word) ? 1 : 0), 0);
    // 普通角色不选“霸总/悬疑/搞怪”这类特殊声线，偏向自然日常的；太年轻/太老的声线按年龄避开。
    let styleScore = 0;
    if (!harsh && /霸总|傲娇|强势|压迫|霸气|帝王|威严|悬疑|阴冷|反派|搞怪|卡通/.test(description)) styleScore -= 2;
    if (/自然|日常|生活化|亲切|温和|平和/.test(description)) styleScore += 1;
    if (ageRange && ageRange[0] >= 28 && /少年|少女|童声|萝莉|正太|萌/.test(description)) styleScore -= 4;
    if (ageRange && ageRange[1] <= 25 && /大叔|沧桑|老年|老成|中年/.test(description)) styleScore -= 2;
    // 性别/年龄是硬偏好，优先于性格特质加分。
    const genderWeight = genderScore === 2 ? 100 : genderScore === -1 ? -100 : 0;
    return { speaker, score: genderWeight + ageScore * 10 + zh + traitScore + styleScore, zh };
  }).filter((item) => item.speaker?.VoiceType);
  // 带外语发音的预置音色不用于中文角色（同性别/年龄的中文音色有很多时直接排除）。
  const native = scored.filter((item) => !/法语|美式|英语|英式|日语|韩语|粤语|外语|外文/.test(String(item.speaker?.Description || '')));
  const usable = native.length ? native : scored;
  const chinese = usable.filter((item) => item.zh);
  const pool = chinese.length ? chinese : usable;
  pool.sort((a, b) => b.score - a.score);
  return pool[0]?.speaker || null;
}

/** 解析项目「音色」文件夹，让生成的音色样本也进入「我的音色文件」。 */
async function resolveVoiceUploadFolder(base, token, metadata, projectId = '', canvasProjectIdArg = 0) {
  let meta = metadata && typeof metadata === 'object' ? metadata : {};
  let canvasProjectId = Number(canvasProjectIdArg || meta.canvasProjectId || 0) || 0;
  if (!canvasProjectId && projectId) {
    const detail = await httpJson(`${base}/api/v1/story-projects/${projectId}`, { token }).catch(() => null);
    meta = detail?.json?.data?.metadata || meta;
    canvasProjectId = Number(meta.canvasProjectId || 0) || 0;
  }
  if (!canvasProjectId) return { canvasProjectId: 0, folderId: 0 };
  const r = await httpJson(`${base}/api/v1/user-files/folders?parent_id=all&canvasProjectId=${canvasProjectId}`, { token }).catch(() => null);
  const folders = Array.isArray(r?.json?.data) ? r.json.data : (r?.json?.data?.items || []);
  const voice = folders.find((folder) => String(folder?.folder_scope || '') === 'canvas'
    && Number(folder?.canvas_project_id) === canvasProjectId
    && String(folder?.folder_key || '') === 'voice'
    && !folder?.is_deleted);
  return { canvasProjectId, folderId: Number(voice?.id || 0) || 0 };
}

/**
 * 生成音色：用音频模型给角色生成一段音色样本（同一套 story-assets/generate-batch 任务），
 * 完成后取产物 userFile 并绑定到角色（story-user-file:<id>）。
 */
export async function generateAssetVoice({
  base,
  token,
  asset,
  projectId = '',
  canvasProjectId = 0,
  metadata,
  tools,
  sampleText = '',
  intervalMs = 3000,
  maxRounds = 30,
  trimSample = trimVoiceSample,
} = {}) {
  const tool = findVoiceTool(tools, metadata);
  if (!tool) return { ok: false, error: '没有可用的音频模型（t2a）' };
  const character = characterProfile(asset);
  const modelName = String(tool.modelName || '');
  const voiceFolder = await resolveVoiceUploadFolder(base, token, metadata, projectId, canvasProjectId);
  // 平台音频任务回写 bug：会把 audio 产物写进 referenceImageUrl / referenceUserFileId / metadata.taskId+resultFile。
  // 生成前先拍下主图与 metadata 快照，任务完成后发现主图被音频覆盖就自动还原。
  const originalMain = {
    referenceImageUrl: asset?.referenceImageUrl ?? null,
    referenceUserFileId: asset?.referenceUserFileId ?? null,
    metadata: asset?.metadata && typeof asset.metadata === 'object' ? JSON.parse(JSON.stringify(asset.metadata)) : null,
  };
  const normalizeRefUrl = (value) => {
    const raw = String(value || '').trim();
    if (!raw) return null;
    if (/^https?:\/\//i.test(raw)) {
      try {
        const path = decodeURIComponent(new URL(raw).pathname).replace(/^\/+/, '');
        const at = path.indexOf('private/');
        if (at >= 0) return path.slice(at);
      } catch { /* keep raw */ }
    }
    return raw;
  };
  // 样本朗读文本：默认模板 + 字数不足自动补长，避免模型读出一两秒的过短样本；语音模型没有时长参数，靠文本长度和产物裁剪控制。
  const text = ensureVoiceSampleText(sampleText, character.name || '这个角色');
  // 像 seed-audio 这类“音频生成”模型的时长由提示词控制（schema 要求写明“总时长不超过 X 秒”），
  // 只给朗读文本时模型偶尔只出一两秒；把时长要求写在最前面，且不再附带 TTS 专用的 previewText。
  const promptControlsDuration = /^seed-audio/i.test(modelName) || /时长.*提示词|总时长/.test(String(tool?.userInputSchema?.prompt?.description || ''));
  const voiceTraits = [
    character.gender && `性别：${character.gender}`,
    character.age && `年龄：${character.age}`,
    character.identity && `身份：${character.identity}`,
    character.occupation && `职业：${character.occupation}`,
    character.role && `角色：${character.role}`,
    character.personality && `性格：${character.personality}`,
  ].filter(Boolean).join('；');
  const promptText = promptControlsDuration
    ? `请用符合角色特征的真人说话声音（${voiceTraits || `角色：${character.name || '这个角色'}`}）自然朗读下面这段自我介绍，只要纯人声说话，不要音乐、不要唱歌、不要音效、不要背景音乐；总时长约 7 秒（不少于 5 秒，不超过 10 秒）：\n${text}`
    : text;
  const userInput = { prompt: promptText, format: 'mp3', enable_subtitle: false };
  if (/^seed-tts/.test(modelName)) {
    const speakers = await doubaoSpeakers(base, token, modelName);
    const speaker = pickDoubaoSpeaker(speakers, character);
    if (!speaker) return { ok: false, error: `音色库（${modelName}）里没有匹配的预置音色` };
    userInput.speaker = String(speaker.VoiceType);
  } else if (/qwen/i.test(modelName)) {
    userInput.voice = 'Cherry';
    userInput.instructions = `用${[character.gender, character.age, character.personality].filter(Boolean).join('、') || '自然'}的声音朗读`;
    userInput.language_type = 'Chinese';
  } else if (!promptControlsDuration) {
    userInput.languageCode = 'zh';
    userInput.previewText = text;
  }
  const body = {
    targetType: 'asset',
    assetType: 'character',
    assetIds: [asset.id],
    targetScope: 'selected',
    ...(Number(canvasProjectId || 0) ? { canvasProjectId: Number(canvasProjectId) } : {}),
    ...(projectId ? { storyProjectId: String(projectId) } : {}),
    generationTaskConfig: {
      serviceId: tool.serviceId,
      promptResourceId: tool.id,
      title: pluginTaskTitle('Story asset generation'),
      taskType: 'audio',
      promptField: 'prompt',
      userInput,
      finalParameters: {
        source: 'story_workbench',
        assetType: 'character',
        outputType: 'audio',
        modelId: tool.id,
        promptResourceId: tool.id,
        modelSlug: tool.slug || '',
        model: modelName,
        modelName,
        serviceConfigModel: modelName,
      },
    },
  };
  const submit = await submitAssetGenerateBatch(base, token, projectId, body);
  const taskId = String(submit.json?.data?.items?.[0]?.taskId || '');
  if (!taskId) {
    return { ok: false, error: `音频任务提交失败（HTTP ${submit.status}）：${String(submit.text || '').slice(0, 160)}` };
  }
  const { waitTaskStatuses } = await import('./client.js');
  const statuses = await waitTaskStatuses(base, token, [taskId], { intervalMs, maxRounds });
  const status = String(statuses.get(taskId) || '');
  if (status !== 'completed') {
    const task = await httpJson(`${base}/api/v1/tasks/${taskId}`, { token }).catch(() => null);
    const reason = String(task?.json?.data?.errorMessage || status || '未知错误');
    return { ok: false, taskId, error: `生成失败：${reason}` };
  }
  // 生成的音频会登记成 user file；用任务结果里的 objectKey 精确匹配（objectKey 不一定带任务 id）。
  const task = await httpJson(`${base}/api/v1/tasks/${taskId}`, { token }).catch(() => null);
  const urls = Array.isArray(task?.json?.data?.resultUrls) ? task.json.data.resultUrls : [];
  const isAudioResult = (item) => /\.(mp3|wav|m4a|aac|ogg|flac)$/i.test(voiceMediaObjectKey(item)) || /^audio\//i.test(String(item?.s3Info?.file_type || ''));
  const audioItem = urls.find(isAudioResult);
  const audioKey = voiceMediaObjectKey(audioItem);
  const subtitleKeys = urls.map((item) => voiceMediaObjectKey(item)).filter((key) => /\.srt$/i.test(key));
  const restoreMainIfAudioOverwrite = async () => {
    try {
      const freshRes = await httpJson(`${base}/api/v1/story-assets/${asset.id}`, { token });
      const fresh = freshRes?.json?.data;
      if (!fresh) return { checked: false, restored: false };
      const currentUrl = String(fresh.referenceImageUrl || '').trim();
      const rawOrigUrl = String(originalMain.referenceImageUrl || '').trim();
      const origWasAudio = /\.(mp3|wav|m4a|aac|ogg|flac)(?:[?#]|$)/i.test(rawOrigUrl) || /(?:^|\/)audio_[^/]+_[a-z0-9]+(?:\?|$)/i.test(rawOrigUrl);
      // 若生成前主图就已是音频（旧 bug 遗留脏数据），不要把它当“原主图”再写回去。
      // 此时优先退回资产仍在用的造型图（非候选、图片文件），找不到才留空——避免自愈后主图“消失”。
      const origUrl = origWasAudio ? null : normalizeRefUrl(originalMain.referenceImageUrl);
      // 生成前主图为空（旧版本自愈时已被清空、或本来就没主图）也走造型图兜底，避免这次自愈又把主图留空。
      const needsVariantFallback = origWasAudio || !origUrl;
      let fallbackImage = null;
      if (needsVariantFallback) {
        try {
          const vres = await httpJson(`${base}/api/v1/story-assets/${asset.id}/variants?page=1&limit=100`, { token });
          const variants = vres?.json?.data?.items || [];
          const pick = variants.find((v) => {
            const type = String(v?.variantType || '').toLowerCase();
            const url = String(v?.imageUrl || '').trim();
            return url && !/candidate$/.test(type) && !/\.(mp3|wav|m4a|aac|ogg|flac)(?:[?#]|$)/i.test(url);
          });
          if (pick) {
            fallbackImage = {
              url: normalizeRefUrl(pick.imageUrl) || String(pick.imageUrl).trim(),
              fileId: pick.userFileId ?? null,
            };
          }
        } catch { fallbackImage = null; }
      }
      const currentKey = normalizeRefUrl(currentUrl) || '';
      const audioBase = audioKey ? audioKey.split('/').pop() : '';
      const looksAudio = /\.(mp3|wav|m4a|aac|ogg|flac)(?:[?#]|$)/i.test(currentUrl)
        || /(?:^|\/)audio_[^/]+_[a-z0-9]+(?:\?|$)/i.test(currentUrl)
        || (!!audioBase && currentUrl.includes(audioBase))
        || (!!audioKey && currentKey === audioKey);
      const currentFileId = fresh.referenceUserFileId ?? null;
      const origFileId = origWasAudio ? null : (originalMain.referenceUserFileId ?? null);
      const targetUrl = needsVariantFallback ? (fallbackImage?.url ?? null) : origUrl;
      const targetFileId = needsVariantFallback ? (fallbackImage?.fileId ?? null) : origFileId;
      const mainChanged = (currentKey !== (targetUrl || '')) || (String(currentFileId ?? '') !== String(targetFileId ?? ''));
      if (!looksAudio || !mainChanged) return { checked: true, restored: false };
      const body = { referenceImageUrl: targetUrl, referenceUserFileId: targetFileId };
      if (originalMain.metadata !== null && !origWasAudio) body.metadata = originalMain.metadata;
      let put = await httpJson(`${base}/api/v1/story-assets/${asset.id}`, { method: 'PUT', token, body });
      // 某些平台版本 PUT 不接受 metadata：失败时退回只还原主图字段，优先保住主图。
      if (!(put.status >= 200 && put.status < 300) && body.metadata) {
        delete body.metadata;
        put = await httpJson(`${base}/api/v1/story-assets/${asset.id}`, { method: 'PUT', token, body });
      }
      const ok = put.status >= 200 && put.status < 300;
      return { checked: true, restored: ok, status: put.status };
    } catch {
      return { checked: false, restored: false };
    }
  };
  // 任务完成→平台可能已把主图写成音频：先尝试还原一次（失败也不影响绑定，绑定后再补一次）
  let mainRestore = await restoreMainIfAudioOverwrite();
  // 音频文件可能排在大量图片之后：用 file_type=audio 单独查音频（旧的只查最近 50 条会漏）；
  // 新音频模型（如 seed-audio-1.0）的产物只出现在任务 resultUrls、不自动登记 user-files，此时下载产物再走上传登记。
  const audioFiles = await httpJson(`${base}/api/v1/user-files?limit=100&file_type=audio`, { token }).catch(() => null);
  const audioItems = audioFiles?.json?.data?.items || audioFiles?.json?.data || [];
  const recentFiles = await httpJson(`${base}/api/v1/user-files?limit=50`, { token }).catch(() => null);
  const items = recentFiles?.json?.data?.items || recentFiles?.json?.data || [];
  let audio = audioItems.find((file) => String(file?.r2_object_key || '').trim() === audioKey)
    || items.find((file) => String(file?.r2_object_key || '').trim() === audioKey)
    || items.find((file) => /\.mp3$/i.test(String(file?.r2_object_key || '')) && String(file?.r2_object_key || '').includes(taskId));
  let importNote = '';
  if (!audio && audioItem) {
    const resultUrl = String(audioItem.url || audioItem.s3Info?.r2_url || '').trim();
    const dl = resultUrl ? await fetch(resultUrl).catch(() => null) : null;
    if (dl?.ok) {
      const bytes = Buffer.from(await dl.arrayBuffer());
      const extMatch = /\.(mp3|wav|m4a|aac|ogg|flac)$/i.exec(audioKey || resultUrl.split('?')[0]);
      const ext = (extMatch?.[1] || 'mp3').toLowerCase();
      const mime = ext === 'wav' ? 'audio/wav' : ext === 'm4a' ? 'audio/mp4' : ext === 'aac' ? 'audio/aac' : ext === 'ogg' ? 'audio/ogg' : ext === 'flac' ? 'audio/flac' : 'audio/mpeg';
      const uploaded = await uploadVoiceFile(base, token, {
        bytes, filename: `voice-${taskId}.${ext}`, mimeType: mime,
        canvasProjectId: voiceFolder.canvasProjectId, folderId: voiceFolder.folderId,
      });
      if (uploaded.ok) audio = { id: uploaded.fileId, r2_object_key: audioKey };
      else importNote = `：${uploaded.error || '登记音频失败'}`;
    } else if (resultUrl) importNote = '：下载生成的音频失败';
  }
  if (!audio) {
    // 找不到音频也要再复查一次主图（防止回写晚于第一次检查）
    const finalCheck = await restoreMainIfAudioOverwrite();
    return { ok: false, taskId, error: `任务完成但没找到生成的音频文件${importNote}`, ...(mainRestore?.restored || finalCheck?.restored ? { mainImageRestored: true } : {}) };
  }
  const subtitle = items.find((file) => subtitleKeys.includes(String(file?.r2_object_key || '').trim()) || (String(file?.r2_object_key || '').includes(taskId) && /\.srt$/i.test(String(file?.r2_object_key || ''))));
  // 字幕只是生成的副产品，绑定前后都不需要它。
  if (subtitle?.id) await httpJson(`${base}/api/v1/user-files/${subtitle.id}`, { token, method: 'DELETE' }).catch(() => null);
  // 平台是按资产描述整段朗读的，产物可能十几到几十秒；超过 10 秒（或时长未知）就裁成前 10 秒样本（失败就退回原文件）。
  const durationSec = Number(audioItem?.mediaInfo?.duration || task?.json?.data?.resultData?.mediaInfo?.duration || 0) || 0;
  let boundFileId = audio.id;
  let trimmed = null;
  if (!durationSec || durationSec > VOICE_SAMPLE_MAX_SEC + 0.05) {
    try {
      trimmed = await trimSample(base, token, audio.id, VOICE_SAMPLE_MAX_SEC, voiceFolder);
    } catch {
      trimmed = null;
    }
  }
  if (trimmed?.fileId) boundFileId = trimmed.fileId;
  const voiceName = `${character.name || '角色'} AI 音色`;
  const bind = await bindAssetVoice(base, token, asset.id, { voice: `story-user-file:${boundFileId}`, voiceName, voiceFileId: boundFileId });
  if (!bind.ok) {
    if (trimmed?.fileId) await httpJson(`${base}/api/v1/user-files/${trimmed.fileId}`, { token, method: 'DELETE' }).catch(() => null);
    return { ok: false, taskId, fileId: audio.id, error: `已生成音频但绑定失败（HTTP ${bind.status}）` };
  }
  if (trimmed?.fileId) {
    // 已绑定裁剪后的样本，原始长音频不留。
    await httpJson(`${base}/api/v1/user-files/${audio.id}`, { token, method: 'DELETE' }).catch(() => null);
  }
  // 绑定完成后复查一次主图（防止回写晚于第一次检查）
  const mainRestoreFinal = await restoreMainIfAudioOverwrite();
  const mainImageRestored = Boolean(mainRestore?.restored || mainRestoreFinal?.restored);
  // 只有最终仍未还原成功才告警（第一次失败、第二次成功不算失败）
  const failedRestore = mainImageRestored ? null : ([mainRestoreFinal, mainRestore].find((item) => item?.checked && !item?.restored && item?.status) || null);
  const mainImageWarning = failedRestore ? `角色主图疑似被音频结果覆盖，自动还原失败（HTTP ${failedRestore.status}），请在故事台检查主图` : '';
  const finalDurationSec = Number(trimmed?.fileId ? trimmed.durationSec : durationSec) || 0;
  const durationWarning = finalDurationSec > 0 && finalDurationSec < VOICE_SAMPLE_MIN_SEC
    ? `音色样本只有 ${finalDurationSec.toFixed(1)} 秒（偏短，目标 ${VOICE_SAMPLE_MIN_SEC}~${VOICE_SAMPLE_MAX_SEC} 秒），建议重新生成或换音频模型`
    : (finalDurationSec > VOICE_SAMPLE_MAX_SEC + 0.5
      ? `音色样本 ${finalDurationSec.toFixed(1)} 秒，超过 ${VOICE_SAMPLE_MAX_SEC} 秒上限（自动裁剪未生效，已保留原音频），建议重新生成`
      : '');
  const warning = [mainImageWarning, durationWarning].filter(Boolean).join('；');
  return { ok: true, taskId, fileId: boundFileId, voiceName, modelName, durationSec: trimmed?.fileId ? trimmed.durationSec : durationSec, ...(mainImageRestored ? { mainImageRestored: true } : {}), ...(warning ? { warning } : {}) };
}

/** 任务产物里取 objectKey：优先 s3Info，其次从签名 URL 的路径反推（兼容平台返回结构变化）。 */
export function voiceMediaObjectKey(item) {
  const direct = String(item?.s3Info?.r2_object_key || item?.r2_object_key || item?.objectKey || '').trim();
  if (direct) return direct;
  const url = String(item?.url || item?.fileUrl || '').trim();
  if (!url) return '';
  try {
    const path = decodeURIComponent(new URL(url).pathname).replace(/^\/+/, '');
    const at = path.indexOf('private/');
    return at >= 0 ? path.slice(at) : '';
  } catch {
    return '';
  }
}

/** 把生成的音频裁成前 N 秒（默认 10 秒）并重新上传，返回 { fileId, durationSec }；任何一步失败返回 null。 */
async function trimVoiceSample(base, token, fileId, seconds = VOICE_SAMPLE_MAX_SEC, folder = {}) {
  const signed = await signedUserFileUrl(base, token, fileId);
  if (!signed) return null;
  const res = await fetch(signed).catch(() => null);
  if (!res?.ok) return null;
  const bytes = Buffer.from(await res.arrayBuffer());
  if (!bytes.length) return null;
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { writeFileSync, readFileSync, rmSync } = await import('node:fs');
  const { runFfmpeg, probeDurationSec } = await import('../media/ffmpeg.js');
  const tag = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const input = join(tmpdir(), `voice-${tag}.mp3`);
  const output = join(tmpdir(), `voice-${tag}-cut.mp3`);
  try {
    writeFileSync(input, bytes);
    runFfmpeg(['-y', '-hide_banner', '-loglevel', 'error', '-i', input, '-t', String(seconds), '-ac', '1', '-ar', '44100', '-b:a', '96k', output], 60000);
    const cut = readFileSync(output);
    if (!cut.length) return null;
    const uploaded = await uploadVoiceFile(base, token, {
      bytes: cut, filename: 'voice-sample.mp3', mimeType: 'audio/mpeg',
      canvasProjectId: Number(folder.canvasProjectId || 0), folderId: Number(folder.folderId || 0),
    });
    if (!uploaded.ok) return null;
    // 以裁剪后的真实时长回报（原片比上限短时 -t 不会补长）。
    const probed = Number(probeDurationSec(output));
    const actualSec = Number.isFinite(probed) && probed > 0 ? Math.round(probed * 10) / 10 : seconds;
    return { fileId: uploaded.fileId, durationSec: actualSec };
  } catch {
    return null;
  } finally {
    try { rmSync(input, { force: true }); } catch { /* 清理失败忽略 */ }
    try { rmSync(output, { force: true }); } catch { /* 清理失败忽略 */ }
  }
}
export async function uploadVoiceFile(base, token, { bytes, filename = 'voice.mp3', mimeType = 'audio/mpeg', canvasProjectId = 0, folderId = 0 } = {}) {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  if (!buffer.length) return { ok: false, error: '音频内容为空' };
  const name = String(filename || 'voice.mp3').replace(/[\\/\r\n\t]+/g, '_').slice(0, 120);
  const projectId = Number(canvasProjectId || 0) || 0;
  const targetFolder = Number(folderId || 0) || 0;
  const presign = await httpJson(`${base}/api/v1/user-files/upload`, {
    method: 'POST',
    token,
    body: {
      filename: name,
      sourceType: 'upload',
      size: buffer.length,
      mimeType,
      ...(projectId ? { canvasProjectId: projectId } : {}),
      ...(targetFolder ? { folderId: targetFolder } : {}),
    },
  });
  const json = presign.json || {};
  const uploadUrl = typeof json.data === 'string' ? json.data : String(json.data?.uploadUrl || json.data?.presignedUrl || '');
  const objectKey = String(json.objectKey || json.filepath || json.data?.objectKey || '');
  if (!presign.ok || !json.success || !uploadUrl || !objectKey) {
    return { ok: false, error: String(json.message || json.error?.message || `获取上传地址失败（HTTP ${presign.status}）`).slice(0, 200) };
  }
  let put;
  try {
    put = await fetch(uploadUrl, { method: 'PUT', headers: { 'Content-Type': mimeType }, body: buffer });
  } catch (error) {
    return { ok: false, error: `上传音频失败：${String(error?.message || error).slice(0, 160)}` };
  }
  if (!put.ok) return { ok: false, error: `上传音频失败（HTTP ${put.status}）` };
  const headers = { 'Content-Type': 'application/json' };
  const etag = put.headers.get('etag');
  if (etag) headers.etag = etag;
  const confirm = await httpJson(`${base}/api/v1/user-files/upload/confirm`, {
    method: 'POST',
    token,
    headers,
    body: {
      filename: name,
      sourceType: 'upload',
      size: buffer.length,
      mimeType,
      objectKey,
      ...(projectId ? { canvasProjectId: projectId } : {}),
      ...(targetFolder ? { folderId: targetFolder } : {}),
    },
  });
  const fileId = Number(confirm.json?.data?.id || 0) || 0;
  if (!confirm.ok || !confirm.json?.success || !fileId) {
    return { ok: false, error: String(confirm.json?.message || confirm.json?.error?.message || `登记音频失败（HTTP ${confirm.status}）`).slice(0, 200) };
  }
  return { ok: true, fileId, voice: `story-user-file:${fileId}`, voiceName: name.replace(/\.[^.]+$/, '') };
}

/** 资产预览页地址（Agent 提示用户去绑定音色时用）。 */
export function voicePreviewPath(runId) {
  return `/plugins/myreels-studio/preview/${encodeURIComponent(String(runId || ''))}/assets.html#voice`;
}

export async function unbindAssetVoice(base, token, assetId) {
  const r = await httpJson(`${base}/api/v1/story-assets/${assetId}/voice-binding`, { method: 'DELETE', token });
  return { ok: r.status >= 200 && r.status < 300, status: r.status, text: String(r.text || '').slice(0, 200) };
}

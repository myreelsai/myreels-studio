/**
 * 分镜提示词批量导出/导入的纯逻辑：文本格式、清单、解析、参考图绑定修复。
 *
 * 文本格式与故事台 WebUI 的单集导出兼容：
 *   === 分镜 No. 1 ===
 *   <分镜提示词正文>
 *
 * 多集批量导出时，在每个分镜前额外加一行 `=== 第 N 集 ===`。
 * 同一批次可以只编辑各分镜正文；标记行与头部说明不要改。
 */
import { createHash } from 'node:crypto';
import { isCandidateVariant } from './asset-select.js';

export const PROMPT_TRANSFER_MANIFEST_VERSION = 1;
export const PROMPT_TRANSFER_MANIFEST_KIND = 'myreels-shot-prompt-batch';
export const PROMPT_TRANSFER_FILE_VERSION = 2;

const SHOT_MARKER = /^===\s*分镜\s*No\.?\s*([1-9]\d*)\s*===[ \t]*$/;
const EPISODE_MARKER = /^===\s*(?:第\s*([1-9]\d*)\s*集|EP\s*([1-9]\d*))(?:\s*[·|｜:：-].*?)?\s*===[ \t]*$/i;
const TAG_SOURCE = String.raw`[（(]\s*[@＠]\s*([^|｜)）\r\n]+?)(?:\s*[|｜]\s*([^)）\r\n]+?))?\s*[)）]`;
const TAG_PATTERN = new RegExp(TAG_SOURCE, 'g');

const LABEL_BY_TYPE = {
  character: '角色',
  scene: '场景',
  item: '物品',
  creature: '生物',
  audio: '音频',
  character_voice: '音色',
};

export function assetTypeLabel(type) {
  const raw = String(type || '').trim();
  const key = raw.toLowerCase();
  if (LABEL_BY_TYPE[key]) return LABEL_BY_TYPE[key];
  if (LABEL_BY_TYPE[raw]) return LABEL_BY_TYPE[raw];
  if (raw === '角色' || raw === '人物') return '角色';
  if (raw === '场景') return '场景';
  if (raw === '物品' || raw === '道具') return '物品';
  if (raw === '生物') return '生物';
  return raw || '资产';
}

function normalizeName(value) {
  return String(value || '').replace(/\s+/g, '').replace(/[·・.。/／]/g, '').toLowerCase();
}

function normalizeAssetType(type) {
  const raw = String(type || '').trim();
  const key = raw.toLowerCase();
  if (key === 'character' || raw === '角色' || raw === '人物') return 'character';
  if (key === 'scene' || raw === '场景') return 'scene';
  if (key === 'item' || raw === '物品' || raw === '道具') return 'item';
  if (key === 'creature' || raw === '生物') return 'creature';
  return key || raw;
}

/** 多行文本统一换行并去掉首尾空行（与 WebUI 单集导入同口径）。 */
export function canonicalPromptText(value) {
  return String(value ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/^(?:[ \t]*\n)+/, '')
    .replace(/(?:\n[ \t]*)+$/, '');
}

/** 分镜提示词内容哈希（用于检测导出后被并发修改）。 */
export function promptHash(value) {
  return createHash('sha256').update(canonicalPromptText(value), 'utf8').digest('hex');
}

export function safeFileSegment(value, fallback = '项目', maxLength = 60) {
  const text = String(value ?? '')
    .replace(/[\\/:*?"<>|\r\n\t]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
  return text || fallback;
}

function safeHeaderText(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').replace(/===/g, '—').trim().slice(0, 80);
}

/**
 * 从故事台资产/变体数据建立可供优化参考和导入修复的目录。
 * 只收有名字的变体；候选项（name 为空）不参与绑定。
 */
export function buildPromptCatalog(assets, variantsByAsset) {
  const entries = [];
  for (const asset of assets || []) {
    let variants = [];
    if (variantsByAsset instanceof Map) variants = variantsByAsset.get(asset.id) || [];
    else if (variantsByAsset && typeof variantsByAsset === 'object') variants = variantsByAsset[asset.id] || [];
    for (const variant of variants || []) {
      // 历史抽卡候选/旧图快照不能作为分镜参考图绑定。
      if (isCandidateVariant(variant)) continue;
      const variantName = String(variant?.name || '').trim();
      if (!variantName) continue;
      entries.push({
        assetId: String(asset.id || ''),
        assetName: String(asset.name || ''),
        assetDisplayName: String(asset.displayName || asset.name || ''),
        assetType: normalizeAssetType(asset.assetType || asset.type || ''),
        assetAliases: (Array.isArray(asset.aliasNames) ? asset.aliasNames : []).map((x) => String(x || '').trim()).filter(Boolean),
        variantId: String(variant.id || ''),
        variantName,
        variantAliases: (Array.isArray(variant.aliasNames) ? variant.aliasNames : []).map((x) => String(x || '').trim()).filter(Boolean),
        variantType: String(variant.variantType || ''),
        hasImage: Boolean(variant.imageUrl || variant.userFileId),
      });
    }
  }
  return entries;
}

function canonicalTag(entry) {
  return `(@${entry.variantName} | ${entry.assetName})`;
}

function entryKey(entry) {
  return entry.variantId
    ? `id:${entry.variantId}`
    : `name:${entry.assetId || entry.assetName}::${normalizeName(entry.variantName)}`;
}

function assetKeyOf(entry) {
  return `asset:${entry.assetId || normalizeName(entry.assetName)}`;
}

function isContainerType(entry) {
  return entry.assetType === 'item' || entry.assetType === 'creature';
}

function isGenericContainerName(entry) {
  return ['物品', '生物'].includes(String(entry.assetName || '').trim());
}

function isContainerEntry(entry) {
  return isContainerType(entry) || isGenericContainerName(entry);
}

function buildCatalogIndex(catalog) {
  const entries = Array.isArray(catalog) ? catalog.filter(Boolean) : [];
  const byVariant = new Map();
  const byAsset = new Map();
  for (const entry of entries) {
    const variantAliases = [...new Set([
      entry.variantName,
      ...(entry.variantAliases || []),
      // 兼容只写造型短名（不带“资产名·”前缀）的旧标签/优化稿；同名短名由资产名消歧。
      variantShortName(entry),
    ].map((x) => String(x || '').trim()).filter(Boolean))];
    for (const alias of variantAliases) {
      const key = normalizeName(alias);
      if (!key) continue;
      const list = byVariant.get(key) || [];
      if (!list.some((item) => entryKey(item) === entryKey(entry))) list.push(entry);
      byVariant.set(key, list);
    }
    const akey = assetKeyOf(entry);
    let group = byAsset.get(akey);
    if (!group) {
      group = {
        assetId: entry.assetId,
        assetName: entry.assetName,
        assetDisplayName: entry.assetDisplayName,
        assetType: entry.assetType,
        aliases: new Set(),
        entries: [],
      };
      byAsset.set(akey, group);
    }
    for (const name of [entry.assetName, entry.assetDisplayName, ...(entry.assetAliases || [])]) {
      const trimmed = String(name || '').trim();
      if (trimmed) group.aliases.add(trimmed);
    }
    if (!group.entries.some((item) => entryKey(item) === entryKey(entry))) group.entries.push(entry);
  }
  return { entries, byVariant, byAsset };
}

function lookupAssetGroup(rawName, index) {
  const key = normalizeName(rawName);
  if (!key) return null;
  for (const group of index.byAsset.values()) {
    for (const alias of group.aliases) {
      if (normalizeName(alias) === key) return group;
    }
  }
  return null;
}

function lookupVariant(rawVariant, rawAsset, index) {
  const raw = String(rawVariant || '').trim();
  if (!raw) return { entries: [] };
  const keys = new Set([normalizeName(raw)]);
  // 兼容 WebUI 的「主体 / 变体」标签写法。
  if (/[\/／]/.test(raw)) keys.add(normalizeName(raw.replace(/[\/／]/g, '·')));
  let candidates = [];
  const seen = new Set();
  for (const key of keys) {
    for (const entry of index.byVariant.get(key) || []) {
      const id = entryKey(entry);
      if (seen.has(id)) continue;
      seen.add(id);
      candidates.push(entry);
    }
  }
  const assetText = String(rawAsset || '').trim();
  if (assetText && candidates.length > 1) {
    const assetKey = normalizeName(assetText);
    const filtered = candidates.filter((entry) => {
      const group = index.byAsset.get(assetKeyOf(entry));
      return [...(group?.aliases || [])].some((alias) => normalizeName(alias) === assetKey);
    });
    if (filtered.length) candidates = filtered;
  }
  if (candidates.length === 1) return { entry: candidates[0] };
  if (candidates.length > 1) {
    const withImage = candidates.filter((entry) => entry.hasImage);
    if (withImage.length === 1) return { entry: withImage[0] };
    return { ambiguous: candidates };
  }
  return { entries: [] };
}

function oldEntryForAsset(group, oldEntries) {
  if (!group || !Array.isArray(oldEntries) || isContainerEntry(group)) return null;
  return oldEntries.find((entry) => entry.hasImage && assetKeyOf(entry) === assetKeyOf(group)) || null;
}

function chooseEntryForAsset(group, index, oldEntries) {
  if (!group) return null;
  // 物品/生物资产是容器（如「物品」下有镰刀、铜钱、被褥…）：
  // 只写了容器名或写错变体名时不能任选其中一个，必须由变体名精确命中。
  if (isContainerEntry(group)) return null;
  if (!isContainerEntry(group)) {
    const old = oldEntryForAsset(group, oldEntries);
    if (old) return { entry: old };
  }
  const usable = group.entries.filter((entry) => entry.hasImage && !/candidate/i.test(String(entry.variantType || '')));
  if (usable.length === 1) return { entry: usable[0] };
  if (usable.length > 1) return { ambiguous: usable };
  const anyNamed = group.entries.filter((entry) => !/candidate/i.test(String(entry.variantType || '')));
  if (anyNamed.length) return { noImage: true };
  return null;
}

function resolveTagReference(rawVariant, rawAsset, index, oldEntries) {
  const variant = lookupVariant(rawVariant, rawAsset, index);
  if (variant.entry) {
    return {
      entry: variant.entry,
      status: variant.entry.hasImage ? 'ok' : 'variant-no-image',
    };
  }
  if (variant.ambiguous) {
    return { status: 'ambiguous-variant', candidates: variant.ambiguous };
  }
  let group = rawAsset ? lookupAssetGroup(rawAsset, index) : null;
  if (!group) group = lookupAssetGroup(rawVariant, index);
  if (group) {
    const rawKey = normalizeName(rawVariant);
    const assetKeys = new Set([group.assetName, group.assetDisplayName, ...group.aliases].map(normalizeName).filter(Boolean));
    const genericAssetReference = !rawKey || !String(rawAsset || '').trim() || rawKey === normalizeName(rawAsset) || assetKeys.has(rawKey);
    // 明确写了造型名却不存在时不能静默回退成当前旧造型（否则会把换装写成旧造型，错误绑定参考图）。
    if (!genericAssetReference) {
      const candidates = group.entries.filter((entry) => entry.hasImage && !/candidate/i.test(String(entry.variantType || '')));
      return {
        status: 'variant-not-found',
        candidates: candidates.length ? candidates : group.entries.filter((entry) => !/candidate/i.test(String(entry.variantType || ''))),
        group,
      };
    }
    const chosen = chooseEntryForAsset(group, index, oldEntries);
    if (chosen?.entry) {
      return {
        entry: chosen.entry,
        status: chosen.entry.hasImage ? 'ok' : 'variant-no-image',
      };
    }
    if (chosen?.ambiguous) return { status: 'ambiguous-asset', candidates: chosen.ambiguous, group };
    if (chosen?.noImage) return { status: 'asset-no-image', group };
  }
  return { status: 'missing' };
}

function parseTags(prompt) {
  const out = [];
  const text = String(prompt ?? '');
  const pattern = new RegExp(TAG_SOURCE, 'g');
  let match;
  while ((match = pattern.exec(text))) {
    out.push({
      raw: match[0],
      variant: String(match[1] || '').trim(),
      asset: String(match[2] || '').trim(),
      start: match.index,
    });
  }
  return out;
}

function dedupeEntries(entries) {
  const seen = new Set();
  const out = [];
  for (const entry of entries || []) {
    if (!entry) continue;
    const key = entryKey(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out;
}

function collectBindings(prompt, index, oldEntries) {
  const entries = [];
  const unresolved = [];
  for (const tag of parseTags(prompt)) {
    const resolved = resolveTagReference(tag.variant, tag.asset, index, oldEntries);
    if (resolved.entry) {
      entries.push(resolved.entry);
      if (resolved.status !== 'ok') {
        unresolved.push({
          raw: tag.raw,
          variant: tag.variant,
          asset: tag.asset,
          status: resolved.status,
          tag: canonicalTag(resolved.entry),
        });
      }
    } else if (resolved.status !== 'missing' || tag.asset) {
      unresolved.push({
        raw: tag.raw,
        variant: tag.variant,
        asset: tag.asset,
        status: resolved.status,
        candidates: (resolved.candidates || []).map(canonicalTag),
      });
    }
  }
  return { entries: dedupeEntries(entries), unresolved };
}

/**
 * 合并「旧提示词里的标签」与「分镜变体已绑定的参考图」：
 * - 旧提示词标签优先；
 * - 角色/场景按主体只保留一个变体；
 * - 物品/生物（同一容器下多个变体）全部保留。
 */
function mergeOldEntries(promptEntries, boundRefs, index, catalog) {
  const promptList = dedupeEntries(promptEntries || []);
  const catalogByKey = new Map((catalog || []).map((entry) => [entryKey(entry), entry]));
  const counts = new Map();
  const firstSeen = new Map();
  for (const raw of boundRefs || []) {
    if (!raw) continue;
    let entry = null;
    if (raw.assetId || raw.assetName || raw.variantId || raw.variantName || raw.name) {
      const byId = raw.variantId
        ? (catalog || []).find((item) => item.variantId === String(raw.variantId))
        : null;
      entry = byId
        || catalogByKey.get(entryKey({
          variantId: raw.variantId ? String(raw.variantId) : '',
          assetId: raw.assetId ? String(raw.assetId) : '',
          assetName: raw.assetName || raw.name || '',
          variantName: raw.variantName || raw.name || '',
        }))
        || null;
      if (!entry) {
        const resolved = resolveTagReference(raw.variantName || raw.name || '', raw.assetName || raw.name || '', index, []);
        entry = resolved.entry || null;
      }
    }
    if (!entry || !entry.hasImage) continue;
    const key = entryKey(entry);
    counts.set(key, (counts.get(key) || 0) + 1);
    if (!firstSeen.has(key)) firstSeen.set(key, entry);
  }
  const merged = [...promptList];
  const promptKeys = new Set(promptList.map(entryKey));
  const promptAssetKeys = new Set(promptList.map(assetKeyOf));
  // 非容器资产：旧提示词已有该主体绑定时不再用变体快照补另一个造型。
  const byAssetNonContainer = new Map();
  for (const entry of firstSeen.values()) {
    if (isContainerEntry(entry)) {
      if (!promptKeys.has(entryKey(entry))) merged.push(entry);
      continue;
    }
    const akey = assetKeyOf(entry);
    if (promptAssetKeys.has(akey)) continue;
    const prev = byAssetNonContainer.get(akey);
    if (!prev || counts.get(entryKey(entry)) > counts.get(entryKey(prev))) byAssetNonContainer.set(akey, entry);
  }
  for (const entry of byAssetNonContainer.values()) {
    if (!promptKeys.has(entryKey(entry))) merged.push(entry);
  }
  return dedupeEntries(merged);
}

function mentionText(text, name) {
  const needle = String(name || '').trim();
  if (needle.length < 2) return false;
  return String(text || '').toLowerCase().includes(needle.toLowerCase());
}

/**
 * 只保留「画面里真正会出现」的描述文本用于补绑判断：
 * 去掉已有参考标签、台词（大括号/引号内容）、音效行和整个负面提示词段。
 * 这样台词里提到的名字、音效里的道具不会把无关参考图绑进分镜。
 */
function visualMentionText(prompt) {
  return String(prompt || '')
    .replace(TAG_PATTERN, ' ')
    .replace(/\{[^{}]*\}/g, ' ')
    .replace(/｛[^｛｝]*｝/g, ' ')
    .replace(/“[^”]*”/g, ' ')
    .replace(/"[^"]*"/g, ' ')
    .replace(/「[^」]*」/g, ' ')
    // 画外音/内心独白/OS 只是声音出场，不代表画内需要角色参考图。
    .replace(/[^。；;！？!?\n]*(?:画外|内心独白|\bOS\b)[^。；;！？!?\n]*[。；;！？!?]?/gi, ' ')
    .replace(/^[ \t]*音效[：:].*$/gm, ' ')
    .replace(/【负面提示词】[\s\S]*$/, ' ');
}

function variantShortName(entry) {
  const full = String(entry.variantName || '');
  const parts = full.split(/\s*[·・]\s*/).filter(Boolean);
  if (parts.length < 2) return '';
  const short = parts[parts.length - 1];
  return short.length >= 2 ? short : '';
}

function asciiTagPunctuation(raw) {
  const text = String(raw || '');
  if (!text) return text;
  let next = text;
  if (next.startsWith('（')) next = `(${next.slice(1)}`;
  if (next.endsWith('）')) next = `${next.slice(0, -1)})`;
  return next.replace(/＠/g, '@').replace(/｜/g, '|').replace(/（/g, '(').replace(/）/g, ')');
}

/** 资产正名/显示名（不含泛化别名）是否出现在画面描述里。 */
function canonicalAssetMentioned(group, text) {
  const names = [...new Set([group.assetName, group.assetDisplayName].filter(Boolean))];
  return names.some((name) => mentionText(text, name));
}

/**
 * 导入前修复单条分镜提示词的参考图绑定：
 * 1. 把已有的 (@变体 | 资产)（含全角括号、省略资产名、别名、WebUI 的「主体 / 变体」写法）
 *    规范成故事台/插件都能编译的 (@实际变体名 | 实际资产名)。
 * 2. 补回旧提示词中缺失的参考标签；旧提示词的标签优先，变体 usedAssets 只用于补缺。
 * 3. 新提示词正文明确提到、但尚未绑定的有图资产，按目录补上标签；
 *    同一角色/场景有多个变体又无法判断时只报告候选，不猜一个变体。
 *
 * 只改参考图标签/补标签块，不改正文、台词、剧情。
 */
export function repairPromptReferences({
  incomingPrompt,
  currentPrompt = '',
  catalog = [],
  boundRefs = [],
  restoreMissing = true,
  bindMentions = true,
} = {}) {
  const index = buildCatalogIndex(catalog);
  const canonicalIncoming = canonicalPromptText(incomingPrompt);
  const canonicalCurrent = canonicalPromptText(currentPrompt);
  const oldPromptBindings = collectBindings(canonicalCurrent, index, []);
  const oldEntries = mergeOldEntries(oldPromptBindings.entries, boundRefs, index, catalog);

  const normalized = [];
  const unresolved = [];
  const resolvedBindings = [];
  const replaced = canonicalIncoming.replace(TAG_PATTERN, (raw, variantRaw, assetRaw) => {
    const variant = String(variantRaw || '').trim();
    const asset = String(assetRaw || '').trim();
    const resolved = resolveTagReference(variant, asset, index, oldEntries);
    if (resolved.entry) {
      resolvedBindings.push(resolved.entry);
      const next = canonicalTag(resolved.entry);
      if (next !== raw) normalized.push({ from: raw, to: next });
      if (resolved.status !== 'ok') {
        unresolved.push({ raw, status: resolved.status, tag: next });
      }
      return next;
    }
    const ascii = asciiTagPunctuation(raw);
    if (ascii !== raw) normalized.push({ from: raw, to: ascii });
    unresolved.push({
      raw,
      status: resolved.status || 'missing',
      candidates: (resolved.candidates || []).map(canonicalTag),
    });
    return ascii;
  });

  const bound = dedupeEntries([...resolvedBindings, ...collectBindings(replaced, index, oldEntries).entries].filter((entry) => entry.hasImage));
  const additions = [];
  const keys = new Set(bound.map(entryKey));
  const boundAssets = new Set(bound.filter((entry) => !isContainerEntry(entry)).map(assetKeyOf));
  const plain = visualMentionText(replaced);
  const boundNonContainers = bound.filter((entry) => !isContainerEntry(entry));
  const hasExplicitBoundCharacters = boundNonContainers.some((entry) => normalizeAssetType(entry.assetType) === 'character');
  const hasExplicitBoundScenes = boundNonContainers.some((entry) => normalizeAssetType(entry.assetType) === 'scene');
  const hasExplicitBoundContainers = bound.some((entry) => isContainerEntry(entry));
  const catalogGroups = [...index.byAsset.values()];
  const oldCharacterAssetKeys = new Set(oldEntries
    .filter((entry) => !isContainerEntry(entry) && normalizeAssetType(entry.assetType) === 'character')
    .map(assetKeyOf));
  const oldContainerKeys = new Set(oldEntries.filter(isContainerEntry).map(entryKey));
  // 只有正文明确提到“旧绑定之外的新角色/新物品”时，才把旧列表当作已被优化稿替换；
  // 若提到的仍是旧角色/旧物品（只是漏了标签），保留原本的全量补回语义，避免漏掉仅在台词/代词中出现的旧角色。
  const newCharacterMentioned = catalogGroups.some((group) => (
    normalizeAssetType(group.assetType || group.entries[0]?.assetType) === 'character'
    && canonicalAssetMentioned(group, plain)
    && !oldCharacterAssetKeys.has(assetKeyOf(group.entries[0]))
  ));
  const newContainerMentioned = catalogGroups.some((group) => (
    group.entries.some(isContainerEntry)
    && group.entries.some((entry) => entry.hasImage && mentionText(plain, entry.variantName) && !oldContainerKeys.has(entryKey(entry)))
  ));
  // 用于判断“旧角色是否仍在画内”：旧资产正名/显示名/别名都算，台词/音效/画外音已被 plain 剔掉。
  const visualMentionsOldAsset = (entry) => [entry.assetName, entry.assetDisplayName, ...(entry.assetAliases || [])]
    .filter(Boolean)
    .some((name) => mentionText(plain, name));
  // 只匹配变体正名/角色正名+造型短名，不用「棍夫/院子/银子」这类泛化别名，避免误绑。
  const variantHitsOf = (group, usable, { allowAssetName = false } = {}) => {
    const assetMentioned = allowAssetName && canonicalAssetMentioned(group, plain);
    return usable.filter((entry) => {
      if (mentionText(plain, entry.variantName)) return true;
      const short = variantShortName(entry);
      return Boolean(short && assetMentioned && mentionText(plain, short));
    });
  };
  // 正文明确写出了一个不同的造型名时，优先按新造型绑定，不再把旧造型补回来。
  const explicitMentionByAsset = new Map();
  if (bindMentions) {
    for (const group of index.byAsset.values()) {
      if (group.entries.some(isContainerEntry)) continue;
      const usable = group.entries.filter((entry) => entry.hasImage && !/candidate/i.test(String(entry.variantType || '')));
      if (!usable.length) continue;
      const allowAssetName = normalizeAssetType(group.assetType || group.entries[0].assetType) === 'character';
      const hits = variantHitsOf(group, usable, { allowAssetName });
      if (hits.length === 1) explicitMentionByAsset.set(assetKeyOf(group.entries[0]), hits[0]);
    }
  }
  const pushAddition = (entry, reason) => {
    if (!entry?.hasImage) return;
    const key = entryKey(entry);
    if (keys.has(key)) return;
    const container = isContainerEntry(entry);
    const akey = assetKeyOf(entry);
    if (!container && boundAssets.has(akey)) return;
    additions.push({ ...entry, reason });
    keys.add(key);
    if (!container) boundAssets.add(akey);
  };

  if (restoreMissing) {
    for (const entry of oldEntries) {
      if (bindMentions && !isContainerEntry(entry)) {
        const mentioned = explicitMentionByAsset.get(assetKeyOf(entry));
        if (mentioned && entryKey(mentioned) !== entryKey(entry)) continue;
      }
      if (bindMentions) {
        if (!isContainerEntry(entry)) {
          const type = normalizeAssetType(entry.assetType);
          // 优化稿已明确绑定另一个场景/角色时，不能把被替换掉的旧资产又补回来。
          if (type === 'scene' && hasExplicitBoundScenes) continue;
          if (type === 'character' && (hasExplicitBoundCharacters || newCharacterMentioned) && !visualMentionsOldAsset(entry)) continue;
        } else if ((hasExplicitBoundContainers || newContainerMentioned) && !mentionText(plain, entry.variantName)) {
          // 优化稿已明确给出物品/生物清单：只补正文仍点名、却漏了标签的旧物品，不把已替换掉的旧物品塞回来。
          continue;
        }
      }
      pushAddition(entry, 'restored');
    }
  }

  const ambiguousMentions = [];
  if (bindMentions) {
    for (const group of index.byAsset.values()) {
      const usable = group.entries.filter((entry) => entry.hasImage && !/candidate/i.test(String(entry.variantType || '')));
      if (!usable.length) continue;
      const container = group.entries.some(isContainerEntry);
      if (container) {
        for (const entry of usable) {
          if (mentionText(plain, entry.variantName)) pushAddition(entry, 'mentioned');
        }
        continue;
      }
      const allowAssetName = normalizeAssetType(group.assetType || group.entries[0].assetType) === 'character';
      const assetMentioned = allowAssetName && canonicalAssetMentioned(group, plain);
      const variantHits = variantHitsOf(group, usable, { allowAssetName });
      const alreadyBound = boundAssets.has(assetKeyOf(group.entries[0]));
      if (alreadyBound) continue;
      if (variantHits.length === 1) {
        pushAddition(variantHits[0], 'mentioned');
      } else if (variantHits.length > 1) {
        ambiguousMentions.push({
          assetName: group.assetName,
          assetTypeLabel: assetTypeLabel(group.assetType),
          candidates: variantHits.map(canonicalTag),
        });
      } else if (assetMentioned) {
        const oldForAsset = oldEntries.filter((entry) => assetKeyOf(entry) === assetKeyOf(group.entries[0]));
        if (oldForAsset.length) {
          for (const entry of oldForAsset) pushAddition(entry, 'restored');
        } else if (usable.length === 1) {
          pushAddition(usable[0], 'mentioned');
        } else {
          ambiguousMentions.push({
            assetName: group.assetName,
            assetTypeLabel: assetTypeLabel(group.assetType),
            candidates: usable.map(canonicalTag),
          });
        }
      }
    }
  }

  // 角色/场景最终绑定的变体与原绑定不同：记录旧→新，供预检提示核对（不阻断，可能是剧情换装/换时段）。
  const rebound = [];
  const finalEntries = dedupeEntries([
    ...resolvedBindings,
    ...collectBindings(replaced, index, oldEntries).entries,
    ...additions,
  ].filter((entry) => entry.hasImage && !isContainerEntry(entry)));
  for (const nextEntry of finalEntries) {
    const previous = oldEntries.find((entry) => entry.hasImage && !isContainerEntry(entry) && assetKeyOf(entry) === assetKeyOf(nextEntry));
    if (previous && entryKey(previous) !== entryKey(nextEntry)) {
      rebound.push({
        assetName: nextEntry.assetName,
        assetTypeLabel: assetTypeLabel(nextEntry.assetType),
        from: canonicalTag(previous),
        to: canonicalTag(nextEntry),
      });
    }
  }

  let prompt = replaced;
  if (additions.length) {
    const lines = additions.map((entry) => `- ${assetTypeLabel(entry.assetType)}：${canonicalTag(entry)}`);
    prompt = `【参考图绑定】\n${lines.join('\n')}\n\n${replaced}`.trim();
  }
  const finalPrompt = canonicalPromptText(prompt);
  return {
    prompt: finalPrompt,
    changed: finalPrompt !== canonicalIncoming,
    normalized,
    added: additions.map((entry) => ({
      reason: entry.reason,
      assetType: entry.assetType,
      assetTypeLabel: assetTypeLabel(entry.assetType),
      assetName: entry.assetName,
      variantName: entry.variantName,
      tag: canonicalTag(entry),
    })),
    unresolved,
    ambiguousMentions,
    rebound,
    oldTags: oldEntries.map(canonicalTag),
  };
}

/**
 * 分镜提示词更新的统一硬校验：画面正文提到的已知角色/场景/物品/生物，
 * 必须同时绑定到对应的有图参考图变体，不能只改正文或只留文字描述。
 * 台词/音效/画外音/负面提示词不触发；多造型无法判断时返回候选并要求明确选择。
 */
export function auditPromptReferenceMatch({ prompt = '', catalog = [] } = {}) {
  const index = buildCatalogIndex(catalog);
  const canonical = canonicalPromptText(prompt);
  const plain = visualMentionText(canonical);
  const boundEntries = collectBindings(canonical, index, []).entries.filter((entry) => entry.hasImage);
  const boundKeys = new Set(boundEntries.map(entryKey));
  const boundAssets = new Set(boundEntries.filter((e) => !isContainerEntry(e)).map(assetKeyOf));
  const issues = [];
  for (const group of index.byAsset.values()) {
    const container = group.entries.some(isContainerEntry);
    if (container) {
      for (const entry of group.entries) {
        if (boundKeys.has(entryKey(entry))) continue;
        const itemName = String(entry.variantName || '').trim();
        const mentioned = mentionText(plain, itemName);
        if (!mentioned) continue;
        issues.push({
          code: entry.hasImage ? 'unbound-mention' : 'missing-image',
          assetName: entry.assetName,
          variantName: entry.variantName,
          assetTypeLabel: assetTypeLabel(entry.assetType),
          candidates: entry.hasImage ? [canonicalTag(entry)] : [],
          message: `正文提到${assetTypeLabel(entry.assetType)}「${itemName}」，但未绑定参考图标签${entry.hasImage ? `；请绑定 ${canonicalTag(entry)}` : '，且该资产没有有图变体'}`,
        });
      }
      continue;
    }
    const akey = assetKeyOf(group.entries[0]);
    const allNamed = group.entries.filter((entry) => !/candidate/i.test(String(entry.variantType || '')));
    const usable = allNamed.filter((entry) => entry.hasImage);
    const assetMentioned = canonicalAssetMentioned(group, plain);
    const explicitHits = allNamed.filter((entry) => (
      mentionText(plain, entry.variantName)
      || (variantShortName(entry) && mentionText(plain, variantShortName(entry)))
    ));
    if (boundAssets.has(akey)) {
      // 已绑定某个造型，但正文明确写了另一个未绑定造型：同样属于正文与参考图不匹配。
      const unboundExplicit = explicitHits.filter((entry) => !boundKeys.has(entryKey(entry)));
      if (!unboundExplicit.length) continue;
      const typeLabel = assetTypeLabel(group.assetType);
      const imageHits = unboundExplicit.filter((entry) => entry.hasImage);
      issues.push({
        code: imageHits.length ? 'variant-mismatch' : 'missing-image',
        assetName: group.assetName,
        variantName: unboundExplicit[0].variantName,
        assetTypeLabel: typeLabel,
        candidates: imageHits.map(canonicalTag),
        message: imageHits.length
          ? `正文提到${typeLabel}「${group.assetName}」的「${unboundExplicit[0].variantName}」，但已绑定的是另一个造型；请改绑 ${imageHits.map(canonicalTag).join('、')}`
          : `正文提到${typeLabel}「${group.assetName}」的「${unboundExplicit[0].variantName}」，但该造型没有有图变体`,
      });
      continue;
    }
    if (!assetMentioned && !explicitHits.length) continue;
    // 已明确写出具体造型时，以具体造型为准；资产正名同时出现不能把所有造型都算成候选。
    const named = explicitHits.length ? explicitHits : (assetMentioned ? usable : []);
    const hits = named.filter((entry) => entry.hasImage);
    const typeLabel = assetTypeLabel(group.assetType);
    if (!named.length || !hits.length) {
      issues.push({
        code: 'missing-image',
        assetName: group.assetName,
        variantName: named[0]?.variantName || '',
        assetTypeLabel: typeLabel,
        candidates: [],
        message: `正文提到${typeLabel}「${group.assetName}」，但该资产没有有图变体`,
      });
      continue;
    }
    if (hits.length === 1) {
      issues.push({
        code: 'unbound-mention',
        assetName: group.assetName,
        variantName: hits[0].variantName,
        assetTypeLabel: typeLabel,
        candidates: [canonicalTag(hits[0])],
        message: `正文提到${typeLabel}「${group.assetName}」，但未绑定参考图标签；请绑定 ${canonicalTag(hits[0])}`,
      });
    } else {
      issues.push({
        code: 'ambiguous-mention',
        assetName: group.assetName,
        variantName: '',
        assetTypeLabel: typeLabel,
        candidates: hits.map(canonicalTag),
        message: `正文提到${typeLabel}「${group.assetName}」，但有多个可用变体，无法自动确定参考图；请明确绑定其中一个：${hits.map(canonicalTag).join('、')}`,
      });
    }
  }
  return issues;
}

/** 生成可离线批量优化的 TXT 和同名清单内容。 */
export function buildPromptExportPackage({
  brand = 'MyReels.AI',
  projectId = '',
  projectTitle = '',
  batchId = '',
  exportedAt = new Date().toISOString(),
  episodes = [],
  catalog = [],
  videoLimits = null,
} = {}) {
  const sortedEpisodes = [...(episodes || [])]
    .filter((episode) => Number.isInteger(Number(episode.episodeNo)) && Number(episode.episodeNo) > 0)
    .sort((a, b) => Number(a.episodeNo) - Number(b.episodeNo));
  const prepared = sortedEpisodes.map((episode) => {
    const episodeNo = Number(episode.episodeNo);
    const shots = [...(episode.shots || [])]
      .map((shot, index) => ({
        ...shot,
        shotNo: Number(shot.shotNo) > 0 ? Number(shot.shotNo) : index + 1,
        prompt: canonicalPromptText(shot.prompt),
      }))
      .sort((a, b) => a.shotNo - b.shotNo);
    return { episode, episodeNo, shots };
  });
  const episodeNos = prepared.map((item) => item.episodeNo);
  const shotCount = prepared.reduce((count, item) => count + item.shots.length, 0);
  const manifest = {
    schemaVersion: PROMPT_TRANSFER_MANIFEST_VERSION,
    kind: PROMPT_TRANSFER_MANIFEST_KIND,
    batchId: String(batchId || ''),
    exportedAt: String(exportedAt || ''),
    projectId: String(projectId || ''),
    projectTitle: String(projectTitle || ''),
    episodes: prepared.map(({ episode, episodeNo, shots }) => ({
      episodeId: String(episode.id || episode.episodeId || ''),
      episodeNo,
      title: String(episode.title || `第${episodeNo}集`),
      shots: shots.map((shot) => ({
        shotId: String(shot.id || shot.shotId || ''),
        shotNo: shot.shotNo,
        shotNoLabel: String(shot.shotNoLabel || ''),
        title: String(shot.title || ''),
        durationSeconds: Number(shot.durationSeconds) || 0,
        promptHash: promptHash(shot.prompt),
        promptLength: shot.prompt.length,
      })),
    })),
  };

  const header = [];
  const brandText = safeHeaderText(brand) || 'MyReels.AI';
  header.push(`# ${brandText} 批量分镜提示词`);
  header.push(`# 格式版本：${PROMPT_TRANSFER_FILE_VERSION}`);
  header.push(`# 项目：${safeHeaderText(projectTitle || projectId || '未命名项目')}`);
  if (batchId) header.push(`# 批次：${safeHeaderText(batchId)}`);
  header.push(`# 导出时间：${safeHeaderText(exportedAt)}`);
  header.push(`# 范围：${episodeNos.length ? `第 ${Math.min(...episodeNos)}-${Math.max(...episodeNos)} 集` : '无'} · ${episodeNos.length} 集 · ${shotCount} 个分镜`);
  if (videoLimits && (videoLimits.modelName || videoLimits.promptMaxLength || videoLimits.maxDurationSec || videoLimits.maxImages)) {
    const bits = [];
    if (videoLimits.modelName) bits.push(`视频模型「${safeHeaderText(videoLimits.modelName)}」`);
    if (videoLimits.promptMaxLength) bits.push(`提示词上限 ${videoLimits.promptMaxLength} 字`);
    if (videoLimits.maxDurationSec) bits.push(`单段时长上限 ${videoLimits.maxDurationSec}s`);
    if (videoLimits.maxImages) bits.push(`参考图上限 ${videoLimits.maxImages} 张`);
    header.push(`# 生成硬限制：${bits.join('；')}`);
  }
  header.push(
    '# 使用说明：',
    '# 1. 只修改每个“=== 分镜 No. N ===”与下一个“=== … ===”标记之间的提示词正文；不要改动任何 === 开头的标记行。',
    '# 2. 保留原台词（{}、引号、「」内文字）与剧情事实；只优化镜头语言、构图、光影、运镜、动作可拍性和参考图绑定。',
    '# 3. 优先核对参考素材（重点）：逐镜检查画内角色、场景、关键物品/生物是否都绑定了准确的有图变体；造型、时段、物品必须与画面和剧本一致，不能张冠李戴，也不能漏绑。',
    '# 4. 参考图标签必须写成 (@变体名 | 资产名)，且只能使用下方目录里列出的有图变体；不要编造不存在的变体名。正文提到多个可用造型/时段但无法判断时，必须按剧本与画面写出准确的变体名标签，不能含糊。',
    '# 5. 优化稿必须完整、可直接用于生成：建议把最终确认的参考图标签保留在“整体设定/参考图绑定”处，并让正文动作、服装、场景、道具与所绑定的参考图一致。',
    '# 6. 导入时会规范标签、补回旧标签，并按画面描述保守补绑唯一可确定的资产；台词/音效/画外音中的名字不会触发补绑。未解析或缺图的标签会阻止该分镜写入。',
    '# 7. 优化完成后用 myreels_prompt_import 导入：先 dryRun=true 预检（看 blocked/参考图诊断），无阻断再 dryRun=false 写入故事台；导入后生成前仍会跑 refcheck/preflight/shot_audit 等检查。',
    '# 可用参考图标签（(@变体名 | 资产名)）：',
  );
  const groups = new Map();
  for (const entry of catalog || []) {
    if (!entry?.hasImage || !entry.variantName || !entry.assetName) continue;
    const typeLabel = assetTypeLabel(entry.assetType);
    const key = `${typeLabel}\u0000${entry.assetName}`;
    if (!groups.has(key)) groups.set(key, { typeLabel, assetName: entry.assetName, tags: [] });
    const tag = canonicalTag(entry);
    if (!groups.get(key).tags.includes(tag)) groups.get(key).tags.push(tag);
  }
  if (groups.size === 0) {
    header.push('#   （本项目暂无有图的可绑定资产变体）');
  } else {
    for (const group of groups.values()) {
      header.push(`#   [${group.typeLabel}] ${group.assetName}：${group.tags.join('、')}`);
    }
  }
  const diagnostics = [];
  for (const { episodeNo, shots } of prepared) {
    for (const shot of shots) {
      if (!shot.prompt) continue;
      const repair = repairPromptReferences({
        incomingPrompt: shot.prompt,
        currentPrompt: shot.prompt,
        catalog,
        restoreMissing: false,
        bindMentions: true,
      });
      for (const issue of repair.unresolved || []) {
        const candidateText = issue.candidates?.length ? `；可用候选：${issue.candidates.join('、')}` : '';
        diagnostics.push(`#   · 第${episodeNo}集 分镜${shot.shotNo}：现有标签 ${issue.raw || issue.tag} 无法解析（${issue.status}）${candidateText}。必须改为目录中的有效有图标签或删除，否则导入会拦截。`);
      }
      if (Number(videoLimits?.promptMaxLength) > 0 && shot.prompt.length > Number(videoLimits.promptMaxLength)) {
        diagnostics.push(`#   · 第${episodeNo}集 分镜${shot.shotNo}：当前提示词 ${shot.prompt.length} 字 > 模型上限 ${videoLimits.promptMaxLength} 字；必须在优化稿中精简到 ${videoLimits.promptMaxLength} 字以内（不得删改台词/剧情），否则导入会被拦截。`);
      }
      for (const added of (repair.added || []).filter((item) => item.reason === 'mentioned')) {
        diagnostics.push(`#   · 第${episodeNo}集 分镜${shot.shotNo}：画面描述提到${added.assetTypeLabel}「${added.variantName}」但尚未绑定，导入时可自动补绑 ${added.tag}；建议优化稿也补上。`);
      }
      for (const ambiguous of repair.ambiguousMentions || []) {
        diagnostics.push(`#   · 第${episodeNo}集 分镜${shot.shotNo}：画面描述提到${ambiguous.assetTypeLabel}「${ambiguous.assetName}」但有多个可用变体，导入不会猜绑；请按剧本/画面选定：${ambiguous.candidates.join('、')}`);
      }
    }
  }
  header.push('# 导出前参考图诊断（只读提示；优化时请逐条核对）：');
  if (!diagnostics.length) {
    header.push('#   （未发现缺图、无效标签或需要人工判断的多变体提及）');
  } else {
    header.push(...diagnostics);
  }
  header.push('# ===== 以下为分镜提示词（可批量优化） =====');

  const body = [];
  for (const { episode, episodeNo, shots } of prepared) {
    body.push('');
    const title = String(episode.title || `第${episodeNo}集`);
    const titleSuffix = title && title !== `第${episodeNo}集` ? ` · ${safeHeaderText(title)}` : '';
    body.push(`=== 第 ${episodeNo} 集${titleSuffix} ===`);
    for (const shot of shots) {
      body.push('');
      body.push(`=== 分镜 No. ${shot.shotNo} ===`);
      if (shot.prompt) body.push(shot.prompt);
    }
  }
  return {
    text: `${[...header, ...body].join('\n')}\n`,
    manifest,
    shotCount,
    catalogCount: catalog.filter((entry) => entry?.hasImage).length,
  };
}
/** 解析导入文件（兼容单集 WebUI 导出格式与多集批量格式）。 */
export function parsePromptImport(text) {
  const normalized = canonicalPromptText(text);
  const lines = normalized ? normalized.split('\n') : [];
  const entries = [];
  const errors = [];
  const seenEpisodeHeaders = new Set();
  const seenShots = new Set();
  let currentEpisodeNo = null;
  let hasEpisodeHeader = false;
  let current = null;

  const commit = () => {
    if (!current || current.discard) return;
    const key = `${current.episodeNo ?? ''}:${current.shotNo}`;
    if (seenShots.has(key)) return;
    seenShots.add(key);
    entries.push({
      episodeNo: current.episodeNo,
      shotNo: current.shotNo,
      prompt: canonicalPromptText(current.lines.join('\n')),
      line: current.line,
    });
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const episodeMatch = line.match(EPISODE_MARKER);
    if (episodeMatch) {
      commit();
      current = null;
      const episodeNo = Number(episodeMatch[1] || episodeMatch[2]);
      hasEpisodeHeader = true;
      if (seenEpisodeHeaders.has(episodeNo)) {
        errors.push(`第 ${episodeNo} 集的集标记重复（第 ${index + 1} 行）`);
      }
      seenEpisodeHeaders.add(episodeNo);
      currentEpisodeNo = episodeNo;
      continue;
    }
    const shotMatch = line.match(SHOT_MARKER);
    if (shotMatch) {
      commit();
      const shotNo = Number(shotMatch[1]);
      const key = `${currentEpisodeNo ?? ''}:${shotNo}`;
      const duplicate = seenShots.has(key);
      if (duplicate) {
        errors.push(`分镜 No. ${shotNo}${currentEpisodeNo ? `（第 ${currentEpisodeNo} 集）` : ''} 重复（第 ${index + 1} 行）`);
      }
      current = { episodeNo: currentEpisodeNo, shotNo, lines: [], line: index + 1, discard: duplicate };
      continue;
    }
    if (current) current.lines.push(line);
  }
  commit();

  if (entries.length === 0 && errors.length === 0) {
    errors.push('没有找到“=== 分镜 No. N ===”分隔行');
  }
  if (hasEpisodeHeader && entries.some((entry) => entry.episodeNo === null)) {
    errors.push('部分分镜位于第一个“=== 第 N 集 ===”标记之前，无法判断属于哪一集');
  }
  return {
    ok: errors.length === 0,
    entries,
    errors,
    hasEpisodeHeader,
    episodeNos: [...new Set(entries.map((entry) => entry.episodeNo).filter((n) => Number.isInteger(n) && n > 0))],
  };
}

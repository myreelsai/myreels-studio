import { CODES, canvasError } from '../core/errors.js';
import { newElementId } from '../core/ids.js';
import {
  buildClients, targetCanvasId, loadDoc, executeRestWrite, audit,
} from '../runtime/context.js';
import { readDefaultViewport } from '../store/viewport-default.js';
// ---------------------------------------------------------------------------
// sync_story: story shots (GET /story-episodes/:id/shots via deps) or explicit items
// -> story-shot / story-asset nodes on canvas (idempotent by shotId/shotNo or assetId)
// ---------------------------------------------------------------------------

/**
 * WebUI renders story-shot / story-asset cards as a dark card with fixed chrome:
 *   title  at y=20 (26px bold, wraps at card width), description at y=50 (16px) — KonvaSoraRoleElement.
 * WebUI drag-in default size is DEFAULT_SUBJECT_DISPLAY_SIZE = 640×400.
 * Our first sync used 360×240, which made the 26px title wrap onto the description at y=50.
 * Keep the same 640×400 default and auto-upgrade cards that are still too small (legacy 360×240).
 */
export const STORY_CARD_DEFAULT_SIZE = Object.freeze({ width: 640, height: 400 });
const STORY_CARD_MIN_SIZE = { width: 560, height: 340 };
const LEGACY_GRID = { originX: 120, originY: 760, cellWidth: 420, cellHeight: 320, columns: 4 };

function textWidth(text, fontSize) {
  let width = 0;
  for (const ch of String(text || '')) {
    if (ch === ' ') width += fontSize * 0.32;
    else if (/[0-9A-Za-z]/.test(ch)) width += fontSize * 0.56;
    else if (/[·•.,!?;:'"()[\]{}\-_/\\]/.test(ch)) width += fontSize * 0.45;
    else width += fontSize;
  }
  return width;
}

function wrappedLineCount(text, fontSize, maxWidth) {
  const value = String(text || '');
  if (!value) return 0;
  let lines = 0;
  for (const para of value.split(/\r?\n/)) {
    lines += 1;
    let cur = 0;
    for (const ch of para) {
      const cw = textWidth(ch, fontSize);
      if (cur > 0 && cur + cw > maxWidth) {
        lines += 1;
        cur = cw;
      } else {
        cur += cw;
      }
    }
  }
  return lines;
}

/**
 * WebUI story-shot cards render title (26px) and description (16px) at a fixed *screen* size
 * (KonvaSoraRoleElement fixedScale = 1 / stageScale), while the card rect itself lives in world
 * coordinates. At lower zoom (e.g. 25%) a 640×400 world card is only 160×100 screen px, so long
 * Chinese titles wrap over the description. Auto-fit the world size to the text at the current
 * zoom so the card keeps the same readable layout without overlap.
 */
export function computeStoryShotCardSize({ label, description, zoom = 25 } = {}) {
  const z = Number(zoom);
  const scale = Number.isFinite(z) && z > 0 ? z / 100 : 0.25;
  const title = `故事分镜 · ${String(label || '')}`;
  const titleFont = 26;
  const descFont = 16;
  const paddingX = 16;
  const safety = 1.08;
  const titleWidth = textWidth(title, titleFont) * safety;
  let screenW = Math.max(360, Math.ceil((titleWidth + paddingX * 2 + 16) / 10) * 10);
  const maxScreenW = 560;
  let titleLines = 1;
  if (screenW > maxScreenW) {
    screenW = maxScreenW;
    titleLines = wrappedLineCount(title, titleFont, screenW - paddingX * 2 - 8);
  }
  const availTextW = Math.max(80, screenW - paddingX * 2 - 8);
  const descLines = wrappedLineCount(description || '', descFont, availTextW);
  const descStartY = 50;
  const titleBottom = 20 + titleLines * titleFont * 1.05 + 8;
  const descBottom = descStartY + descLines * descFont * 1.25 + 24;
  const neededScreenH = Math.max(110, titleBottom, descBottom);
  const width = Math.max(STORY_CARD_DEFAULT_SIZE.width, Math.ceil((screenW / scale) / 10) * 10);
  const height = Math.max(STORY_CARD_DEFAULT_SIZE.height, Math.ceil((neededScreenH / scale) / 10) * 10);
  return {
    width, height,
    meta: { zoom: scale * 100, screenWidth: screenW, screenHeight: Math.round(height * scale), titleLines, descLines },
  };
}

/** Keep a user-resized (large enough) card size; upgrade missing/too-small legacy sizes to 640×400. */
export function resolveStoryCardSize(size) {
  const w = Number(size?.width) || 0;
  const h = Number(size?.height) || 0;
  if (w < STORY_CARD_MIN_SIZE.width || h < STORY_CARD_MIN_SIZE.height) return { ...STORY_CARD_DEFAULT_SIZE };
  return { width: w, height: h };
}

/** True when a card still sits exactly on our old auto-layout grid (120,760; 420×320; 4 cols). */
function isLegacyAutoGridPosition(position, index) {
  const x = Number(position?.x);
  const y = Number(position?.y);
  const col = index % LEGACY_GRID.columns;
  const row = Math.floor(index / LEGACY_GRID.columns);
  return x === LEGACY_GRID.originX + col * LEGACY_GRID.cellWidth && y === LEGACY_GRID.originY + row * LEGACY_GRID.cellHeight;
}

export function storyWorkbenchContextOf({ storyProjectId, episodeId, menu = 'shots', shotId, assetId, variantType, extra = {} }) {
  return {
    source: 'story_workbench',
    storyProjectId,
    episodeId,
    menu,
    ...(shotId ? { shotId } : {}),
    ...(assetId !== undefined && assetId !== null ? { assetId, variantType } : {}),
    createdAt: Date.now(),
    ...extra,
  };
}

export function buildStoryShotElement({ shotId, shotNo, label, description, storyProjectId, episodeId, position, zIndex, size, existingId = '' }) {
  const swc = storyWorkbenchContextOf({ storyProjectId, episodeId, menu: 'shots', shotId });
  const el = {
    id: existingId || newElementId('story-shot'),
    type: 'story-shot',
    position: position || { x: 0, y: 0 },
    size: size || { ...STORY_CARD_DEFAULT_SIZE },
    rotation: 0,
    zIndex,
    fileName: label,
    storyShot: {
      storyProjectId, episodeId, shotId, shotNo,
      label, description,
      storyWorkbenchContext: swc,
    },
    generator: { kind: 'video', storyWorkbenchContext: swc },
    fileMetadata: {
      storyReference: {
        source: 'story_workbench_shot_drag',
        storyProjectId,
        storyEpisodeId: episodeId,
        scope: 'episode',
        menu: 'shots',
        shotId,
        assetType: 'shot',
        label,
        description,
      },
    },
  };
  return el;
}

export function buildStoryAssetElement({ assetId, assetType = 'character', variantType = '', label = '', description = '', referenceIds = [], storyProjectId, episodeId, position, zIndex, size, existingId = '' }) {
  const swc = storyWorkbenchContextOf({ storyProjectId, episodeId, menu: 'assets', assetId, variantType });
  return {
    id: existingId || newElementId('story-asset'),
    type: 'story-asset',
    position: position || { x: 0, y: 0 },
    size: size || { ...STORY_CARD_DEFAULT_SIZE },
    rotation: 0,
    zIndex,
    fileName: label,
    storyAsset: { storyProjectId, assetId, assetType, variantType, label, description, referenceIds, storyWorkbenchContext: swc },
    generator: { kind: 'image', storyWorkbenchContext: swc },
    fileMetadata: {
      storyReference: {
        source: 'story_workbench_asset_drag',
        storyProjectId,
        storyEpisodeId: episodeId,
        scope: 'episode',
        menu: 'assets',
        assetId,
        assetType,
        variantType,
        label,
        description,
      },
    },
  };
}

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

export const NATIVE_STORY_CARD_STYLE = Object.freeze({
  width: 1600,
  height: 640,
  paddingX: 72,
  titleY: 48,
  descriptionY: 200,
  titleFontSize: 16,
  descriptionFontSize: 11,
  titleColor: '#f3f4f6',
  descriptionColor: '#c7ccd6',
  backgroundFill: '#1a1b1e',
  borderStroke: 'rgba(255,255,255,0.16)',
  borderWidth: 2,
  cornerRadius: 18,
  groupPadding: 28,
});

function isFullWidthNativeChar(char) {
  const code = char.codePointAt(0) || 0;
  return (code >= 0x1100 && code <= 0x115f)
    || (code >= 0x2e80 && code <= 0xa4cf)
    || (code >= 0xac00 && code <= 0xd7af)
    || (code >= 0xf900 && code <= 0xfaff)
    || (code >= 0xfe10 && code <= 0xfe19)
    || (code >= 0xfe30 && code <= 0xfe6f)
    || (code >= 0xff00 && code <= 0xff60)
    || (code >= 0xffe0 && code <= 0xffe6);
}

/** Same 5× text metric as write.js computeTextNodeSize (kept local to satisfy action isolation). */
function nativeStoryTextSize(text, fontSize, lineHeight = 1.25) {
  const font = Number(fontSize) > 0 ? Number(fontSize) : 11;
  const lh = Number(lineHeight) > 0 ? Number(lineHeight) : 1.25;
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').trim().split('\n');
  const baseWidths = lines.map((line) => {
    const chars = Array.from(line);
    const units = chars.reduce((total, char) => total + (/\s/.test(char) ? 0.33 : isFullWidthNativeChar(char) ? 1 : 0.58), 0);
    return units * font;
  });
  const horizontalPad = Math.max(8, Math.ceil(font * 0.25));
  const naturalBaseWidth = Math.max(20, Math.ceil(Math.max(0, ...baseWidths) + horizontalPad));
  const baseWidth = Math.min(naturalBaseWidth, 1800 / 5);
  const measureWidth = Math.max(1, baseWidth - horizontalPad);
  const lineCount = baseWidths.reduce((sum, width) => sum + (width > 0 ? Math.max(1, Math.ceil(width / measureWidth)) : 1), 0);
  const verticalPad = Math.max(2, Math.ceil(font * 0.12));
  const baseHeight = Math.ceil(lineCount * font * lh + verticalPad * 2);
  return { width: Math.max(20, Math.ceil(baseWidth * 5)), height: Math.max(20, Math.ceil(baseHeight * 5)) };
}

function nativeCardTitle(shotNo, label) {
  const no = Number(shotNo) || 0;
  const prefix = no > 0 ? `分镜 ${String(no).padStart(2, '0')} · ` : '分镜 · ';
  const text = String(label || '').trim();
  if (!text) return prefix.replace(/\s*·\s*$/, '');
  return `${prefix}${text}`;
}

/** Wrap a long single-line storyboard description into readable poster lines. */
export function wrapNativeStoryDescription(text, maxChars = 27) {
  const limit = Math.max(8, Number(maxChars) || 27);
  const out = [];
  for (const para of String(text || '').replace(/\r\n?/g, '\n').split('\n')) {
    if (!para) { out.push(''); continue; }
    let rest = para;
    while (rest.length > limit) {
      let cut = limit;
      // Prefer ending a line after Chinese punctuation when it is reasonably close to the limit.
      const window = rest.slice(Math.max(8, limit - 8), limit);
      const punct = Math.max(window.lastIndexOf('。'), window.lastIndexOf('；'), window.lastIndexOf('，'), window.lastIndexOf('！'), window.lastIndexOf('？'));
      if (punct >= 0) cut = Math.max(8, limit - 8) + punct + 1;
      out.push(rest.slice(0, cut));
      rest = rest.slice(cut);
    }
    if (rest) out.push(rest);
  }
  return out.join('\n');
}

/**
 * Build one native (shape + title text + description text) storyboard card wrapped in a real
 * WebUI group. Every returned element carries nativeStoryWallCard metadata so a later sync can
 * find/update it without creating duplicates. Group children use canvas-absolute coordinates.
 */
export function buildNativeStoryWallCard({
  shotId, shotNo, label, description, storyProjectId, episodeId,
  position, zIndex = 0, groupId, shapeId, titleId, descriptionId, descriptionText,
} = {}) {
  const style = NATIVE_STORY_CARD_STYLE;
  const cardKey = `${storyProjectId || ''}:${episodeId || ''}:${shotId || ''}`;
  const meta = { cardKey, storyProjectId: storyProjectId || '', episodeId: episodeId || '', shotId: shotId || '', shotNo: Number(shotNo) || 0 };
  const x = Number(position?.x) || 0;
  const y = Number(position?.y) || 0;
  const title = nativeCardTitle(shotNo, label);
  const desc = descriptionText !== undefined ? String(descriptionText) : wrapNativeStoryDescription(description);
  const titleSize = nativeStoryTextSize(title, style.titleFontSize, 1.25);
  const descSize = nativeStoryTextSize(desc, style.descriptionFontSize, 1.25);
  const gid = groupId || newElementId('group');
  const sid = shapeId || newElementId('shape');
  const tid = titleId || newElementId('text');
  const did = descriptionId || newElementId('text');
  const shape = {
    id: sid, fill: style.backgroundFill, size: { width: style.width, height: style.height }, type: 'shape',
    stroke: style.borderStroke, zIndex, position: { x, y }, rotation: 0,
    shapeType: 'rectangle', strokeWidth: style.borderWidth, cornerRadius: style.cornerRadius,
    parentGroupId: gid, nativeStoryWallCard: { ...meta, role: 'background' },
  };
  const titleEl = {
    id: tid, size: { width: titleSize.width, height: titleSize.height }, text: title, type: 'text',
    color: style.titleColor, zIndex: zIndex + 1, baseSize: { width: Math.ceil(titleSize.width / 5), height: Math.ceil(titleSize.height / 5) },
    fontSize: style.titleFontSize, position: { x: x + style.paddingX, y: y + style.titleY }, rotation: 0,
    textAlign: 'left', textScale: 1, fontFamily: 'Arial', fontWeight: 'bold', lineHeight: 1.25,
    parentGroupId: gid, nativeStoryWallCard: { ...meta, role: 'title' },
  };
  const descEl = {
    id: did, size: { width: descSize.width, height: descSize.height }, text: desc, type: 'text',
    color: style.descriptionColor, zIndex: zIndex + 2, baseSize: { width: Math.ceil(descSize.width / 5), height: Math.ceil(descSize.height / 5) },
    fontSize: style.descriptionFontSize, position: { x: x + style.paddingX, y: y + style.descriptionY }, rotation: 0,
    textAlign: 'left', textScale: 1, fontFamily: 'Arial', fontWeight: 'normal', lineHeight: 1.25,
    parentGroupId: gid, nativeStoryWallCard: { ...meta, role: 'description' },
  };
  const children = [shape, titleEl, descEl];
  const frame = {
    position: { x: x - style.groupPadding, y: y - style.groupPadding },
    size: { width: style.width + style.groupPadding * 2, height: style.height + style.groupPadding * 2 },
  };
  const groupName = `分镜卡 · ${String(label || `分镜 ${shotNo || ''}`).trim()}`;
  const group = {
    id: gid, type: 'group', name: groupName, groupName, groupPadding: style.groupPadding,
    parentGroupId: null, position: frame.position, size: frame.size, rotation: 0, zIndex: zIndex + 3,
    childrenIds: [sid, tid, did], nativeStoryWallCard: { ...meta, role: 'group' },
  };
  return { cardKey, group, children, elements: [group, ...children] };
}

function normalizeStoryItem(raw, { kind = 'shot', storyProjectId, episodeId }) {
  if (!raw || typeof raw !== 'object') return null;
  if (kind === 'asset') {
    const assetId = String(raw.assetId ?? raw.id ?? raw.asset_id ?? '').trim();
    if (!assetId) return null;
    return {
      kind: 'asset', assetId, assetType: String(raw.assetType || raw.asset_type || 'character'),
      variantType: String(raw.variantType || raw.variant_type || ''),
      label: String(raw.label || raw.name || raw.title || assetId),
      description: String(raw.description || ''),
      referenceIds: Array.isArray(raw.referenceIds) ? raw.referenceIds : [],
      storyProjectId: String(raw.storyProjectId || storyProjectId || ''),
      episodeId: String(raw.episodeId || raw.storyEpisodeId || episodeId || ''),
    };
  }
  const shotId = String(raw.shotId ?? raw.id ?? '').trim();
  const shotNo = Number(raw.shotNo ?? raw.shot_no ?? 0) || 0;
  if (!shotId && !shotNo) return null;
  const label = String(raw.label || raw.title || (raw.shotNoLabel ? `${raw.shotNoLabel} ${raw.title || ''}`.trim() : '') || `分镜 ${shotNo}`);
  return {
    kind: 'shot', shotId: shotId || `shotNo:${shotNo}`, shotNo,
    label, description: String(raw.description || raw.prompt || ''),
    storyProjectId: String(raw.storyProjectId || raw.projectId || storyProjectId || ''),
    episodeId: String(raw.episodeId || raw.storyEpisodeId || episodeId || ''),
  };
}

export async function syncStory(ctx) {
  const p = ctx.params || {};
  const clients = await buildClients(ctx);
  const canvasId = targetCanvasId(ctx, p);
  const rc = ctx.runContext || null;
  const storyProjectId = String(p.storyProjectId || rc?.projectId || '');
  const episodeId = String(p.episodeId || rc?.episodeId || '');

  let raws = [];
  let source = '';
  if (Array.isArray(p.items) && p.items.length) {
    raws = p.items;
    source = 'items';
  } else if (rc?.runId) {
    try {
      raws = await ctx.deps.listEpisodeShots(rc.runId);
      source = 'story-episodes/shots';
    } catch (error) {
      throw canvasError(CODES.INTERNAL, `读取故事台分镜失败：${error?.message || error}`, { stage: 'fetch' });
    }
  } else {
    throw canvasError(CODES.INVALID_INPUT, 'sync_story 需要 runId（自动拉故事台分镜）或 params.items 数组', { stage: 'validate' });
  }
  if (!raws.length) throw canvasError(CODES.NOT_FOUND, '没有可同步的分镜/资产（来源为空）', { stage: 'validate' });

  const defaultKind = String(p.kind || 'shot');
  const items = raws.map((r) => normalizeStoryItem(r, { kind: String(r?.kind || defaultKind), storyProjectId, episodeId })).filter(Boolean);
  if (!items.length) throw canvasError(CODES.INVALID_INPUT, 'items 中没有有效的分镜（需要 shotId 或 shotNo）或资产（需要 assetId）', { stage: 'validate' });

  const loaded = await loadDoc(clients, canvasId);
  const elements = loaded.canvasData.elements || [];
  const originX = p.x !== undefined ? Number(p.x) : 120;
  const originY = p.y !== undefined ? Number(p.y) : 760;
  const zoom = Number.isFinite(Number(p.zoom)) && Number(p.zoom) > 0
    ? Number(p.zoom)
    : (Number.isFinite(Number(loaded.canvasData?.zoom)) && Number(loaded.canvasData.zoom) > 0
      ? Number(loaded.canvasData.zoom)
      : (readDefaultViewport(ctx.deps.getCanvasRoot(), canvasId)?.zoom || 25));
  const autoSize = p.autoSize !== false;
  const gap = Number.isFinite(Number(p.gap)) ? Math.max(0, Number(p.gap)) : 60;
  const shotSizes = new Map();
  if (autoSize) {
    for (const it of items) {
      if (it.kind !== 'shot') continue;
      shotSizes.set(it.shotId, computeStoryShotCardSize({ label: it.label, description: it.description, zoom }));
    }
  }
  const autoWidths = [...shotSizes.values()].map((s) => s.width);
  const autoHeights = [...shotSizes.values()].map((s) => s.height);
  // cells leave a gutter; auto-sized cards expand the cell metrics so cards never overlap
  const cellW = Math.max(Number(p.cellWidth) || 700, autoWidths.length ? Math.max(...autoWidths) + gap : 0);
  const cellH = Math.max(Number(p.cellHeight) || 460, autoHeights.length ? Math.max(...autoHeights) + gap : 0);
  const columns = Math.max(1, Number(p.columns) || 4);
  const reflow = p.reflow === true;
  if (p.nativeWall === true) {
    const shots = items.filter((it) => it.kind === 'shot');
    if (!shots.length) throw canvasError(CODES.INVALID_INPUT, 'nativeWall 只接受分镜（shot）条目', { stage: 'validate' });
    const style = NATIVE_STORY_CARD_STYLE;
    const gapX = Number.isFinite(Number(p.gapX)) ? Math.max(0, Number(p.gapX)) : 80;
    const gapY = Number.isFinite(Number(p.gapY)) ? Math.max(0, Number(p.gapY)) : 80;
    const cardW = style.width;
    const cardH = style.height;
    let maxZ = elements.reduce((m, e) => Math.max(m, Number(e.zIndex) || 0), 0);
    const plan = [];
    const mutations = [];
    let added = 0;
    let updated = 0;
    let unchanged = 0;

    shots.forEach((it, index) => {
      const cardKey = `${it.storyProjectId || ''}:${it.episodeId || ''}:${it.shotId || ''}`;
      const byRole = (role) => elements.find((e) => e?.nativeStoryWallCard?.cardKey === cardKey && e.nativeStoryWallCard.role === role);
      const existingGroup = elements.find((e) => e.type === 'group' && e.nativeStoryWallCard?.cardKey === cardKey && e.nativeStoryWallCard.role === 'group');
      const existingShape = byRole('background');
      const existingTitle = byRole('title');
      const existingDesc = byRole('description');
      const col = index % columns;
      const row = Math.floor(index / columns);
      let position = { x: originX + col * (cardW + gapX), y: originY + row * (cardH + gapY) };
      if (!reflow) {
        if (existingGroup?.position) position = { x: Number(existingGroup.position.x) + style.groupPadding, y: Number(existingGroup.position.y) + style.groupPadding };
        else if (existingShape?.position) position = { ...existingShape.position };
      }
      let baseZ;
      if (existingShape && Number.isFinite(Number(existingShape.zIndex))) baseZ = Number(existingShape.zIndex);
      else if (existingGroup && Number.isFinite(Number(existingGroup.zIndex))) baseZ = Math.max(0, Number(existingGroup.zIndex) - 3);
      else { baseZ = maxZ + 1; maxZ += 4; }
      maxZ = Math.max(maxZ, baseZ + 3);
      const built = buildNativeStoryWallCard({
        ...it, position, zIndex: baseZ,
        groupId: existingGroup?.id, shapeId: existingShape?.id, titleId: existingTitle?.id, descriptionId: existingDesc?.id,
      });
      let cardTouched = false;
      let cardAdded = false;
      const elementActions = [];
      const pushIfChanged = (fresh, prev) => {
        const patch = { ...fresh }; delete patch.id;
        if (!prev) {
          mutations.push({ kind: 'add', element: fresh });
          cardTouched = true;
          cardAdded = true;
          elementActions.push({ elementId: fresh.id, action: 'added' });
          return;
        }
        const comparable = Object.fromEntries(Object.keys(patch).map((key) => [key, prev?.[key]]));
        if (canonicalJson(comparable) === canonicalJson(patch)) {
          elementActions.push({ elementId: prev.id, action: 'unchanged' });
          return;
        }
        mutations.push({ kind: 'update', elementId: prev.id, patch });
        cardTouched = true;
        elementActions.push({ elementId: prev.id, action: 'updated' });
      };
      // Group first: children carry parentGroupId pointing at it.
      pushIfChanged(built.group, existingGroup);
      for (const child of built.children) {
        const role = child.nativeStoryWallCard.role;
        const prev = role === 'background' ? existingShape : role === 'title' ? existingTitle : existingDesc;
        pushIfChanged(child, prev);
      }
      if (!cardTouched) unchanged += 1;
      else if (cardAdded) added += 1;
      else updated += 1;
      plan.push({
        kind: 'wall-shot', shotId: it.shotId, shotNo: it.shotNo, groupId: built.group.id,
        elementIds: [built.group.id, ...built.children.map((e) => e.id)],
        action: !cardTouched ? 'unchanged' : cardAdded ? 'added' : 'updated',
        elements: elementActions,
      });
    });

    if (p.dryRun === true) {
      return {
        canvasId, dryRun: true, mode: 'nativeWall', nativeWall: true, source,
        storyProjectId: storyProjectId || undefined, episodeId: episodeId || undefined,
        total: shots.length, added, updated, unchanged, plan, mutationCount: mutations.length,
        note: 'nativeWall 卡片自带原生分组，自动排版/移动分组时卡片内 3 个元素保持整体',
      };
    }
    if (!mutations.length) {
      return {
        canvasId, mode: 'nativeWall', nativeWall: true, source,
        storyProjectId: storyProjectId || undefined, episodeId: episodeId || undefined,
        total: shots.length, added: 0, updated: 0, unchanged, plan,
        noChange: true, delivery: 'none',
        note: '所有原生分镜卡与现有分组一致，未发送任何写入（无 revision 变化）',
      };
    }
    const w = await executeRestWrite(ctx, { clients, canvasId, mutations, extra: { storyProjectId: storyProjectId || undefined, episodeId: episodeId || undefined, added, updated, plan, mode: 'nativeWall' } });
    audit(ctx, canvasId, { phase: 'sync_story', mode: 'nativeWall', delivery: w.delivery, revision: w.revision });
    return {
      canvasId, mode: 'nativeWall', nativeWall: true, source,
      storyProjectId: storyProjectId || undefined, episodeId: episodeId || undefined,
      total: shots.length, added, updated, unchanged, plan, mutationCount: mutations.length,
      delivery: w.delivery, live: w.live, flushed: w.flushed, revision: w.revision,
    };
  }
  let maxZ = elements.reduce((m, e) => Math.max(m, Number(e.zIndex) || 0), 0);

  const plan = [];
  const mutations = [];
  let added = 0;
  let updated = 0;
  items.forEach((it, index) => {
    const col = index % columns;
    const row = Math.floor(index / columns);
    const position = { x: originX + col * cellW, y: originY + row * cellH };
    if (it.kind === 'asset') {
      const existing = elements.find((e) => e.type === 'story-asset'
        && String(e.storyAsset?.assetId ?? '') === it.assetId
        && (!e.storyAsset?.storyProjectId || !it.storyProjectId || String(e.storyAsset.storyProjectId) === it.storyProjectId));
      if (existing) {
        const nextSize = resolveStoryCardSize(existing.size);
        // keep the user's manual layout; only old auto-grid cards are re-flowed when the size is upgraded
        const legacyGrid = nextSize.width !== Number(existing.size?.width) && isLegacyAutoGridPosition(existing.position, index);
        const nextPosition = legacyGrid ? { ...position } : existing.position;
        const fresh = buildStoryAssetElement({ ...it, position: nextPosition, zIndex: existing.zIndex, size: nextSize, existingId: existing.id });
        // keep the original createdAt so an unchanged re-sync is a true no-op (no write, no revision bump)
        if (existing.storyAsset?.storyWorkbenchContext?.createdAt) {
          fresh.storyAsset.storyWorkbenchContext.createdAt = existing.storyAsset.storyWorkbenchContext.createdAt;
        }
        const next = { fileName: fresh.fileName, storyAsset: fresh.storyAsset, fileMetadata: fresh.fileMetadata, generator: fresh.generator, size: nextSize, position: nextPosition };
        const prev = { fileName: existing.fileName, storyAsset: existing.storyAsset, fileMetadata: existing.fileMetadata, generator: existing.generator, size: existing.size, position: existing.position };
        if (canonicalJson(next) === canonicalJson(prev)) {
          plan.push({ kind: 'asset', assetId: it.assetId, elementId: existing.id, action: 'unchanged' });
          return;
        }
        mutations.push({ kind: 'update', elementId: existing.id, patch: next });
        plan.push({ kind: 'asset', assetId: it.assetId, elementId: existing.id, action: 'updated' });
        updated += 1;
      } else {
        maxZ += 1;
        const el = buildStoryAssetElement({ ...it, position, zIndex: maxZ });
        mutations.push({ kind: 'add', element: el });
        plan.push({ kind: 'asset', assetId: it.assetId, elementId: el.id, action: 'added' });
        added += 1;
      }
      return;
    }
    const existing = elements.find((e) => e.type === 'story-shot'
      && String(e.storyShot?.shotId ?? '') === it.shotId
      && (!e.storyShot?.storyProjectId || !it.storyProjectId || String(e.storyShot.storyProjectId) === it.storyProjectId));
    if (existing) {
      const autoFit = autoSize && shotSizes.get(it.shotId);
      const nextSize = autoFit ? { width: autoFit.width, height: autoFit.height } : resolveStoryCardSize(existing.size);
      // keep the user's manual layout; only old auto-grid cards are re-flowed when the size is upgraded
      const legacyGrid = nextSize.width !== Number(existing.size?.width) && isLegacyAutoGridPosition(existing.position, index);
      const nextPosition = (reflow || legacyGrid) ? { ...position } : existing.position;
      const fresh = buildStoryShotElement({ ...it, position: nextPosition, zIndex: existing.zIndex, size: nextSize, existingId: existing.id });
      // keep the original createdAt so an unchanged re-sync is a true no-op (no write, no revision bump)
      if (existing.storyShot?.storyWorkbenchContext?.createdAt) {
        fresh.storyShot.storyWorkbenchContext.createdAt = existing.storyShot.storyWorkbenchContext.createdAt;
      }
      const next = { fileName: fresh.fileName, storyShot: fresh.storyShot, fileMetadata: fresh.fileMetadata, generator: fresh.generator, size: nextSize, position: nextPosition };
      const prev = { fileName: existing.fileName, storyShot: existing.storyShot, fileMetadata: existing.fileMetadata, generator: existing.generator, size: existing.size, position: existing.position };
      if (canonicalJson(next) === canonicalJson(prev)) {
        plan.push({ kind: 'shot', shotId: it.shotId, shotNo: it.shotNo, elementId: existing.id, action: 'unchanged' });
        return;
      }
      mutations.push({ kind: 'update', elementId: existing.id, patch: next });
      plan.push({ kind: 'shot', shotId: it.shotId, shotNo: it.shotNo, elementId: existing.id, action: 'updated' });
      updated += 1;
    } else {
      maxZ += 1;
      const autoFit = autoSize && shotSizes.get(it.shotId);
      const size = autoFit ? { width: autoFit.width, height: autoFit.height } : { ...STORY_CARD_DEFAULT_SIZE };
      const el = buildStoryShotElement({ ...it, position, zIndex: maxZ, size });
      mutations.push({ kind: 'add', element: el });
      plan.push({ kind: 'shot', shotId: it.shotId, shotNo: it.shotNo, elementId: el.id, action: 'added' });
      added += 1;
    }
  });

  if (p.dryRun === true) {
    return { canvasId, dryRun: true, source, storyProjectId: storyProjectId || undefined, episodeId: episodeId || undefined, total: items.length, added, updated, plan, mutationCount: mutations.length };
  }
  if (!mutations.length) {
    return {
      canvasId, source,
      storyProjectId: storyProjectId || undefined, episodeId: episodeId || undefined,
      total: items.length, added: 0, updated: 0, unchanged: items.length, plan,
      noChange: true, delivery: 'none',
      note: '所有条目与画布现有节点一致，未发送任何写入（无 revision 变化）',
    };
  }
  const w = await executeRestWrite(ctx, { clients, canvasId, mutations, extra: { storyProjectId: storyProjectId || undefined, episodeId: episodeId || undefined, added, updated, plan } });
  audit(ctx, canvasId, { phase: 'sync_story', delivery: w.delivery, revision: w.revision });
  return { canvasId, source, storyProjectId: storyProjectId || undefined, episodeId: episodeId || undefined, total: items.length, added, updated, unchanged: items.length - added - updated, plan, delivery: w.delivery, live: w.live, flushed: w.flushed, revision: w.revision };
}

import { CODES, canvasError, diag } from '../core/errors.js';
import { deepClone, stripRuntimeFields, buildRemoveMutations } from '../core/document.js';
import { computeLayout } from '../core/layout.js';
import { newElementId } from '../core/ids.js';
import { placeNewElement, withDefaultAnchorSpacing } from '../core/placement.js';
import { readDefaultViewport, writeDefaultViewport } from '../store/viewport-default.js';
import {
  buildClients, targetCanvasId, loadDoc, executeRestWrite, assertCanWriteCanvas, audit, resolvePlacementWithHints,
} from '../runtime/context.js';

export const TYPE_DEFAULTS = {
  image: { width: 512, height: 512 },
  video: { width: 640, height: 360 },
  audio: { width: 320, height: 80 },
  text: { width: 400, height: 120 },
  // WebUI KonvaSubtitleElement renders at DEFAULT_SUBTITLE_DISPLAY_SIZE = 1200×800 (ignores stored
  // element.size); keep the persisted size in sync so placement/overlap checks reserve the real card.
  subtitle: { width: 1200, height: 800 },
  group: { width: 600, height: 400 },
  connector: { width: 0, height: 0 },
  // same 640×400 default as WebUI story cards (title at y=20 / description at y=50 needs the wider card)
  'story-asset': { width: 640, height: 400 },
  'story-shot': { width: 640, height: 400 },
};

function numOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function maxZ(elements) {
  let z = 0;
  for (const e of elements) z = Math.max(z, Number(e.zIndex) || 0);
  return z;
}

// WebUI KonvaTextElement renders rich text at TEXT_CANVAS_FONT_SCALE (5×): element.size is the
// display frame, while fontSize / baseSize are measured in the 1/5 base coordinate space. A text
// node created with a fixed 400×120 (or caller-supplied 160×50) frame therefore clips most of a
// 28px label. Estimate a matching frame from the actual lines + fontSize instead.
export const TEXT_CANVAS_FONT_SCALE = 5;
const TEXT_MAX_DISPLAY_WIDTH = 1800;

function isFullWidthChar(char) {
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

function estimateTextLineBaseWidth(line, fontSize, letterSpacing) {
  const chars = Array.from(String(line || ''));
  const units = chars.reduce((total, char) => {
    if (/\s/.test(char)) return total + 0.33;
    return total + (isFullWidthChar(char) ? 1 : 0.58);
  }, 0);
  return units * fontSize + Math.max(0, chars.length - 1) * letterSpacing;
}

export function computeTextNodeSize({ text = '', richTextHtml = '', fontSize = 48, lineHeight = 1.2, letterSpacing = 0 } = {}) {
  let content = String(text ?? '').replace(/\r\n?/g, '\n').trim();
  if (!content && richTextHtml) {
    content = String(richTextHtml)
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li|h[1-6])>/gi, '\n')
      .replace(/<[^>]*>/g, '')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .trim();
  }
  const font = Number(fontSize) > 0 ? Number(fontSize) : 48;
  const lh = Number(lineHeight) > 0 ? Number(lineHeight) : 1.2;
  const ls = Number.isFinite(Number(letterSpacing)) ? Number(letterSpacing) : 0;
  const lines = content ? content.split('\n') : [''];
  const widths = lines.map((line) => estimateTextLineBaseWidth(line, font, ls));
  const longest = Math.max(0, ...widths);
  const horizontalPad = Math.max(8, Math.ceil(font * 0.25));
  const naturalBaseWidth = Math.max(20, Math.ceil(longest + horizontalPad));
  const maxBaseWidth = TEXT_MAX_DISPLAY_WIDTH / TEXT_CANVAS_FONT_SCALE;
  const baseWidth = Math.min(naturalBaseWidth, maxBaseWidth);
  const measureWidth = Math.max(1, baseWidth - horizontalPad);
  const lineCount = widths.reduce((sum, width) => sum + (width > 0 ? Math.max(1, Math.ceil(width / measureWidth)) : 1), 0);
  const verticalPad = Math.max(2, Math.ceil(font * 0.12));
  const baseHeight = Math.ceil(lineCount * font * lh + verticalPad * 2);
  return {
    width: Math.max(20, Math.ceil(baseWidth * TEXT_CANVAS_FONT_SCALE)),
    height: Math.max(20, Math.ceil(baseHeight * TEXT_CANVAS_FONT_SCALE)),
  };
}

function mapWriteHttp(res, what) {
  if (res?.status === 401) return canvasError(CODES.NEEDS_LOGIN, `${what}：需要登录（401）`, { stage: 'auth', httpStatus: 401 });
  if (res?.status === 403) return canvasError(CODES.BLOCKED, `${what}：无权限或策略拒绝（403）`, { stage: 'permission', httpStatus: 403, reason: String(res?.json?.error || res?.json?.errorCode || 'forbidden') });
  if (res?.status === 'ERR') return canvasError(CODES.UNKNOWN, `${what}结果不确定（网络异常），请先 read 核对`, { stage: 'io' });
  return canvasError(CODES.INTERNAL, `${what}失败：${res?.json?.message || res?.json?.error || res?.text || `HTTP ${res?.status}`}`, { stage: 'fetch', httpStatus: typeof res?.status === 'number' ? res.status : undefined });
}

export async function updateCanvas(ctx) {
  const p = ctx.params || {};
  const clients = await buildClients(ctx);
  const canvasId = targetCanvasId(ctx, p);
  const name = String(p.name ?? '').trim();
  if (!name) throw canvasError(CODES.INVALID_INPUT, 'name 不能为空', { stage: 'validate' });
  if (p.dryRun === true) {
    return { canvasId, dryRun: true, delivery: 'rest', live: false, mutation: { kind: 'updateCanvas', name } };
  }
  await assertCanWriteCanvas(ctx, clients, { canvasId, groupId: ctx.runContext?.groupId });
  const started = Date.now();
  const res = await clients.canvas.renameCanvas({ id: canvasId, name });
  if (!res?.ok || res?.json?.success === false) {
    audit(ctx, canvasId, { phase: 'rename', ok: false, durationMs: Date.now() - started });
    throw mapWriteHttp(res, '重命名画布');
  }
  audit(ctx, canvasId, { phase: 'rename', delivery: 'rest', durationMs: Date.now() - started });
  return { canvasId, name, ok: true, delivery: 'rest', live: false, flushed: false, degraded: false };
}

export async function add(ctx) {
  const p = ctx.params || {};
  const clients = await buildClients(ctx);
  const canvasId = targetCanvasId(ctx, p);
  const type = String(p.type || '').trim();
  if (!type) throw canvasError(CODES.INVALID_INPUT, 'add 需要 type', { stage: 'validate' });
  const current = await loadDoc(clients, canvasId);
  const elements = current.canvasData.elements || [];
  const props = p.props && typeof p.props === 'object' && !Array.isArray(p.props) ? deepClone(p.props) : {};
  const dims = TYPE_DEFAULTS[type] || { width: 400, height: 300 };
  const id = String(p.elementId || props.id || newElementId(type)).trim();
  if (elements.some((e) => e.id === id)) {
    throw canvasError(CODES.CONFLICT, `元素 ${id} 已存在（add 不覆盖；改现有元素请用 update）`, { stage: 'conflict', reason: 'element_exists' });
  }
  let width = numOr(p.width, numOr(props.size?.width, dims.width));
  let height = numOr(p.height, numOr(props.size?.height, dims.height));
  if (type === 'text') {
    if (props.fontSize === undefined || props.fontSize === null || props.fontSize === '') props.fontSize = 48;
    const fontSize = numOr(props.fontSize, 48);
    const fitted = computeTextNodeSize({
      text: props.text ?? '',
      richTextHtml: props.richTextHtml ?? '',
      fontSize,
      lineHeight: props.lineHeight,
      letterSpacing: props.letterSpacing,
    });
    // Never create a text node smaller than needed to display its content; preserve explicit larger sizes.
    width = Math.max(width, fitted.width);
    height = Math.max(height, fitted.height);
    if (props.textScale === undefined) props.textScale = 1;
    if (props.fontFamily === undefined) props.fontFamily = 'Arial';
    if (props.color === undefined) props.color = '#ffffff';
    if (props.textAlign === undefined) props.textAlign = 'left';
    if (props.baseSize === undefined) {
      props.baseSize = { width: Math.ceil(width / TEXT_CANVAS_FONT_SCALE), height: Math.ceil(height / TEXT_CANVAS_FONT_SCALE) };
    }
  }
  const elem = stripRuntimeFields(props);
  // No explicit position -> smart placement (default: viewport-center nearest free spot; agent can
  // pass placement {mode,center,viewport,spacing} or x/y).
  const explicit = {
    x: p.x !== undefined ? p.x : props.position?.x,
    y: p.y !== undefined ? p.y : props.position?.y,
  };
  const effectiveParams = await resolvePlacementWithHints(ctx, {
    clients, canvasId, elements, params: p,
    hasExplicit: explicit.x !== undefined || explicit.y !== undefined,
    enabled: p.dryRun !== true,
  });
  const spacedParams = withDefaultAnchorSpacing(elements, effectiveParams, { width, height });
  const placed = placeNewElement({
    doc: current.canvasData, elements, size: { width, height }, params: spacedParams,
    explicit,
    config: ctx.deps.getConfig(),
  });
  const element = {
    ...elem,
    id,
    type,
    position: placed.position,
    size: { width, height },
    rotation: numOr(p.rotation, numOr(props.rotation, 0)),
    zIndex: numOr(p.zIndex, numOr(props.zIndex, maxZ(elements) + 1)),
  };
  const mutations = [{ kind: 'add', element }];
  const result = await executeRestWrite(ctx, { clients, canvasId, mutations, dryRun: p.dryRun === true, extra: { element, created: true, placement: placed.info } });
  return result;
}

export async function update(ctx) {
  const p = ctx.params || {};
  const clients = await buildClients(ctx);
  const canvasId = targetCanvasId(ctx, p);
  const elementId = String(p.elementId || ctx.elementId || '').trim();
  if (!elementId) throw canvasError(CODES.INVALID_INPUT, 'update 需要 elementId', { stage: 'validate' });
  if (!p.patch || typeof p.patch !== 'object' || Array.isArray(p.patch)) {
    throw canvasError(CODES.INVALID_INPUT, 'update 需要 patch 对象', { stage: 'validate' });
  }
  const current = await loadDoc(clients, canvasId);
  if (!(current.canvasData.elements || []).some((e) => e.id === elementId)) {
    throw canvasError(CODES.NOT_FOUND, `元素不存在：${elementId}`, { stage: 'validate' });
  }
  const deleteKeys = Array.isArray(p.deleteKeys) ? p.deleteKeys.map(String) : undefined;
  const mutations = [{ kind: 'update', elementId, patch: deepClone(p.patch), ...(deleteKeys?.length ? { deleteKeys } : {}) }];
  return executeRestWrite(ctx, { clients, canvasId, mutations, dryRun: p.dryRun === true, extra: { elementId } });
}

/**
 * Compute position updates for move(). WebUI stores group children at canvas-absolute positions,
 * so moving a group must translate every descendant (children, grandchildren, …) by the same
 * delta while keeping group.size unchanged.
 */
export function computeMoveUpdates(elements, ids, { x, y, dx, dy } = {}) {
  const hasXY = x !== undefined || y !== undefined;
  const hasD = dx !== undefined || dy !== undefined;
  const deltas = new Map();
  const visit = (id, parentDelta, isRoot) => {
    if (deltas.has(id)) return;
    const el = elements.find((e) => e.id === id);
    if (!el) throw canvasError(CODES.NOT_FOUND, `元素不存在：${id}`, { stage: 'validate' });
    let delta = parentDelta;
    if (isRoot) {
      const cx = numOr(el.position?.x, 0);
      const cy = numOr(el.position?.y, 0);
      delta = hasXY
        ? { x: (x !== undefined ? numOr(x, cx) : cx) - cx, y: (y !== undefined ? numOr(y, cy) : cy) - cy }
        : { x: numOr(dx, 0), y: numOr(dy, 0) };
    }
    deltas.set(id, delta);
    if (el.type === 'group') {
      for (const child of elements) {
        // Descendants follow the group's delta; x/y are only the group's target position.
        if (child.parentGroupId === id && child.type !== 'connector') visit(child.id, delta, false);
      }
    }
  };
  for (const id of ids) visit(id, { x: 0, y: 0 }, true);
  return [...deltas.entries()].map(([elementId, delta]) => {
    const el = elements.find((e) => e.id === elementId);
    const pos = el.position || {};
    return {
      elementId,
      position: { ...pos, x: numOr(pos.x, 0) + delta.x, y: numOr(pos.y, 0) + delta.y },
    };
  });
}

export async function move(ctx) {
  const p = ctx.params || {};
  const clients = await buildClients(ctx);
  const canvasId = targetCanvasId(ctx, p);
  const current = await loadDoc(clients, canvasId);
  const elements = current.canvasData.elements || [];
  const ids = [];
  if (p.elementId || ctx.elementId) ids.push(String(p.elementId || ctx.elementId));
  if (Array.isArray(p.elementIds)) for (const id of p.elementIds) if (id !== undefined && id !== null && String(id)) ids.push(String(id));
  const uniqueIds = [...new Set(ids)];
  if (!uniqueIds.length) throw canvasError(CODES.INVALID_INPUT, 'move 需要 elementId 或 elementIds', { stage: 'validate' });
  const hasXY = p.x !== undefined || p.y !== undefined;
  const hasD = p.dx !== undefined || p.dy !== undefined;
  if (!hasXY && !hasD) throw canvasError(CODES.INVALID_INPUT, 'move 需要 x/y 或 dx/dy', { stage: 'validate' });
  const updates = computeMoveUpdates(elements, uniqueIds, { x: p.x, y: p.y, dx: p.dx, dy: p.dy });
  const mutations = updates.map((u) => ({ kind: 'update', elementId: u.elementId, patch: { position: u.position } }));
  return executeRestWrite(ctx, {
    clients, canvasId, mutations, dryRun: p.dryRun === true,
    extra: { elementIds: uniqueIds, affectedElementIds: updates.map((u) => u.elementId) },
  });
}

/**
 * Pure duplicate builder (exported for tests):
 * - a copied element is always top-level (never added to the source's parent group childrenIds)
 * - group children keep canvas-absolute coordinates → copy position is already absolute
 */
export function buildDuplicateElement(elements, src, { offsetX, offsetY } = {}) {
  const copy = stripRuntimeFields(deepClone(src));
  copy.id = newElementId(src.type || 'el');
  // group children are stored in canvas-absolute coordinates: a duplicate becomes a top-level
  // element at its own position (it is not added to the parent group's childrenIds)
  let baseX = numOr(src.position?.x, 0);
  let baseY = numOr(src.position?.y, 0);
  if (src.parentGroupId) {
    delete copy.parentGroupId;
  }
  copy.position = {
    x: baseX + numOr(offsetX, 40),
    y: baseY + numOr(offsetY, 40),
  };
  copy.zIndex = maxZ(elements) + 1;
  if (src.type === 'group') {
    copy.childrenIds = [];
    if (copy.name) copy.name = `${copy.name} copy`;
    if (copy.groupName) copy.groupName = `${copy.groupName} copy`;
  }
  return copy;
}

export async function duplicate(ctx) {
  const p = ctx.params || {};
  const clients = await buildClients(ctx);
  const canvasId = targetCanvasId(ctx, p);
  const elementId = String(p.elementId || ctx.elementId || '').trim();
  if (!elementId) throw canvasError(CODES.INVALID_INPUT, 'duplicate 需要 elementId', { stage: 'validate' });
  const current = await loadDoc(clients, canvasId);
  const elements = current.canvasData.elements || [];
  const src = elements.find((e) => e.id === elementId);
  if (!src) throw canvasError(CODES.NOT_FOUND, `元素不存在：${elementId}`, { stage: 'validate' });
  const copy = buildDuplicateElement(elements, src, { offsetX: p.offsetX, offsetY: p.offsetY });
  const mutations = [{ kind: 'add', element: copy }];
  return executeRestWrite(ctx, { clients, canvasId, mutations, dryRun: p.dryRun === true, extra: { sourceElementId: elementId, element: copy } });
}

export async function deleteElement(ctx) {
  const p = ctx.params || {};
  if (p.confirm !== true) {
    throw canvasError(CODES.NEEDS_CONFIRM, '删除是破坏性操作：请先向用户确认，并传 params.confirm=true', {
      stage: 'validate',
      reason: 'confirm_required',
      extra: { action: 'delete', confirmRequired: true },
    });
  }
  const clients = await buildClients(ctx);
  const canvasId = targetCanvasId(ctx, p);
  const elementId = String(p.elementId || ctx.elementId || '').trim();
  if (!elementId) throw canvasError(CODES.INVALID_INPUT, 'delete 需要 elementId', { stage: 'validate' });
  const current = await loadDoc(clients, canvasId);
  const elements = current.canvasData.elements || [];
  const mutations = buildRemoveMutations(elements, elementId);
  if (!mutations) throw canvasError(CODES.NOT_FOUND, `元素不存在：${elementId}`, { stage: 'validate' });
  return executeRestWrite(ctx, { clients, canvasId, mutations, dryRun: p.dryRun === true, extra: { deletedElementId: elementId, affectedCount: mutations.length } });
}

export async function connect(ctx) {
  const p = ctx.params || {};
  const clients = await buildClients(ctx);
  const canvasId = targetCanvasId(ctx, p);
  const from = String(p.fromElementId || '').trim();
  const to = String(p.toElementId || '').trim();
  if (!from || !to) throw canvasError(CODES.INVALID_INPUT, 'connect 需要 fromElementId 与 toElementId', { stage: 'validate' });
  if (from === to) throw canvasError(CODES.INVALID_INPUT, 'connect 的两个端点不能相同', { stage: 'validate' });
  const current = await loadDoc(clients, canvasId);
  const elements = current.canvasData.elements || [];
  for (const id of [from, to]) {
    if (!elements.some((e) => e.id === id)) throw canvasError(CODES.NOT_FOUND, `端点元素不存在：${id}`, { stage: 'validate' });
  }
  const props = p.props && typeof p.props === 'object' && !Array.isArray(p.props) ? deepClone(p.props) : {};
  const connector = {
    ...stripRuntimeFields(props),
    id: newElementId('connector'),
    type: 'connector',
    position: { x: 0, y: 0 },
    size: { width: 0, height: 0 },
    rotation: 0,
    zIndex: maxZ(elements) + 1,
    startElementId: from,
    endElementId: to,
    connectorType: String(p.connectorType || 'default'),
  };
  const mutations = [{ kind: 'add', element: connector }];
  return executeRestWrite(ctx, { clients, canvasId, mutations, dryRun: p.dryRun === true, extra: { element: connector } });
}

export const GROUP_DEFAULT_PADDING = 28;
export const GROUP_MIN_SIZE = { width: 320, height: 220 };

/** WebUI group frame: union of children's absolute bounds + 28px padding, min 320×220. */
export function computeGroupFrame(targets) {
  const bounds = targets.map((e) => {
    const x = numOr(e?.position?.x, 0);
    const y = numOr(e?.position?.y, 0);
    const w = numOr(e?.size?.width, 0);
    const h = numOr(e?.size?.height, 0);
    return { minX: x, minY: y, maxX: x + w, maxY: y + h };
  });
  if (bounds.length === 0) return { position: { x: 0, y: 0 }, size: { ...GROUP_MIN_SIZE } };
  const minX = Math.min(...bounds.map((b) => b.minX));
  const minY = Math.min(...bounds.map((b) => b.minY));
  const maxX = Math.max(...bounds.map((b) => b.maxX));
  const maxY = Math.max(...bounds.map((b) => b.maxY));
  return {
    position: { x: minX - GROUP_DEFAULT_PADDING, y: minY - GROUP_DEFAULT_PADDING },
    size: {
      width: Math.max(maxX - minX + GROUP_DEFAULT_PADDING * 2, GROUP_MIN_SIZE.width),
      height: Math.max(maxY - minY + GROUP_DEFAULT_PADDING * 2, GROUP_MIN_SIZE.height),
    },
  };
}

export async function group(ctx) {
  const p = ctx.params || {};
  const clients = await buildClients(ctx);
  const canvasId = targetCanvasId(ctx, p);
  const ids = Array.isArray(p.elementIds) ? p.elementIds.map(String).filter(Boolean) : [];
  if (ids.length < 2) throw canvasError(CODES.INVALID_INPUT, 'group 需要至少 2 个 elementIds', { stage: 'validate' });
  const current = await loadDoc(clients, canvasId);
  const elements = current.canvasData.elements || [];
  const targets = [];
  for (const id of ids) {
    const el = elements.find((e) => e.id === id);
    if (!el) throw canvasError(CODES.NOT_FOUND, `元素不存在：${id}`, { stage: 'validate' });
    if (el.type === 'connector') throw canvasError(CODES.INVALID_INPUT, `connector 不能加入分组：${id}`, { stage: 'validate' });
    if (el.parentGroupId) throw canvasError(CODES.CONFLICT, `元素 ${id} 已在其它分组中，请先移出`, { stage: 'conflict' });
    targets.push(el);
  }
  const frame = computeGroupFrame(targets);
  const gid = String(p.groupId || newElementId('group')).trim();
  if (elements.some((e) => e.id === gid)) throw canvasError(CODES.CONFLICT, `分组 id 已存在：${gid}`, { stage: 'conflict' });
  const groupName = String(p.name || 'Group');
  const groupEl = {
    id: gid,
    type: 'group',
    name: groupName,
    groupName,
    groupPadding: GROUP_DEFAULT_PADDING,
    parentGroupId: null,
    position: frame.position,
    size: frame.size,
    rotation: 0,
    zIndex: maxZ(elements) + 1,
    childrenIds: [...ids],
  };
  const mutations = [
    { kind: 'add', element: groupEl },
    ...targets.map((el) => ({
      kind: 'update',
      elementId: el.id,
      // WebUI keeps group children in canvas-absolute coordinates; grouping only links parentGroupId.
      patch: { parentGroupId: gid },
    })),
  ];
  return executeRestWrite(ctx, { clients, canvasId, mutations, dryRun: p.dryRun === true, extra: { groupId: gid, element: groupEl, memberIds: ids } });
}

export async function layout(ctx) {
  const p = ctx.params || {};
  const clients = await buildClients(ctx);
  const canvasId = targetCanvasId(ctx, p);
  const current = await loadDoc(clients, canvasId);
  const elements = current.canvasData.elements || [];
  const layoutOptions = {
    mode: p.mode, columns: p.columns, cellWidth: p.cellWidth, cellHeight: p.cellHeight, gap: p.gap,
    gapX: p.gapX, gapY: p.gapY, gridSize: p.gridSize, maxRowWidth: p.maxRowWidth, originX: p.originX, originY: p.originY,
    prioritizeTypes: p.prioritizeTypes,
  };
  const isAuto = layoutOptions.mode === undefined || String(layoutOptions.mode) === 'auto';
  const canvasRoot = ctx.deps.getCanvasRoot();
  const hasRect = (r) => r && typeof r === 'object' && [r.minX, r.minY, r.maxX, r.maxY].every((v) => Number.isFinite(Number(v)));
  // The live WebUI viewport rect (world coordinates) is the default basis for auto layout. It can
  // be passed explicitly or remembered per canvas via rememberViewport=true (window/zoom changes
  // cannot be observed from server data: canvas_data's saved zoom/pan can lag the live UI).
  let rect = hasRect(p.visibleRect) ? p.visibleRect : null;
  let viewportSource = rect ? 'explicit' : 'none';
  if (!rect && isAuto) {
    const stored = readDefaultViewport(canvasRoot, canvasId);
    if (stored?.visibleRect) {
      rect = stored.visibleRect;
      viewportSource = 'default';
    }
  }
  let defaultViewportSaved = false;
  if (rect && isAuto) {
    const visibleWidth = Number(rect.maxX) - Number(rect.minX);
    const padding = Number.isFinite(Number(p.margin))
      ? Math.max(0, Number(p.margin))
      : Math.min(160, Math.max(48, visibleWidth * 0.04));
    layoutOptions.viewportBounds = {
      minX: Number(rect.minX) + padding, minY: Number(rect.minY) + padding,
      maxX: Number(rect.maxX) - padding, maxY: Number(rect.maxY) - padding,
    };
    if (layoutOptions.originX === undefined || layoutOptions.originX === null) layoutOptions.originX = Number(rect.minX) + padding;
    if (layoutOptions.originY === undefined || layoutOptions.originY === null) layoutOptions.originY = Number(rect.minY) + padding;
    if (p.visibleRect && (p.rememberViewport === true || p.saveViewport === true)) {
      const saved = writeDefaultViewport(canvasRoot, canvasId, {
        visibleRect: rect, padding,
        width: p.viewportWidth ?? p.width, height: p.viewportHeight ?? p.height, zoom: p.zoom, panOffset: p.panOffset,
      });
      defaultViewportSaved = Boolean(saved);
    }
  }
  // Fallback when no viewport is known: wider default row than WebUI's 1800px fallback.
  if (isAuto && (layoutOptions.maxRowWidth === undefined || layoutOptions.maxRowWidth === null)) {
    layoutOptions.maxRowWidth = 3200;
  }
  const updates = computeLayout(elements, layoutOptions);
  if (!updates.length) throw canvasError(CODES.NOT_FOUND, '没有可排版的顶层元素', { stage: 'validate' });
  // Groups keep children in absolute coordinates: translate every descendant by the group's delta.
  const byId = new Map(elements.map((e) => [e.id, e]));
  const allUpdates = [];
  const seen = new Set();
  for (const u of updates) {
    if (seen.has(u.elementId)) continue;
    seen.add(u.elementId);
    allUpdates.push(u);
    const el = byId.get(u.elementId);
    if (el?.type === 'group') {
      const deltaX = numOr(u.position?.x, 0) - numOr(el.position?.x, 0);
      const deltaY = numOr(u.position?.y, 0) - numOr(el.position?.y, 0);
      const queue = [el.id];
      while (queue.length) {
        const id = queue.shift();
        for (const child of elements) {
          if (child.parentGroupId !== id || seen.has(child.id) || child.type === 'connector') continue;
          seen.add(child.id);
          const cp = child.position || {};
          allUpdates.push({ elementId: child.id, position: { ...cp, x: numOr(cp.x, 0) + deltaX, y: numOr(cp.y, 0) + deltaY } });
          if (child.type === 'group') queue.push(child.id);
        }
      }
    }
  }
  const mutations = allUpdates.map((u) => ({ kind: 'update', elementId: u.elementId, patch: { position: u.position } }));
  return executeRestWrite(ctx, {
    clients, canvasId, mutations, dryRun: p.dryRun === true,
    extra: {
      updated: allUpdates.length, topLevelUpdated: updates.length, updates: allUpdates,
      viewportSource, defaultViewportSaved,
      ...(layoutOptions.viewportBounds ? { viewportBounds: layoutOptions.viewportBounds } : {}),
    },
  });
}

import { CODES, canvasError } from './errors.js';

/**
 * Pure geometry for new-element placement in canvas coordinates (no I/O).
 *
 * Coordinate convention (same as WebUI CanvasArea / canvasViewportBounds):
 *   screen = canvas * scale + panOffset          scale = zoom / 100
 *   canvas = (screen - panOffset) / scale
 * Viewport center in canvas coords = ((width/2 - panOffset.x)/scale, (height/2 - panOffset.y)/scale).
 *
 * The browser container size is not part of canvas_data; viewport size sources, in priority order:
 *   1. `placement.viewport` hint passed by the agent (what the user/agent knows about the window)
 *   2. `doc.viewport` { width, height } if a client saved one
 *   3. `config.viewportFallback` (configurable default assumption; reported as source='assumed')
 * zoom / panOffset come from the last saved canvas_data and can lag the live view.
 *
 * Placement is decided by the agent (desiredCenter / explicit x,y); this module only does the
 * deterministic geometry: viewport math + nearest free spot without moving existing elements.
 */

export const PLACEMENT_DEFAULTS = {
  spacing: 20,
  fallbackViewport: { width: 1440, height: 900 },
};

/**
 * Default gap between a linked result node and its source, aligned with WebUI copy placement
 * (horizontal max(300, sourceWidth*0.5), vertical max(200, sourceHeight*0.3)) so curved connectors
 * have a clearly visible span instead of the 20px general node spacing.
 */
export function connectorResultSpacing(size = {}, side = 'right') {
  const width = Math.max(0, Number(size?.width) || 0);
  const height = Math.max(0, Number(size?.height) || 0);
  if (side === 'above' || side === 'below') return Math.max(200, height * 0.3);
  return Math.max(300, width * 0.5);
}

/**
 * Give a new anchored node the same breathing room as a generated result node.
 * Without an explicit placement.spacing, upload/add nodes used the legacy 20px gap and appeared
 * glued to their neighbour card. Only content-anchor/near-element modes are touched; explicit
 * x/y, explicit spacing, cursor/nearest-free placement, and non-positive-size nodes are unchanged.
 */
export function withDefaultAnchorSpacing(elements = [], params = {}, size = null) {
  const p = params && typeof params === 'object' ? params : {};
  if (p.x !== undefined || p.y !== undefined) return p;
  if (size && !(Number(size?.width) > 0 && Number(size?.height) > 0)) return p;
  const raw = p.placement;
  let placement;
  if (raw === undefined || raw === null) placement = { mode: 'content-anchor' };
  else if (typeof raw === 'string') placement = { mode: raw };
  else if (raw && typeof raw === 'object' && !Array.isArray(raw)) placement = { ...raw };
  else return p;
  const mode = String(placement.mode || 'content-anchor').trim().toLowerCase();
  if (mode !== 'content-anchor' && mode !== 'near-element') return p;
  if (placement.spacing !== undefined && placement.spacing !== null && Number.isFinite(toNum(placement.spacing)) && toNum(placement.spacing) >= 0) return p;
  const anchorId = placement.elementId ?? placement.anchorElementId;
  let anchor = null;
  if (anchorId !== undefined && anchorId !== null && String(anchorId).trim()) {
    anchor = (Array.isArray(elements) ? elements : []).find((e) => e && e.id === String(anchorId).trim() && elementAabb(e)) || null;
  } else if (mode === 'content-anchor') {
    let best = null;
    let bestZ = Number.NEGATIVE_INFINITY;
    (Array.isArray(elements) ? elements : []).forEach((el, index) => {
      if (!elementAabb(el)) return;
      const z = Number.isFinite(toNum(el?.zIndex)) ? toNum(el.zIndex) : index;
      if (!best || z >= bestZ) { best = el; bestZ = z; }
    });
    anchor = best;
  }
  if (!anchor) return p;
  const side = normalizeSide(placement.side) || 'right';
  return {
    ...p,
    placement: { ...placement, mode, spacing: connectorResultSpacing(anchor.size, side) },
  };
}

const finite = (v) => typeof v === 'number' ? Number.isFinite(v) : (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)));
const toNum = (v) => Number(v);
const round3 = (v) => Math.round(v * 1000) / 1000;
const posZero = (v) => (v === 0 ? 0 : v); // avoid -0 in JSON/deep-equal output

export function normalizeSize(size) {
  if (!size || typeof size !== 'object') return null;
  const width = toNum(size.width);
  const height = toNum(size.height);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  return { width, height };
}

export function normalizeCenter(center) {
  if (!center || typeof center !== 'object') return null;
  if (!finite(center.x) || !finite(center.y)) return null;
  const x = toNum(center.x);
  const y = toNum(center.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

export function normalizeViewportSize(viewport) {
  if (!viewport || typeof viewport !== 'object') return null;
  const width = toNum(viewport.width);
  const height = toNum(viewport.height);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  return { width, height };
}

/** Resolve the viewport facts from canvas data + optional hint + config fallback. */
export function resolveViewport({ doc, viewportHint, config } = {}) {
  const rawZoom = toNum(doc?.zoom);
  const zoom = Number.isFinite(rawZoom) && rawZoom > 0 ? rawZoom : 25;
  const scale = zoom / 100;
  const rawPan = doc?.panOffset && typeof doc.panOffset === 'object' ? doc.panOffset : null;
  const panOffset = {
    x: posZero(Number.isFinite(toNum(rawPan?.x)) ? toNum(rawPan?.x) : 0),
    y: posZero(Number.isFinite(toNum(rawPan?.y)) ? toNum(rawPan?.y) : 0),
  };
  let size = normalizeViewportSize(viewportHint);
  let source = size ? 'hint' : 'none';
  if (!size) {
    const saved = normalizeViewportSize(doc?.viewport);
    if (saved) { size = saved; source = 'canvas_data'; }
  }
  if (!size) {
    const fallback = normalizeViewportSize(
      config?.viewportFallback ?? config?.assumedViewport ?? PLACEMENT_DEFAULTS.fallbackViewport,
    );
    if (fallback) { size = fallback; source = 'assumed'; }
  }
  const visibleRect = size ? {
    minX: posZero((-panOffset.x) / scale),
    minY: posZero((-panOffset.y) / scale),
    maxX: (-panOffset.x + size.width) / scale,
    maxY: (-panOffset.y + size.height) / scale,
  } : null;
  const center = size ? {
    x: (size.width / 2 - panOffset.x) / scale,
    y: (size.height / 2 - panOffset.y) / scale,
  } : null;
  return {
    zoom,
    scale,
    panOffset,
    width: size?.width ?? null,
    height: size?.height ?? null,
    size: size ? { ...size } : null,
    source,
    visibleRect,
    center,
  };
}

/** Viewport facts exposed to the agent by read/snapshot (never throws). */
export function describeViewport({ doc, config } = {}) {
  const vp = resolveViewport({ doc, config });
  return {
    zoom: vp.zoom,
    scale: vp.scale,
    panOffset: vp.panOffset,
    width: vp.width,
    height: vp.height,
    size: vp.size,
    source: vp.source,
    assumed: vp.source === 'assumed',
    visibleRect: vp.visibleRect,
    center: vp.center,
    note: 'zoom/panOffset 来自最近保存的 canvas_data（可能滞后于实时视图）；视口宽高优先取 canvas_data.viewport，否则为估算值（source=assumed；调用方也可在 placement.viewport 传入窗口宽高）。新节点默认按内容锚定摆放（实时光标/选中元素，或最新元素的右侧空位），视口中心只作无内容时的兜底。',
  };
}

/** Axis-aligned rect of a top-level element; null if hidden/connector/invalid. */
export function elementAabb(el) {
  if (!el || typeof el !== 'object' || el.isHidden === true) return null;
  if (el.type === 'connector' || el.parentGroupId) return null;
  const pos = el.position || {};
  const size = el.size || {};
  const x = toNum(pos.x);
  const y = toNum(pos.y);
  const w = toNum(size.width);
  const h = toNum(size.height);
  if (![x, y, w, h].every(Number.isFinite)) return null;
  if (w <= 0 || h <= 0) return null;
  return { minX: x, minY: y, maxX: x + w, maxY: y + h };
}

export function occupiedRectsOf(elements) {
  const out = [];
  for (const el of Array.isArray(elements) ? elements : []) {
    const rect = elementAabb(el);
    if (rect) out.push(rect);
  }
  return out;
}

function overlapsWithSpacing(candidate, obstacle, spacing) {
  return !(
    candidate.maxX + spacing <= obstacle.minX ||
    candidate.minX >= obstacle.maxX + spacing ||
    candidate.maxY + spacing <= obstacle.minY ||
    candidate.minY >= obstacle.maxY + spacing
  );
}

/**
 * Nearest free position for a new node of `size` around `desiredCenter` (node center, canvas coords).
 * Ported from WebUI `findNearestFreeNodePosition` (canvasNodePlacement.ts): existing elements are
 * immutable obstacles; candidates come from their edges, so a collision moves the new node to the
 * nearest free side instead of scanning only to the right. Existing nodes are never moved.
 */
export function findNearestFreePosition({ desiredCenter, size, occupiedRects = [], minSpacing, preferRect } = {}) {
  const sz = normalizeSize(size);
  if (!sz) throw canvasError(CODES.INVALID_INPUT, 'placement.size 需要正数 width/height', { stage: 'validate' });
  const center = normalizeCenter(desiredCenter);
  if (!center) throw canvasError(CODES.INVALID_INPUT, 'placement 需要有效的目标中心 {x,y}（画布坐标）', { stage: 'validate' });
  const spacing = Number.isFinite(toNum(minSpacing)) && toNum(minSpacing) >= 0 ? toNum(minSpacing) : PLACEMENT_DEFAULTS.spacing;
  const width = sz.width;
  const height = sz.height;
  const initial = { x: center.x - width / 2, y: center.y - height / 2 };
  const rects = (Array.isArray(occupiedRects) ? occupiedRects : []).filter((r) =>
    r && [r.minX, r.minY, r.maxX, r.maxY].every((v) => Number.isFinite(toNum(v))) && toNum(r.maxX) > toNum(r.minX) && toNum(r.maxY) > toNum(r.minY));
  const prefer = preferRect && [preferRect.minX, preferRect.minY, preferRect.maxX, preferRect.maxY].every((v) => Number.isFinite(toNum(v)))
    && toNum(preferRect.maxX) > toNum(preferRect.minX) && toNum(preferRect.maxY) > toNum(preferRect.minY)
    ? { minX: toNum(preferRect.minX), minY: toNum(preferRect.minY), maxX: toNum(preferRect.maxX), maxY: toNum(preferRect.maxY) }
    : null;
  const isFree = (candidate) => {
    const rect = { minX: candidate.x, minY: candidate.y, maxX: candidate.x + width, maxY: candidate.y + height };
    return !rects.some((r) => overlapsWithSpacing(rect, r, spacing));
  };
  if (isFree(initial)) return { x: round3(initial.x), y: round3(initial.y), moved: false, spacing };

  const uniq = (values) => Array.from(new Set(values.filter((v) => Number.isFinite(v)).map((v) => round3(v))));
  const candidates = [];
  const seen = new Set();
  const add = (x, y) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    const nx = round3(x);
    const ny = round3(y);
    const key = `${nx}:${ny}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ x: nx, y: ny });
  };

  for (const r of rects) {
    const rightX = r.maxX + spacing;
    const leftX = r.minX - spacing - width;
    const belowY = r.maxY + spacing;
    const aboveY = r.minY - spacing - height;
    const xAligned = uniq([initial.x, r.minX, r.maxX - width]);
    const yAligned = uniq([initial.y, r.minY, r.maxY - height]);
    yAligned.forEach((y) => {
      add(rightX, y);
      add(leftX, y);
    });
    xAligned.forEach((x) => {
      add(x, belowY);
      add(x, aboveY);
    });
  }

  let best = null;
  let bestTier = Number.POSITIVE_INFINITY;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const c of candidates) {
    if (!isFree(c)) continue;
    // Visibility first: a candidate inside the visible viewport beats a nearer one outside it
    // (fully visible < center visible < outside); ties fall back to distance from desiredCenter.
    let tier = 0;
    if (prefer) {
      const candidateRect = { minX: c.x, minY: c.y, maxX: c.x + width, maxY: c.y + height };
      tier = rectInsideRect(candidateRect, prefer) ? 0
        : centerInsideRect({ x: c.x + width / 2, y: c.y + height / 2 }, prefer) ? 1 : 2;
    }
    const d = (c.x + width / 2 - center.x) ** 2 + (c.y + height / 2 - center.y) ** 2;
    if (tier < bestTier || (tier === bestTier && d < bestDist)) { best = c; bestTier = tier; bestDist = d; }
  }
  if (best) return { x: best.x, y: best.y, moved: true, spacing };
  // Globally clear fallback: right of the right-most occupied rect.
  const rightMost = rects.reduce((cur, r) => (r.maxX > cur.maxX ? r : cur), rects[0]);
  return { x: round3(rightMost.maxX + spacing), y: round3(initial.y), moved: true, spacing, fallback: 'rightmost' };
}

function centerInsideRect(center, rect) {
  return center.x >= rect.minX && center.x <= rect.maxX && center.y >= rect.minY && center.y <= rect.maxY;
}

function rectInsideRect(r, rect) {
  return r.minX >= rect.minX && r.minY >= rect.minY && r.maxX <= rect.maxX && r.maxY <= rect.maxY;
}

const PLACEMENT_MODES = new Set(['content-anchor', 'near-element', 'viewport-center', 'nearest-free', 'flow', 'explicit']);
const ANCHOR_SIDES = new Set(['right', 'left', 'above', 'below']);

function normalizeSide(side, fallback = 'right') {
  const s = String(side ?? fallback).trim().toLowerCase();
  return ANCHOR_SIDES.has(s) ? s : null;
}

/** Pick the anchor element: explicit id, or the newest visible top-level element (max zIndex, later wins). */
function resolveAnchorElement(elements, anchorId) {
  const list = Array.isArray(elements) ? elements : [];
  if (anchorId !== undefined && anchorId !== null && String(anchorId).trim() !== '') {
    const id = String(anchorId).trim();
    const el = list.find((e) => e && e.id === id);
    const rect = el ? elementAabb(el) : null;
    if (!rect) {
      throw canvasError(CODES.INVALID_INPUT, `锚点元素不存在或不可见/尺寸无效：${id}`, { stage: 'validate' });
    }
    return { element: el, rect, explicit: true };
  }
  let best = null;
  let bestZ = Number.NEGATIVE_INFINITY;
  list.forEach((el, index) => {
    const rect = elementAabb(el);
    if (!rect) return;
    const rawZ = Number(el?.zIndex);
    const z = Number.isFinite(rawZ) ? rawZ : index;
    if (!best || z >= bestZ) { best = { element: el, rect, explicit: false }; bestZ = z; }
  });
  return best;
}

/** Desired center for a new node placed on a side of the anchor rect (with spacing). */
function sideDesiredCenter({ rect, size, side, spacing }) {
  const cx = (rect.minX + rect.maxX) / 2;
  const cy = (rect.minY + rect.maxY) / 2;
  if (side === 'left') return { x: rect.minX - spacing - size.width / 2, y: cy };
  if (side === 'above') return { x: cx, y: rect.minY - spacing - size.height / 2 };
  if (side === 'below') return { x: cx, y: rect.maxY + spacing + size.height / 2 };
  return { x: rect.maxX + spacing + size.width / 2, y: cy };
}

/**
 * Merge best-effort realtime hints (user cursor / selection observed from WebUI broadcasts)
 * into default placement params. Explicit placement / x,y always wins.
 */
export function withPlacementHints({ params = {}, hints, elements = [] } = {}) {
  const p = params && typeof params === 'object' ? params : {};
  if (p.placement !== undefined && p.placement !== null) return p;
  if (p.x !== undefined || p.y !== undefined) return p;
  if (!hints || typeof hints !== 'object') return p;
  const ids = Array.isArray(hints.selectionElementIds)
    ? hints.selectionElementIds.map((v) => String(v || '').trim()).filter(Boolean)
    : [];
  for (const id of ids) {
    const el = (Array.isArray(elements) ? elements : []).find((e) => e && e.id === id);
    if (el && elementAabb(el)) {
      return { ...p, placement: { mode: 'near-element', elementId: id, side: 'right', source: 'selection' } };
    }
  }
  const cursor = normalizeCenter(hints.cursor);
  if (cursor) {
    return { ...p, placement: { mode: 'nearest-free', center: cursor, source: 'cursor' } };
  }
  return p;
}

/** Parse and shape-validate params.placement (no canvas data needed). */
export function parsePlacement(rawPlacement) {
  let placement = {};
  if (typeof rawPlacement === 'string') placement = { mode: rawPlacement };
  else if (rawPlacement && typeof rawPlacement === 'object' && !Array.isArray(rawPlacement)) placement = rawPlacement;
  else if (rawPlacement !== undefined && rawPlacement !== null) {
    throw canvasError(CODES.INVALID_INPUT, 'placement 需要对象（或字符串模式名）', { stage: 'validate' });
  }
  const mode = String(placement.mode || (normalizeCenter(placement.center) ? 'nearest-free' : 'content-anchor')).trim().toLowerCase();
  if (!PLACEMENT_MODES.has(mode)) {
    throw canvasError(CODES.INVALID_INPUT, `未知 placement.mode：${mode}（可用 content-anchor / near-element / viewport-center / nearest-free / flow / explicit）`, { stage: 'validate' });
  }
  if (mode === 'nearest-free' && !normalizeCenter(placement.center)) {
    throw canvasError(CODES.INVALID_INPUT, 'placement=nearest-free 需要 placement.center {x,y}（新节点目标中心，画布坐标）', { stage: 'validate' });
  }
  if (mode === 'near-element' && !String(placement.elementId ?? placement.anchorElementId ?? '').trim()) {
    throw canvasError(CODES.INVALID_INPUT, 'placement=near-element 需要 placement.elementId（锚点元素 id）', { stage: 'validate' });
  }
  if (placement.side !== undefined && placement.side !== null && !normalizeSide(placement.side)) {
    throw canvasError(CODES.INVALID_INPUT, `placement.side 只能是 right / left / above / below：${placement.side}`, { stage: 'validate' });
  }
  return { placement, mode, hasPlacement: rawPlacement !== undefined && rawPlacement !== null };
}

/**
 * Validate params.placement / x / y before the run confirm gate or upload, so malformed placement
 * input fails early (before asking the user to confirm points / before uploading a file).
 */
export function validatePlacementParam({ placement, x, y } = {}) {
  // Explicit x+y wins in placeNewElement (placement is ignored); mirror that precedence here.
  if (finite(x) && finite(y)) {
    return { placement: {}, mode: 'explicit', hasPlacement: placement !== undefined && placement !== null };
  }
  const parsed = parsePlacement(placement);
  if (parsed.mode === 'explicit' && !(finite(x) && finite(y))) {
    throw canvasError(CODES.INVALID_INPUT, 'placement=explicit 需要同时传 x 与 y（显式坐标）；只传一个坐标时可不传 placement，按该轴自动避让放置', { stage: 'validate' });
  }
  return parsed;
}

/**
 * Compute the placement for a new element.
 *
 * @param {object} opts
 * @param {object} opts.doc          canvas_data (zoom / panOffset / optional viewport)
 * @param {object[]} opts.elements   current elements
 * @param {{width:number,height:number}} opts.size new element size
 * @param {object} [opts.params]     action params (reads x, y, placement)
 * @param {object} [opts.config]     canvas config (viewportFallback / placementSpacing)
 * @param {{x?:number,y?:number}} [opts.explicit] explicit coordinates (p.x/p.y/props.position)
 * @returns {{position:{x:number,y:number}, info:object}}
 */
export function placeNewElement({ doc, elements = [], size, params = {}, config = {}, explicit = null } = {}) {
  const ex = explicit && typeof explicit === 'object' ? explicit : {};
  const exX = finite(ex.x) ? toNum(ex.x) : null;
  const exY = finite(ex.y) ? toNum(ex.y) : null;
  const makeExplicit = (x, y) => ({
    position: { x, y },
    info: { mode: 'explicit', source: 'explicit', position: { x, y }, moved: false, avoided: false, note: '按传入的 x/y 显式放置（不做避让）' },
  });
  if (exX !== null && exY !== null) {
    return makeExplicit(exX, exY);
  }

  const { placement, mode, hasPlacement } = parsePlacement(params?.placement);

  const sz = normalizeSize(size);
  if (!sz) {
    // Zero-area elements (e.g. add type=connector has default size 0x0) cannot be collision-placed;
    // preserve the legacy add behavior (explicit coords or 0,0) instead of rejecting them.
    if (hasPlacement) {
      throw canvasError(CODES.INVALID_INPUT, '该元素尺寸非正（如 connector），不支持 placement 自动摆放；请直接传 x/y 或使用默认 (0,0)', { stage: 'validate' });
    }
    const x = exX !== null ? exX : 0;
    const y = exY !== null ? exY : 0;
    return {
      position: { x, y },
      info: { mode: 'legacy', source: 'legacy', position: { x, y }, moved: false, avoided: false, note: '元素尺寸非正（如 connector），不做避让摆放，按显式坐标或 (0,0)' },
    };
  }

  // Only one axis given: keep that axis as the requested position and smart-place the other axis
  // (viewport center + nearest free), instead of silently putting the node at y=0 / x=0 (top/left edge).
  const hasPartialExplicit = exX !== null || exY !== null;

  const defaultSpacing = Number.isFinite(toNum(config?.placementSpacing)) ? Math.max(0, toNum(config.placementSpacing)) : PLACEMENT_DEFAULTS.spacing;
  const spacing = placement.spacing !== undefined && Number.isFinite(toNum(placement.spacing)) && toNum(placement.spacing) >= 0
    ? toNum(placement.spacing) : defaultSpacing;
  const rects = occupiedRectsOf(elements);
  const vp = resolveViewport({ doc, viewportHint: placement.viewport, config });
  const publicViewport = {
    zoom: vp.zoom, scale: vp.scale, panOffset: vp.panOffset,
    size: vp.size, source: vp.source, assumed: vp.source === 'assumed',
    visibleRect: vp.visibleRect, center: vp.center,
  };

  if (mode === 'flow') {
    // legacy behavior: right of every existing element, near the top
    const maxRight = (Array.isArray(elements) ? elements : []).reduce((m, e) => {
      const x = toNum(e?.position?.x);
      const w = toNum(e?.size?.width);
      return Number.isFinite(x) && Number.isFinite(w) ? Math.max(m, x + w) : m;
    }, 0);
    const x = Math.round(maxRight + 80);
    const y = 160;
    return {
      position: { x, y },
      info: { mode: 'flow', source: 'flow', position: { x, y }, moved: true, avoided: false, spacing, occupiedCount: rects.length, viewport: publicViewport, note: '旧行为：放在现有元素右侧、y=160' },
    };
  }

  let desiredCenter;
  let anchorInfo = null;
  let source = placement.source ? String(placement.source) : '';
  if (mode === 'nearest-free') {
    desiredCenter = normalizeCenter(placement.center);
    source = source || 'agent-center';
  } else if (mode === 'viewport-center') {
    if (!vp.center) {
      throw canvasError(CODES.INVALID_INPUT, '无法计算视口中心：请传 placement.center {x,y} 或 placement.viewport {width,height}', { stage: 'validate' });
    }
    desiredCenter = { ...vp.center };
    source = source || 'viewport-center';
  } else if (mode === 'content-anchor') {
    if (hasPartialExplicit) {
      if (!vp.center) {
        throw canvasError(CODES.INVALID_INPUT, '无法计算视口中心：请传 placement.center {x,y} 或 placement.viewport {width,height}', { stage: 'validate' });
      }
      desiredCenter = { ...vp.center };
      source = 'viewport-center';
    } else {
      const explicitAnchorId = placement.anchorElementId ?? placement.elementId;
      const anchor = resolveAnchorElement(elements, explicitAnchorId);
      if (anchor) {
        let side = normalizeSide(placement.side) || 'right';
        let wrap = null;
        // R34: with multiple elements, if the newest anchor sits on the right edge of the cluster,
        // appending on its right keeps pushing the column outward (often off the user's current view).
        // Wrap the new column to the left side of the whole content cluster instead, aligned with the
        // anchor row. If the anchor is already on the left edge (e.g. the previous wrapped node),
        // keep stacking new columns on the left as well, so repeated generations stay on a stable side.
        const clusterMinX = rects.reduce((m, r) => Math.min(m, r.minX), Number.POSITIVE_INFINITY);
        const clusterMaxX = rects.reduce((m, r) => Math.max(m, r.maxX), Number.NEGATIVE_INFINITY);
        const anchorAtRightEdge = anchor.rect.maxX >= clusterMaxX - 0.5;
        const anchorAtLeftEdge = anchor.rect.minX <= clusterMinX + 0.5;
        const wantsAutoWrap = !anchor.explicit && !placement.side && rects.length > 1
          && (anchorAtRightEdge || anchorAtLeftEdge);
        if (wantsAutoWrap) {
          const anchorCenterY = (anchor.rect.minY + anchor.rect.maxY) / 2;
          desiredCenter = { x: clusterMinX - spacing - sz.width / 2, y: anchorCenterY };
          side = 'left';
          wrap = 'cluster-left';
        } else {
          desiredCenter = sideDesiredCenter({ rect: anchor.rect, size: sz, side, spacing });
        }
        anchorInfo = { elementId: anchor.element.id, type: anchor.element.type, side, rect: anchor.rect, explicit: anchor.explicit, ...(wrap ? { wrap } : {}) };
        source = source || (anchor.explicit ? 'anchor' : 'latest-element');
      } else {
        if (!vp.center) {
          throw canvasError(CODES.INVALID_INPUT, '无法计算摆放位置：画布没有可用锚点元素，也无法计算视口中心', { stage: 'validate' });
        }
        desiredCenter = { ...vp.center };
        source = 'viewport-fallback';
      }
    }
  } else if (mode === 'near-element') {
    const anchorId = placement.elementId ?? placement.anchorElementId;
    const anchor = resolveAnchorElement(elements, anchorId);
    const side = normalizeSide(placement.side) || 'right';
    desiredCenter = sideDesiredCenter({ rect: anchor.rect, size: sz, side, spacing });
    anchorInfo = { elementId: anchor.element.id, type: anchor.element.type, side, rect: anchor.rect, explicit: true };
    source = source || 'anchor';
  } else if (mode === 'explicit') {
    throw canvasError(CODES.INVALID_INPUT, 'placement=explicit 需要同时传 x 与 y（显式坐标）；只传一个坐标时可不传 placement，按该轴自动避让放置', { stage: 'validate' });
  }

  if (hasPartialExplicit && mode !== 'flow') {
    desiredCenter = {
      x: exX !== null ? exX + sz.width / 2 : desiredCenter.x,
      y: exY !== null ? exY + sz.height / 2 : desiredCenter.y,
    };
  }
  // When the anchor itself is outside the saved viewport, that viewport is stale (the user panned/
  // zoomed without saving). Anchor placement must not be pulled toward or judged against that
  // stale rectangle; report viewportLikelyStale instead of misleading insideViewport claims.
  const anchorOutsideSavedViewport = Boolean(anchorInfo && vp.visibleRect && !rectInsideRect(anchorInfo.rect, vp.visibleRect));
  // Only prefer the visible viewport when the requested center itself is inside it; an agent that
  // intentionally targets an off-screen location (e.g. next to a far element) keeps that target.
  const preferRect = !anchorOutsideSavedViewport && vp.visibleRect && centerInsideRect(desiredCenter, vp.visibleRect) ? vp.visibleRect : undefined;
  const free = findNearestFreePosition({ desiredCenter, size: sz, occupiedRects: rects, minSpacing: spacing, preferRect });
  const pos = { x: free.x, y: free.y };
  const nodeRect = { minX: pos.x, minY: pos.y, maxX: pos.x + sz.width, maxY: pos.y + sz.height };
  const nodeCenter = { x: pos.x + sz.width / 2, y: pos.y + sz.height / 2 };
  const insideViewport = !anchorOutsideSavedViewport && vp.visibleRect ? centerInsideRect(nodeCenter, vp.visibleRect) : null;
  const fullyVisible = !anchorOutsideSavedViewport && vp.visibleRect ? rectInsideRect(nodeRect, vp.visibleRect) : null;
  const info = {
    mode,
    source,
    requestedCenter: desiredCenter,
    position: pos,
    center: { x: round3(nodeCenter.x), y: round3(nodeCenter.y) },
    moved: free.moved,
    avoided: free.moved,
    spacing,
    occupiedCount: rects.length,
    viewport: publicViewport,
    insideViewport,
    fullyVisible,
    ...(anchorInfo ? { anchor: anchorInfo } : {}),
    ...(hasPartialExplicit && mode !== 'flow' ? { partialExplicit: true } : {}),
    ...(free.fallback ? { fallback: free.fallback } : {}),
    ...(anchorOutsideSavedViewport ? {
      viewportLikelyStale: true,
      note: '锚点元素不在画布保存的视口内：保存视口可能已过期，已按内容锚定摆放，未用保存视口判定可见性。',
    } : {}),
  };
  if (insideViewport === false && vp.size) {
    // Not applied: the plugin cannot pan an already-open WebUI viewport. Report the pan that would center it.
    info.suggestedPanOffset = {
      x: round3(vp.size.width / 2 - nodeCenter.x * vp.scale),
      y: round3(vp.size.height / 2 - nodeCenter.y * vp.scale),
    };
    info.hint = '最近空位已超出当前视口；插件不会自动平移已打开的画布视图。可告知用户节点位置，或建议按 suggestedPanOffset 平移视图。';
  }
  return { position: pos, info };
}

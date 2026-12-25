/**
 * Pure layout computation. Only top-level elements are laid out; group children are kept in
 * canvas-absolute coordinates and are moved by the caller together with their parent group.
 * Returns [{elementId, position}].
 */
function itemBounds(el, elements) {
  const px = Number(el?.position?.x) || 0;
  const py = Number(el?.position?.y) || 0;
  if (el.type === 'subtitle') {
    // WebUI renders subtitle cards at a fixed 1200×800 regardless of stored size.
    return { x: px, y: py, w: 1200, h: 800 };
  }
  let x = px;
  let y = py;
  let w = Math.max(1, Number(el?.size?.width) || 0);
  let h = Math.max(1, Number(el?.size?.height) || 0);
  if (el.type === 'group') {
    // Connectors have no meaningful stored absolute position (derived from endpoints); never let
    // a group's connector membership (parentGroupId on the connector) distort the group bounds.
    const children = (Array.isArray(elements) ? elements : [])
      .filter((c) => c && c.parentGroupId === el.id && c.type !== 'connector');
    if (children.length) {
      const cb = children.map((c) => itemBounds(c, elements));
      const pad = Number.isFinite(Number(el.groupPadding)) ? Math.max(0, Number(el.groupPadding)) : 28;
      const cx = Math.min(...cb.map((b) => b.x)) - pad;
      const cy = Math.min(...cb.map((b) => b.y)) - pad;
      const cx2 = Math.max(...cb.map((b) => b.x + b.w)) + pad;
      const cy2 = Math.max(...cb.map((b) => b.y + b.h)) + pad;
      const minX = Math.min(x, cx);
      const minY = Math.min(y, cy);
      const maxX = Math.max(x + w, cx2);
      const maxY = Math.max(y + h, cy2);
      x = minX; y = minY; w = maxX - minX; h = maxY - minY;
    }
  }
  return { x, y, w, h };
}

export function computeLayout(elements, options = {}) {
  const list = Array.isArray(elements) ? elements : [];
  const top = list.filter((e) => e && !e.isHidden && e.type !== 'connector' && !e.parentGroupId);
  const mode = String(options.mode || 'auto');
  const cellW = Math.max(120, Number(options.cellWidth) || 420);
  const cellH = Math.max(80, Number(options.cellHeight) || 360);
  const gap = Math.max(0, Number(options.gap) || 48);
  const originX = Number.isFinite(Number(options.originX)) ? Number(options.originX) : 0;
  const originY = Number.isFinite(Number(options.originY)) ? Number(options.originY) : 0;
  const updates = [];

  if (mode === 'auto') {
    // WebUI-like auto layout: real element bounds, visual-order rows, actual gaps, snapped to 12px.
    // Groups count as a single unit (bounds include children + groupPadding) and are moved as a whole
    // by the layout action; subtitles reserve their real 1200×800 render size.
    const gapX = Number.isFinite(Number(options.gapX)) ? Math.max(0, Number(options.gapX))
      : (Number.isFinite(Number(options.gap)) ? Math.max(0, Number(options.gap)) : 160);
    const gapY = Number.isFinite(Number(options.gapY)) ? Math.max(0, Number(options.gapY))
      : (Number.isFinite(Number(options.gap)) ? Math.max(0, Number(options.gap)) : 120);
    const gridSize = Number.isFinite(Number(options.gridSize)) ? Math.max(1, Number(options.gridSize)) : 12;
    const maxRowWidth = Number.isFinite(Number(options.maxRowWidth)) ? Math.max(1, Number(options.maxRowWidth)) : 1800;
    const snap = (value) => Math.round(value / gridSize) * gridSize;
    const prioritizeTypes = Array.isArray(options.prioritizeTypes) && options.prioritizeTypes.length
      ? options.prioritizeTypes.map((t) => String(t)) : null;
    const items = top.map((el) => ({ el, ...itemBounds(el, list) }))
      .sort((a, b) => {
        if (prioritizeTypes) {
          const ia = prioritizeTypes.indexOf(a.el.type);
          const ib = prioritizeTypes.indexOf(b.el.type);
          const pa = ia === -1 ? prioritizeTypes.length : ia;
          const pb = ib === -1 ? prioritizeTypes.length : ib;
          if (pa !== pb) return pa - pb;
        }
        return (a.y - b.y) || (a.x - b.x);
      });
    if (items.length === 0) return updates;
    const metricsFor = (cols) => {
      const rows = Math.ceil(items.length / cols);
      const cw = Array.from({ length: cols }, () => 0);
      const rh = Array.from({ length: rows }, () => 0);
      items.forEach((item, i) => {
        cw[i % cols] = Math.max(cw[i % cols], item.w);
        rh[Math.floor(i / cols)] = Math.max(rh[Math.floor(i / cols)], item.h);
      });
      const layoutWidth = cw.reduce((t, v) => t + v, 0) + gapX * (cols - 1);
      const layoutHeight = rh.reduce((t, v) => t + v, 0) + gapY * (rows - 1);
      return { cols, rows, cw, rh, layoutWidth, layoutHeight };
    };
    const placeGrid = (best, baseX, baseY) => {
      const out = [];
      const columnXs = [];
      let cx = baseX;
      for (let c = 0; c < best.cols; c += 1) {
        columnXs.push(cx);
        cx += best.cw[c] + gapX;
      }
      const rowYs = [];
      let cy = baseY;
      for (let r = 0; r < best.rows; r += 1) {
        rowYs.push(cy);
        cy += best.rh[r] + gapY;
      }
      items.forEach((item, i) => {
        const targetX = snap(columnXs[i % best.cols] ?? baseX);
        const targetY = snap(rowYs[Math.floor(i / best.cols)] ?? baseY);
        const oldPos = item.el.position || {};
        out.push({
          elementId: item.el.id,
          position: {
            x: snap((Number(oldPos.x) || 0) + (targetX - item.x)),
            y: snap((Number(oldPos.y) || 0) + (targetY - item.y)),
          },
        });
      });
      return out;
    };
    const requestedCols = Number.isFinite(Number(options.columns)) && Number(options.columns) >= 1
      ? Math.min(items.length, Math.floor(Number(options.columns))) : null;
    const vb = options.viewportBounds && typeof options.viewportBounds === 'object' ? options.viewportBounds : null;
    if (vb && [vb.minX, vb.minY, vb.maxX, vb.maxY].every((v) => Number.isFinite(Number(v)))) {
      // WebUI-style viewport-aware grid: choose the column count whose resulting grid best fills
      // the available viewport aspect (no overflow), using real column max widths / row max heights.
      const bounds = {
        minX: Number(vb.minX), minY: Number(vb.minY), maxX: Number(vb.maxX), maxY: Number(vb.maxY),
      };
      const availableWidth = Math.max(1, bounds.maxX - bounds.minX);
      const availableHeight = Math.max(1, bounds.maxY - bounds.minY);
      const targetAspect = availableWidth / availableHeight;
      const sortedWidths = items.map((item) => item.w).sort((a, b) => a - b);
      const medianWidth = sortedWidths[Math.floor(sortedWidths.length / 2)] || 1;
      const widthBasedColumns = Math.max(
        1,
        Math.floor((availableWidth + gapX) / Math.max(medianWidth + gapX, 1)),
      );
      const candidateMaxColumns = Math.min(items.length, Math.max(1, widthBasedColumns + 2));
      let best = null;
      let bestScore = Infinity;
      if (requestedCols) {
        best = metricsFor(requestedCols);
      } else {
        for (let cols = 1; cols <= candidateMaxColumns; cols += 1) {
          const m = metricsFor(cols);
          const layoutAspect = m.layoutWidth / Math.max(1, m.layoutHeight);
          const aspectScore = Math.abs(layoutAspect - targetAspect);
          const widthOverflow = Math.max(0, m.layoutWidth - availableWidth) / availableWidth;
          const heightOverflow = Math.max(0, m.layoutHeight - availableHeight) / availableHeight;
          const widthFill = Math.abs(m.layoutWidth / availableWidth - 1);
          const heightFill = Math.abs(m.layoutHeight / availableHeight - 1);
          const score = aspectScore + widthOverflow * 4 + heightOverflow * 4 + widthFill * 0.35 + heightFill * 0.35;
          if (score < bestScore - 0.0001 || (Math.abs(score - bestScore) <= 0.0001 && cols > (best?.cols ?? 0))) {
            best = m;
            bestScore = score;
          }
        }
      }
      if (best) {
        return placeGrid(best, snap(bounds.minX), snap(bounds.minY));
      }
    }
    if (requestedCols) {
      const baseX = snap(Number.isFinite(Number(options.originX)) ? Number(options.originX) : Math.min(...items.map((i) => i.x)));
      const baseY = snap(Number.isFinite(Number(options.originY)) ? Number(options.originY) : Math.min(...items.map((i) => i.y)));
      return placeGrid(metricsFor(requestedCols), baseX, baseY);
    }
    const rawMinX = Number.isFinite(Number(options.originX)) ? Number(options.originX) : Math.min(...items.map((i) => i.x));
    const rawMinY = Number.isFinite(Number(options.originY)) ? Number(options.originY) : Math.min(...items.map((i) => i.y));
    const baseX = snap(rawMinX);
    const baseY = snap(rawMinY);
    let cursorX = baseX;
    let cursorY = baseY;
    let rowHeight = 0;
    let placed = 0;
    for (const item of items) {
      const rowRight = baseX + Math.max(maxRowWidth, item.w);
      if (placed > 0 && cursorX + item.w > rowRight) {
        cursorX = baseX;
        cursorY += rowHeight + gapY;
        rowHeight = 0;
      }
      const targetX = snap(cursorX);
      const targetY = snap(cursorY);
      const deltaX = targetX - item.x;
      const deltaY = targetY - item.y;
      const oldPos = item.el.position || {};
      const nextPos = {
        x: snap((Number(oldPos.x) || 0) + deltaX),
        y: snap((Number(oldPos.y) || 0) + deltaY),
      };
      updates.push({ elementId: item.el.id, position: nextPos });
      cursorX += item.w + gapX;
      rowHeight = Math.max(rowHeight, item.h);
      placed += 1;
    }
    return updates;
  }

  if (mode === 'timeline') {
    top.forEach((el, i) => updates.push({ elementId: el.id, position: { x: originX + i * (cellW + gap), y: originY } }));
    return updates;
  }

  if (mode === 'columns') {
    const cols = Math.max(1, Math.floor(Number(options.columns) || 3));
    const colH = Math.max(1, Math.ceil(top.length / cols));
    top.forEach((el, i) => {
      const col = Math.floor(i / colH);
      const row = i % colH;
      updates.push({ elementId: el.id, position: { x: originX + col * (cellW + gap), y: originY + row * (cellH + gap) } });
    });
    return updates;
  }

  const cols = Math.max(1, Math.floor(Number(options.columns) || (mode === 'storyboard' ? 4 : 4)));
  top.forEach((el, i) => {
    const col = i % cols;
    const row = Math.floor(i / cols);
    updates.push({ elementId: el.id, position: { x: originX + col * (cellW + gap), y: originY + row * (cellH + gap) } });
  });
  return updates;
}

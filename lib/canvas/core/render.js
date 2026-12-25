/**
 * Pure text rendering for the DSH tool result (model-visible output).
 * The canvas tool returns an envelope {ok, data|error}; DSH shows render() text to the model, so
 * facts the agent needs to decide (viewport, element coords, placement info, confirm tokens,
 * estimated cost, submitId) must be rendered here — not only hidden in data.
 * No I/O.
 */

const MAX_JSON = 4000;
const MAX_LIST = 8000;

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 100) / 100 : v);
const pt = (p) => (p && Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y)) ? `(${num(Number(p.x))},${num(Number(p.y))})` : '(?)');
const size = (s) => (s && Number.isFinite(Number(s.width)) && Number.isFinite(Number(s.height)) ? `${num(Number(s.width))}x${num(Number(s.height))}` : '(?)');
const rect = (r) => (r ? `(${num(r.minX)},${num(r.minY)})-(${num(r.maxX)},${num(r.maxY)})` : '(?)');
const clip = (text, max) => {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max)}…(truncated)` : s;
};
const json = (value, max = MAX_JSON) => clip(JSON.stringify(value), max);
const preview = (text, limit = 80) => clip(String(text ?? '').replace(/\s+/g, ' '), limit);

/**
 * Make an envelope safe for DSH tool output validation (lossless JSON):
 * drop undefined object properties, turn undefined array items / non-finite numbers into null.
 */
export function sanitizeForOutput(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'bigint') return String(value);
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (Array.isArray(value)) return value.map((item) => {
    const clean = sanitizeForOutput(item);
    return clean === undefined ? null : clean;
  });
  if (typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      const clean = sanitizeForOutput(item);
      if (clean !== undefined) out[key] = clean;
    }
    return out;
  }
  return undefined;
}

function placementLines(pl) {
  if (!pl || typeof pl !== 'object') return [];
  const out = [];
  const head = [`mode=${pl.mode ?? '?'}`];
  if (pl.source) head.push(`source=${pl.source}`);
  if (pl.anchor) head.push(`anchor=${pl.anchor.elementId ?? '?'}(${pl.anchor.type ?? '?'}) side=${pl.anchor.side ?? 'right'}${pl.anchor.wrap ? ` wrap=${pl.anchor.wrap}` : ''}${pl.anchor.explicit ? ' explicit' : ''}`);
  if (pl.position) head.push(`pos=${pt(pl.position)}`);
  if (pl.center) head.push(`center=${pt(pl.center)}`);
  if (pl.requestedCenter) head.push(`requestedCenter=${pt(pl.requestedCenter)}`);
  head.push(`moved=${!!pl.moved}`, `avoided=${!!pl.avoided}`);
  if (pl.spacing !== undefined) head.push(`spacing=${pl.spacing}`);
  if (pl.insideViewport !== undefined && pl.insideViewport !== null) head.push(`insideViewport=${pl.insideViewport}`);
  if (pl.fullyVisible !== undefined && pl.fullyVisible !== null) head.push(`fullyVisible=${pl.fullyVisible}`);
  if (pl.viewportLikelyStale) head.push('viewportLikelyStale=true');
  if (pl.partialExplicit) head.push('partialExplicit=true');
  if (pl.fallback) head.push(`fallback=${pl.fallback}`);
  out.push(`placement: ${head.join(' ')}`);
  if (pl.viewport) {
    const v = pl.viewport;
    out.push(`placement.viewport: zoom=${v.zoom} scale=${v.scale} pan=${pt(v.panOffset)} size=${size(v.size)} source=${v.source}${v.assumed ? '(assumed)' : ''} center=${pt(v.center)} visible=${rect(v.visibleRect)}`);
  }
  if (pl.suggestedPanOffset) out.push(`placement.suggestedPanOffset=${pt(pl.suggestedPanOffset)}`);
  if (pl.hint) out.push(`placement.hint=${pl.hint}`);
  if (pl.note) out.push(`placement.note=${pl.note}`);
  return out;
}

/** WS connectivity preflight facts. wsWarning must stay visible even if the JSON tail is clipped. */
function wsLines(data) {
  const d = data && typeof data === 'object' ? data : {};
  const out = [];
  if (d.wsWarning) out.push(`wsWarning=${d.wsWarning}`);
  if (d.wsConnected !== undefined || d.webClientsOnline !== undefined || d.othersOnline !== undefined) {
    const parts = [];
    if (d.wsConnected !== undefined) parts.push(`wsConnected=${d.wsConnected === true}`);
    if (d.webClientsOnline !== undefined) parts.push(`webClientsOnline=${d.webClientsOnline}`);
    if (d.othersOnline !== undefined) parts.push(`othersOnline=${d.othersOnline}`);
    if (parts.length) out.push(`ws: ${parts.join(' ')}`);
  }
  return out;
}

function oneLineElement(e) {
  if (!e || typeof e !== 'object') return '- (?)';
  const parts = [`id=${e.id ?? '?'}`, `type=${e.type ?? '?'}`, `pos=${pt(e.position)}`, `size=${size(e.size)}`];
  if (e.name) parts.push(`name=${JSON.stringify(String(e.name))}`);
  if (e.parentGroupId) parts.push(`parent=${e.parentGroupId}`);
  if (e.zIndex !== undefined) parts.push(`z=${e.zIndex}`);
  if (e.rotation) parts.push(`rot=${e.rotation}`);
  if (e.fileId !== undefined) parts.push(`fileId=${e.fileId}`);
  if (e.hasSrc !== undefined) parts.push(`hasSrc=${!!e.hasSrc}`);
  else if (e.src !== undefined) parts.push(`hasSrc=${!!e.src}`);
  if (e.textPreview !== undefined) parts.push(`text=${JSON.stringify(String(e.textPreview))}`);
  else if (e.text !== undefined) parts.push(`text=${JSON.stringify(preview(e.text))}`);
  if (e.promptPreview !== undefined) parts.push(`prompt=${JSON.stringify(String(e.promptPreview))}`);
  else if (e.prompt !== undefined) parts.push(`prompt=${JSON.stringify(preview(e.prompt))}`);
  if (e.connector && (e.connector.from || e.connector.to)) parts.push(`connector=${e.connector.from || '?'}→${e.connector.to || '?'}`);
  else if (e.startElementId || e.endElementId) parts.push(`connector=${e.startElementId || '?'}→${e.endElementId || '?'}`);
  if (Array.isArray(e.childrenIds)) parts.push(`children=${e.childrenIds.length}`);
  else if (typeof e.childrenIds === 'number') parts.push(`children=${e.childrenIds}`);
  return `- ${parts.join(' ')}`;
}

function viewportLines(vp) {
  if (!vp || typeof vp !== 'object') return [];
  const lines = [
    `viewport: zoom=${vp.zoom} scale=${vp.scale} pan=${pt(vp.panOffset)} size=${size(vp.size)} source=${vp.source}${vp.assumed ? '(assumed)' : ''} center=${pt(vp.center)} visible=${rect(vp.visibleRect)}`,
  ];
  if (vp.note) lines.push(`viewport.note=${vp.note}`);
  return lines;
}

function renderRead(action, data) {
  const lines = [`myreels_canvas(${action}) ✓ canvasId=${data.canvasId}${data.name ? ` name=${JSON.stringify(String(data.name))}` : ''}${data.contentRevision !== undefined ? ` revision=${data.contentRevision}` : ''} elements=${data.elementCount ?? (Array.isArray(data.elements) ? data.elements.length : '?')}${data.truncated ? ' truncated=true' : ''}`];
  if (data.byType && typeof data.byType === 'object') lines.push(`byType: ${json(data.byType, 600)}`);
  if (data.permission || data.canEdit !== undefined) lines.push(`permission=${data.permission ?? '?'} canEdit=${data.canEdit}`);
  lines.push(...viewportLines(data.viewport));
  const els = Array.isArray(data.elements) ? data.elements : [];
  if (els.length) {
    lines.push(`elements (${els.length}):`);
    const body = els.map(oneLineElement).join('\n');
    lines.push(clip(body, MAX_LIST));
  }
  if (Array.isArray(data.danglingConnectorIds) && data.danglingConnectorIds.length) lines.push(`danglingConnectorIds=${json(data.danglingConnectorIds, 800)}`);
  return lines.join('\n');
}

function renderCreate(action, data) {
  const lines = [`myreels_canvas(${action}) ✓ canvasId=${data.canvasId}${data.revision !== undefined ? ` revision=${data.revision}` : ''}${data.delivery ? ` delivery=${data.delivery}${data.live ? ' live=true' : ''}` : ''}${data.dryRun ? ' dryRun=true' : ''}`];
  lines.push(...wsLines(data));
  if (data.uploaded) lines.push(`uploaded: fileId=${data.uploaded.fileId} fileName=${data.uploaded.fileName ?? '?'} fileSize=${data.uploaded.fileSize ?? '?'} fileType=${data.uploaded.fileType ?? '?'}`);
  if (data.element) {
    lines.push(`element: ${oneLineElement(data.element).slice(2)}`);
  } else if (data.elementId) {
    lines.push(`elementId=${data.elementId}`);
  }
  if (data.element && data.elementId) lines.push(`elementId=${data.elementId}`);
  if (data.type) lines.push(`type=${data.type}`);
  if (data.created !== undefined) lines.push(`created=${data.created}`);
  if (data.elementCreated !== undefined) lines.push(`elementCreated=${data.elementCreated}`);
  if (data.wouldCreateElement !== undefined) lines.push(`wouldCreateElement=${data.wouldCreateElement}`);
  if (data.taskId) lines.push(`taskId=${data.taskId}`);
  if (data.submitId) lines.push(`submitId=${data.submitId}`);
  if (data.estimatedCost !== undefined) lines.push(`estimatedCost=${data.estimatedCost}`);
  if (data.jobState) lines.push(`jobState=${data.jobState}`);
  if (data.title) lines.push(`title=${data.title}`);
  if (data.note) lines.push(`note=${data.note}`);
  if (data.warning) lines.push(`warning=${data.warning}`);
  if (data.path) lines.push(`path=${data.path}`);
  if (data.fileName) lines.push(`fileName=${data.fileName}`);
  if (data.mimeType) lines.push(`mimeType=${data.mimeType}`);
  if (data.elementType !== undefined) lines.push(`elementType=${data.elementType}`);
  lines.push(...placementLines(data.placement));
  if (data.next) lines.push(`next=${data.next}`);
  return lines.join('\n');
}

function renderError(action, value) {
  const err = value?.error || {};
  const lines = [`myreels_canvas(${action}) ✗ [${err.code ?? '?'}] ${err.message || 'error'}`];
  lines.push(...wsLines(value?.data));
  if (err.reason) lines.push(`reason=${err.reason}`);
  if (err.stage) lines.push(`stage=${err.stage}`);
  if (Array.isArray(err.diagnostics) && err.diagnostics.length) {
    for (const d of err.diagnostics.slice(0, 10)) {
      const detail = typeof d === 'string' ? d : d?.detail;
      if (detail) lines.push(`- ${detail}${d?.suggestion ? ` → ${d.suggestion}` : ''}`);
    }
  }
  if (value?.data && typeof value.data === 'object' && Object.keys(value.data).length) {
    lines.push(`data: ${json(value.data, 5000)}`);
  }
  return lines.join('\n');
}

/** Render an action result envelope as model-visible text. */
export function renderCanvasResult(actionName, value) {
  const action = String(actionName || 'schema');
  if (!value || typeof value !== 'object') return `myreels_canvas(${action}) ?`;
  if (!value.ok) return renderError(action, value);
  const data = value?.data && typeof value.data === 'object' ? value.data : {};
  if (action === 'help') return String(data.text || data.howTo || '（无帮助文本）');
  if (action === 'schema') return `myreels_canvas(schema) ✓\n${json(data, 12000)}`;
  if (action === 'read' || action === 'snapshot') return renderRead(action, data);
  if (action === 'add' || action === 'upload' || action === 'run' || action === 'tool') return renderCreate(action, data);
  const brief = data.canvasId
    ? `canvasId=${data.canvasId}${data.revision !== undefined ? ` revision=${data.revision}` : ''}${data.contentRevision !== undefined ? ` revision=${data.contentRevision}` : ''}`
    : data.count !== undefined ? `count=${data.count}` : 'ok';
  const lines = [`myreels_canvas(${action}) ✓ ${brief}`];
  lines.push(...wsLines(data));
  if (data.wouldCreateElement !== undefined) lines.push(`wouldCreateElement=${data.wouldCreateElement}`);
  if (data.uploaded) lines.push(`uploaded: fileId=${data.uploaded.fileId} fileName=${data.uploaded.fileName ?? '?'}`);
  if (data.element) lines.push(`element: ${oneLineElement(data.element).slice(2)}`);
  if (data.placement) lines.push(...placementLines(data.placement));
  if (data.uploadPath) lines.push(`uploadPath=${data.uploadPath}`);
  if (data.path) lines.push(`path=${data.path}`);
  if (data.bytes !== undefined) lines.push(`bytes=${data.bytes}`);
  if (data.next) lines.push(`next=${data.next}`);
  if (data.warning) lines.push(`warning=${data.warning}`);
  const rest = { ...data };
  for (const k of ['canvasId', 'revision', 'contentRevision', 'next', 'warning', 'wsWarning', 'wsConnected', 'webClientsOnline', 'othersOnline', 'placement', 'element', 'uploaded', 'uploadPath', 'path', 'bytes', 'ok', 'wouldCreateElement']) delete rest[k];
  if (Object.keys(rest).length) {
    const body = json(rest, MAX_JSON);
    if (body && body !== '{}') lines.push(body);
  }
  return lines.join('\n');
}

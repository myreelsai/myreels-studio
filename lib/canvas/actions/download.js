import { join } from 'node:path';
import { CODES, canvasError } from '../core/errors.js';
import { buildClients, targetCanvasId, loadDoc, audit } from '../runtime/context.js';
// ---------------------------------------------------------------------------
// download: element media (fileId preferred, else src) -> local file under exports/
// ---------------------------------------------------------------------------

export async function download(ctx) {
  const p = ctx.params || {};
  const clients = await buildClients(ctx);
  const canvasId = targetCanvasId(ctx, p);
  const elementId = String(p.elementId || ctx.elementId || '').trim();
  if (!elementId) throw canvasError(CODES.INVALID_INPUT, 'download 需要 elementId', { stage: 'validate' });
  const loaded = await loadDoc(clients, canvasId);
  const el = (loaded.canvasData.elements || []).find((e) => e.id === elementId);
  if (!el) throw canvasError(CODES.NOT_FOUND, `元素不存在：${elementId}`, { stage: 'validate' });
  let version = null;
  if (Array.isArray(el.imageVersions) && el.activeImageVersionId) {
    version = el.imageVersions.find((v) => v && String(v.id) === String(el.activeImageVersionId)) || null;
  }
  const fileId = (version && version.fileId) || el.fileId || null;
  const url = (version && version.src) || el.src || '';
  const fileName = p.fileName || (version && version.fileName) || el.fileName || '';
  const outDir = p.outDir ? String(p.outDir) : join(ctx.deps.getCanvasRoot(), String(canvasId), 'exports');
  const result = await clients.files.downloadToFile({ fileId, url, fileName, outDir, fallbackName: `${elementId}.bin` });
  audit(ctx, canvasId, { phase: 'download', delivery: 'local' });
  return { canvasId, elementId, ...result, delivery: 'local' };
}


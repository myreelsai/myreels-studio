import { mkdirSync, existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Per-canvas default layout viewport profile:
 *   <canvasRoot>/<canvasId>/viewport-default.json
 * Stores the live WebUI visible world rect (plus the window/zoom facts when known) so
 * layout(mode=auto) can use the current display resolution as its default basis without
 * requiring the caller to pass visibleRect on every invocation.
 */
function profileFile(canvasRoot, canvasId) {
  return join(canvasRoot, String(canvasId), 'viewport-default.json');
}

export function readDefaultViewport(canvasRoot, canvasId) {
  if (!canvasRoot || !canvasId) return null;
  const file = profileFile(canvasRoot, canvasId);
  if (!existsSync(file)) return null;
  try {
    const profile = JSON.parse(readFileSync(file, 'utf8'));
    if (!profile || typeof profile !== 'object') return null;
    const r = profile.visibleRect;
    if (!r || ![r.minX, r.minY, r.maxX, r.maxY].every((v) => Number.isFinite(Number(v)))) return null;
    return profile;
  } catch {
    return null;
  }
}

export function writeDefaultViewport(canvasRoot, canvasId, profile) {
  if (!canvasRoot || !canvasId) return null;
  const r = profile?.visibleRect;
  if (!r || ![r.minX, r.minY, r.maxX, r.maxY].every((v) => Number.isFinite(Number(v)))) return null;
  const dir = join(canvasRoot, String(canvasId));
  mkdirSync(dir, { recursive: true });
  const file = profileFile(canvasRoot, canvasId);
  const tmp = `${file}.tmp`;
  const clean = {
    visibleRect: { minX: Number(r.minX), minY: Number(r.minY), maxX: Number(r.maxX), maxY: Number(r.maxY) },
    padding: Number.isFinite(Number(profile.padding)) ? Number(profile.padding) : undefined,
    width: Number.isFinite(Number(profile.width)) ? Number(profile.width) : undefined,
    height: Number.isFinite(Number(profile.height)) ? Number(profile.height) : undefined,
    zoom: Number.isFinite(Number(profile.zoom)) ? Number(profile.zoom) : undefined,
    panOffset: profile.panOffset && typeof profile.panOffset === 'object' ? {
      x: Number(profile.panOffset.x) || 0, y: Number(profile.panOffset.y) || 0,
    } : undefined,
    savedAt: new Date().toISOString(),
  };
  writeFileSync(tmp, JSON.stringify(clean, null, 2), 'utf8');
  renameSync(tmp, file);
  return clean;
}

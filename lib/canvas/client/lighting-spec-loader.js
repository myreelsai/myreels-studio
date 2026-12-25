/**
 * I/O loader for the lighting structured-parameter spec.
 *
 * Reads the MyReels WebUI source files (when `config.canvas.webuiRoot` / `config.webuiRoot` /
 * env `MYREELS_WEBUI_ROOT` points at a readable WebUI checkout) and parses them with the pure
 * parser in core/lighting-spec.js. Cached by file mtimes so WebUI changes are picked up without
 * restarting the plugin. Falls back to BUILTIN_LIGHTING_SPEC when the WebUI source is absent.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { BUILTIN_LIGHTING_SPEC, WEBUI_LIGHTING_FILES, parseLightingSpecFromSources } from '../core/lighting-spec.js';

const specCache = new Map();

/** Read the WebUI source files under `root` and parse them (throws when missing/unparseable). */
export function parseLightingSpecFromWebui(root) {
  const promptSrc = readFileSync(join(root, ...WEBUI_LIGHTING_FILES.prompt), 'utf8');
  const panelSrc = readFileSync(join(root, ...WEBUI_LIGHTING_FILES.panel), 'utf8');
  const locale = JSON.parse(readFileSync(join(root, ...WEBUI_LIGHTING_FILES.locale), 'utf8'));
  return parseLightingSpecFromSources({ promptSrc, panelSrc, locale, webuiRoot: root });
}

export function webuiSpecRootOf(config) {
  const cfg = config && typeof config === 'object' ? config : {};
  return String(cfg?.canvas?.webuiRoot || cfg?.webuiRoot || process.env.MYREELS_WEBUI_ROOT || '').trim();
}

/**
 * Resolve the active lighting spec: WebUI source when configured/readable, else the builtin snapshot.
 * Re-checks file mtimes so WebUI changes are picked up without restarting the plugin.
 */
export function resolveLightingSpec(config) {
  const root = webuiSpecRootOf(config);
  if (!root) return BUILTIN_LIGHTING_SPEC;
  const files = Object.values(WEBUI_LIGHTING_FILES).map((seg) => join(root, ...seg));
  let stamp = '';
  try {
    stamp = files.map((f) => {
      const s = statSync(f);
      return `${s.mtimeMs}:${s.size}`;
    }).join('|');
  } catch {
    return BUILTIN_LIGHTING_SPEC;
  }
  const cached = specCache.get(root);
  if (cached && cached.stamp === stamp) return cached.spec;
  try {
    const spec = parseLightingSpecFromWebui(root);
    specCache.set(root, { stamp, spec });
    return spec;
  } catch {
    return BUILTIN_LIGHTING_SPEC;
  }
}

/** True when the WebUI files needed for dynamic spec extraction exist under root. */
export function webuiSpecAvailable(root) {
  try {
    return Object.values(WEBUI_LIGHTING_FILES).every((seg) => existsSync(join(root, ...seg)));
  } catch {
    return false;
  }
}

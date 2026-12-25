import { observeRealtimeHints, isGatewayHost } from '../client/realtime-client.js';
import { withPlacementHints } from '../core/placement.js';

/**
 * Collect best-effort realtime hints from the open WebUI (cursor / selected element) before
 * placing a new node. Only used for default placement (no explicit placement / x,y). Never throws
 * and never writes; when no WebUI client is online it returns immediately.
 */
export async function resolvePlacementWithHints(ctx, {
  clients, canvasId, elements = [], params = {}, hasExplicit = false, enabled = true,
} = {}) {
  const p = params && typeof params === 'object' ? params : {};
  if (!enabled || hasExplicit) return p;
  if (p.placement !== undefined && p.placement !== null) return p;
  const cfg = ctx.deps.getConfig();
  if (cfg.realtimeEnabled !== true) return p;
  let hints = null;
  try {
    const base = ctx.deps.getRealtimeBaseUrl();
    hints = await observeRealtimeHints({
      base,
      token: clients.token,
      apiKey: ctx.deps.getPublicApiKey(),
      gatewayHost: isGatewayHost(base),
      canvasId,
      timeoutMs: Number.isFinite(Number(cfg.placementHintWaitMs)) ? Number(cfg.placementHintWaitMs) : 800,
      connectTimeoutMs: cfg.connectTimeoutMs,
      joinTimeoutMs: cfg.joinTimeoutMs,
    });
  } catch {
    hints = null;
  }
  return withPlacementHints({ params: p, hints, elements });
}

/**
 * Canvas module defaults. All values are read through deps.getConfig() (configOf(config).canvas).
 * writeEnabled defaults to true (realtime/element/REST writes verified on the live canvas);
 * set canvas.writeEnabled=false to switch the whole module to read-only.
 */
export const CANVAS_DEFAULTS = {
  enabled: true,
  // 2026-12-22: realtime add/update/group/remove 在线上画布端到端验证通过后默认开启。
  // 需要只读部署时可在 config.canvas.writeEnabled 设为 false。
  writeEnabled: true,
  realtimeEnabled: true,
  // Background canvas task tracker: submitted/running/succeeded jobs are polled independently of
  // the Agent turn; completed results are applied to the canvas automatically (and failed tasks
  // clear their processing state). Set false to require manual run_status/apply_result.
  autoApplyCompletedJobs: true,
  autoApplyIntervalMs: 15000,
  autoApplyInitialDelayMs: 1500,
  autoApplyMaxAttempts: 3,
  // Video story analysis/generation are discontinued for users; implementation is retained for
  // internal reuse/tests and can only be re-enabled explicitly with this flag (not advertised).
  videoStoryFeaturesEnabled: false,
  realtimeBaseUrl: '',
  listLimit: 100,
  requestTimeoutMs: 20000,
  lockRetries: 3,
  connectTimeoutMs: 10000,
  joinTimeoutMs: 8000,
  snapshotTimeoutMs: 8000,
  opEchoTimeoutMs: 5000,
  flushTimeoutMs: 30000,
  // New-node placement: viewport size is not in canvas_data by default, so this is the last-resort
  // assumption (agent placement.viewport or canvas_data.viewport take priority; reported as source='assumed').
  viewportFallback: { width: 1440, height: 900 },
  placementSpacing: 20,
  placementHintWaitMs: 800,
  templateToolIds: ['pr-7f28d374'],
  // Prompt resources used by WebUI composite tools that are not returned by GET /tools. Listed
  // best-effort by the tools action and resolvable through friendly aliases in run (no hardcoded
  // workflow: callers still pass inputs/costs/confirm through the normal preview pipeline).
  promptResourceIds: ['pr-90ecd058', 'pr-4d3d30a4', 'volcengine-video-subtitle-removal', 'pr-7133bb81', 'pr-d74dd271'],
};

export function canvasConfigOf(cfg) {
  const raw = cfg && typeof cfg === 'object' && cfg.canvas && typeof cfg.canvas === 'object' ? cfg.canvas : {};
  return { ...CANVAS_DEFAULTS, ...raw };
}

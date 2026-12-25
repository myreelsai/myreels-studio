import { join } from 'node:path';
import { configOf } from '../config.js';
import { apiBaseOf } from '../core/base.js';
import { authStatus, credentialsOf, loginToken } from '../core/auth.js';
import { readRunState, writeRunState } from '../core/state.js';
import { httpJson } from '../core/http.js';
import { runsRoot } from '../storage/layout.js';
import { canvasConfigOf } from './config.js';

/**
 * The ONLY canvas file (besides tool/index) allowed to import host infra.
 * All access goes through injected getters; hooks carry host-scoped helpers.
 */
export function createCanvasDeps({ config, hooks = {} }) {
  const rawConfig = () => configOf(config);
  const cfgOf = () => canvasConfigOf(rawConfig());
  const apiBase = () => apiBaseOf(config);

  function realtimeBaseUrl() {
    const cfg = cfgOf();
    if (cfg.realtimeBaseUrl) return String(cfg.realtimeBaseUrl).replace(/\/+$/, '');
    const base = apiBase();
    try {
      const host = new URL(base).hostname.toLowerCase();
      if (host.endsWith('.myreels.ai') || host === 'myreels.ai') return 'https://ws.myreels.ai';
      if (host.endsWith('.myreels.tv') || host === 'myreels.tv') return 'https://api.myreels.tv';
    } catch { /* fall through */ }
    return base;
  }

  function readRunContext(runId) {
    const state = readRunState(runId);
    if (!state) return null;
    return {
      runId: String(runId),
      projectId: String(state.projectId || ''),
      projectTitle: String(state.projectTitle || ''),
      groupId: Number(state.groupId || 0) || 0,
      canvasProjectId: Number(state.canvasProjectId || 0) || 0,
      episodeId: String(state.episodeId || ''),
      episodeNo: Number(state.episodeNo || 0) || 0,
      budgetPoints: Number(state?.settings?.budgetPoints ?? state?.budgetPoints ?? 0) || 0,
      spentPoints: Number(state.spentPoints || 0) || 0,
      ownerKey: String(state.ownerKey || ''),
    };
  }

  /** Read-only story episode shots (GET /story-episodes/:id/shots) for sync_story; uses only whitelisted core/http. */
  async function listEpisodeShots(runId) {
    const rc = readRunContext(runId);
    if (!rc || !rc.episodeId) return [];
    const raw = rawConfig();
    const base = apiBase();
    const token = await loginToken(base, credentialsOf(raw));
    if (!token) throw new Error('login required');
    const res = await httpJson(`${base}/api/v1/story-episodes/${encodeURIComponent(rc.episodeId)}/shots`, { token });
    const data = res?.json?.data;
    if (Array.isArray(data)) return data;
    if (Array.isArray(data?.items)) return data.items;
    return [];
  }

  /** Write back a newly ensured canvasProjectId into the run state (read-modify-write via state.js lock). */
  function updateRunCanvasId(runId, canvasProjectId) {
    const id = String(runId || '').trim();
    const cid = Number(canvasProjectId) || 0;
    if (!id || cid <= 0) return false;
    let state = null;
    try { state = readRunState(id); } catch { return false; }
    if (!state) return false;
    if (Number(state.canvasProjectId || 0) === cid) return true;
    try {
      writeRunState(id, { ...state, canvasProjectId: cid });
      return true;
    } catch {
      return false;
    }
  }

  return {
    getConfig: cfgOf,
    getRawConfig: rawConfig,
    getApiBase: apiBase,
    updateRunCanvasId,
    getAuthToken: async () => {
      const raw = rawConfig();
      return loginToken(apiBase(), credentialsOf(raw));
    },
    listEpisodeShots,
    getPublicApiKey: () => String(rawConfig().publicApiKey || rawConfig().apiKey || ''),
    getRealtimeBaseUrl: realtimeBaseUrl,
    getCanvasRoot: () => join(runsRoot(), '.myreels-canvas'),
    getAuthStatus: () => authStatus(),
    readRunContext,
    assertRunVisible: hooks.assertRunVisible || (() => false),
    withAgentContext: hooks.withAgentContext || ((exec, fn) => fn()),
    formatTaskTitle: typeof hooks.formatTaskTitle === 'function' ? hooks.formatTaskTitle : ((title) => String(title ?? '')),
    now: () => new Date().toISOString(),
    logger: hooks.logger || (() => {}),
  };
}

import { readFileSync, writeFileSync, renameSync, mkdirSync, openSync, closeSync, unlinkSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const STATE_VERSION = 1;

export function stateDir() {
  return join(homedir(), '.dsh', 'storages', 'myreels-studio');
}

export function statePath(runId) {
  return join(stateDir(), `${runId}.json`);
}

export function migrateState(state) {
  if (!state || typeof state !== 'object') return state;
  const version = Number(state.schemaVersion || 0);
  if (version >= STATE_VERSION) return state;
  // v0（无版本号）→ v1：仅补版本号，字段兼容
  return { ...state, schemaVersion: STATE_VERSION, migratedFrom: version };
}

export function readRunState(runId) {
  try {
    const state = JSON.parse(readFileSync(statePath(runId), 'utf8'));
    return state && typeof state === 'object' ? migrateState(state) : null;
  } catch {
    return null;
  }
}

export function acquireLock(runId, { retries = 20, intervalMs = 50 } = {}) {
  mkdirSync(stateDir(), { recursive: true });
  const lock = join(stateDir(), `${runId}.lock`);
  for (let i = 0; i < retries; i += 1) {
    try {
      const fd = openSync(lock, 'wx');
      closeSync(fd);
      return lock;
    } catch {
      const until = Date.now() + intervalMs;
      while (Date.now() < until) { /* spin */ }
    }
  }
  return '';
}

export function releaseLock(lockPath) {
  if (!lockPath) return;
  try {
    unlinkSync(lockPath);
  } catch {
    /* ignore */
  }
}

export function projectSpentPoints(projectId) {
  const id = String(projectId || '');
  if (!id) return 0;
  let total = 0;
  try {
    for (const name of readdirSync(stateDir())) {
      if (!name.endsWith('.json') || name.includes('.tmp-')) continue;
      try {
        const state = JSON.parse(readFileSync(join(stateDir(), name), 'utf8'));
        if (String(state?.projectId || '') === id) total += Number(state.spentPoints || 0);
      } catch {
        /* skip broken */
      }
    }
  } catch {
    return 0;
  }
  return total;
}

export function writeRunState(runId, data) {
  mkdirSync(stateDir(), { recursive: true });
  const lock = acquireLock(runId);
  try {
    const file = statePath(runId);
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    const payload = { ...data, schemaVersion: STATE_VERSION };
    writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
    renameSync(tmp, file);
    return file;
  } finally {
    releaseLock(lock);
  }
}

/**
 * 和这个 run 一起提交分析的其它集：共用同一任务，或同一份多集剧本被平台拆成了几个任务。
 * 剧本是否相同只认剧本 id 和全文摘要：旧版存稿只有前 2 万字，文字相同不代表原文相同。
 */
export function analysisSiblings(state) {
  const range = (run) => (Array.isArray(run.episodeRange) ? run.episodeRange.join('-') : '');
  return readdirSync(stateDir())
    .filter((name) => name.endsWith('.json'))
    .map((name) => readRunState(name.slice(0, -5)))
    .filter((run) => run?.runId && run.runId !== state.runId && run.projectId === state.projectId && run.taskId
      && ((state.taskId && run.taskId === state.taskId)
        || (range(state) && range(run) === range(state)
          && ((state.scriptId && run.scriptId === state.scriptId) || (state.scriptSha256 && run.scriptSha256 === state.scriptSha256)))));
}

/** 没拿到新任务时，平台是否可能已经受理：明确拒绝（4xx）以外都可能（409 已有分析在跑、断网或 5xx 丢了响应）。 */
export const mayBeAccepted = ({ status }) => status === 409 || !(status >= 400 && status < 500);

/**
 * 重新提交没拿到新任务时调用。平台可能已经受理时，给共用旧任务的集都标记停止自动重提，避免之后等待时又提交一次、重复扣点。返回是否可能已受理。
 */
export function stopAutoRetryIfUnclear(state, submitted) {
  if (!mayBeAccepted(submitted)) return false;
  for (const run of [state, ...analysisSiblings(state)]) {
    if (run.taskId === state.taskId) updateRunState(run.runId, { analysisAutoRetryStopped: state.taskId });
  }
  return true;
}

/**
 * 分析重新提交后换上新任务。重新提交的是整份剧本，一起提交的其它集也要换，
 * 否则之后等待那些集时会看到旧任务失败，又把整份剧本重新分析、重复扣点。
 * 返回本 run 对应的新任务 id。
 */
export function replaceAnalysisTask(state, submitted, patch = {}) {
  const taskOf = (episodeNo) => {
    const episode = (submitted.episodes || []).find((x) => Number(x.episodeNo ?? x.episode_no) === Number(episodeNo));
    return String(episode?.episodeTaskId || episode?.episode_task_id || submitted.taskId);
  };
  for (const { runId } of [state, ...analysisSiblings(state)]) {
    updateRunState(runId, (fresh) => ({ ...fresh, ...patch, taskId: taskOf(fresh.episodeNo), stage: 'ANALYSIS_SUBMITTED' }));
  }
  return taskOf(state.episodeNo);
}

/**
 * 原子读改写：持有 run 锁期间读取最新 state，交给 updater 返回新 state 后写回。
 * 用于抽卡记录等并发写入场景，避免用旧快照覆盖其它并发调用的结果。
 */
export function updateRunState(runId, updater) {
  mkdirSync(stateDir(), { recursive: true });
  const lock = acquireLock(runId);
  try {
    const file = statePath(runId);
    let current = null;
    try {
      current = migrateState(JSON.parse(readFileSync(file, 'utf8')));
    } catch {
      current = null;
    }
    if (!current || typeof current !== 'object') return null;
    const next = typeof updater === 'function' ? updater(current) : { ...current, ...(updater || {}) };
    if (!next || typeof next !== 'object') return null;
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, JSON.stringify({ ...next, schemaVersion: STATE_VERSION }, null, 2), 'utf8');
    renameSync(tmp, file);
    return next;
  } finally {
    releaseLock(lock);
  }
}

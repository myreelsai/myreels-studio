/** 跨会话本地重任务（ffmpeg/ASR）全局并发槽位：异步等待，不阻塞其他会话。 */
const queues = new Map(); // kind -> { active, limit, waiters: [] }

function limitFor(kind) {
  const envName = kind === 'asr' ? 'MYREELS_LOCAL_ASR_CONCURRENCY' : 'MYREELS_LOCAL_FFMPEG_CONCURRENCY';
  const fallback = kind === 'asr' ? 2 : 3;
  const value = Number(process.env[envName]);
  return Number.isFinite(value) && value > 0 ? Math.max(1, Math.floor(value)) : fallback;
}

export async function withLocalSlot(kind, fn) {
  const key = String(kind || 'ffmpeg');
  let state = queues.get(key);
  if (!state) {
    state = { active: 0, limit: limitFor(key), waiters: [] };
    queues.set(key, state);
  }
  state.limit = limitFor(key);
  let handed = false;
  if (state.active >= state.limit) {
    await new Promise((resolve) => state.waiters.push(() => { handed = true; resolve(); }));
  }
  if (!handed) state.active += 1;
  try {
    return await fn();
  } finally {
    state.active -= 1;
    while (state.waiters.length && state.active < state.limit) {
      state.active += 1;
      const next = state.waiters.shift();
      // 该槽位直接转交给下一个等待者，不先减再抢，避免竞态。
      try { next(); } catch { /* ignore */ }
    }
  }
}

export function localSlotFacts() {
  const out = {};
  for (const [kind, state] of queues) out[kind] = { active: state.active, limit: state.limit, waiting: state.waiters.length };
  return out;
}

export function resetLocalSlotsForTest() {
  queues.clear();
}

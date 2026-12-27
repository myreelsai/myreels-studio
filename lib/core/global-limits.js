/**
 * 跨会话全局生成并发保护（同一插件进程内共享；10 个 DSH 会话共用）。
 * 只做资源租约与公平配额，不修改项目自身的 imageParallelism/videoParallelism 设置。
 */
const LEASE_TTL_MS = 60 * 60 * 1000;
const ACTIVE_RUN_TTL_MS = 8 * 60 * 1000;
const leases = new Map(); // taskId -> { kind, runId, expiresAt }
const reservations = new Map(); // reservationId -> { kind, runId, granted, consumed, createdAt }
const activeRuns = new Map(); // `${kind}:${runId}` -> lastSeen
let seq = 0;

function prune(now = Date.now()) {
  for (const [taskId, lease] of leases) {
    if (!lease.expiresAt || lease.expiresAt <= now) leases.delete(taskId);
  }
  for (const [key, lastSeen] of activeRuns) {
    if (!lastSeen || lastSeen + ACTIVE_RUN_TTL_MS <= now) activeRuns.delete(key);
  }
}

export function resetGlobalLimitsForTest() {
  leases.clear();
  reservations.clear();
  activeRuns.clear();
}

export function globalLimitForConfig(config, kind) {
  const key = kind === 'video' ? 'globalVideoParallelism' : 'globalImageParallelism';
  const value = Number(config?.[key]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

export function touchGlobalRun(kind, runId) {
  if (!kind || !runId) return;
  activeRuns.set(`${kind}:${runId}`, Date.now());
}

export function markGlobalRunIdle(kind, runId) {
  if (!kind || !runId) return;
  for (const lease of leases.values()) {
    if (lease.kind === kind && String(lease.runId || '') === String(runId)) return;
  }
  activeRuns.delete(`${kind}:${runId}`);
}

/** 让重启后/其它调用已知的 inflight task 也计入租约，避免重复超额提交。 */
export function adoptGlobalLeases(kind, runId, taskIds = []) {
  const now = Date.now();
  prune(now);
  for (const value of taskIds) {
    const taskId = String(value || '');
    if (!taskId) continue;
    const existing = leases.get(taskId);
    if (existing) {
      existing.expiresAt = now + LEASE_TTL_MS;
      continue;
    }
    leases.set(taskId, { kind, runId: String(runId || ''), expiresAt: now + LEASE_TTL_MS });
  }
  touchGlobalRun(kind, runId);
}

/**
 * 把本 run 已接手/已提交的任务纳入当前 reservation 的容量覆盖：
 * 租约仍保留，但由 reservation.granted 统一计数，避免和 reservation 重复占用。
 */
export function coverGlobalTasks(reservationId, taskIds = []) {
  const reservation = reservations.get(String(reservationId || ''));
  if (!reservation) return 0;
  let covered = 0;
  for (const value of taskIds) {
    const taskId = String(value || '');
    const lease = leases.get(taskId);
    if (!taskId || !lease) continue;
    if (lease.reservationId && reservations.has(lease.reservationId)) continue;
    if (lease.kind !== reservation.kind || String(lease.runId || '') !== reservation.runId) continue;
    lease.reservationId = reservation.id;
    reservation.granted += 1;
    reservation.consumed += 1;
    reservation.started = true;
    covered += 1;
  }
  return covered;
}

function heldOfKind(kind) {
  let total = 0;
  const byRun = new Map();
  const add = (runId, count) => {
    total += count;
    const key = String(runId || '');
    byRun.set(key, (byRun.get(key) || 0) + count);
  };
  for (const reservation of reservations.values()) {
    if (reservation.kind === kind) add(reservation.runId, reservation.started ? reservation.consumed : reservation.granted);
  }
  for (const lease of leases.values()) {
    if (lease.kind !== kind) continue;
    if (lease.reservationId && reservations.has(lease.reservationId)) continue;
    add(lease.runId, 1);
  }
  return { total, byRun };
}

/**
 * 为一个 run 的一轮提交申请额外并发槽位。
 * - limit<=0 表示不限制（返回 unlimited，不产生租约）
 * - 同一时刻多个活跃 run 按 ceil(limit / activeRuns) 做公平配额，同时不超过全局剩余槽位
 * - 返回 granted 为本次最多可新提交的任务数；调用方每成功提交一个任务调用 consumeGlobalSlot
 */
export function acquireGlobalSlots(kind, { runId = '', desired = 0, limit = 0, now = Date.now() } = {}) {
  prune(now);
  const want = Math.max(0, Math.floor(Number(desired) || 0));
  const total = Math.max(0, Math.floor(Number(limit) || 0));
  touchGlobalRun(kind, runId);
  if (!total) {
    return { id: '', granted: want, unlimited: true, limit: 0, heldTotal: 0, heldByRun: 0, fairShare: 0, activeRuns: 0 };
  }
  const active = new Set();
  for (const [key] of activeRuns) {
    if (key.startsWith(`${kind}:`)) active.add(key.slice(kind.length + 1));
  }
  const held = heldOfKind(kind);
  const heldTotal = held.total;
  const heldByRun = held.byRun.get(String(runId || '')) || 0;
  for (const key of held.byRun.keys()) active.add(key);
  active.add(String(runId || ''));
  const activeRunsCount = Math.max(1, active.size);
  const fairShare = Math.max(1, Math.ceil(total / activeRunsCount));
  const available = Math.max(0, total - heldTotal);
  const fairAvailable = Math.max(0, fairShare - heldByRun);
  const granted = Math.min(want, available, fairAvailable);
  const id = `res-${++seq}`;
  reservations.set(id, { id, kind, runId: String(runId || ''), limit: total, granted, consumed: 0, createdAt: now });
  return { id, granted, unlimited: false, limit: total, heldTotal, heldByRun, fairShare, activeRuns: activeRunsCount };
}

export function consumeGlobalSlot(reservationId, taskId) {
  const reservation = reservations.get(String(reservationId || ''));
  if (!reservation) return false;
  const running = heldOfKind(reservation.kind);
  const active = new Set([reservation.runId]);
  for (const [key] of activeRuns) if (key.startsWith(`${reservation.kind}:`)) active.add(key.slice(reservation.kind.length + 1));
  for (const [key, count] of running.byRun) if (count > 0) active.add(key);
  const fairShare = Math.max(1, Math.ceil((reservation.limit || 1) / Math.max(1, active.size)));
  const runRunning = running.byRun.get(reservation.runId) || 0;
  const withinCapacity = reservation.consumed < reservation.granted
    && (!reservation.started || (running.total < (reservation.limit || Infinity) && runRunning < fairShare));
  if (reservation.consumed > 0 || withinCapacity) reservation.started = true;
  if (withinCapacity) reservation.consumed += 1;
  if (taskId) {
    leases.set(String(taskId), {
      kind: reservation.kind,
      runId: reservation.runId,
      ...(withinCapacity ? { reservationId: reservation.id } : {}),
      expiresAt: Date.now() + LEASE_TTL_MS,
    });
  }
  return withinCapacity;
}

export function releaseGlobalReservation(reservationId) {
  const id = String(reservationId || '');
  if (!id) return;
  reservations.delete(id);
  // 池结束时仍在跑的任务退化为普通租约，清掉失效 reservationId，续查时才能重新被 cover。
  for (const lease of leases.values()) {
    if (lease.reservationId === id) delete lease.reservationId;
  }
}

export function releaseGlobalTasks(taskIds = []) {
  for (const value of taskIds) {
    const taskId = String(value || '');
    if (!taskId) continue;
    const lease = leases.get(taskId);
    if (lease?.reservationId) {
      const reservation = reservations.get(lease.reservationId);
      if (reservation) reservation.consumed = Math.max(0, reservation.consumed - 1);
    }
    leases.delete(taskId);
  }
}

export function globalLimitFacts(kind, now = Date.now()) {
  prune(now);
  const heldTotal = heldOfKind(kind).total;
  let activeRunsCount = 0;
  for (const [key] of activeRuns) if (key.startsWith(`${kind}:`)) activeRunsCount += 1;
  return { kind, heldTotal, activeRuns: activeRunsCount };
}

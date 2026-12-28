/**
 * 聚合任务状态 Hub：同一账号/站点用一条 /api/v1/tasks/stream SSE
 * 订阅多个生成任务，避免每个任务每 15–30 秒各发一次状态请求。
 * SSE 不可用时由调用方降级到原有 HTTP 轮询。
 */
import { httpJson } from '../core/http.js';
const HUBS = new Map();
const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'canceled', 'completed_with_errors', 'partial_failed']);

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function taskIdOf(message) {
  const data = message?.data && typeof message.data === 'object' ? message.data : null;
  const candidates = [
    message?.taskId, message?.task_id, message?.task?.id,
    data?.taskId, data?.task_id, data?.task?.id,
  ];
  for (const candidate of candidates) {
    if ((typeof candidate === 'string' && candidate.trim()) || (typeof candidate === 'number' && Number.isFinite(candidate))) {
      return String(candidate).trim();
    }
  }
  return '';
}

function statusOf(message) {
  const type = String(message?.type || '').toLowerCase();
  const status = String(message?.status || message?.task?.status || message?.data?.status || '').toLowerCase();
  if (status) {
    if (status === 'error' || status === 'failure') return 'failed';
    if (status === 'canceled') return 'cancelled';
    if (status === 'success' || status === 'succeeded') return 'completed';
    if (status === 'completed_with_warnings') return 'completed_with_errors';
    if (status === 'partialfailed') return 'partial_failed';
    return status;
  }
  if (['completed', 'complete', 'done', 'finished', 'webhook_completed'].includes(type)) return 'completed';
  if (['failed', 'error', 'failed_completed', 'rejected'].includes(type)) return 'failed';
  if (['cancelled', 'canceled'].includes(type)) return 'cancelled';
  if (type === 'progress' || type === 'processing') return 'processing';
  return '';
}

function parseSseBlock(block) {
  const lines = String(block || '').split(/\r?\n/);
  let event = '';
  const dataLines = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith(':')) continue;
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
  }
  const data = dataLines.join('\n').trim();
  if (!data || data === '[DONE]') return null;
  try {
    const parsed = JSON.parse(data);
    if (event && parsed && typeof parsed === 'object' && !parsed.type) return { ...parsed, type: event };
    return parsed;
  } catch {
    return null;
  }
}

class TaskStatusHub {
  constructor(base, token) {
    this.base = String(base || '').replace(/\/+$/, '');
    this.token = String(token || '');
    this.requested = new Set();
    this.streamIds = new Set();
    this.statuses = new Map();
    this.details = new Map();
    this.runner = null;
    this.abort = null;
    this.disabledUntil = 0;
    this.lastError = '';
    this.waiters = new Set();
    this.verifying = new Set();
    this.stats = { sseConnections: 0, sseEvents: 0, sseFailures: 0, httpVerifications: 0 };
  }

  notify() {
    for (const fn of [...this.waiters]) fn();
  }

  add(taskIds) {
    const addedIds = [];
    for (const id of taskIds) {
      if (!id) continue;
      if (!TERMINAL.has(this.statuses.get(id) || '') && !this.requested.has(id)) {
        this.requested.add(id);
        addedIds.push(id);
      }
    }
    const added = addedIds.length > 0;
    if (added || (this.requested.size && !this.runner)) {
      if (!this.runner) this.ensureRunner();
      // 仅当新增任务尚未包含在当前最多 500 个的订阅里才重连；超出 500 的任务排在后续批次。
      else if (addedIds.some((id) => !this.streamIds.has(id))) this.abort?.abort();
    }
    return added;
  }

  ensureRunner() {
    if (this.runner || !this.requested.size || Date.now() < this.disabledUntil) return;
    this.runner = this.loop().catch(() => {}).finally(() => {
      this.runner = null;
      if (this.requested.size && Date.now() >= this.disabledUntil) {
        setTimeout(() => this.ensureRunner(), 200).unref?.();
      }
    });
  }

  async loop() {
    let attempt = 0;
    while (this.requested.size) {
      const ids = [...this.requested].slice(0, 500);
      const signature = ids.join(',');
      if (this.streamIds.size && signature === [...this.streamIds].join(',')) return;
      this.abort?.abort();
      const controller = new AbortController();
      this.abort = controller;
      this.streamIds = new Set(ids);
      try {
        const res = await fetch(`${this.base}/api/v1/tasks/stream`, {
          method: 'POST',
          headers: {
            Accept: 'text/event-stream',
            'Content-Type': 'application/json',
            'Cache-Control': 'no-cache',
            ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
          },
          body: JSON.stringify({ taskIds: ids }),
          signal: controller.signal,
        });
        if (!res.ok || !res.body) {
          this.lastError = `SSE HTTP ${res.status}`;
          // 平台未暴露聚合流端点时立即降级，不反复重试。
          if ([404, 405, 501].includes(res.status)) {
            this.disabledUntil = Date.now() + 5 * 60 * 1000;
            this.notify();
            return;
          }
          throw new Error(this.lastError);
        }
        this.lastError = '';
        this.stats.sseConnections += 1;
        attempt = 0;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let done = false;
        while (!done && !controller.signal.aborted) {
          const chunk = await reader.read();
          done = chunk.done;
          if (done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
          const blocks = buffer.split(/\r?\n\r?\n/);
          buffer = blocks.pop() || '';
          for (const block of blocks) this.handleBlock(block);
        }
        if (buffer.trim()) this.handleBlock(buffer);
      } catch (error) {
        if (controller.signal.aborted) return;
        this.lastError = String(error?.message || error);
        this.stats.sseFailures += 1;
        attempt += 1;
        if (attempt >= 2) {
          this.disabledUntil = Date.now() + 60000;
          this.notify();
          return;
        }
        await sleep(Math.min(5000, 800 * attempt));
      } finally {
        this.streamIds = new Set();
        if (this.abort === controller) this.abort = null;
        this.notify();
      }
      // 流结束时如果还有活跃任务，短暂等待后重连；已完成任务从 requested 移除。
      if (this.requested.size && Date.now() >= this.disabledUntil) await sleep(200);
    }
  }

  handleBlock(block) {
    const message = parseSseBlock(block);
    if (!message) return;
    const type = String(message.type || '').toLowerCase();
    const taskId = taskIdOf(message);
    if (!taskId || !this.requested.has(taskId) && !this.streamIds.has(taskId)) return;
    if (TERMINAL.has(this.statuses.get(taskId) || '')) return;
    let status = statusOf(message);
    // 全局 connected/done/heartbeat 无任务状态；但每任务初始快照也可能是 type=connected + taskId/status。
    if (['heartbeat', 'close', 'ping', 'done'].includes(type)) return;
    if (type === 'connected' && !status) return;
    if (!status) return;
    // completed 可能是上游模型完成，结果文件/webhook 尚未就绪；非初始快照需等结果就绪或 webhook_completed。
    if (status === 'completed' && !completedResultReady(message, type)) {
      status = 'processing';
      // 初始快照只有 completed 状态但没有结果文件信息时，用一次单任务状态查询确认，
      // 保持与原 HTTP 轮询完全一致的完成语义；新任务实时 completed 仍等 webhook/结果事件。
      if (type === 'connected') this.verifyCompleted(taskId);
    }
    this.statuses.set(taskId, status);
    this.details.set(taskId, message);
    this.stats.sseEvents += 1;
    if (TERMINAL.has(status)) this.requested.delete(taskId);
    this.notify();
  }

  async verifyCompleted(taskId) {
    if (this.verifying.has(taskId)) return;
    this.verifying.add(taskId);
    try {
      const r = await httpJson(`${this.base}/api/v1/tasks/${taskId}`, { token: this.token, timeout: 15000 });
      this.stats.httpVerifications += 1;
      if (r.status !== 200) return;
      const raw = String(r.json?.data?.status || '').toLowerCase();
      const status = statusOf({ status: raw });
      if (!status || !TERMINAL.has(status)) return;
      if (TERMINAL.has(this.statuses.get(taskId) || '')) return;
      this.statuses.set(taskId, status);
      this.requested.delete(taskId);
      this.notify();
    } catch {
      /* 查询失败保持 processing，后续可重连/降级 HTTP 轮询 */
    } finally {
      this.verifying.delete(taskId);
    }
  }

  async poll(taskIds, { waitMs = 1200 } = {}) {
    if (Date.now() < this.disabledUntil || (this.lastError && !this.streamIds.size)) return null;
    this.add(taskIds);
    const deadline = Date.now() + Math.max(0, waitMs);
    const allKnown = () => taskIds.every((id) => this.statuses.has(id));
    const failed = () => Boolean(this.lastError) && !this.streamIds.size;
    while (!allKnown() && !failed() && Date.now() < deadline && Date.now() >= this.disabledUntil) {
      await new Promise((resolve) => {
        let fn = () => resolve();
        const timer = setTimeout(() => { this.waiters.delete(fn); resolve(); }, Math.min(200, Math.max(1, deadline - Date.now())));
        fn = () => { clearTimeout(timer); this.waiters.delete(fn); resolve(); };
        this.waiters.add(fn);
      });
      if (this.disabledUntil > Date.now() || failed()) return null;
    }
    if (Date.now() < this.disabledUntil && !taskIds.some((id) => TERMINAL.has(this.statuses.get(id) || ''))) return null;
    const out = new Map();
    for (const id of taskIds) out.set(id, this.statuses.get(id) || 'unknown');
    return out;
  }

  async wait(taskIds, { timeoutMs = 60000 } = {}) {
    if (Date.now() < this.disabledUntil || (this.lastError && !this.streamIds.size)) return null;
    this.add(taskIds);
    const deadline = Date.now() + timeoutMs;
    const allTerminal = () => taskIds.every((id) => TERMINAL.has(this.statuses.get(id) || ''));
    while (!allTerminal() && Date.now() < deadline && !(this.lastError && !this.streamIds.size)) {
      if (Date.now() < this.disabledUntil && !taskIds.some((id) => TERMINAL.has(this.statuses.get(id) || ''))) return null;
      await new Promise((resolve) => {
        let fn = () => resolve();
        const timer = setTimeout(() => { this.waiters.delete(fn); resolve(); }, Math.min(250, Math.max(1, deadline - Date.now())));
        fn = () => { clearTimeout(timer); this.waiters.delete(fn); resolve(); };
        this.waiters.add(fn);
      });
    }
    if (this.lastError && !this.streamIds.size && !allTerminal()) return null;
    const out = new Map();
    for (const id of taskIds) out.set(id, this.statuses.get(id) || 'unknown');
    return out;
  }
}

function completedResultReady(message, type) {
  if (['webhook_completed', 'batch_completed'].includes(type)) return true;
  if (message?.webhookCompleted === true || message?.webhook_completed === true) return true;
  const data = message?.data && typeof message.data === 'object' ? message.data : {};
  const delivery = String(message?.deliveryStatus || message?.delivery_status || data.deliveryStatus || data.delivery_status || '').toLowerCase();
  if (['completed', 'delivered', 'ready', 'success', 'succeeded'].includes(delivery)) return true;
  const urls = message?.resultUrls || message?.result_urls || data.resultUrls || data.result_urls;
  return Array.isArray(urls) && urls.length > 0;
}

export function hubFor(base, token) {
  const key = `${String(base || '').replace(/\/+$/, '')}|${String(token || '')}`;
  let hub = HUBS.get(key);
  if (!hub) {
    hub = new TaskStatusHub(base, token);
    HUBS.set(key, hub);
  }
  return hub;
}

export function resetTaskHubs() {
  for (const hub of HUBS.values()) {
    try { hub.abort?.abort(); } catch { /* ignore */ }
  }
  HUBS.clear();
}

export function hubDiagnostics(base, token) {
  const hub = hubFor(base, token);
  return { ...hub.stats, lastError: hub.lastError, disabled: Date.now() < hub.disabledUntil };
}

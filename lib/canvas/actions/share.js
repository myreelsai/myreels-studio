import { CODES, canvasError } from '../core/errors.js';
import { canvasShareConfirmStore } from '../core/confirm.js';
import { newSubmitId } from '../core/ids.js';
import { buildClients, targetCanvasId, assertWritable, assertCanWriteCanvas, createRestCall, audit } from '../runtime/context.js';

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const text = (v) => (typeof v === 'string' && v.trim() ? v.trim() : '');
const posInt = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : 0; };

function shareUrlOf(raw) {
  const path = text(raw?.share_path) || text(raw?.sharePath);
  const url = text(raw?.share_url) || text(raw?.shareUrl);
  if (path && url) return { sharePath: path, shareUrl: url };
  if (url) { try { const u = new URL(url); return { sharePath: u.pathname, shareUrl: url }; } catch { return { sharePath: path || url, shareUrl: url }; } }
  return { sharePath: path || '', shareUrl: path || '' };
}

export function normalizeShareItem(raw) {
  if (!isObj(raw)) return null;
  const shareId = posInt(raw.id) || posInt(raw.share_id) || posInt(raw.shareId);
  if (!shareId) return null;
  const { sharePath, shareUrl } = shareUrlOf(raw);
  const recipients = Array.isArray(raw.recipients) ? raw.recipients.map((r) => ({
    userId: posInt(r?.userId) || posInt(r?.user_id) || posInt(r?.id), displayName: text(r?.displayName) || text(r?.display_name) || text(r?.name) || '',
    ...(text(r?.email) ? { email: text(r.email) } : {}),
  })).filter((r) => r.userId || r.displayName) : [];
  const recipientUserIds = Array.isArray(raw.recipient_user_ids) ? raw.recipient_user_ids.map(posInt).filter(Boolean)
    : Array.isArray(raw.recipientUserIds) ? raw.recipientUserIds.map(posInt).filter(Boolean) : recipients.map((r) => r.userId).filter(Boolean);
  return {
    shareId, sourceProjectId: posInt(raw.source_project_id) || posInt(raw.sourceProjectId) || 0,
    sourceCanvasName: text(raw.source_canvas_name) || text(raw.sourceCanvasName) || '',
    shareTitle: text(raw.share_title) || text(raw.shareTitle) || '', shareDescription: text(raw.share_description) || text(raw.shareDescription) || '',
    status: text(raw.status) || 'processing', shareUrl, sharePath,
    expiresAt: text(raw.expires_at) || text(raw.expiresAt) || '', createdAt: text(raw.created_at) || text(raw.createdAt) || '',
    copiedFileCount: Number(raw.copied_file_count ?? raw.copiedFileCount ?? 0) || 0,
    ...(recipientUserIds.length ? { recipientUserIds } : {}), ...(recipients.length ? { recipients } : {}),
    ...(text(raw.error_message) || text(raw.errorMessage) ? { errorMessage: text(raw.error_message) || text(raw.errorMessage) } : {}),
  };
}

function shareApiError(res, what) {
  const status = res?.status;
  const msg = res?.json?.message || res?.json?.error || res?.text || `HTTP ${status}`;
  const t = typeof msg === 'object' ? (msg.message || JSON.stringify(msg)) : String(msg);
  if (status === 401) return canvasError(CODES.NEEDS_LOGIN, `${what}：需要登录（401）`, { stage: 'auth', httpStatus: 401 });
  if (status === 403) return canvasError(CODES.BLOCKED, `${what}：无权限（403）${t.slice(0, 160)}`, { stage: 'permission', httpStatus: 403 });
  if (status === 404) return canvasError(CODES.NOT_FOUND, `${what}：资源不存在（404）`, { stage: 'fetch', httpStatus: 404 });
  if (status === 'ERR') return canvasError(CODES.UNKNOWN, `${what}超时/网络异常`, { stage: 'fetch' });
  return canvasError(CODES.INTERNAL, `${what}失败：${t.slice(0, 220)}`, { stage: 'fetch', httpStatus: typeof status === 'number' ? status : undefined });
}

async function callShare(rest, method, path, body, what) {
  const res = await rest.call(method, path, body);
  if (!res?.ok || res?.json?.success === false) throw shareApiError(res, what);
  return res.json?.data !== undefined ? res.json.data : res.json;
}

async function lookupRecipientByEmail(rest, email) {
  const res = await rest.call('GET', `/users/lookup?email=${encodeURIComponent(email)}`);
  if (res?.status === 401) throw canvasError(CODES.NEEDS_LOGIN, '查询分享接收用户：需要登录（401）', { stage: 'auth', httpStatus: 401 });
  if (res?.status === 403) throw canvasError(CODES.BLOCKED, '查询分享接收用户：无权限（403）', { stage: 'permission', httpStatus: 403 });
  if (res?.status === 'ERR') throw canvasError(CODES.UNKNOWN, '查询分享接收用户超时/网络异常', { stage: 'fetch' });
  if (res?.status === 429) throw canvasError(CODES.BLOCKED, '查询分享接收用户：请求过于频繁（429）', { stage: 'fetch', httpStatus: 429 });
  if (typeof res?.status === 'number' && res.status >= 500) throw canvasError(CODES.INTERNAL, `查询分享接收用户失败（HTTP ${res.status}）`, { stage: 'fetch', httpStatus: res.status });
  if (!res?.ok || res?.json?.success === false) return null;
  const body = res.json || {};
  const raw = body.data?.data ?? body.data ?? body.user ?? {};
  const id = posInt(raw.id);
  if (!id) return null;
  return { id, displayName: text(raw.display_name) || text(raw.displayName) || text(raw.name) || email, email };
}

async function resolveRecipients(rest, p) {
  const ids = [];
  const users = [];
  const seen = new Set();
  const add = (u) => {
    if (!u?.id || seen.has(u.id)) return;
    seen.add(u.id); ids.push(u.id); users.push(u);
  };
  const asList = (v) => (Array.isArray(v) ? v : (v === undefined || v === null || v === '' ? [] : [v]));
  const rawInputs = [...asList(p.recipientUserIds), ...asList(p.recipients)];
  for (const item of rawInputs) {
    if (typeof item === 'number' || (typeof item === 'string' && /^\d+$/.test(item.trim()))) {
      const id = posInt(item);
      if (id) add({ id, displayName: `用户 ${id}` });
    } else if (typeof item === 'string' && item.includes('@')) {
      const email = item.trim();
      const u = await lookupRecipientByEmail(rest, email);
      if (!u) throw canvasError(CODES.NOT_FOUND, `找不到分享接收用户：${email}（请确认邮箱已注册）`, { stage: 'validate' });
      add(u);
    } else if (isObj(item)) {
      const id = posInt(item.userId ?? item.id);
      if (id) add({ id, displayName: text(item.displayName) || text(item.name) || text(item.email) || `用户 ${id}`, ...(text(item.email) ? { email: text(item.email) } : {}) });
      else if (text(item.email)) {
        const u = await lookupRecipientByEmail(rest, text(item.email));
        if (!u) throw canvasError(CODES.NOT_FOUND, `找不到分享接收用户：${text(item.email)}`, { stage: 'validate' });
        add(u);
      }
    }
  }
  for (const rawEmail of asList(p.recipientEmails)) {
    const email = String(rawEmail || '').trim();
    if (!email) continue;
    if (!email.includes('@')) throw canvasError(CODES.INVALID_INPUT, `接收人邮箱格式不正确：${email}`, { stage: 'validate' });
    const u = await lookupRecipientByEmail(rest, email);
    if (!u) throw canvasError(CODES.NOT_FOUND, `找不到分享接收用户：${email}（请确认邮箱已注册）`, { stage: 'validate' });
    add(u);
  }
  ids.sort((a, b) => a - b);
  users.sort((a, b) => a.id - b.id);
  return { ids, users };
}

export async function shareCanvas(ctx) {
  const p = ctx.params || {};
  const op = String(p.op || 'list').trim().toLowerCase();
  if (!['list', 'status', 'create', 'revoke'].includes(op)) {
    throw canvasError(CODES.INVALID_INPUT, 'share_canvas 的 op 只支持 list / status / create / revoke（默认 list）', { stage: 'validate' });
  }
  const clients = await buildClients(ctx);
  const rest = await createRestCall(ctx);

  if (op === 'list') {
    const data = await callShare(rest, 'GET', '/canvas/project-shares', undefined, '读取分享列表');
    const rawList = Array.isArray(data?.shares) ? data.shares : (Array.isArray(data) ? data : []);
    let shares = rawList.map(normalizeShareItem).filter(Boolean);
    if (p.shareId) shares = shares.filter((s) => String(s.shareId) === String(p.shareId));
    if (p.canvasId) shares = shares.filter((s) => String(s.sourceProjectId) === String(p.canvasId));
    return {
      op: 'list', shares, total: shares.length,
      ...(Number.isFinite(Number(data?.share_count ?? data?.shareCount)) ? { shareCount: Number(data.share_count ?? data.shareCount) } : {}),
      ...(Number.isFinite(Number(data?.max_share_count ?? data?.maxShareCount)) ? { maxShareCount: Number(data.max_share_count ?? data.maxShareCount) } : {}),
      note: '分享是向指定接收用户复制文件快照并生成分享链接；状态 processing 时可用 op=status 轮询，撤销用 op=revoke',
    };
  }

  if (op === 'status') {
    const shareId = posInt(p.shareId);
    if (!shareId) throw canvasError(CODES.INVALID_INPUT, 'op=status 需要 shareId', { stage: 'validate' });
    const data = await callShare(rest, 'GET', `/canvas/project-shares/${shareId}/status`, undefined, '读取分享状态');
    const st = isObj(data?.share) ? data.share : data;
    return { op: 'status', shareId, status: text(st?.status) || 'unknown', ...(text(st?.error_message) || text(st?.errorMessage) ? { errorMessage: text(st?.error_message) || text(st?.errorMessage) } : {}), ...(st?.copied_file_count !== undefined || st?.copiedFileCount !== undefined ? { copiedFileCount: Number(st.copied_file_count ?? st.copiedFileCount) || 0 } : {}) };
  }

  if (op === 'revoke') {
    const shareId = posInt(p.shareId);
    if (!shareId) throw canvasError(CODES.INVALID_INPUT, 'op=revoke 需要 shareId', { stage: 'validate' });
    const targetStatus = p.status === 'deleted' ? 'deleted' : 'disabled';
    const confirmPayload = { action: 'share_revoke', shareId, status: targetStatus };
    if (p.confirm !== true || !p.confirmToken) {
      const issued = canvasShareConfirmStore.issue(confirmPayload);
      throw canvasError(CODES.NEEDS_CONFIRM, `撤销分享需要确认：shareId=${shareId}，状态将改为 ${targetStatus}（接收人将无法继续访问该分享）。用相同参数 + confirm=true + confirmToken 再次调用才会执行。`, {
        stage: 'validate', reason: 'confirm_required', extra: { op: 'revoke', shareId, targetStatus, confirmToken: issued.token, expiresAt: issued.expiresAt },
      });
    }
    const verified = canvasShareConfirmStore.verifyAndConsume(String(p.confirmToken), confirmPayload);
    if (!verified.ok) throw canvasError(CODES.NEEDS_CONFIRM, `撤销分享确认已失效（${verified.reason}），请重新获取确认`, { stage: 'validate', reason: 'confirm_invalid', extra: { verifyReason: verified.reason } });
    await assertWritable(ctx);
    const data = await callShare(rest, 'PUT', `/canvas/project-shares/${shareId}/status`, { status: targetStatus }, '更新分享状态');
    return { op: 'revoke', revoked: true, shareId, status: text(data?.status) || targetStatus, note: '分享状态已更新；不会删除画布或素材文件' };
  }

  // op === 'create'
  const canvasId = targetCanvasId(ctx, p);
  if (!canvasId) throw canvasError(CODES.INVALID_INPUT, '分享画布需要 canvasId（或带画布映射的 runId）', { stage: 'validate' });
  const { ids, users } = await resolveRecipients(rest, p);
  if (!ids.length) throw canvasError(CODES.INVALID_INPUT, '创建分享需要至少一位接收用户：传 recipientEmails（注册邮箱）或 recipientUserIds', { stage: 'validate' });
  const loaded = await clients.canvas.getCanvas(canvasId);
  const canvasName = String(loaded.canvas?.name || loaded.canvasData?.canvasName || '').trim();
  const title = String(p.title || p.shareTitle || '').trim() || `${canvasName || '画布'} 分享`;
  const description = String(p.description || p.shareDescription || '').trim();
  const groupId = await clients.canvas.resolveGroupIdForCanvas(canvasId) || Number(ctx.runContext?.groupId || 0) || 0;
  await assertWritable(ctx);
  await assertCanWriteCanvas(ctx, clients, { canvasId, groupId });
  const requestedKey = String(p.idempotencyKey || p.submitId || '').trim();
  const confirmPayload = { action: 'share_create', canvasId, recipientUserIds: ids.join(','), title, description };
  if (p.confirm !== true || !p.confirmToken) {
    // Fresh per-attempt key: a later intentional share to the same recipients must not collide with
    // an old share via a deterministic idempotency key. Retries may pass this key back explicitly.
    const previewKey = requestedKey || `share_${newSubmitId()}`;
    const issued = canvasShareConfirmStore.issue(confirmPayload);
    throw canvasError(CODES.NEEDS_CONFIRM, `创建分享需要用户明确确认：画布「${canvasName}」（id=${canvasId}）将复制文件快照并分享给 ${users.map((u) => `${u.displayName}${u.email ? ` <${u.email}>` : `（用户 ${u.id}）`}`).join('、')}；链接有有效期。用相同参数 + confirm=true + confirmToken 再次调用才会创建。`, {
      stage: 'validate', reason: 'confirm_required',
      extra: {
        op: 'create', canvasId, canvasName, recipients: users.map((u) => ({ id: u.id, displayName: u.displayName, ...(u.email ? { email: u.email } : {}) })),
        shareTitle: title, shareDescription: description || undefined, idempotencyKey: previewKey,
        confirmToken: issued.token, expiresAt: issued.expiresAt,
        warning: '分享会把画布文件快照提供给接收人；仅在用户明确要求分享并确认接收人后才执行',
      },
    });
  }
  const verified = canvasShareConfirmStore.verifyAndConsume(String(p.confirmToken), confirmPayload);
  if (!verified.ok) throw canvasError(CODES.NEEDS_CONFIRM, `创建分享的确认已失效（${verified.reason}）：请重新获取确认并核对接收人`, { stage: 'validate', reason: 'confirm_invalid', extra: { verifyReason: verified.reason } });
  // Prefer the preview key if the caller passes it back; otherwise use the single-use token itself
  // (unique per confirmation, so two intentional shares never collide).
  const idempotencyKey = requestedKey || `share_${String(p.confirmToken || '').replace(/[^a-zA-Z0-9_-]/g, '')}`;
  let data;
  try {
    data = await callShare(rest, 'POST', '/canvas/project-shares', {
      project_id: canvasId, recipient_user_ids: ids, share_title: title || null,
      share_description: description || null, thumbnail_url: null, idempotency_key: idempotencyKey,
    }, '创建画布分享');
  } catch (error) {
    if (error?.code === CODES.UNKNOWN) error.message = `创建分享响应不确定（${error.message}）：可能已创建，请先用 op=list 查看，不要直接重发`;
    throw error;
  }
  const raw = isObj(data?.share) ? data.share : data;
  const normalized = normalizeShareItem({ ...raw, id: raw?.id ?? raw?.share_id, source_project_id: raw?.source_project_id ?? canvasId, source_canvas_name: raw?.source_canvas_name ?? canvasName, share_title: raw?.share_title ?? title, share_description: raw?.share_description ?? description });
  if (!normalized) {
    throw canvasError(CODES.UNKNOWN, '分享创建响应缺少分享 id：可能已创建，请先用 op=list 核对，不要直接重发', {
      stage: 'submit', reason: 'share_create_missing_id', extra: { canvasId, recipients: users.map((u) => u.id) },
    });
  }
  audit(ctx, canvasId, { phase: 'share_create', shareId: normalized?.shareId });
  return {
    op: 'create', created: true,
    ...(normalized || {}),
    recipients: users.map((u) => ({ id: u.id, displayName: u.displayName, ...(u.email ? { email: u.email } : {}) })),
    shareTitle: normalized?.shareTitle || title,
    status: normalized?.status || text(raw?.status) || 'processing',
    note: '分享创建成功（可能处于 processing 复制文件阶段）；可用 op=status(shareId) 查看进度，用 op=list 查看/撤销。',
  };
}

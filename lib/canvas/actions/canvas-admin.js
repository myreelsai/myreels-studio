import { CODES, canvasError } from '../core/errors.js';
import { deepClone } from '../core/document.js';
import { canvasAdminConfirmStore } from '../core/confirm.js';
import { createAllowed } from '../core/permission.js';
import {
  buildClients, targetCanvasId, assertWritable, assertCanWriteCanvas, audit,
  isSubaccountOperator, extractSubaccountMetadata,
} from '../runtime/context.js';

function canvasDisplayName(loaded) {
  return String(loaded?.canvas?.name || loaded?.canvasData?.canvasName || '').trim() || `画布 ${loaded?.canvas?.id || ''}`.trim();
}

/** Whole-canvas delete. Two-step target-bound confirmation token; never deletes story project/files. */
export async function deleteCanvas(ctx) {
  const p = ctx.params || {};
  const clients = await buildClients(ctx);
  const canvasId = targetCanvasId(ctx, p);
  if (!canvasId) throw canvasError(CODES.INVALID_INPUT, 'delete_canvas 需要 canvasId（或带画布映射的 runId）', { stage: 'validate' });
  const loaded = await clients.canvas.getCanvas(canvasId);
  const name = canvasDisplayName(loaded);
  const elements = loaded.canvasData?.elements || [];
  const groupId = await clients.canvas.resolveGroupIdForCanvas(canvasId) || Number(ctx.runContext?.groupId || 0) || 0;
  await assertWritable(ctx);
  await assertCanWriteCanvas(ctx, clients, { canvasId, groupId });

  const confirmPayload = { action: 'delete_canvas', canvasId, name };
  if (p.confirm !== true || !p.confirmToken) {
    const issued = canvasAdminConfirmStore.issue(confirmPayload);
    throw canvasError(CODES.NEEDS_CONFIRM, `删除整张画布需要用户明确确认：画布「${name}」（id=${canvasId}，${elements.length} 个元素）。删除后不可恢复；不会删除故事项目、素材文件或成片。用同一 canvasId + confirm=true + confirmToken 再次调用才会删除。`, {
      stage: 'validate', reason: 'confirm_required',
      extra: {
        action: 'delete_canvas', canvasId, name, elementCount: elements.length, groupId: groupId || undefined,
        confirmToken: issued.token, expiresAt: issued.expiresAt, destructive: true,
        warning: '删除整张画布不可恢复；仅当用户明确说出删除这张画布后才确认',
      },
    });
  }
  const verified = canvasAdminConfirmStore.verifyAndConsume(String(p.confirmToken), confirmPayload);
  if (!verified.ok) {
    throw canvasError(CODES.NEEDS_CONFIRM, `删除画布的确认已失效（${verified.reason}）：请重新获取确认信息，并让用户确认目标画布后再操作`, {
      stage: 'validate', reason: 'confirm_invalid', extra: { verifyReason: verified.reason, canvasId, name },
    });
  }
  await clients.canvas.deleteCanvasProject(canvasId);
  audit(ctx, canvasId, { phase: 'delete_canvas', name, elementCount: elements.length });
  return {
    deleted: true, canvasId, name, elementCount: elements.length,
    note: '已删除画布项目；没有删除故事项目、素材文件和成片。本机历史 job/备份文件仅作为记录保留，不会自动恢复该画布。',
  };
}

/** Whole-canvas duplicate inside the same project group (WebUI project-menu duplicate semantics). */
export async function copyCanvas(ctx) {
  const p = ctx.params || {};
  const clients = await buildClients(ctx);
  const sourceId = targetCanvasId(ctx, p);
  if (!sourceId) throw canvasError(CODES.INVALID_INPUT, 'copy_canvas 需要源画布 canvasId（或带画布映射的 runId）', { stage: 'validate' });
  const sourceLoaded = await clients.canvas.getCanvas(sourceId);
  const sourceName = canvasDisplayName(sourceLoaded);
  const name = String(p.name || '').trim() || `${sourceName} 副本`;
  const sourceGroupId = await clients.canvas.resolveGroupIdForCanvas(sourceId) || Number(ctx.runContext?.groupId || 0) || 0;
  const targetGroupId = Number(p.targetGroupId || 0) || sourceGroupId;
  if (!targetGroupId) throw canvasError(CODES.INVALID_INPUT, '无法确定源画布所属项目组，不能创建无项目画布；请先确认画布已绑定项目组', { stage: 'validate' });
  if (targetGroupId !== sourceGroupId) {
    throw canvasError(CODES.INVALID_INPUT, '整画布复制基础版只支持复制到同一项目组；跨项目复制（会复制文件并重写引用）请使用 WebUI 的“复制到项目”流程', { stage: 'validate' });
  }
  if (p.dryRun === true) {
    return {
      dryRun: true, sourceCanvasId: sourceId, sourceName, name, targetGroupId,
      wouldCreate: true, wouldBind: true, bindingRole: 'member', filesShared: true,
      note: '仅返回计划；新画布与源画布共享同一批用户素材文件，不复制文件本体，不会设为项目默认画布',
    };
  }
  await assertWritable(ctx);
  await assertCanWriteCanvas(ctx, clients, { canvasId: sourceId, groupId: sourceGroupId });
  if (isSubaccountOperator(ctx)) {
    let meJson;
    try { meJson = await clients.canvas.getSubaccountMe(); } catch {
      throw canvasError(CODES.BLOCKED, '无法读取子账号画布权限，已按不可创建处理', { stage: 'permission', reason: 'subaccount_permission_unavailable' });
    }
    const auth = ctx.deps.getAuthStatus() || {};
    const metadata = extractSubaccountMetadata(meJson, auth.operatorSubaccountId);
    if (!createAllowed(metadata)) throw canvasError(CODES.BLOCKED, '子账号没有新建画布的权限（createEnabled=false）', { stage: 'permission', reason: 'subaccount_create_forbidden' });
  }

  const rawDoc = sourceLoaded.canvas?.canvas_data ?? sourceLoaded.canvasData;
  let doc;
  try { doc = typeof rawDoc === 'string' ? JSON.parse(rawDoc) : deepClone(rawDoc); } catch {
    throw canvasError(CODES.INTERNAL, '源画布持久化文档无法解析，未复制', { stage: 'fetch' });
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw canvasError(CODES.INTERNAL, '源画布缺少可复制的文档数据，未复制', { stage: 'fetch' });
  const nextRevision = Date.now();
  doc = { ...doc, canvasName: name, contentRevision: nextRevision, timestamp: nextRevision };
  const elementCount = Array.isArray(doc.elements) ? doc.elements.length : 0;
  let created;
  try {
    created = await clients.canvas.createCanvasProject({
      name, canvas_data: doc, contentRevision: nextRevision, content_revision: nextRevision,
      allow_empty_overwrite: true, allowEmptyOverwrite: true,
    });
  } catch (error) {
    if (error?.code === CODES.UNKNOWN || error?.stage === 'submit') {
      throw canvasError(CODES.UNKNOWN, `创建副本响应不确定（${error?.message || error}）：可能已经创建，请先用 list 按名称「${name}」核对，不要直接重发`, {
        stage: 'submit', reason: 'copy_create_ambiguous', extra: { sourceCanvasId: sourceId, name, targetGroupId },
      });
    }
    throw error;
  }
  const newCanvasId = Number(created?.id || 0) || 0;
  if (!(newCanvasId > 0)) {
    throw canvasError(CODES.UNKNOWN, `创建副本响应缺少画布 id：可能已经创建但未能绑定项目组，请用 list 按名称「${name}」核对`, {
      stage: 'submit', reason: 'copy_create_missing_id', extra: { sourceCanvasId: sourceId, name, targetGroupId },
    });
  }
  try {
    await clients.canvas.bindCanvasToGroup({
      groupId: targetGroupId, canvasId: newCanvasId, bindingRole: 'member',
      metadata: { isDefaultCanvas: false, copiedFromCanvasId: sourceId },
    });
  } catch (error) {
    let rollback = 'not_attempted';
    try { await clients.canvas.deleteCanvasProject(newCanvasId); rollback = 'deleted'; } catch (e) { rollback = `delete_failed(${String(e?.message || e)})`; }
    const rolledBack = rollback === 'deleted';
    throw canvasError(rolledBack ? CODES.INTERNAL : CODES.UNKNOWN, rolledBack
      ? `副本画布已创建但绑定项目组失败，已回滚删除：${error?.message || error}`
      : `副本画布 ${newCanvasId} 已创建但绑定项目组失败，且回滚失败（${rollback}）：请到 WebUI 将该画布绑定到项目组或删除`, {
      stage: 'conflict', reason: 'copy_bind_failed',
      extra: { canvasId: newCanvasId, sourceCanvasId: sourceId, groupId: targetGroupId, name, rollback, rolledBack, orphanCanvasId: rolledBack ? undefined : newCanvasId },
    });
  }
  audit(ctx, newCanvasId, { phase: 'copy_canvas', sourceCanvasId: sourceId, groupId: targetGroupId });
  return {
    created: true, canvasId: newCanvasId, name, sourceCanvasId: sourceId, sourceName,
    groupId: targetGroupId, elementCount, bindingRole: 'member', setAsDefault: false,
    filesShared: true,
    note: '整画布已复制为同项目组的新画布（非默认画布）；节点/版本/引用按持久化快照复制，素材文件复用同一 fileId，不复制文件本体。',
  };
}

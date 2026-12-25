import { CODES, canvasError } from '../core/errors.js';
import { canvasConfirmStore } from '../core/confirm.js';
import { bindingItems, demoteOtherDefaultBindings, ensureStoryProjectCanvasBinding } from '../client/canvas-bindings.js';
import {
  buildClients, assertWritable, assertCanWriteCanvas, audit, createRestCall, mapStoryProjectError,
} from '../runtime/context.js';

/**
 * Default canvas for a story project.
 *
 * Platform conventions (verified against WebUI + platform scripts):
 *  - project group: a binding with binding_role='project_canvas' (optionally metadata.isDefaultCanvas=true) is the group default
 *  - story project: story-canvas-bindings (bindingType='project_canvas') takes precedence when present; WebUI falls back to the group default
 *  - story-canvas-bindings has NO update/delete script and create() never changes canvas_project_id of an existing scope row,
 *    so a story project already bound to another canvas cannot be re-bound through public scripts -> we refuse (13) instead of faking success
 *  - a canvas may only be set as default for the group it is already bound to (never moves a canvas between groups)
 *
 * Changing the default requires explicit user confirmation (one-time token bound to projectId+groupId+canvasId+name).
 */

/** Read-only view of the default state for (project, group, canvas). */
export async function previewDefaultCanvasBound({ call, projectId, groupId, canvasId }) {
  const pid = String(projectId || '').trim();
  const gid = Number(groupId) || 0;
  const cid = Number(canvasId) || 0;
  if (!pid || !(gid > 0) || !(cid > 0)) {
    throw canvasError(CODES.INVALID_INPUT, '设置默认画布需要 canvasId（目标画布）以及 projectId+groupId（或带两者的 runId）', { stage: 'validate' });
  }
  const projRes = await call('GET', `/story-projects/${encodeURIComponent(pid)}`);
  if (!projRes?.ok || projRes?.json?.success === false) throw mapStoryProjectError(projRes, pid, { action: '设置默认画布' });
  const proj = projRes.json?.data || {};
  const meta = proj.metadata && typeof proj.metadata === 'object' ? proj.metadata : {};
  const projectTitle = String(proj.title || proj.name || '').trim();

  const listRes = await call('GET', `/canvas/project-group-bindings?canvasProjectGroupId=${encodeURIComponent(String(gid))}&pageSize=200`);
  if (!listRes?.ok || listRes?.json?.success === false) {
    throw canvasError(CODES.INTERNAL, `读取项目组 ${gid} 的画布绑定失败（HTTP ${listRes?.status}），未做任何修改`, { stage: 'fetch', httpStatus: typeof listRes?.status === 'number' ? listRes.status : undefined });
  }
  const items = bindingItems(listRes).filter((b) => (b.status ? String(b.status) === 'active' : true) && !b.deleted_at);
  const target = items.find((b) => Number(b.canvas_project_id ?? b.canvasProjectId ?? 0) === cid);
  if (!target) {
    throw canvasError(CODES.NOT_FOUND, `画布 ${cid} 不在项目组 ${gid} 中：只能把已绑定到该项目的画布设为默认`, {
      stage: 'validate', reason: 'canvas_not_in_group',
      extra: { groupId: gid, canvasId: cid, groupCanvasIds: items.map((b) => Number(b.canvas_project_id ?? b.canvasProjectId ?? 0)) },
    });
  }
  const targetBindingId = target.id ?? target.bindingId;
  const targetRole = target.binding_role ?? target.bindingRole ?? null;
  const targetMeta = target.metadata && typeof target.metadata === 'object' ? target.metadata : {};
  const canvasName = String(target.canvas_project_name || target.canvasProjectName || '').trim() || `画布 ${cid}`;
  const otherDefaults = items
    .filter((b) => Number(b.canvas_project_id ?? b.canvasProjectId ?? 0) !== cid)
    .filter((b) => {
      const role = b.binding_role ?? b.bindingRole;
      const m = b.metadata && typeof b.metadata === 'object' ? b.metadata : {};
      return role === 'project_canvas' || m.isDefaultCanvas === true;
    })
    .map((b) => ({
      bindingId: b.id ?? b.bindingId,
      canvasId: Number(b.canvas_project_id ?? b.canvasProjectId ?? 0),
      role: b.binding_role ?? b.bindingRole ?? null,
      name: String(b.canvas_project_name || b.canvasProjectName || '').trim() || undefined,
    }));

  // story project canvas binding (takes precedence in WebUI when present)
  let storyBoundCanvasId = null;
  let storyStatus = 'none';
  let storyWarning = '';
  const sbRes = await call('GET', `/story-canvas-bindings?storyProjectId=${encodeURIComponent(pid)}&bindingType=project_canvas&pageSize=100`);
  if (sbRes?.ok && sbRes?.json?.success !== false) {
    const arr = bindingItems(sbRes).filter((b) => !(b.story_episode_id || b.storyEpisodeId));
    if (arr.length) {
      storyBoundCanvasId = Number(arr[0].canvas_project_id ?? arr[0].canvasProjectId ?? 0) || null;
      storyStatus = storyBoundCanvasId === cid ? 'bound_to_target' : 'bound_to_other';
    }
  } else {
    storyStatus = 'list_failed';
    storyWarning = `读取故事台画布绑定失败（HTTP ${sbRes?.status}），无法确认故事台是否固定到其他画布`;
  }
  const storyFixedToOther = storyStatus === 'bound_to_other' && storyBoundCanvasId !== cid;
  const defaultByRole = items.find((b) => (b.binding_role ?? b.bindingRole) === 'project_canvas');
  const roleDefaultCanvasId = defaultByRole ? Number(defaultByRole.canvas_project_id ?? defaultByRole.canvasProjectId ?? 0) || null : null;
  const currentDefaultCanvasId = storyBoundCanvasId || roleDefaultCanvasId || null;
  const wouldChange = otherDefaults.length > 0 || targetRole !== 'project_canvas' || storyStatus === 'list_failed';
  const alreadyDefault = !storyFixedToOther && !wouldChange && targetRole === 'project_canvas';

  return {
    projectId: pid, groupId: gid, canvasId: cid,
    projectTitle, projectMeta: meta,
    canvasName, targetBindingId, targetRole, targetMeta,
    otherDefaults, currentDefaultCanvasId, storyBoundCanvasId, storyStatus, storyFixedToOther, storyWarning,
    wouldChange, alreadyDefault,
    blocked: storyFixedToOther,
  };
}

/** Apply the default switch (caller must have obtained explicit user confirmation). */
export async function applyDefaultCanvasBound({ call, projectId, groupId, canvasId }) {
  const pre = await previewDefaultCanvasBound({ call, projectId, groupId, canvasId });
  if (pre.blocked) {
    throw canvasError(CODES.BLOCKED, `不能把画布《${pre.canvasName}》(${canvasId}) 设为默认：故事台已将该故事项目固定绑定到画布 ${pre.storyBoundCanvasId}，平台公开接口不支持改绑 story_canvas_bindings（无 update/delete，create 不改 canvas_project_id）；未做任何修改`, {
      stage: 'conflict', reason: 'story_binding_fixed',
      extra: { projectId, groupId, canvasId, storyBoundCanvasId: pre.storyBoundCanvasId, next: '需平台提供 story-canvas-bindings 的改绑/删除接口，或在 WebUI/后台调整故事台绑定后重试' },
    });
  }
  if (pre.alreadyDefault) {
    return {
      canvasId, projectId, groupId, canvasName: pre.canvasName, alreadyDefault: true, noChange: true,
      previousDefaultCanvasId: pre.currentDefaultCanvasId, storyBinding: pre.storyStatus, demoted: [], metadataUpdated: false, warnings: [],
    };
  }
  const warnings = [];
  // 1) promote target binding (role + metadata marker)
  const putTarget = await call('PUT', `/canvas/project-group-bindings/${encodeURIComponent(String(pre.targetBindingId))}`, {
    bindingRole: 'project_canvas', metadata: { ...pre.targetMeta, isDefaultCanvas: true },
  });
  if (!putTarget?.ok || putTarget?.json?.success === false) {
    throw canvasError(CODES.INTERNAL, `设置默认画布失败：更新目标绑定 ${pre.targetBindingId} 失败（${putTarget?.json?.message || `HTTP ${putTarget?.status}`}），未修改其他绑定`, {
      stage: 'conflict', reason: 'binding_update_failed',
      extra: { bindingId: pre.targetBindingId, canvasId, status: putTarget?.status },
    });
  }
  // 2) demote any other default bindings in this group (keeps a single project_canvas default)
  const dem = await demoteOtherDefaultBindings(call, groupId, canvasId);
  if (dem.error) warnings.push(`读取项目组绑定失败（${dem.error}），未能降级旧默认画布`);
  if (dem.failed?.length) warnings.push(`部分旧默认画布绑定降级失败（${dem.failed.map((f) => f.bindingId).join(', ')}），项目组可能存在多个 project_canvas 标记`);
  // 3) make the story project follow (story-canvas-bindings, best effort; fixed-to-other was refused above)
  const story = await ensureStoryProjectCanvasBinding(call, { projectId, canvasId, title: pre.projectTitle });
  if (story.warning) warnings.push(story.warning);
  // 4) write project metadata (plugin convention: metadata.canvasProjectId = default canvas)
  let metadataUpdated = false;
  try {
    const put = await call('PUT', `/story-projects/${encodeURIComponent(projectId)}`, {
      metadata: { ...pre.projectMeta, canvasProjectId: canvasId, canvasProjectGroupId: groupId, projectGroupId: groupId },
    });
    metadataUpdated = !!put?.ok && put?.json?.success !== false;
    if (!metadataUpdated) warnings.push(`画布默认标记已更新，但回写故事项目 metadata 失败（HTTP ${put?.status}）`);
  } catch (error) {
    warnings.push(`画布默认标记已更新，但回写故事项目 metadata 异常：${String(error?.message || error)}`);
  }
  return {
    canvasId, projectId, groupId, canvasName: pre.canvasName,
    alreadyDefault: false, setDefault: true,
    previousDefaultCanvasId: pre.currentDefaultCanvasId,
    demoted: dem.demoted, demoteFailed: dem.failed,
    storyBinding: story.status, metadataUpdated, warnings,
  };
}

export async function defaultCanvas(ctx) {
  const p = ctx.params || {};
  const deps = ctx.deps;
  const runId = String(p.runId || ctx.runId || '').trim();
  const rc = ctx.runContext || (runId ? deps.readRunContext(runId) : null);
  const projectId = String(p.projectId || rc?.projectId || '').trim();
  const groupId = Number(p.groupId || rc?.groupId || 0) || 0;
  const canvasId = Number(p.canvasId ?? p.targetCanvasId ?? 0) || 0;
  if (!projectId || !(groupId > 0) || !(canvasId > 0)) {
    throw canvasError(CODES.INVALID_INPUT, '设置默认画布需要 canvasId（目标画布）以及 projectId+groupId（或带两者的 runId）', { stage: 'validate' });
  }
  const { call } = await createRestCall(ctx);

  const pre = await previewDefaultCanvasBound({ call, projectId, groupId, canvasId });
  if (pre.blocked) {
    throw canvasError(CODES.BLOCKED, `不能把画布《${pre.canvasName}》(${canvasId}) 设为默认：故事台已将该故事项目固定绑定到画布 ${pre.storyBoundCanvasId}，平台公开接口不支持改绑 story_canvas_bindings；未做任何修改`, {
      stage: 'conflict', reason: 'story_binding_fixed',
      extra: { projectId, groupId, canvasId, storyBoundCanvasId: pre.storyBoundCanvasId, next: '需平台提供 story-canvas-bindings 的改绑/删除接口，或在 WebUI/后台调整故事台绑定后重试' },
    });
  }
  if (pre.alreadyDefault) {
    const out = {
      canvasId, projectId, groupId, canvasName: pre.canvasName, alreadyDefault: true, noChange: true,
      currentDefaultCanvasId: pre.currentDefaultCanvasId, storyBinding: pre.storyStatus, delivery: 'none',
      note: '该画布已经是项目默认画布（无需修改/确认）',
    };
    // keep an optional run pointer in sync even when no project-level change is needed
    if (runId && p.applyToRun !== false && typeof deps.updateRunCanvasId === 'function') {
      try {
        out.runStateUpdated = deps.updateRunCanvasId(runId, canvasId) === true;
        if (!out.runStateUpdated) out.warnings = [`回写 run state 失败（请改传 canvasId=${canvasId} 操作）`];
      } catch (error) {
        out.warnings = [`回写 run state 异常：${String(error?.message || error)}（请改传 canvasId=${canvasId} 操作）`];
      }
    }
    return out;
  }
  if (p.dryRun === true) {
    const { projectMeta: _omit, targetMeta: _omit2, ...plan } = pre;
    return { dryRun: true, ...plan };
  }

  // permission gates (same as other canvas writes)
  const clients = await buildClients(ctx);
  await assertWritable(ctx);
  await assertCanWriteCanvas(ctx, clients, { canvasId, groupId });

  const payload = { projectId, groupId, name: pre.canvasName, canvasId, action: 'default_canvas', runId: runId || '' };
  const baseExtra = {
    projectId, projectTitle: pre.projectTitle || undefined,
    groupId, canvasId, canvasName: pre.canvasName,
    currentDefaultCanvasId: pre.currentDefaultCanvasId || undefined,
    storyBinding: pre.storyStatus,
    wouldChange: { targetBindingRole: pre.targetRole, otherDefaults: pre.otherDefaults },
  };
  const given = String(p.confirmToken || '').trim();
  if (!given) {
    const issued = canvasConfirmStore.issue(payload);
    throw canvasError(CODES.NEEDS_CONFIRM, `设置默认画布需要你手动确认：将把项目《${pre.projectTitle || projectId}》（projectId=${projectId}）下的画布《${pre.canvasName}》（canvasId=${canvasId}）设为默认；当前默认画布：${pre.currentDefaultCanvasId ?? '未设置'}。请把目标画布（名称+ID）、所属项目（名称+ID）与当前默认展示给用户，得到明确同意后用相同参数 + confirmToken 再调用 default_canvas；不要替用户确认`, {
      stage: 'validate', reason: 'confirm_default_required',
      extra: {
        ...baseExtra,
        confirmToken: issued.token, expiresAt: issued.expiresAt,
        next: '向用户展示目标画布（名称+ID）、所属项目（名称+ID）与当前默认，得到明确同意后用相同参数 + confirmToken 调用 default_canvas（目标不一致/过期即作废）',
      },
    });
  }
  const chk = canvasConfirmStore.verifyAndConsume(given, payload);
  if (!chk.ok) {
    const fresh = canvasConfirmStore.issue(payload);
    const mismatch = chk.reason === 'target_mismatch';
    throw canvasError(CODES.NEEDS_CONFIRM, mismatch
      ? '你确认的目标画布/项目/项目组与本次请求不一致，已拒绝；请把新的目标重新交给用户确认'
      : '默认画布确认已过期或无效，已重新生成确认请求；请重新向用户确认', {
      stage: 'validate',
      reason: mismatch ? 'confirm_target_mismatch' : 'confirm_token_invalid',
      extra: {
        ...baseExtra,
        confirmToken: fresh.token, expiresAt: fresh.expiresAt,
        next: '请重新向用户确认目标画布（名称+ID）与所属项目，再用相同参数 + 新 confirmToken 调用 default_canvas',
      },
    });
  }

  const result = await applyDefaultCanvasBound({ call, projectId, groupId, canvasId });
  let runStateUpdated = false;
  if (runId && p.applyToRun !== false && typeof deps.updateRunCanvasId === 'function') {
    try {
      runStateUpdated = deps.updateRunCanvasId(runId, canvasId) === true;
      if (!runStateUpdated) result.warnings = [...(result.warnings || []), `回写 run state 失败（请改传 canvasId=${canvasId} 操作）`];
    } catch (error) {
      result.warnings = [...(result.warnings || []), `回写 run state 异常：${String(error?.message || error)}（请改传 canvasId=${canvasId} 操作）`];
    }
  }
  audit(ctx, canvasId, { phase: 'default_canvas', delivery: 'rest' });
  const storyOk = ['created', 'already_bound'].includes(result.storyBinding);
  return {
    ...result,
    runStateUpdated,
    delivery: 'rest',
    next: `已设为项目《${pre.projectTitle || projectId}》的默认画布` + (storyOk ? '' : `（故事台绑定状态：${result.storyBinding}）`),
  };
}

import { CODES, canvasError, diag } from '../core/errors.js';
import { createAllowed } from '../core/permission.js';
import { canvasConfirmStore } from '../core/confirm.js';
import { demoteOtherDefaultBindings, ensureStoryProjectCanvasBinding } from '../client/canvas-bindings.js';
import {
  createRestCall, mapStoryProjectError, isSubaccountOperator, extractSubaccountMetadata,
} from '../runtime/context.js';


/**
 * Ensure the story project's default canvas EXISTS and is BOUND to a project group.
 * Hard rule: a canvas may NEVER be created without a project binding.
 * - requires projectId + groupId (or a runId that carries both)
 * - reuse existing project/run canvas when forceNew is not set
 * - create -> bind group -> update story project metadata -> update run state
 * - if binding fails, rollback-delete the freshly created canvas (and report if rollback fails)
 *
 * The HTTP `call` is injected so this logic is unit-testable without network.
 */

export function assertEnsureInputs({ projectId, groupId }) {
  const pid = String(projectId || '').trim();
  const gid = Number(groupId) || 0;
  if (!pid || !(gid > 0)) {
    throw canvasError(CODES.INVALID_INPUT, '新建画布必须绑定到故事项目与项目组：需要 projectId 与 groupId（或传一个已关联项目/项目组的 runId）；已拒绝创建（不会产生无项目画布）', {
      stage: 'validate',
      diagnostics: [diag('缺少 projectId 或 groupId', '传 projectId + groupId，或传带 projectId/groupId 的 runId')],
    });
  }
  return { projectId: pid, groupId: gid };
}

function conflictText(res, what) {
  const status = res?.status;
  const body = res?.json || {};
  const code = String(body.errorCode || body.code || body.error || '');
  const msg = String(body.message || body.error || res?.text || `HTTP ${status}`);
  return { status, code, msg: msg.slice(0, 200), what };
}

/**
 * The project-groups endpoint returns different shapes depending on the deployment:
 *   - a single group object when `id=<groupId>` matches (data = { id, name, ... })
 *   - a list (`data = [...]` or `data = { items|groups|records: [...] }`)
 * Accept all of them; otherwise a valid group is misread as missing and creation is refused.
 */
function groupItemsOf(data) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.items)) return data.items;
  if (Array.isArray(data?.groups)) return data.groups;
  if (Array.isArray(data?.records)) return data.records;
  if (data && typeof data === 'object' && (data.id !== undefined || data.name !== undefined)) return [data];
  return [];
}

async function softCheckGroup(call, groupId) {
  // best-effort pre-check: avoid creating a canvas when the group clearly does not exist
  try {
    const res = await call('GET', `/canvas/project-groups?id=${encodeURIComponent(String(groupId))}&limit=5`);
    if (!res?.ok || res?.json?.success === false) return { checked: false };
    const data = res.json?.data;
    const items = groupItemsOf(data);
    const found = items.find((g) => Number(g?.id ?? 0) === Number(groupId));
    if (!found) return { checked: true, exists: false };
    return { checked: true, exists: true };
  } catch {
    return { checked: false };
  }
}

export async function ensureCanvasBound({
  call, projectId, groupId, name, runCanvasId = 0, forceNew = false, setAsDefault = true,
  now = () => new Date().toISOString(),
}) {
  const ids = assertEnsureInputs({ projectId, groupId });
  const pid = ids.projectId;
  const gid = ids.groupId;
  const wantName = String(name || '').trim();

  // 1) read story project (also yields metadata with default canvas id)
  const projRes = await call('GET', `/story-projects/${encodeURIComponent(pid)}`);
  if (!projRes?.ok || projRes?.json?.success === false) {
    throw mapStoryProjectError(projRes, pid, { action: '新建画布' });
  }
  const proj = projRes.json?.data || {};
  const meta = proj.metadata && typeof proj.metadata === 'object' ? proj.metadata : {};
  const projectTitle = String(proj.title || proj.name || '').trim();
  const canvasName = wantName || projectTitle || 'MyReels 画布';

  // 2) reuse existing canvas unless forceNew
  const metaCanvasId = Number(meta.canvasProjectId || 0) || 0;
  const reuseId = !forceNew ? (metaCanvasId || Number(runCanvasId || 0) || 0) : 0;
  if (reuseId > 0) {
    return {
      canvasId: reuseId, created: false, bound: true, reused: true,
      projectId: pid, groupId: gid, name: canvasName, metadataUpdated: false,
      note: '项目已有画布，直接复用（未新建）；如需在同一项目组下另建一张请传 forceNew:true',
    };
  }

  // 3) soft pre-check group existence (skip when the endpoint is unavailable)
  const groupCheck = await softCheckGroup(call, gid);
  if (groupCheck.checked && groupCheck.exists === false) {
    throw canvasError(CODES.INVALID_INPUT, `项目组不存在或不属于当前账号：${gid}（已拒绝创建未绑定画布）`, {
      stage: 'validate', reason: 'project_group_not_found',
    });
  }

  // 4) create empty canvas (single-shot, never retried: ambiguous response must be reconciled via list)
  const emptyDoc = {
    version: 1, elements: [], zoom: 25, panOffset: { x: 0, y: 0 }, canvasName,
    generators: [], videoGenerators: [], audioGenerators: [],
  };
  const createRes = await call('POST', '/canvas/projects', {
    name: canvasName,
    canvas_data: emptyDoc,
    contentRevision: 1,
    content_revision: 1,
    allow_empty_overwrite: true,
    allowEmptyOverwrite: true,
  });
  if (!createRes?.ok || createRes?.json?.success === false) {
    const { status, code, msg } = conflictText(createRes, '创建画布');
    if (status === 'ERR') {
      throw canvasError(CODES.UNKNOWN, '创建画布响应丢失/网络异常：可能已经创建。请先用 list 按名称核对，不要直接重发（避免产生多张）', {
        stage: 'submit', reason: 'create_ambiguous', extra: { projectId: pid, groupId: gid, name: canvasName },
      });
    }
    if (status === 401) throw canvasError(CODES.NEEDS_LOGIN, '创建画布：需要登录（401）', { stage: 'auth', httpStatus: 401 });
    if (status === 403 || /SUBACCOUNT_CANVAS_CREATE_FORBIDDEN/.test(code)) {
      throw canvasError(CODES.BLOCKED, `创建画布被拒：子账号没有新建画布权限（createEnabled=false）${code ? `（${code}）` : ''}`, {
        stage: 'permission', httpStatus: typeof status === 'number' ? status : 403, reason: 'subaccount_create_forbidden',
      });
    }
    throw canvasError(CODES.INTERNAL, `创建画布失败：${msg}`, { stage: 'fetch', httpStatus: typeof status === 'number' ? status : undefined });
  }
  const canvasId = Number(createRes.json?.data?.id || 0) || 0;
  if (!(canvasId > 0)) {
    throw canvasError(CODES.UNKNOWN, '创建画布响应缺少 id：可能已创建但无法绑定，请用 list 按名称核对并在 WebUI 处理', {
      stage: 'submit', reason: 'create_missing_id', extra: { projectId: pid, groupId: gid, name: canvasName },
    });
  }

  // 5) bind to the project group IMMEDIATELY (hard requirement)
  //    only the project's default canvas gets role project_canvas; a non-default extra canvas is role 'member'
  const makeDefault = !forceNew || setAsDefault === true;
  let bindRes = null;
  try {
    bindRes = await call('POST', '/canvas/project-group-bindings', {
      canvasProjectGroupId: gid, canvasProjectId: canvasId,
      bindingRole: makeDefault ? 'project_canvas' : 'member',
      metadata: { isDefaultCanvas: makeDefault },
    });
  } catch (error) {
    bindRes = { ok: false, status: 'ERR', text: String(error?.message || error) };
  }
  if (!bindRes?.ok || bindRes?.json?.success === false) {
    const { status, code, msg } = conflictText(bindRes, '绑定项目组');
    // rollback: never leave an unbound canvas behind
    let rollback = 'not_attempted';
    try {
      const del = await call('DELETE', `/canvas/projects/${encodeURIComponent(String(canvasId))}`);
      rollback = del?.ok && del?.json?.success !== false ? 'deleted' : `delete_failed(HTTP ${del?.status ?? 'ERR'})`;
    } catch (e) {
      rollback = `delete_failed(${String(e?.message || e)})`;
    }
    const rolledBack = rollback === 'deleted';
    const message = rolledBack
      ? `画布 ${canvasId} 已创建但绑定项目组 ${gid} 失败（${code || msg}），已回滚删除；未留下无项目画布`
      : `画布 ${canvasId} 已创建但绑定项目组 ${gid} 失败（${code || msg}），且回滚删除失败（${rollback}）：这是无绑定画布，请在 WebUI 绑定到项目组或删除`;
    const err = canvasError(rolledBack ? CODES.INTERNAL : CODES.UNKNOWN, message, {
      stage: 'conflict', reason: 'canvas_bind_failed',
      extra: {
        canvasId, projectId: pid, groupId: gid, name: canvasName, rollback, rolledBack,
        orphanCanvasId: rolledBack ? undefined : canvasId,
        bindHttpStatus: typeof status === 'number' ? status : undefined,
        hint: rolledBack ? '可稍后重试 ensure；不会留下未绑定画布' : `请到 WebUI 将该画布绑定到项目组 ${gid} 或删除（DELETE /canvas/projects/${canvasId}）`,
      },
    });
    throw err;
  }

  // 6) become the project's default canvas: single default per group + story project binding + project metadata
  let metadataUpdated = false;
  let warning = '';
  let defaultSync = null;
  if (makeDefault) {
    try {
      const dem = await demoteOtherDefaultBindings(call, gid, canvasId);
      const story = await ensureStoryProjectCanvasBinding(call, { projectId: pid, canvasId, title: projectTitle });
      defaultSync = {
        demoted: dem.demoted, demoteFailed: dem.failed,
        storyBinding: story.status,
        ...(dem.error ? { demoteError: dem.error } : {}),
        ...(story.warning ? { storyWarning: story.warning } : {}),
      };
      if (dem.failed?.length) warning = `${warning ? `${warning}；` : ''}部分旧默认画布绑定降级失败（${dem.failed.map((f) => f.bindingId).join(', ')}），项目组可能存在多个 project_canvas 标记`;
      if (story.warning) warning = `${warning ? `${warning}；` : ''}${story.warning}`;
      if (dem.error) warning = `${warning ? `${warning}；` : ''}读取项目组绑定失败（${dem.error}），未能降级旧默认画布`;
    } catch (error) {
      warning = `${warning ? `${warning}；` : ''}同步默认画布标记异常：${String(error?.message || error)}`;
    }
    try {
      const put = await call('PUT', `/story-projects/${encodeURIComponent(pid)}`, {
        metadata: { ...meta, canvasProjectId: canvasId, canvasProjectGroupId: gid, projectGroupId: gid },
      });
      metadataUpdated = !!put?.ok && put?.json?.success !== false;
      if (!metadataUpdated) warning = `${warning ? `${warning}；` : ''}画布已创建并绑定项目组，但回写故事项目 metadata 失败（HTTP ${put?.status}）；画布可用（canvasId=${canvasId}）`;
    } catch (error) {
      warning = `${warning ? `${warning}；` : ''}画布已创建并绑定项目组，但回写故事项目 metadata 异常：${String(error?.message || error)}；画布可用（canvasId=${canvasId}）`;
    }
  }

  return {
    canvasId, created: true, bound: true, reused: false,
    projectId: pid, groupId: gid, name: canvasName,
    metadataUpdated, setAsDefault: makeDefault,
    ...(defaultSync ? { defaultSync } : {}),
    ...(warning ? { warning } : {}),
  };
}

/** Action entry: require project binding; reuse when possible; optionally write back run state. */
export async function ensure(ctx) {
  const p = ctx.params || {};
  const deps = ctx.deps;
  const cfg = deps.getConfig();
  const runId = String(p.runId || ctx.runId || '').trim();
  const rc = ctx.runContext || (runId ? deps.readRunContext(runId) : null);
  const projectId = String(p.projectId || rc?.projectId || '').trim();
  const groupId = Number(p.groupId || rc?.groupId || 0) || 0;
  assertEnsureInputs({ projectId, groupId });
  const forceNew = p.forceNew === true;
  const setAsDefault = p.setAsDefault !== false;
  let name = String(p.name || '').trim() || (rc?.projectTitle ? `${rc.projectTitle}${rc.episodeNo ? ` EP${rc.episodeNo}` : ''}` : '');
  const runCanvasId = Number(rc?.canvasProjectId || 0) || 0;

  if (p.dryRun === true) {
    return {
      dryRun: true, projectId, groupId, name: name || '(将取故事项目标题)',
      existingCanvasId: runCanvasId || undefined,
      wouldReuse: !forceNew && runCanvasId > 0,
      wouldCreate: forceNew || !(runCanvasId > 0),
      willBind: true, bindingRole: 'project_canvas',
      note: 'dryRun 不创建不绑定；真实执行时若绑定失败会回滚删除新建画布',
    };
  }

  // idempotent reuse path works even in read-only mode (no write happens)
  if (!forceNew && runCanvasId > 0) {
    return {
      canvasId: runCanvasId, created: false, bound: true, reused: true,
      projectId, groupId, metadataUpdated: false, runStateUpdated: false,
      note: 'run 已关联画布，直接复用（未新建）',
    };
  }
  if (cfg.writeEnabled === false) {
    throw canvasError(CODES.BLOCKED, '新建/确保画布被写入开关关闭（canvas.writeEnabled=false）', {
      stage: 'permission', reason: 'write_disabled',
    });
  }

  const { call } = await createRestCall(ctx);

  // subaccount: mirror server guard (createEnabled) before any write
  if (isSubaccountOperator(ctx)) {
    const meRes = await call('GET', '/subaccounts/me');
    if (!meRes?.ok || meRes?.json?.success === false) {
      throw canvasError(CODES.BLOCKED, '无法读取子账号画布权限（/subaccounts/me 失败），已按不可创建处理', { stage: 'permission', reason: 'subaccount_permission_unavailable' });
    }
    const auth = deps.getAuthStatus() || {};
    const metadata = extractSubaccountMetadata(meRes.json, auth.operatorSubaccountId);
    if (!createAllowed(metadata)) {
      throw canvasError(CODES.BLOCKED, '子账号没有新建画布的权限（createEnabled=false）', {
        stage: 'permission', reason: 'subaccount_create_forbidden',
      });
    }
  }

  // ---- manual user confirmation gate: a canvas is NEVER created without an explicit, target-bound confirmation ----
  {
    const projRes = await call('GET', `/story-projects/${encodeURIComponent(projectId)}`);
    if (!projRes?.ok || projRes?.json?.success === false) {
      throw mapStoryProjectError(projRes, projectId, { action: '新建画布' });
    }
    const proj = projRes.json?.data || {};
    const projMeta = proj.metadata && typeof proj.metadata === 'object' ? proj.metadata : {};
    const projCanvasId = Number(projMeta.canvasProjectId || 0) || 0;
    const wouldCreate = forceNew || !((runCanvasId > 0) || (projCanvasId > 0));
    if (wouldCreate) {
      const finalName = name || String(proj.title || proj.name || '').trim() || 'MyReels 画布';
      let groupName = '';
      try {
        const gRes = await call('GET', `/canvas/project-groups?id=${encodeURIComponent(String(groupId))}&limit=5`);
        const gd = gRes?.json?.data;
        const gItems = groupItemsOf(gd);
        const found = gItems.find((g) => Number(g?.id ?? 0) === groupId);
        if (found) groupName = String(found.name || found.title || '');
      } catch { /* group name is optional context */ }
      const projTitle = String(proj.title || proj.name || '');
      const payload = { projectId, groupId, name: finalName, forceNew, setAsDefault, runId: runId || '' };
      const token = String(p.confirmToken || '').trim();
      if (!token) {
        const issued = canvasConfirmStore.issue(payload);
        throw canvasError(CODES.NEEDS_CONFIRM, `新建画布需要你手动确认绑定目标：将在项目《${projTitle || projectId}》（projectId=${projectId}）的项目组 ${groupId}${groupName ? `《${groupName}》` : ''} 下创建画布《${finalName}》。请把“目标项目（名称+ID）+ 项目组 + 画布名”展示给用户，得到用户明确同意后，用相同参数 + confirmToken 重新调用 ensure；不要替用户确认`, {
          stage: 'validate', reason: 'confirm_binding_required',
          extra: {
            projectId, projectTitle: projTitle || undefined,
            groupId, groupName: groupName || undefined,
            canvasName: finalName, forceNew, setAsDefault,
            confirmToken: issued.token, expiresAt: issued.expiresAt,
            next: '把目标项目（名称+ID）、项目组、画布名展示给用户并等待明确同意；然后用相同参数 + confirmToken 再调用 ensure（目标不一致/过期会作废并要求重新确认）',
          },
        });
      }
      const chk = canvasConfirmStore.verifyAndConsume(token, payload);
      if (!chk.ok) {
        const fresh = canvasConfirmStore.issue(payload);
        const mismatch = chk.reason === 'target_mismatch';
        throw canvasError(CODES.NEEDS_CONFIRM, mismatch
          ? '你确认的目标项目/项目组/画布名与本次请求不一致，已拒绝创建；请把新的目标项目重新交给用户确认'
          : '画布创建确认已过期或无效，已重新生成确认请求；请重新向用户确认目标项目与项目组', {
          stage: 'validate',
          reason: mismatch ? 'confirm_target_mismatch' : 'confirm_token_invalid',
          extra: {
            projectId, projectTitle: projTitle || undefined,
            groupId, groupName: groupName || undefined,
            canvasName: finalName, forceNew, setAsDefault,
            confirmToken: fresh.token, expiresAt: fresh.expiresAt,
            next: '请重新向用户确认目标项目（名称+ID）与项目组，再用相同参数 + 新 confirmToken 调用 ensure',
          },
        });
      }
      name = finalName;
    }
  }

  const result = await ensureCanvasBound({
    call, projectId, groupId, name, runCanvasId, forceNew, setAsDefault, now: () => deps.now(),
  });

  // write back run state so runId-based canvas actions immediately target the ensured canvas
  // (covers both a newly created canvas and a reused project canvas when the run state had no canvas yet)
  let runStateUpdated = false;
  const runCanvasBefore = Number(rc?.canvasProjectId || 0) || 0;
  if (runId && result.canvasId > 0 && result.setAsDefault !== false && runCanvasBefore !== result.canvasId && typeof deps.updateRunCanvasId === 'function') {
    try {
      runStateUpdated = deps.updateRunCanvasId(runId, result.canvasId) === true;
      if (!runStateUpdated) result.warning = `${result.warning || ''}${result.warning ? '；' : ''}画布已就绪，但回写 run state 失败（请改传 canvasId=${result.canvasId}）`;
    } catch (error) {
      result.warning = `${result.warning || ''}${result.warning ? '；' : ''}画布已就绪，但回写 run state 异常：${String(error?.message || error)}（请改传 canvasId=${result.canvasId}）`;
    }
  }
  return {
    ...result,
    runStateUpdated,
    delivery: 'rest',
    next: result.created ? `新画布已绑定项目组 ${result.groupId}；用 read(canvasId=${result.canvasId}) 或 resolve(runId) 操作` : '使用已有画布',
  };
}

/**
 * Project-group / story-project canvas binding helpers, shared by ensure and default_canvas.
 * All functions take an injected single-shot `call(method, path, body)` (see runtime/context.createRestCall)
 * so they stay unit-testable and contain no HTTP/transport concerns.
 *
 * Platform facts:
 *  - a project-group binding with binding_role='project_canvas' (optionally metadata.isDefaultCanvas=true)
 *    is the group default; update via PUT /canvas/project-group-bindings/:id
 *  - story-canvas-bindings (bindingType='project_canvas') takes precedence in WebUI when present;
 *    the platform has no update/delete script and create() never changes canvas_project_id of an existing
 *    scope row, so a binding fixed to another canvas is reported, never forced
 */
export function bindingItems(res) {
  const d = res?.json?.data;
  if (Array.isArray(d)) return d;
  if (Array.isArray(d?.items)) return d.items;
  if (Array.isArray(d?.bindings)) return d.bindings;
  return [];
}

/** Demote any other "default" bindings in the project group (role project_canvas / metadata.isDefaultCanvas) to member. */
export async function demoteOtherDefaultBindings(call, groupId, keepCanvasId) {
  const res = await call('GET', `/canvas/project-group-bindings?canvasProjectGroupId=${encodeURIComponent(String(groupId))}&pageSize=200`);
  if (!res?.ok || res?.json?.success === false) return { demoted: [], failed: [], error: `list_failed(HTTP ${res?.status})` };
  const items = bindingItems(res).filter((b) => (b.status ? String(b.status) === 'active' : true) && !b.deleted_at);
  const demoted = [];
  const failed = [];
  for (const b of items) {
    const bcid = Number(b.canvas_project_id ?? b.canvasProjectId ?? 0);
    if (bcid === Number(keepCanvasId)) continue;
    const role = b.binding_role ?? b.bindingRole;
    const meta = b.metadata && typeof b.metadata === 'object' ? b.metadata : {};
    const isDefault = role === 'project_canvas' || meta.isDefaultCanvas === true;
    if (!isDefault) continue;
    const id = b.id ?? b.bindingId;
    if (!id) continue;
    const nextMeta = { ...meta, isDefaultCanvas: false };
    const put = await call('PUT', `/canvas/project-group-bindings/${encodeURIComponent(String(id))}`, { bindingRole: 'member', metadata: nextMeta });
    if (put?.ok && put?.json?.success !== false) demoted.push({ bindingId: id, canvasId: bcid });
    else failed.push({ bindingId: id, canvasId: bcid, status: put?.status ?? 'ERR' });
  }
  return { demoted, failed };
}

/**
 * Ensure the story project's project-level canvas binding (story-canvas-bindings, bindingType=project_canvas)
 * points to the given canvas. The platform has no update/delete script for this table and create()
 * never changes canvas_project_id of an existing scope row — so a binding fixed to another canvas is reported, never forced.
 */
export async function ensureStoryProjectCanvasBinding(call, { projectId, canvasId, title }) {
  const listRes = await call('GET', `/story-canvas-bindings?storyProjectId=${encodeURIComponent(projectId)}&bindingType=project_canvas&pageSize=100`);
  if (!listRes?.ok || listRes?.json?.success === false) {
    return { status: 'list_failed', warning: `读取故事台画布绑定失败（HTTP ${listRes?.status}）；未能确认故事台默认画布` };
  }
  const items = bindingItems(listRes).filter((b) => !(b.story_episode_id || b.storyEpisodeId));
  const existing = items[0] || null;
  if (existing) {
    const ecid = Number(existing.canvas_project_id ?? existing.canvasProjectId ?? 0);
    if (ecid === Number(canvasId)) return { status: 'already_bound', canvasId: ecid };
    return {
      status: 'fixed_to_other', canvasId: ecid,
      warning: `故事台已将该故事项目固定绑定到画布 ${ecid}；平台公开接口不能改绑（story_canvas_bindings 无 update/delete，create 不改 canvas_project_id），WebUI 打开故事台时仍可能优先该画布`,
    };
  }
  const createRes = await call('POST', '/story-canvas-bindings', {
    storyProjectId: projectId, storyEpisodeId: null, canvasProjectId: Number(canvasId), bindingType: 'project_canvas',
    metadata: { source: 'myreels-studio', ...(title ? { title } : {}) },
  });
  if (createRes?.ok && createRes?.json?.success !== false) return { status: 'created', canvasId: Number(canvasId) };
  const code = String(createRes?.json?.errorCode || createRes?.json?.error || '');
  if (/STORY_CANVAS_BINDING_CONFLICT/.test(code)) {
    return { status: 'conflict_skipped', warning: '该画布已绑定到其他故事项目（STORY_CANVAS_BINDING_CONFLICT），跳过故事台绑定；WebUI 故事台会回退到项目组默认标记' };
  }
  return { status: 'failed', warning: `故事台画布绑定失败（${createRes?.json?.message || code || `HTTP ${createRes?.status}`}）；已设项目组默认，但故事台可能回退` };
}


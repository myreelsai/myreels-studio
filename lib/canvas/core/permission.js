/**
 * Subaccount canvas permission resolution — same rules as WebUI
 * `resolveCanvasProjectAccessState` / `common_canvas_project_access_guard`:
 *   editAllEnabled -> edit; else canvas override (none/read/edit) -> else group permission -> else none.
 * Data comes from `user_subaccounts.metadata.canvasProjectGroups` (GET /api/v1/subaccounts/me).
 */

export function parseMetadata(value) {
  if (!value) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return { ...value };
  if (typeof value !== 'string') return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function normPermission(value, allowNone = true) {
  if (value === 'read' || value === 'edit') return value;
  if (allowNone && value === 'none') return 'none';
  return '';
}

function normalizeGroups(metadata) {
  const meta = parseMetadata(metadata);
  const cpg = meta && typeof meta.canvasProjectGroups === 'object' && !Array.isArray(meta.canvasProjectGroups) ? meta.canvasProjectGroups : {};
  const rawPerms = cpg.permissions && typeof cpg.permissions === 'object' && !Array.isArray(cpg.permissions) ? cpg.permissions : {};
  const permissions = {};
  for (const [gid, entry] of Object.entries(rawPerms)) {
    const key = String(Number(gid) > 0 ? Math.trunc(Number(gid)) : '');
    if (!key) continue;
    const entryObj = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : { permission: entry };
    const permission = normPermission(entryObj.permission, true);
    if (!permission) continue;
    const overrides = {};
    const rawOverrides = entryObj.canvasOverrides && typeof entryObj.canvasOverrides === 'object' && !Array.isArray(entryObj.canvasOverrides) ? entryObj.canvasOverrides : {};
    for (const [cid, overridePerm] of Object.entries(rawOverrides)) {
      const ckey = String(Number(cid) > 0 ? Math.trunc(Number(cid)) : '');
      const p = normPermission(overridePerm, true);
      if (ckey && p) overrides[ckey] = p;
    }
    permissions[key] = { permission, canvasOverrides: overrides };
  }
  return {
    createEnabled: cpg.createEnabled === true,
    editAllEnabled: cpg.editAllEnabled === true,
    permissions,
  };
}

/**
 * @returns {'edit'|'read'|'none'}
 */
export function resolveSubaccountPermission(metadata, groupId, canvasId) {
  const g = normalizeGroups(metadata);
  if (g.editAllEnabled) return 'edit';
  const gid = String(Number(groupId) > 0 ? Math.trunc(Number(groupId)) : '');
  const cid = String(Number(canvasId) > 0 ? Math.trunc(Number(canvasId)) : '');
  const entry = gid ? g.permissions[gid] : undefined;
  if (!entry) return 'none';
  if (cid && Object.prototype.hasOwnProperty.call(entry.canvasOverrides, cid)) {
    return entry.canvasOverrides[cid] || 'none';
  }
  return entry.permission || 'none';
}

export function createAllowed(metadata) {
  return normalizeGroups(metadata).createEnabled === true;
}

export function permissionRank(p) {
  return p === 'edit' ? 2 : p === 'read' ? 1 : 0;
}

export function canEditPermission(permission) {
  return permission === 'edit';
}

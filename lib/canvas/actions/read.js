import { CODES, canvasError, diag } from '../core/errors.js';
import { parseCanvasData, summarizeElements } from '../core/document.js';
import { resolveSubaccountPermission } from '../core/permission.js';
import { buildClients, operatorPermission, targetCanvasId, summarizeCanvasRow, audit } from '../runtime/context.js';
import { pickToolKind, isTemplateTool } from '../core/tools.js';
import { detectVideoStoryMode, featureResourceSearchKeywords, isVideoStoryFeatureId } from '../core/feature-resources.js';
import { isLightingTool, lightingParamSpec } from '../core/lighting.js';
import { resolveLightingSpec } from '../client/lighting-spec-loader.js';
import { isProcessingTool, structuredParamsOf, genericStructuredParamsOf, schemaFieldList } from '../core/tool-schema.js';
import { describeViewport } from '../core/placement.js';
import { listJobs } from '../store/job-store.js';
import { writeBackup } from '../store/backup-store.js';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

function previewText(text, limit = 80) {
  return String(text || '').replace(/\s+/g, ' ').slice(0, limit);
}

function elementSummary(e) {
  const out = {
    id: e.id,
    type: e.type,
    position: e.position,
    size: e.size,
    zIndex: e.zIndex,
    rotation: e.rotation,
  };
  if (e.parentGroupId) out.parentGroupId = e.parentGroupId;
  if (e.name) out.name = e.name;
  if (e.text !== undefined) out.textPreview = previewText(e.text);
  if (e.prompt !== undefined) out.promptPreview = previewText(e.prompt);
  if (e.fileId !== undefined) out.fileId = e.fileId;
  if (e.src !== undefined) out.hasSrc = !!e.src;
  if (Array.isArray(e.childrenIds)) out.childrenIds = e.childrenIds.length;
  if (e.startElementId || e.endElementId) out.connector = { from: e.startElementId, to: e.endElementId };
  return out;
}

export async function resolve(ctx) {
  const clients = await buildClients(ctx);
  const params = ctx.params || {};
  const runId = String(params.runId || ctx.runId || '').trim();
  const directId = Number(params.canvasId || ctx.canvasId || 0) || 0;

  if (runId && ctx.runContext) {
    const rc = ctx.runContext;
    const out = {
      runId,
      projectId: rc.projectId || undefined,
      projectTitle: rc.projectTitle || undefined,
      groupId: rc.groupId || undefined,
      canvasProjectId: rc.canvasProjectId || 0,
      episodeNo: rc.episodeNo || undefined,
    };
    if (rc.canvasProjectId > 0) {
      try {
        const loaded = await clients.canvas.getCanvas(rc.canvasProjectId);
        const sum = summarizeElements(loaded.canvasData.elements);
        out.canvas = { canvasId: rc.canvasProjectId, name: String(loaded.canvas?.name || ''), contentRevision: loaded.revision, elementCount: sum.count, byType: sum.byType };
        const perm = await operatorPermission(ctx, clients, { canvasId: rc.canvasProjectId, groupId: rc.groupId });
        out.permission = perm.permission;
        out.canEdit = perm.canEdit;
      } catch (error) {
        out.warning = `读取画布 ${rc.canvasProjectId} 失败：${error?.message || error}`;
      }
    } else {
      out.warning = '该 run 未记录 canvasProjectId（可能尚未在 WebUI 画布关联故事项目）';
    }
    return out;
  }

  if (directId > 0) {
    const loaded = await clients.canvas.getCanvas(directId);
    const perm = await operatorPermission(ctx, clients, { canvasId: directId });
    const sum = summarizeElements(loaded.canvasData.elements);
    return {
      canvasId: directId,
      name: String(loaded.canvas?.name || ''),
      contentRevision: loaded.revision,
      elementCount: sum.count,
      byType: sum.byType,
      permission: perm.permission,
      canEdit: perm.canEdit,
      delivery: 'rest',
      live: false,
    };
  }

  const name = String(params.name || '').trim();
  const keyword = String(params.keyword || '').trim().toLowerCase();
  const list = await clients.canvas.listCanvases({ page: 1, limit: ctx.deps.getConfig().listLimit || 100 });
  let rows = list.items;
  if (name) rows = rows.filter((r) => String(r.name || '') === name);
  if (keyword) rows = rows.filter((r) => String(r.name || '').toLowerCase().includes(keyword));
  const perm = await operatorPermission(ctx, clients, {});
  const items = rows.slice(0, 50).map((r) => ({ ...summarizeCanvasRow(r), permission: perm.permission, canEdit: perm.permission === 'edit' }));
  return {
    count: items.length,
    total: list.pagination?.total ?? rows.length,
    items,
    hint: items.length ? '用 resolve(canvasId) 或 read(canvasId) 继续' : '没有匹配的画布；可用 name/keyword 过滤或先用 list 查看',
  };
}

export async function list(ctx) {
  const clients = await buildClients(ctx);
  const params = ctx.params || {};
  const page = Math.max(1, Number(params.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(params.limit) || 50));
  const keyword = String(params.keyword || '').trim().toLowerCase();
  const result = await clients.canvas.listCanvases({ page, limit, name: String(params.name || '') });
  const isSub = ctx.deps.getAuthStatus()?.isSubaccount;
  let metadata = null;
  let groupMap = new Map();
  if (isSub) {
    metadata = (await operatorPermission(ctx, clients, {})).metadata;
    try { groupMap = await clients.canvas.resolveGroupMap(); } catch { /* best effort */ }
  }
  const items = [];
  for (const row of result.items) {
    const summary = summarizeCanvasRow(row);
    if (keyword && !summary.name.toLowerCase().includes(keyword)) continue;
    if (isSub) {
      const gid = Number(row.canvas_project_group_id ?? row.canvasProjectGroupId ?? 0) || groupMap.get(summary.canvasId) || 0;
      const p = resolveSubaccountPermission(metadata, gid, summary.canvasId);
      if (p === 'none' && gid) continue;
      summary.permission = p === 'none' ? 'unknown' : p;
      summary.canEdit = p === 'edit';
      if (p === 'none') summary.note = 'groupId 未解析，权限未知（不可写）';
    } else {
      summary.permission = 'edit';
      summary.canEdit = true;
    }
    items.push(summary);
  }
  return {
    page,
    pageSize: limit,
    total: result.pagination?.total ?? items.length,
    totalPages: result.pagination?.totalPages,
    count: items.length,
    items,
    delivery: 'rest',
  };
}

export async function read(ctx) {
  const clients = await buildClients(ctx);
  const params = ctx.params || {};
  const canvasId = targetCanvasId(ctx, params);
  const loaded = await clients.canvas.getCanvas(canvasId);
  const doc = loaded.canvasData;
  const elements = Array.isArray(doc.elements) ? doc.elements : [];
  const typeFilter = String(params.elementType || '').trim();
  const filtered = typeFilter ? elements.filter((e) => e.type === typeFilter) : elements;
  const limit = Math.min(Math.max(1, Number(params.limit) || 100), 500);
  const perm = await operatorPermission(ctx, clients, { canvasId, groupId: ctx.runContext?.groupId });
  const top = filtered.slice(0, limit);
  const sum = summarizeElements(elements);
  return {
    canvasId,
    name: String(loaded.canvas?.name || ''),
    contentRevision: loaded.revision,
    canvasRevisionInDoc: doc.contentRevision ?? doc.content_revision ?? undefined,
    elementCount: sum.count,
    byType: sum.byType,
    permission: perm.permission,
    canEdit: perm.canEdit,
    elements: params.full === true ? top : top.map(elementSummary),
    truncated: filtered.length > top.length,
    viewport: describeViewport({ doc, config: ctx.deps.getConfig() }),
    delivery: 'rest',
    live: false,
  };
}

export async function show(ctx) {
  const clients = await buildClients(ctx);
  const canvasId = targetCanvasId(ctx, ctx.params);
  const elementId = String(ctx.params?.elementId || ctx.elementId || '').trim();
  if (!elementId) throw canvasError(CODES.INVALID_INPUT, 'show 需要 elementId', { stage: 'validate' });
  const loaded = await clients.canvas.getCanvas(canvasId);
  const elements = Array.isArray(loaded.canvasData.elements) ? loaded.canvasData.elements : [];
  const el = elements.find((e) => e.id === elementId);
  if (!el) throw canvasError(CODES.NOT_FOUND, `元素不存在：${elementId}`, { stage: 'validate' });
  return { canvasId, contentRevision: loaded.revision, element: el, elementCount: elements.length, delivery: 'rest' };
}

export async function snapshot(ctx) {
  const clients = await buildClients(ctx);
  const params = ctx.params || {};
  const canvasId = targetCanvasId(ctx, params);
  const loaded = await clients.canvas.getCanvas(canvasId);
  const elements = Array.isArray(loaded.canvasData.elements) ? loaded.canvasData.elements : [];
  const limit = Math.min(Math.max(1, Number(params.limit) || 60), 200);
  const ids = new Set(elements.map((e) => e.id));
  const dangling = elements.filter((e) => e.type === 'connector' && ((e.startElementId && !ids.has(e.startElementId)) || (e.endElementId && !ids.has(e.endElementId))));
  let backup = '';
  try {
    backup = writeBackup(ctx.deps.getCanvasRoot(), canvasId, loaded.revision, loaded.canvasData);
  } catch { /* backup best-effort for read-only snapshot */ }
  const sum = summarizeElements(elements);
  return {
    canvasId,
    name: String(loaded.canvas?.name || ''),
    contentRevision: loaded.revision,
    docContentRevision: loaded.canvasData.contentRevision ?? undefined,
    elementCount: sum.count,
    byType: sum.byType,
    elements: elements.slice(0, limit).map(elementSummary),
    truncated: elements.length > limit,
    danglingConnectorIds: dangling.map((e) => e.id),
    backup: backup || undefined,
    viewport: describeViewport({ doc: loaded.canvasData, config: ctx.deps.getConfig() }),
    delivery: 'rest',
    live: false,
  };
}

function toolKindOf(tool) {
  const kind = pickToolKind(tool);
  if (kind !== 'other') return kind;
  const hay = [tool?.type, tool?.toolType, tool?.category, tool?.mediaType, tool?.taskType, tool?.serviceType, tool?.slug, tool?.name]
    .filter(Boolean).join(' ').toLowerCase();
  if (/analy|script|llm|chat|story-analy/.test(hay)) return 'text';
  return 'other';
}

export function toolSummary(t, lightingSpec, { fullParams = false, fullDetail = false } = {}) {
  const modelOptions = isTemplateTool(t) && Array.isArray(t?.userInputSchema?.model?.options) ? t.userInputSchema.model.options : [];
  const storyMode = detectVideoStoryMode(t);
  let structuredParams;
  if (isLightingTool(t)) structuredParams = lightingStructuredParams(t, lightingSpec);
  else if (isProcessingTool(t)) structuredParams = structuredParamsOf(t, { full: fullParams });
  else if (isTemplateTool(t)) {
    // The utility template schema carries ~20 fields shared by 10 models; keep the summary compact
    // (field names + the model list) and leave full field options to tools(toolId).userInputSchema.
    structuredParams = genericStructuredParamsOf(t, {
      full: false, mediaBinding: false,
      note: '模板工具：先用 inputs.model 选择模型（可选值、requiresFiles、outputType 见 models）；所选模型需要的文件字段按 requiresFiles 传入，带同类型源元素 elementId 时会自动绑定对应文件字段；完整字段/选项/默认值见 tools(toolId).userInputSchema。',
    });
  } else if (fullDetail) {
    structuredParams = genericStructuredParamsOf(t, {
      full: true, mediaBinding: false, labelAutoNormalize: false,
      note: '生成模型用 run 提交（params.inputs 按以上字段传）；参考图片/视频/音频需在 inputs 中显式传 URL（暂不支持自动把画布元素转成生成参考素材）。',
    });
  } else if (fullParams) {
    structuredParams = genericStructuredParamsOf(t, { full: false });
  }
  return {
    id: t.id,
    name: t.name,
    kind: storyMode ? 'video-story' : toolKindOf(t),
    description: previewText(t.description, 120) || undefined,
    costPerUse: t.costPerUse ?? t.cost_per_use ?? undefined,
    template: t.__template === true || undefined,
    promptResource: t.__promptResource === true || undefined,
    structuredParams,
    ...(modelOptions.length ? {
      models: modelOptions.map((o) => ({
        value: o.value, label: o.label || undefined, outputType: o.outputType || undefined,
        requiresFiles: Array.isArray(o.requiresFiles) ? o.requiresFiles : undefined,
      })),
    } : {}),
    rawKeys: Object.keys(t).filter((k) => k !== 'slug'),
  };
}

function lightingStructuredParams(t, lightingSpec) {
  const base = lightingParamSpec(lightingSpec);
  const img = t?.userInputSchema?.images && typeof t.userInputSchema.images === 'object' ? t.userInputSchema.images : {};
  const maxFiles = Number(img.maxFiles) > 0 ? Number(img.maxFiles) : 1;
  const maxSize = Number(img.maxSize) > 0 ? Number(img.maxSize) : 0;
  const maxMB = maxSize ? Number((maxSize / 1048576).toFixed(1)) : 0;
  const accept = typeof img.accept === 'string' && img.accept.trim() ? img.accept.trim() : '';
  return {
    ...base,
    imageRule: `必填图片可用 inputs.images:[URL] 传，也可只传 elementId（同画布图片元素），由插件自动绑定其当前版本图片；最多 ${maxFiles} 张${maxMB ? `、单张 ≤${maxMB}MB` : ''}${accept ? `，格式 ${accept}` : ''}（约束来自当前工具 schema）。`,
    platformFields: schemaFieldList(t),
  };
}

export async function models(ctx) {
  const clients = await buildClients(ctx);
  const kind = String(ctx.params?.kind || 'all');
  const cfg = ctx.deps.getConfig();
  const storyEnabled = cfg?.videoStoryFeaturesEnabled === true;
  let all = await clients.tools.listTools();
  if (!storyEnabled) all = all.filter((t) => !detectVideoStoryMode(t));
  const lightingSpec = resolveLightingSpec(cfg);
  let items = all.map((t) => toolSummary(t, lightingSpec));
  const counts = {};
  for (const it of items) counts[it.kind] = (counts[it.kind] || 0) + 1;
  if (kind !== 'all') items = items.filter((it) => it.kind === kind);
  return { total: all.length, counts, kind, items: items.slice(0, 200), truncated: items.length > 200, delivery: 'rest' };
}

export async function tools(ctx) {
  const clients = await buildClients(ctx);
  const params = ctx.params || {};
  const storyEnabled = ctx.deps.getConfig()?.videoStoryFeaturesEnabled === true;
  const keyword = String(params.keyword || '').trim().toLowerCase();
  const limit = Math.min(400, Math.max(1, Number(params.limit) || 100));
  const wantedId = String(params.toolId || params.slug || params.model || '').trim();
  const lightingSpec = resolveLightingSpec(ctx.deps.getConfig());
  if (wantedId) {
    const tool = await clients.tools.getTool(wantedId);
    if (!storyEnabled && detectVideoStoryMode(tool)) {
      throw canvasError(CODES.BLOCKED, '视频故事分析与视频故事生成功能已取消接入，当前不提供', { stage: 'validate', reason: 'video_story_disabled' });
    }
    return {
      total: 1, items: [{ ...toolSummary(tool, lightingSpec, { fullParams: true, fullDetail: true }), ...(params.detail !== false ? { userInputSchema: tool.userInputSchema || {} } : {}) }],
      truncated: false, delivery: 'rest',
    };
  }
  let all = await clients.tools.listTools();
  if (!storyEnabled) all = all.filter((t) => !detectVideoStoryMode(t));
  // R37: composite utility templates are not part of GET /tools listing but ARE callable via
  // tool/estimate-cost/tasks; append configured template details so `tools(keyword="抠图")` finds them.
  const cfg = ctx.deps.getConfig();
  const templateIds = Array.isArray(cfg?.templateToolIds) ? cfg.templateToolIds : [];
  const known = new Set(all.map((t) => String(t.id || '')).concat(all.map((t) => String(t.slug || ''))));
  for (const id of templateIds) {
    const key = String(id || '').trim();
    if (!key || known.has(key)) continue;
    try {
      const detail = await clients.tools.getTool(key);
      all = [{ ...detail, __template: true }, ...all];
      known.add(String(detail.id || ''));
      known.add(String(detail.slug || ''));
    } catch { /* template unavailable for this tenant: ignore, keep catalog usable */ }
  }
  const promptResourceIds = Array.isArray(cfg?.promptResourceIds) ? cfg.promptResourceIds : [];
  for (const id of promptResourceIds) {
    const key = String(id || '').trim();
    if (!key || known.has(key)) continue;
    if (!storyEnabled && isVideoStoryFeatureId(key)) continue;
    try {
      const detail = await clients.tools.getTool(key);
      if (!detail?.id) continue;
      all = [{ ...detail, __promptResource: true, __featureSearchKeywords: featureResourceSearchKeywords(key) }, ...all];
      known.add(String(detail.id || ''));
      known.add(String(detail.slug || ''));
      known.add(key);
    } catch { /* prompt resource unavailable for this tenant: ignore, keep catalog usable */ }
  }
  if (!storyEnabled) all = all.filter((t) => !detectVideoStoryMode(t));
  const fullParams = Boolean(keyword) || params.detail === true;
  const fullDetail = params.detail === true;
  if (keyword) {
    all = all.filter((t) => [t.name, t.slug, t.id, t.description, t.__featureSearchKeywords || '', t.__template ? JSON.stringify(t.userInputSchema || {}) : '', isLightingTool(t) ? JSON.stringify(lightingParamSpec(lightingSpec)) : '', isProcessingTool(t) ? JSON.stringify(structuredParamsOf(t, { full: true })) : '']
      .filter(Boolean).join(' ').toLowerCase().includes(keyword));
  }
  return {
    total: all.length,
    items: all.slice(0, limit).map((t) => ({
      ...toolSummary(t, lightingSpec, { fullParams, fullDetail }),
      ...(params.detail === true ? { userInputSchema: t.userInputSchema || {} } : {}),
    })),
    truncated: all.length > limit, delivery: 'rest',
  };
}

export async function jobs(ctx) {
  const root = ctx.deps.getCanvasRoot();
  const auth = ctx.deps.getAuthStatus() || {};
  const operatorKey = String(auth.ownerKey || '');
  const direct = Number(ctx.params?.canvasId || ctx.canvasId || ctx.runContext?.canvasProjectId || 0) || 0;
  if (direct > 0) {
    const items = listJobs(root, direct, { operatorKey }).map(({ toolSlug, ...job }) => job);
    return { canvasId: direct, operatorKey, count: items.length, items };
  }
  const items = [];
  if (existsSync(root)) {
    for (const name of readdirSync(root)) {
      const dir = join(root, name);
      try {
        if (!existsSync(join(dir, 'jobs'))) continue;
        for (const job of listJobs(root, name, { operatorKey })) items.push({ canvasId: Number(name) || name, ...(({ toolSlug, ...rest }) => rest)(job) });
      } catch { /* skip */ }
    }
  }
  items.sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')));
  return { operatorKey, count: items.length, items: items.slice(0, 100), delivery: 'local' };
}

import { CODES, canvasError } from '../core/errors.js';
import { newElementId, newSubmitId } from '../core/ids.js';
import { readJob, writeJob } from '../store/job-store.js';
import { buildClients, targetCanvasId, loadDoc, executeRestWrite, audit } from '../runtime/context.js';
import { connectorResultSpacing } from '../core/placement.js';

export const SUBJECT_TEMPLATES = Object.freeze({
  kling: { id: 'pr-85a9369b', model: 'kling-element-create' },
  vidu: { id: 'pr-a3aea79f', model: '' },
});

/** Reference connector from the source image/video element to the newly created subject element. */
export function buildSubjectSourceConnector({ sourceElementId = '', subjectElementId = '', zIndex = 0 } = {}) {
  if (!sourceElementId || !subjectElementId) return null;
  return {
    id: newElementId('connector'),
    type: 'connector',
    position: { x: 0, y: 0 },
    size: { width: 0, height: 0 },
    rotation: 0,
    zIndex: Math.max(0, Number(zIndex) || 0),
    startElementId: String(sourceElementId),
    endElementId: String(subjectElementId),
    connectorType: 'curved-arrow',
    lineColor: 'rgba(176, 186, 198, 0.85)',
    lineWidth: 0.5,
  };
}

function mediaUrlOf(el) {
  if (!el) return '';
  const active = Array.isArray(el.imageVersions) && el.activeImageVersionId
    ? el.imageVersions.find((v) => v.id === el.activeImageVersionId) : null;
  return String(active?.src || el.src || '').trim();
}

export function buildSubjectInputs({ provider, name, description = '', imageUrl = '', videoUrl = '', referenceType = 'image_refer', tags = '' } = {}) {
  const cleanName = String(name || '').trim();
  if (!cleanName) throw canvasError(CODES.INVALID_INPUT, '创建主体需要主体名称 name', { stage: 'validate' });
  if (provider === 'vidu') {
    const url = String(imageUrl || '').trim();
    if (!url) throw canvasError(CODES.INVALID_INPUT, 'Vidu 主体需要参考图片（传 imageUrl 或图片元素 elementId）', { stage: 'validate' });
    return { images: [url], element_name: cleanName };
  }
  if (provider === 'kling') {
    const ref = referenceType === 'video_refer' ? 'video_refer' : 'image_refer';
    const inputs = {
      model: SUBJECT_TEMPLATES.kling.model,
      reference_type: ref,
      element_name: cleanName,
      element_description: String(description || cleanName).trim(),
    };
    if (tags) inputs.tags = String(tags);
    if (ref === 'video_refer') {
      const url = String(videoUrl || '').trim();
      if (!url) throw canvasError(CODES.INVALID_INPUT, 'Kling 视频参考主体需要 videoUrl（或视频元素 elementId）', { stage: 'validate' });
      inputs.videos = [url];
    } else {
      const url = String(imageUrl || '').trim();
      if (!url) throw canvasError(CODES.INVALID_INPUT, 'Kling 图片参考主体需要参考图片（传 imageUrl 或图片元素 elementId）', { stage: 'validate' });
      inputs.image = url;
      // Kling 模板把「正面参考图 image」和「参考 images」都标为 image_refer 可见必填；
      // 只给一张图时两处都填，避免提交被必填校验拦截。
      inputs.images = [url];
    }
    return inputs;
  }
  throw canvasError(CODES.INVALID_INPUT, 'provider 只支持 kling / vidu', { stage: 'validate' });
}

function subjectSourceUrlFromElement(el, { allowVideo = false } = {}) {
  if (!el) return '';
  if (el.type === 'image') {
    const active = Array.isArray(el.imageVersions) && el.activeImageVersionId
      ? el.imageVersions.find((v) => v.id === el.activeImageVersionId) : null;
    if (active?.src) return String(active.src).trim();
  }
  const direct = String(el.src || '').trim();
  if (direct) return direct;
  if (allowVideo && el.type === 'video') {
    const active = Array.isArray(el.videoVersions)
      ? el.videoVersions.find((v) => v.id === el.activeVideoVersionId) || el.videoVersions[el.videoVersions.length - 1] : null;
    return String(active?.src || active?.url || '').trim();
  }
  return mediaUrlOf(el);
}

export async function createSubject(ctx) {
  const p = ctx.params || {};
  const clients = await buildClients(ctx);
  const canvasId = targetCanvasId(ctx, p);
  const provider = String(p.provider || '').trim().toLowerCase();
  if (!SUBJECT_TEMPLATES[provider]) throw canvasError(CODES.INVALID_INPUT, '创建主体需要 provider：kling 或 vidu', { stage: 'validate' });
  const templateId = SUBJECT_TEMPLATES[provider].id;
  let template;
  try { template = await clients.tools.getTool(templateId); } catch {
    throw canvasError(CODES.NOT_FOUND, `${provider === 'kling' ? 'Kling' : 'Vidu'} 主体创建模板当前不可用`, { stage: 'resolve' });
  }
  if (!template?.id) throw canvasError(CODES.NOT_FOUND, '主体创建模板当前不可用', { stage: 'resolve' });

  let sourceEl = null;
  const sourceId = String(p.elementId || '').trim();
  let imageUrl = String(p.imageUrl || '').trim();
  let videoUrl = String(p.videoUrl || '').trim();
  if (sourceId || (!imageUrl && !videoUrl)) {
    const loaded = await loadDoc(clients, canvasId);
    const els = loaded.canvasData?.elements || [];
    if (sourceId) sourceEl = els.find((e) => e.id === sourceId) || null;
    if (sourceId && !sourceEl) throw canvasError(CODES.NOT_FOUND, `源元素不存在：${sourceId}`, { stage: 'validate' });
    if (sourceEl?.type === 'video') {
      if (!videoUrl) videoUrl = subjectSourceUrlFromElement(sourceEl, { allowVideo: true });
    } else if (!imageUrl && sourceEl) {
      imageUrl = subjectSourceUrlFromElement(sourceEl);
    }
    if (!imageUrl && !videoUrl && (Number(p.fileId) > 0 || Number(sourceEl?.fileId) > 0)) {
      try { imageUrl = await clients.files.getDownloadUrl(Number(p.fileId) || Number(sourceEl.fileId)); } catch { /* validation below */ }
    }
  }
  const isVideoSource = Boolean(videoUrl && !imageUrl) || sourceEl?.type === 'video';
  if (provider === 'vidu' && isVideoSource) {
    throw canvasError(CODES.INVALID_INPUT, 'Vidu 主体只支持图片参考，不能用视频元素或 videoUrl 创建', { stage: 'validate' });
  }
  const referenceType = String(p.referenceType || (provider === 'kling' && isVideoSource ? 'video_refer' : 'image_refer')).trim();
  if (provider === 'kling' && referenceType === 'image_refer' && isVideoSource) {
    throw canvasError(CODES.INVALID_INPUT, 'Kling 视频参考主体请用 referenceType=video_refer（或省略，插件会按视频源自动选择）', { stage: 'validate' });
  }
  const inputs = buildSubjectInputs({
    provider, name: p.name || p.elementName || p.title || '', description: p.description || '',
    imageUrl, videoUrl, referenceType, tags: p.tags || '',
  });
  let estimatedCost = null;
  try {
    const est = await clients.tools.estimateCost(template.id, inputs);
    estimatedCost = est?.estimatedCost ?? null;
  } catch (error) {
    if (error?.code === CODES.NEEDS_LOGIN || error?.code === CODES.BLOCKED) throw error;
  }
  const submitId = String(p.submitId || newSubmitId());
  const root = ctx.deps.getCanvasRoot();
  const existingJob = readJob(root, canvasId, submitId);
  if (existingJob && ['submitting', 'submitted', 'running', 'succeeded', 'applying', 'applied', 'unknown'].includes(existingJob.state)) {
    throw canvasError(CODES.BLOCKED, `submitId 已存在任务记录：先用 run_status/jobs 核对，不要重复提交`, { stage: 'conflict', reason: 'duplicate_submit_id' });
  }
  const rawTitle = `创建主体 · ${inputs.element_name}`;
  const title = typeof ctx.deps.formatTaskTitle === 'function' ? ctx.deps.formatTaskTitle(rawTitle) : rawTitle;
  if (p.confirm !== true) {
    throw canvasError(CODES.NEEDS_CONFIRM, `创建主体尚未确认：预估 ${estimatedCost ?? '未知'} 点。向用户确认后传 params.confirm=true（建议带同一 submitId）`, {
      stage: 'validate', reason: estimatedCost === null ? 'estimate_unavailable' : 'confirm_required',
      extra: {
        estimatedCost, estimateUnavailable: estimatedCost === null, submitId, canvasId, provider,
        tool: { id: String(template.id), name: template.name || (provider === 'kling' ? 'Kling 主体' : 'Vidu 主体'), kind: 'element' },
        inputsKeys: Object.keys(inputs), plannedElementId: undefined, remainingBudget: null,
        note: '确认后创建 pending 主体节点并提交任务；apply_result 时写入主体 ID 与元数据',
      },
    });
  }

  const loaded = await loadDoc(clients, canvasId);
  const els = loaded.canvasData?.elements || [];
  const maxZ = els.reduce((m, e) => Math.max(m, Number(e.zIndex) || 0), 0);
  let pos = sourceEl?.position;
  if (Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y))) pos = { x: Number(p.x), y: Number(p.y) };
  else if (sourceEl?.position && sourceEl?.size) pos = { x: Number(sourceEl.position.x) + Number(sourceEl.size.width || 360) + connectorResultSpacing(sourceEl.size, 'right'), y: Number(sourceEl.position.y) };
  else {
    const anchor = [...els].filter((e) => e.type !== 'connector' && !e.isHidden).sort((a, b) => (Number(b.zIndex) || 0) - (Number(a.zIndex) || 0))[0];
    pos = anchor?.position ? { x: Number(anchor.position.x) + Number(anchor.size?.width || 512) + connectorResultSpacing(anchor.size, 'right'), y: Number(anchor.position.y) } : { x: 120, y: 120 };
  }
  const elementId = newElementId('element');
  const now = ctx.deps.now();
  const draftMeta = provider === 'kling'
    ? { klingElementDraft: { element_name: inputs.element_name, element_description: inputs.element_description || '', reference_type: referenceType } }
    : { viduElementDraft: { element_name: inputs.element_name } };
  const pendingEl = {
    id: elementId, type: 'element', position: pos, size: { width: 360, height: 400 }, rotation: 0, zIndex: maxZ + 1,
    isProcessing: true, processingType: 'kling-element-create', processingTaskPhase: 'queued', processingProgress: 0,
    resultFilesReady: false, taskFailure: null, fileName: inputs.element_name,
    fileMetadata: draftMeta,
    generator: { kind: 'subject', provider, model: String(template.id), inputs },
  };
  const sourceConnector = sourceEl
    ? buildSubjectSourceConnector({ sourceElementId: sourceEl.id, subjectElementId: elementId, zIndex: maxZ + 2 })
    : null;
  const job = {
    schemaVersion: 1, submitId, operatorKey: String((ctx.deps.getAuthStatus() || {}).ownerKey || ''), canvasId, elementId,
    type: 'subject', taskType: referenceType === 'video_refer' && provider === 'kling' ? 'video' : 'image',
    toolId: String(template.id), title, state: 'submitting', taskId: null, estimatedCost, actualCost: null, error: null,
    createdAt: now, updatedAt: now, subject: { provider, name: inputs.element_name, description: inputs.element_description || '', referenceType },
  };
  writeJob(root, canvasId, job);
  let submitted;
  try {
    await executeRestWrite(ctx, {
      clients, canvasId,
      mutations: [
        { kind: 'add', element: pendingEl },
        ...(sourceConnector ? [{ kind: 'add', element: sourceConnector }] : []),
      ],
      extra: { elementId, ...(sourceConnector ? { connectorId: sourceConnector.id } : {}) },
    });
    submitted = await clients.task.createCanvasTask({
      serviceId: template.serviceId,
      promptResourceId: String(template.id),
      slug: template.slug,
      taskType: job.taskType,
      title,
      canvasProjectId: canvasId,
      canvasProjectGroupId: ctx.runContext?.groupId || null,
      canvasElementId: elementId,
      canvasElementSnapshot: {
        version: 1, id: pendingEl.id, type: pendingEl.type, position: pendingEl.position, size: pendingEl.size,
        rotation: 0, zIndex: pendingEl.zIndex, opacity: 1, isProcessing: true, processingType: 'kling-element-create',
        processingProgress: 0, processingTaskPhase: 'queued', fileName: pendingEl.fileName,
        fileMetadata: pendingEl.fileMetadata, generator: pendingEl.generator,
      },
      userInput: inputs,
    });
  } catch (error) {
    job.state = error?.code === CODES.UNKNOWN ? 'unknown' : 'failed';
    job.error = String(error?.message || error).slice(0, 400);
    job.updatedAt = ctx.deps.now();
    writeJob(root, canvasId, job);
    if (error?.code !== CODES.UNKNOWN) {
      try { await executeRestWrite(ctx, { clients, canvasId, mutations: [{ kind: 'update', elementId, patch: { isProcessing: false, processingTaskPhase: 'failed', taskFailure: { message: job.error } } }] }); } catch { /* best effort */ }
    }
    throw error;
  }
  job.taskId = submitted.taskId;
  job.state = 'submitted';
  job.updatedAt = ctx.deps.now();
  writeJob(root, canvasId, job);
  let warning = '';
  try {
    await executeRestWrite(ctx, { clients, canvasId, mutations: [{ kind: 'update', elementId, patch: { taskId: submitted.taskId, processingTaskPhase: 'submitted' } }], extra: { elementId } });
  } catch (error) { warning = `任务已提交，但写回任务状态失败：${error?.message || error}`; }
  audit(ctx, canvasId, { phase: 'create_subject', provider, submitId, taskId: submitted.taskId });
  return {
    submitId, taskId: submitted.taskId, canvasId, elementId, created: true, type: 'element', provider,
    ...(sourceConnector ? { connectorId: sourceConnector.id, connectedFromElementId: sourceEl.id } : {}),
    title, tool: { id: String(template.id), name: template.name || (provider === 'kling' ? 'Kling 主体' : 'Vidu 主体'), kind: 'element' },
    estimatedCost, jobState: 'submitted', ...(warning ? { warning } : {}),
    next: '用 run_status(params.submitId) 轮询；完成后调用 apply_result(params.submitId) 写回主体 ID 与元数据',
  };
}

export async function listSubjects(ctx) {
  const p = ctx.params || {};
  const clients = await buildClients(ctx);
  const canvasId = targetCanvasId(ctx, p);
  const loaded = await loadDoc(clients, canvasId);
  const els = loaded.canvasData?.elements || [];
  const items = els.filter((e) => e && (e.type === 'element' || e.subject || e.fileMetadata?.elementFile || e.fileMetadata?.klingElementCreate || e.fileMetadata?.viduElementCreate))
    .map((e) => ({
      elementId: e.id, fileName: e.fileName || '', position: e.position, size: e.size,
      ...(e.subject || {}),
      ...(e.fileMetadata?.klingElementCreate ? { klingElementId: e.fileMetadata.klingElementCreate.elementId || '' } : {}),
      ...(e.fileMetadata?.viduElementCreate ? { viduElementId: e.fileMetadata.viduElementCreate.elementId || '' } : {}),
    }));
  return { canvasId, total: items.length, items };
}

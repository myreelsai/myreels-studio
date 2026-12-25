import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CODES, canvasError } from '../core/errors.js';
import { buildClients, targetCanvasId, loadDoc } from '../runtime/context.js';
import {
  normalizeVideoStoryPayload, buildVideoStoryCsv, videoStoryCsvFileName, VIDEO_STORY_ELEMENT_TYPE,
  getVideoStoryRowGenerationSources, buildVideoStoryMergedVideoPrompt,
} from '../core/video-story.js';

function storySummaryOf(el, story) {
  return {
    elementId: el.id,
    fileName: el.fileName || story?.storyTitle || story?.name || '',
    ...(story?.name ? { name: story.name } : {}),
    ...(story?.storyTitle ? { storyTitle: story.storyTitle } : {}),
    ...(story?.storySummary ? { storySummary: story.storySummary } : {}),
    ...(story?.style ? { style: story.style } : {}),
    ...(story?.targetDurationSeconds !== undefined ? { targetDurationSeconds: story.targetDurationSeconds } : {}),
    rowCount: Array.isArray(story?.rows) ? story.rows.length : 0,
    columnCount: Array.isArray(story?.shotColumns) ? story.shotColumns.length : 0,
    ...(el.sourceElementId || story?.sourceVideoNodeId ? { sourceElementId: el.sourceElementId || story.sourceVideoNodeId } : {}),
  };
}

function findStoryElement(elements, elementId) {
  if (elementId) {
    const el = elements.find((e) => e.id === elementId);
    if (!el) throw canvasError(CODES.NOT_FOUND, `故事板元素不存在：${elementId}`, { stage: 'resolve' });
    if (el.type !== VIDEO_STORY_ELEMENT_TYPE && !el.videoStory) {
      throw canvasError(CODES.INVALID_INPUT, `元素 ${elementId} 不是视频故事板（type=${el.type}）`, { stage: 'validate' });
    }
    return el;
  }
  return null;
}

export async function videoStory(ctx) {
  const p = ctx.params || {};
  const clients = await buildClients(ctx);
  const canvasId = targetCanvasId(ctx, p);
  const loaded = await loadDoc(clients, canvasId);
  const elements = loaded.canvasData?.elements || [];
  const op = String(p.op || 'get').trim().toLowerCase();
  if (op === 'get') {
    const elementId = String(p.elementId || ctx.elementId || '').trim();
    if (!elementId) {
      const items = elements.filter((e) => e.type === VIDEO_STORY_ELEMENT_TYPE && !e.isProcessing).map((el) => {
        const story = normalizeVideoStoryPayload(el.videoStory, { defaultName: el.fileName || 'Video Story' }) || el.videoStory || {};
        return storySummaryOf(el, story);
      });
      return { canvasId, op, total: items.length, items };
    }
    const el = findStoryElement(elements, elementId);
    const story = normalizeVideoStoryPayload(el.videoStory, { defaultName: el.fileName || 'Video Story' }) || el.videoStory || null;
    if (!story) throw canvasError(CODES.NOT_FOUND, `故事板元素 ${elementId} 尚无故事数据`, { stage: 'resolve' });
    return { canvasId, op, ...storySummaryOf(el, story), videoStory: story };
  }
  if (op === 'export_csv') {
    const elementId = String(p.elementId || ctx.elementId || '').trim();
    if (!elementId) throw canvasError(CODES.INVALID_INPUT, 'video_story op=export_csv 需要 elementId', { stage: 'validate' });
    const el = findStoryElement(elements, elementId);
    const story = normalizeVideoStoryPayload(el.videoStory, { defaultName: el.fileName || 'Video Story' }) || el.videoStory || null;
    if (!story?.rows?.length) throw canvasError(CODES.NOT_FOUND, `故事板元素 ${elementId} 尚无故事数据，无法导出 CSV`, { stage: 'resolve' });
    const csv = buildVideoStoryCsv(story);
    const baseName = videoStoryCsvFileName(story, el.fileName || 'video-story');
    const stamp = String(ctx.deps.now() || new Date().toISOString()).replace(/[^0-9]/g, '').slice(0, 14);
    const fileName = `${stamp ? `${stamp}-` : ''}${baseName}`;
    const dir = join(ctx.deps.getCanvasRoot(), String(canvasId), 'exports');
    try { if (!existsSync(dir)) mkdirSync(dir, { recursive: true }); } catch { /* write below reports error */ }
    const filePath = join(dir, fileName);
    try { writeFileSync(filePath, csv, 'utf8'); } catch (error) {
      throw canvasError(CODES.INTERNAL, `故事板 CSV 写入本地失败：${error?.message || error}`, { stage: 'write' });
    }
    return {
      canvasId, op, elementId, filePath, fileName,
      rowCount: story.rows.length, columnCount: story.shotColumns?.length || 0,
      note: 'CSV 已写入本地文件，可直接交付；画布内容未修改',
    };
  }
  if (op === 'generation_inputs') {
    const elementId = String(p.elementId || ctx.elementId || '').trim();
    if (!elementId) throw canvasError(CODES.INVALID_INPUT, 'video_story op=generation_inputs 需要 elementId', { stage: 'validate' });
    const kind = String(p.kind || 'video').trim().toLowerCase();
    if (!['image', 'video'].includes(kind)) {
      throw canvasError(CODES.INVALID_INPUT, 'video_story op=generation_inputs 的 kind 只能是 image 或 video', { stage: 'validate' });
    }
    const el = findStoryElement(elements, elementId);
    const story = normalizeVideoStoryPayload(el.videoStory, { defaultName: el.fileName || 'Video Story' }) || el.videoStory || null;
    if (!story?.rows?.length) throw canvasError(CODES.NOT_FOUND, `故事板元素 ${elementId} 尚无故事数据，无法生成行输入`, { stage: 'resolve' });
    const allSources = getVideoStoryRowGenerationSources(story, kind);
    const hasRowIndex = p.rowIndex !== undefined && p.rowIndex !== null && String(p.rowIndex).trim() !== '';
    const hasRowNumber = p.rowNumber !== undefined && p.rowNumber !== null && String(p.rowNumber).trim() !== ''
      || p.rowNo !== undefined && p.rowNo !== null && String(p.rowNo).trim() !== '';
    let selected = allSources;
    if (hasRowIndex || hasRowNumber) {
      const rawIndex = hasRowIndex ? Number(p.rowIndex) : Number(p.rowNumber ?? p.rowNo) - 1;
      if (!Number.isInteger(rawIndex) || rawIndex < 0 || rawIndex >= story.rows.length) {
        throw canvasError(CODES.INVALID_INPUT, `行号超出范围（rowIndex 从 0 开始 / rowNumber 从 1 开始，共 ${story.rows.length} 行）`, { stage: 'validate' });
      }
      selected = allSources.filter((item) => item.rowIndex === rawIndex);
      if (!selected.length) {
        throw canvasError(CODES.NOT_FOUND, `第 ${rawIndex + 1} 行没有${kind === 'image' ? '图片' : '视频'}生成提示词（image_generation_prompt / video_motion_prompt）`, { stage: 'resolve' });
      }
    }
    const items = selected.map((item) => ({
      rowIndex: item.rowIndex,
      rowNumber: item.rowIndex + 1,
      kind: item.kind,
      prompt: item.prompt,
      rawPrompt: String(item.row?.[kind === 'video' ? 'video_motion_prompt' : 'image_generation_prompt'] || '').trim(),
      inputs: item.inputs,
      ...(item.frameUrl ? { frameUrl: item.frameUrl } : {}),
    }));
    const included = new Set(allSources.map((item) => item.rowIndex));
    const skippedRows = story.rows.map((_, index) => index).filter((index) => !included.has(index));
    return {
      canvasId, op, elementId, kind,
      storyTitle: story.storyTitle || story.name || '',
      rowCount: story.rows.length,
      generationRowCount: items.length,
      ...(skippedRows.length ? { skippedRowNumbers: skippedRows.map((index) => index + 1) } : {}),
      items,
      ...(kind === 'video' ? { mergedVideoPrompt: buildVideoStoryMergedVideoPrompt(story) } : {}),
      note: '已按 WebUI 故事板行生成规则拼好完整提示词、参数与关键帧地址；把 inputs 中与目标模型 schema 匹配的字段传给 run 即可逐行生成（frameUrl 可作为参考图/首帧 URL）；画布内容未修改',
    };
  }
  throw canvasError(CODES.INVALID_INPUT, `video_story 不支持 op=${op}（支持 get / export_csv / generation_inputs）`, { stage: 'validate' });
}

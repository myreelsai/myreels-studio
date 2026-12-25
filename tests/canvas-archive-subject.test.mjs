import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildStoryArchiveMetadata, buildStoryAssetCandidatePayload, buildStoryVariantCandidatePayload,
  buildStoryAssetPatch, buildStoryVariantPatch, stripStoryArchiveMetadata,
} from '../lib/canvas/actions/archive.js';
import { buildSubjectInputs, SUBJECT_TEMPLATES } from '../lib/canvas/actions/subject.js';
import { extractSubjectResult, buildSubjectElementPatch } from '../lib/canvas/core/subject-result.js';

test('archive story metadata / candidate / patch 纯函数结构正确', () => {
  const archiveMeta = { canvasElementId: 'img-1', folderId: 12, canvasProjectId: 3301, userFileId: 42, imageUrl: 'https://x/a.png', archivedAt: '2026-12-24T00:00:00.000Z' };
  const meta = buildStoryArchiveMetadata({ storyAssetId: 'asset-1', variantId: 'variant-1' });
  assert.equal(meta.sourceRefType, 'story_asset_variant');
  assert.equal(meta.sourceRefId, 'variant-1');
  assert.equal(meta.storyAssetVariantId, 'variant-1');
  const asset = { id: 'asset-1', assetType: 'character', metadata: { keep: true } };
  const variant = { id: 'variant-1', variantType: 'default', metadata: { keepV: true } };
  const candidate = buildStoryAssetCandidatePayload({ fileId: 42, url: 'https://x/a.png', prompt: 'p', asset, archivedAt: 't', archiveMeta });
  assert.equal(candidate.variantType, 'asset_candidate');
  assert.equal(candidate.userFileId, '42');
  assert.equal(candidate.metadata.assetType, 'character');
  assert.equal(candidate.metadata.canvasElementArchive.folderId, 12);
  const vCandidate = buildStoryVariantCandidatePayload({ fileId: 42, url: 'https://x/a.png', prompt: 'p', asset, variant, variantId: 'variant-1', archivedAt: 't', archiveMeta });
  assert.equal(vCandidate.variantType, 'variant_candidate');
  assert.equal(vCandidate.metadata.candidateForVariantId, 'variant-1');
  assert.equal(vCandidate.metadata.candidateForVariantType, 'default');
  const assetPatch = buildStoryAssetPatch({ asset, fileId: 42, url: 'https://x/a.png', candidateId: 'cand-1', archivedAt: 't', archiveMeta });
  assert.equal(assetPatch.referenceUserFileId, '42');
  assert.equal(assetPatch.metadata.keep, true);
  assert.equal(assetPatch.metadata.selectedCandidateVariantId, 'cand-1');
  const variantPatch = buildStoryVariantPatch({ variant, fileId: 42, url: 'https://x/a.png', candidateId: 'cand-2', archivedAt: 't', archiveMeta });
  assert.equal(variantPatch.status, 'completed');
  assert.equal(variantPatch.metadata.keepV, true);
  assert.equal(variantPatch.metadata.selectedCandidateVariantId, 'cand-2');
  const cleaned = stripStoryArchiveMetadata({ sourceRefType: 'story_asset', variantId: 'old', storyAssetId: 'old', canvasElementArchive: { folderId: 1 }, keep: 1 });
  assert.equal(cleaned.sourceRefType, undefined);
  assert.equal(cleaned.variantId, undefined);
  assert.equal(cleaned.storyAssetId, undefined);
  assert.deepEqual(cleaned.canvasElementArchive, { folderId: 1 });
  assert.equal(cleaned.keep, 1);
});

test('buildSubjectInputs: Kling/Vidu 主体创建输入按模型 schema 构造', () => {
  const kling = buildSubjectInputs({ provider: 'kling', name: '林夏', description: '25岁女性，黑色长发', imageUrl: 'https://x/a.png' });
  assert.equal(kling.model, 'kling-element-create');
  assert.equal(kling.reference_type, 'image_refer');
  assert.equal(kling.element_name, '林夏');
  assert.equal(kling.image, 'https://x/a.png');
  assert.deepEqual(kling.images, ['https://x/a.png']);
  assert.equal('videos' in kling, false);
  const klingVideo = buildSubjectInputs({ provider: 'kling', name: '林夏', description: 'd', videoUrl: 'https://x/v.mp4', referenceType: 'video_refer' });
  assert.equal(klingVideo.reference_type, 'video_refer');
  assert.deepEqual(klingVideo.videos, ['https://x/v.mp4']);
  const vidu = buildSubjectInputs({ provider: 'vidu', name: '林夏', imageUrl: 'https://x/a.png' });
  assert.deepEqual(vidu.images, ['https://x/a.png']);
  assert.equal(vidu.element_name, '林夏');
  assert.throws(() => buildSubjectInputs({ provider: 'kling', name: 'x', imageUrl: '' }), /参考图片/);
  assert.equal(SUBJECT_TEMPLATES.kling.id, 'pr-85a9369b');
  assert.equal(SUBJECT_TEMPLATES.vidu.id, 'pr-a3aea79f');
});

test('extractSubjectResult / buildSubjectElementPatch: 从嵌套任务结果提取主体并写入 element 元数据', () => {
  const taskId = 'task-123';
  const raw = {
    data: {
      messageData: {
        result_data: JSON.stringify({
          cg: 'kling',
          element_id: 'el-sub-001',
          element_name: '林夏',
          element_description: '25岁女性，黑色长发',
          element_type: 'image_refer',
          resultUrls: [{ url: 'https://cdn.example.com/subject.png', urlType: 'image', mimeType: 'image/png', filename: 'subject.png' }],
        }),
      },
    },
  };
  const parsed = extractSubjectResult({ payloads: [raw], resultFiles: [], provider: 'kling', name: '林夏', description: 'd', taskId });
  assert.equal(parsed.elementId, 'el-sub-001');
  assert.equal(parsed.elementName, '林夏');
  assert.equal(parsed.elementDescription, '25岁女性，黑色长发');
  assert.equal(parsed.elementType, 'image_refer');
  assert.equal(parsed.display.url, 'https://cdn.example.com/subject.png');
  assert.equal(parsed.display.kind, 'image');
  const built = buildSubjectElementPatch({
    el: { id: 'el-1', fileName: 'draft', size: { width: 360, height: 400 }, fileMetadata: { draft: true } },
    taskId, provider: 'kling', subject: parsed, display: parsed.display, media: parsed.media, name: '林夏', description: 'd', referenceType: 'image_refer',
  });
  assert.equal(built.patch.type, 'element');
  assert.equal(built.patch.src, 'https://cdn.example.com/subject.png');
  assert.equal(built.patch.fileMetadata.klingElementCreate.elementId, 'el-sub-001');
  assert.equal(built.patch.fileMetadata.elementFile.elementName, '林夏');
  assert.equal(built.patch.subject.elementId, 'el-sub-001');
  assert.equal(built.patch.subject.provider, 'kling');
  assert.equal(built.patch.isProcessing, false);
  assert.ok(built.deleteKeys.includes('taskId'));
});

test('extractSubjectResult: 支持 elements[].id（无 element_id）并优先结果媒体而不是输入参考图', () => {
  const raw = {
    data: {
      userInput: { imageUrl: 'https://input.example.com/reference.png' },
      resultData: {
        type: 'element', cg: 'kling', url: 'https://result.example.com/frontal.png',
        elements: [{ id: 'el-bare-001', name: '阿青', element_type: 'image_refer', description: '青衣少年' }],
      },
    },
  };
  const parsed = extractSubjectResult({ payloads: [raw], resultFiles: [], provider: 'kling', taskId: 'task-xyz' });
  assert.equal(parsed.elementId, 'el-bare-001');
  assert.equal(parsed.elementName, '阿青');
  assert.equal(parsed.elementDescription, '青衣少年');
  assert.equal(parsed.elementType, 'image_refer');
  assert.equal(parsed.display.url, 'https://result.example.com/frontal.png');
  assert.equal(parsed.media.some((m) => m.url === 'https://input.example.com/reference.png'), false);
  assert.equal(parsed.media[0].url, 'https://result.example.com/frontal.png');
});

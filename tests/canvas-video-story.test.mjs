import test from 'node:test';
import assert from 'node:assert/strict';
import {
  VIDEO_STORY_ANALYSIS_ID, VIDEO_STORY_SCRIPT_ID, VIDEO_ENHANCE_STANDARD_ID, VIDEO_ENHANCE_FAST_ID,
  VIDEO_SUBTITLE_REMOVE_ID, VIDEO_SUBTITLE_REMOVE_PRO_MODEL, FEATURE_PROMPT_RESOURCE_IDS,
  resolveFeatureResourceAlias, detectVideoStoryMode, featureResourceSearchKeywords, normalizeVideoEnhanceVisibleInputs,
} from '../lib/canvas/core/feature-resources.js';
import {
  VIDEO_STORY_ELEMENT_TYPE, VIDEO_STORY_DEFAULT_SIZE, VIDEO_STORY_TABLE_COLUMNS,
  createPendingVideoStoryData, normalizeVideoStoryPayload, extractVideoStoryResult,
  buildVideoStorySourceConnector, buildVideoStoryCsv, videoStoryCsvFileName,
  getVideoStoryRowGenerationPrompt, normalizeVideoStoryRow,
  normalizeDisplayName, buildVideoStoryRowGenerationPrompt, buildVideoStoryRowGenerationInputs,
  getVideoStoryRowGenerationSources, buildVideoStoryMergedVideoPrompt, getVideoStoryRowDurationSeconds,
} from '../lib/canvas/core/video-story.js';
import { resolveElementDurationSeconds, videoEstimateDurationField, buildVideoCompositeConnector } from '../lib/canvas/actions/generate.js';

test('视频特色友好别名与视频故事模式识别', () => {
  assert.equal(resolveFeatureResourceAlias('video-enhance').id, VIDEO_ENHANCE_STANDARD_ID);
  assert.equal(resolveFeatureResourceAlias('video-enhance-fast').id, VIDEO_ENHANCE_FAST_ID);
  assert.equal(resolveFeatureResourceAlias('video-subtitle-remove').id, VIDEO_SUBTITLE_REMOVE_ID);
  const pro = resolveFeatureResourceAlias('video-subtitle-remove-pro');
  assert.equal(pro.id, VIDEO_SUBTITLE_REMOVE_ID);
  assert.equal(pro.defaults.model, VIDEO_SUBTITLE_REMOVE_PRO_MODEL);
  assert.equal(pro.defaults.mode, 'Text');
  assert.equal(pro.defaults.model_version, 'v5');
  assert.equal(pro.defaults.output_encode_mode, 'Quality');
  assert.equal(resolveFeatureResourceAlias('video-story-analysis').id, VIDEO_STORY_ANALYSIS_ID);
  assert.equal(resolveFeatureResourceAlias('video-story-script').id, VIDEO_STORY_SCRIPT_ID);
  assert.equal(resolveFeatureResourceAlias('video-story-generate').id, VIDEO_STORY_SCRIPT_ID);
  assert.equal(resolveFeatureResourceAlias('unknown'), null);
  assert.match(featureResourceSearchKeywords(VIDEO_ENHANCE_STANDARD_ID), /视频高清|高清增强/);
  assert.match(featureResourceSearchKeywords(VIDEO_SUBTITLE_REMOVE_ID), /去字幕/);
  assert.match(featureResourceSearchKeywords(VIDEO_STORY_ANALYSIS_ID), /视频故事分析/);
  assert.match(featureResourceSearchKeywords(VIDEO_STORY_SCRIPT_ID), /视频故事生成/);
  assert.equal(FEATURE_PROMPT_RESOURCE_IDS.length, 5);
  assert.equal(detectVideoStoryMode({ id: '7133bb81-9015-4be3-8a44-5f06ea8d6c55', name: '视频解析', modelName: 'video-analysis' }), 'analyze');
  assert.equal(detectVideoStoryMode({ id: 'd74dd271-3282-4ed5-9fa8-531346209798', name: '视频剧本', modelName: 'video-storyboard' }), 'generate');
  assert.equal(detectVideoStoryMode({ id: 'other', name: '火山视频画质增强' }), '');
});

test('视频故事板 payload 归一化：嵌套 resultData 字符串、列定义、frameUrl、元数据', () => {
  const raw = {
    success: true,
    data: {
      status: 'completed',
      resultData: JSON.stringify({
        type: 'video-story',
        name: '地铁奇遇',
        storyTitle: '地铁奇遇',
        storySummary: '末日地铁中的一段发现',
        style: '电影感',
        targetDurationSeconds: 45,
        output_language: 'zh',
        rows: [
          { shot_number: '1', start_time: '0', end_time: '4', visual_description: '废墟地铁站', image_generation_prompt: 'image prompt A', video_motion_prompt: 'video prompt A', url: 'https://cdn.test/frame1.jpg' },
          { shot_number: '2', start_time: '4', end_time: '8', visual_description: '微光植物', keyframeUrl: 'https://cdn.test/frame2.jpg', image_generation_prompt: 'image prompt B', video_motion_prompt: 'video prompt B' },
        ],
        shotColumns: [{ field: 'visual_description', description: '画面描述', width: 333 }],
      }),
    },
  };
  const story = extractVideoStoryResult([raw, null], { defaultName: 'Video Analysis' });
  assert.ok(story);
  assert.equal(story.type, VIDEO_STORY_ELEMENT_TYPE);
  assert.equal(story.storyTitle, '地铁奇遇');
  assert.equal(story.storySummary, '末日地铁中的一段发现');
  assert.equal(story.style, '电影感');
  assert.equal(story.targetDurationSeconds, 45);
  assert.equal(story.rows.length, 2);
  assert.equal(story.rows[0].frameUrl, 'https://cdn.test/frame1.jpg');
  assert.equal(story.rows[1].frameUrl, 'https://cdn.test/frame2.jpg');
  assert.ok(story.shotColumns.some((c) => c.field === 'frameUrl'));
  assert.equal(story.shotColumns.find((c) => c.field === 'visual_description').width, 333);
  assert.equal(story.shotColumns.find((c) => c.field === 'visual_description').description, '画面描述');
  assert.equal(getVideoStoryRowGenerationPrompt(story.rows[0], 'image'), 'image prompt A');
  assert.equal(getVideoStoryRowGenerationPrompt(story.rows[0], 'video'), 'video prompt A');
  assert.equal(story.raw.output_language, 'zh');
});

test('视频故事板 payload 直接 rows 数组/无 rows 返回 null；任意 artifact 数组不误当故事', () => {
  const direct = normalizeVideoStoryPayload([{ shot_number: 1, visual_description: 'x' }], { defaultName: 'Video Analysis' });
  assert.equal(direct.rows.length, 1);
  assert.equal(direct.name, 'Video Analysis');
  assert.equal(normalizeVideoStoryPayload({ rows: [] }), null);
  assert.equal(normalizeVideoStoryPayload({ resultData: JSON.stringify({ rows: [{ shot_number: 1 }] }) }).rows.length, 1);
  const external = { data: { messageData: { artifacts: [{ url: 'https://x/a.png' }, { url: 'https://x/b.png' }] } } };
  assert.equal(extractVideoStoryResult([external]), null);
  assert.equal(extractVideoStoryResult([{ resultData: { rows: [{ shot_number: 1 }] } }]).rows.length, 1);
});

test('视频故事 pending 数据、行 frameUrl、源视频连线样式、CSV 导出', () => {
  const pending = createPendingVideoStoryData({
    mode: 'generate', outputLanguage: 'zh', storyTitle: '新故事', storySummary: '梗概', style: '写实', targetDurationSeconds: 30, inputType: 'idea',
  });
  assert.equal(pending.type, 'video-story');
  assert.equal(pending.name, '新故事');
  assert.equal(pending.rows.length, 0);
  assert.ok(pending.shotColumns.length > 5);
  assert.equal(pending.shotColumns.some((c) => c.field === 'frameUrl'), true);
  assert.equal(pending.raw.output_language, 'zh');
  assert.equal(pending.raw.input_type, 'idea');
  assert.equal(VIDEO_STORY_DEFAULT_SIZE.width, 1280);
  assert.ok(VIDEO_STORY_TABLE_COLUMNS.some((c) => c.field === 'image_generation_prompt'));
  const pendingAnalyze = createPendingVideoStoryData({ mode: 'analyze', outputLanguage: 'en', sourceVideoNodeId: 'video_1' });
  assert.equal(pendingAnalyze.name, 'Video Analysis');
  assert.equal(pendingAnalyze.sourceVideoNodeId, 'video_1');
  assert.equal(pendingAnalyze.raw.source_video_node_id, 'video_1');
  assert.equal(normalizeVideoStoryRow({ image_url: 'https://x/f.png' }).frameUrl, 'https://x/f.png');
  const connector = buildVideoStorySourceConnector({ sourceElementId: 'video_1', storyElementId: 'video-story_1' });
  assert.equal(connector.type, 'connector');
  assert.equal(connector.connectorType, 'curved-arrow');
  assert.equal(connector.startElementId, 'video_1');
  assert.equal(connector.endElementId, 'video-story_1');
  assert.equal(connector.lineColor, '#06b6d4');
  assert.equal(connector.lineWidth, 3);
  assert.equal(connector.id, 'connector_video_1_to_video-story_1');
  const story = normalizeVideoStoryPayload({ storyTitle: '带逗号,标题', rows: [{ shot_number: 1, visual_description: '有"引号"和,逗号', frameUrl: 'https://x/f.png' }] });
  const csv = buildVideoStoryCsv(story);
  assert.ok(csv.startsWith('\uFEFF'));
  assert.match(csv, /"有""引号""和,逗号"/);
  assert.match(csv, /frameUrl/);
  assert.equal(videoStoryCsvFileName(story), '带逗号,标题.csv');
  assert.equal(videoStoryCsvFileName({ storyTitle: 'a/b:c' }), 'a_b_c.csv');
});

test('WebUI 对齐：显示名规则、行生成 inputs/展开提示词/整合视频提示词、CSV 归一化列', () => {
  assert.equal(normalizeDisplayName('Video Story', 'Video Analysis'), 'Video Analysis');
  assert.equal(normalizeDisplayName('Video Analysis', 'Video Story'), 'Video Analysis');
  assert.equal(normalizeDisplayName('', 'Video Analysis'), 'Video Analysis');
  const story = normalizeVideoStoryPayload({
    storyTitle: 'Video Story', storySummary: '末日地铁中的发现', style: '电影感', targetDurationSeconds: 20,
    rows: [
      { shot_number: 1, start_time: 0, end_time: 4, subject: '林夏', visual_description: '废墟地铁站', camera_movement: '缓慢推进', audio_voice: '低声旁白', visual_keywords: '废墟,冷光', negative_prompt: '模糊', aspect_ratio: '16:9', image_generation_prompt: 'img prompt A', video_motion_prompt: 'video prompt A', url: 'https://cdn.test/f1.jpg' },
      { shot_number: 2, start_time: 4, end_time: 6.5, visual_description: '微光植物', negative_prompt: '低清', image_generation_prompt: 'img prompt B', video_motion_prompt: 'video prompt B', keyframeUrl: 'https://cdn.test/f2.jpg' },
    ],
  }, { defaultName: 'Video Analysis' });
  assert.equal(story.storyTitle, 'Video Analysis');
  assert.equal(story.rows[0].frameUrl, 'https://cdn.test/f1.jpg');
  const imagePrompt = buildVideoStoryRowGenerationPrompt(story, story.rows[0], 'image');
  assert.ok(imagePrompt.startsWith('img prompt A'));
  assert.match(imagePrompt, /Image generation details:/);
  assert.match(imagePrompt, /Style: 电影感/);
  assert.match(imagePrompt, /Subject: 林夏/);
  const videoPrompt = buildVideoStoryRowGenerationPrompt(story, story.rows[0], 'video');
  assert.ok(videoPrompt.startsWith('video prompt A'));
  assert.match(videoPrompt, /Video generation details:/);
  assert.match(videoPrompt, /Camera Movement: 缓慢推进/);
  const imageInputs = buildVideoStoryRowGenerationInputs(story, story.rows[0], 'image');
  assert.equal(imageInputs.prompt, imagePrompt);
  assert.equal(imageInputs.negative_prompt, '模糊');
  assert.equal(imageInputs.style, '电影感');
  assert.equal(imageInputs.aspect_ratio, '16:9');
  assert.equal(imageInputs.visual_keywords, '废墟,冷光');
  assert.equal('duration' in imageInputs, false);
  assert.equal('camera_movement' in imageInputs, false);
  const videoInputs = buildVideoStoryRowGenerationInputs(story, story.rows[0], 'video');
  assert.equal(videoInputs.prompt, videoPrompt);
  assert.equal(videoInputs.duration, 4);
  assert.equal(videoInputs.camera_movement, '缓慢推进');
  assert.equal(videoInputs.audio_voice, '低声旁白');
  assert.equal(getVideoStoryRowDurationSeconds(story.rows[1]), 2.5);
  assert.equal(getVideoStoryRowDurationSeconds({ duration: '6s' }), 6);
  assert.equal(getVideoStoryRowDurationSeconds({ start_time: 5, end_time: 3 }), null);
  const sources = getVideoStoryRowGenerationSources(story, 'video');
  assert.equal(sources.length, 2);
  assert.equal(sources[0].frameUrl, 'https://cdn.test/f1.jpg');
  assert.equal(sources[1].rowIndex, 1);
  assert.equal(sources[1].inputs.duration, 2.5);
  const merged = buildVideoStoryMergedVideoPrompt(story);
  assert.match(merged, /^Title: Video Analysis\nSummary: 末日地铁中的发现\nStyle: 电影感\nTarget Duration: 20/);
  assert.match(merged, /Global Direction:\nCreate one continuous cinematic video/);
  assert.match(merged, /Shot 1 \| 0s-4s/);
  assert.match(merged, /Shot 2 \| 4s-6\.5s/);
  assert.match(merged, /Motion Prompt: video prompt A/);
  assert.match(merged, /Negative Prompt: 模糊; 低清/);
  const rawCsv = buildVideoStoryCsv({ rows: [{ shot_number: 1, visual_description: '甲', url: 'https://cdn.test/f1.jpg' }] });
  assert.match(rawCsv.split('\n')[0], /frameUrl$/);
  assert.match(rawCsv, /https:\/\/cdn\.test\/f1\.jpg/);
});

test('视频高清增强/去字幕估价时长字段识别与元素时长解析', () => {
  assert.equal(resolveElementDurationSeconds({ duration: 3.5 }), 3.5);
  assert.equal(resolveElementDurationSeconds({ metadata: { duration_ms: 4200 } }), 4.2);
  assert.equal(resolveElementDurationSeconds({ fileMetadata: { mediaInfo: { duration_seconds: '6' } } }), 6);
  assert.equal(resolveElementDurationSeconds({ duration: 0, metadata: {} }), undefined);
  assert.equal(resolveElementDurationSeconds(null), undefined);
  assert.equal(videoEstimateDurationField({ slug: 'pr-90ecd058' }), 'video_url_duration');
  assert.equal(videoEstimateDurationField({ slug: 'pr-4d3d30a4' }), 'video_url_duration');
  assert.equal(videoEstimateDurationField({ slug: 'volcengine-video-subtitle-removal' }), 'duration');
  assert.equal(videoEstimateDurationField({ slug: 'other', modelName: 'x' }), '');
  const conn = buildVideoCompositeConnector({ sourceElementId: 'video_src', resultElementId: 'video_out', zIndex: 2 });
  assert.equal(conn.type, 'connector');
  assert.equal(conn.connectorType, 'curved-arrow');
  assert.equal(conn.startElementId, 'video_src');
  assert.equal(conn.endElementId, 'video_out');
  assert.equal(conn.lineWidth, 0.5);
  assert.equal(conn.zIndex, 2);
  assert.equal(buildVideoCompositeConnector({ sourceElementId: '', resultElementId: 'x' }), null);
});

test('视频高清增强输入归一化：补可见字段默认值、移除 showWhen 隐藏字段（对齐 WebUI）', () => {
  const standardSchema = {
    fps: { type: 'number', required: false },
    scene: { type: 'select', default: 'common', clearWhenHidden: true, showWhen: { field: 'tool_version', value: 'standard', operator: 'equals' } },
    video_url: { type: 'video', required: true },
    resolution: { type: 'select', default: '1080p', clearWhenHidden: true, showWhen: { field: 'resolution_mode', value: 'preset', operator: 'equals' } },
    tool_version: { type: 'select', default: 'standard' },
    bitrate_level: { type: 'select', default: 'medium' },
    resolution_mode: { type: 'select', default: 'preset' },
    resolution_limit: { type: 'number', clearWhenHidden: true, showWhen: { field: 'resolution_mode', value: 'short_edge', operator: 'equals' } },
  };
  const standard = { userInputSchema: standardSchema };
  let out = normalizeVideoEnhanceVisibleInputs(standard, { video_url: 'https://x/v.mp4', tool_version: 'professional', scene: 'ugc', resolution_mode: 'preset', resolution: '2k' });
  assert.equal(out.scene, undefined);
  assert.equal(out.tool_version, 'professional');
  assert.equal(out.resolution, '2k');
  assert.equal(out.resolution_mode, 'preset');
  assert.equal(out.bitrate_level, 'medium');
  assert.equal(out.resolution_limit, undefined);
  assert.equal(out.fps, undefined);
  out = normalizeVideoEnhanceVisibleInputs(standard, { video_url: 'https://x/v.mp4', resolution_mode: 'short_edge', resolution: '1080p', resolution_limit: 720 });
  assert.equal(out.resolution, undefined);
  assert.equal(out.resolution_limit, 720);
  assert.equal(out.tool_version, 'standard');
  assert.equal(out.scene, 'common');
  const fastSchema = {
    video_url: { type: 'video', required: true },
    resolution: { type: 'select', default: '720p', clearWhenHidden: true, showWhen: { field: 'resolution_mode', value: 'preset', operator: 'equals' } },
    bitrate_level: { type: 'select', default: 'medium' },
    resolution_mode: { type: 'select', required: true, default: 'preset' },
    resolution_limit: { type: 'number', default: 1280, clearWhenHidden: true, showWhen: { field: 'resolution_mode', value: 'short_edge', operator: 'equals' } },
  };
  const fast = { userInputSchema: fastSchema };
  out = normalizeVideoEnhanceVisibleInputs(fast, { video_url: 'https://x/v.mp4' });
  assert.equal(out.resolution, '720p');
  assert.equal(out.resolution_mode, 'preset');
  assert.equal(out.bitrate_level, 'medium');
  assert.equal(out.resolution_limit, undefined);
  out = normalizeVideoEnhanceVisibleInputs(fast, { video_url: 'https://x/v.mp4', resolution_mode: 'short_edge' });
  assert.equal(out.resolution, undefined);
  assert.equal(out.resolution_limit, 1280);
});

test('结果提取嵌套 webhook / 帧字段别名 / 行生成极端输入', () => {
  const webhook = { data: { webhookResponse: { responseBody: { data: { messageData: { resultData: JSON.stringify({
    story_title: '别名故事',
    rows: [{ shot_number: 1, visual_description: '甲', preview_image_url: 'https://cdn.test/p.jpg', frameUrl: 'not-a-url', image_generation_prompt: 'img', video_motion_prompt: 'vid' }],
  }) } } } } } };
  const story = extractVideoStoryResult([null, webhook]);
  assert.ok(story);
  assert.equal(story.rows.length, 1);
  assert.equal(story.rows[0].frameUrl, 'https://cdn.test/p.jpg');
  assert.ok(story.shotColumns.some((c) => c.field === 'frameUrl'));
  assert.equal(extractVideoStoryResult([{ data: { artifacts: [{ url: 'https://cdn.test/x.png' }] } }]), null);
  const nonRecords = normalizeVideoStoryPayload({ rows: [null, 'bad', 3, { shot_number: 1 }] });
  assert.equal(nonRecords.rows.length, 1);
  const blobRow = normalizeVideoStoryRow({ blob_url: 'ignored', thumbnail_url: 'blob:https://cdn.test/123' });
  assert.equal(blobRow.frameUrl, 'blob:https://cdn.test/123');
  const story2 = normalizeVideoStoryPayload({ storyTitle: '测试', style: '动画', rows: [
    { shot_number: 1, aspectRatio: 'cinematic 2.39:1', duration: '4.5s', image_generation_prompt: 'img2', video_motion_prompt: 'vid2', start_time: 0, end_time: 9 },
    { shot_number: 2, duration: '0', start_time: 9, end_time: 11, image_generation_prompt: 'img3' },
  ] });
  const src1 = getVideoStoryRowGenerationSources(story2, 'video')[0];
  assert.equal(src1.inputs.aspect_ratio, '2.39:1');
  assert.equal(src1.inputs.duration, 4.5);
  assert.equal(src1.frameUrl, undefined);
  assert.equal(src1.inputs.style, '动画');
  assert.equal(getVideoStoryRowGenerationSources(story2, 'video').length, 1);
  const imgSources = getVideoStoryRowGenerationSources(story2, 'image');
  assert.equal(imgSources.length, 2);
  const promptAspect = normalizeVideoStoryPayload({ rows: [
    { shot_number: 1, aspect_ratio: undefined, image_generation_prompt: '9:16 竖屏，电影感' },
  ] });
  const promptInputs = getVideoStoryRowGenerationSources(promptAspect, 'image')[0].inputs;
  assert.equal(promptInputs.aspect_ratio, '9:16');
  const directInputs = buildVideoStoryRowGenerationInputs(story2, story2.rows[1], 'video');
  assert.equal(directInputs.duration, 2);
  assert.equal(getVideoStoryRowDurationSeconds(story2.rows[1]), 2);
  assert.equal(getVideoStoryRowDurationSeconds({ start_time: 0, end_time: 0 }), null);
  assert.equal(buildVideoStoryMergedVideoPrompt({ rows: [] }), '');
  assert.equal(buildVideoStoryRowGenerationPrompt(story2, story2.rows[1], 'video'), '');
});

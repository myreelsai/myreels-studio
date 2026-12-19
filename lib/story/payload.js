import { compileShotPrompt } from './prompt.js';

const RATIO_FIELD_CANDIDATES = ['aspect_ratio', 'ratio', 'aspectRatio', 'image_aspect_ratio', 'output_aspect_ratio'];
const DURATION_FIELD_CANDIDATES = ['duration', 'duration_seconds', 'target_duration_seconds', 'end_seconds', 'max_clip_seconds'];
const IMAGE_FIELD_CANDIDATES = ['images', 'reference_images', 'image1', 'image2'];
const DEFAULT_FIELD_CANDIDATES = ['resolution', 'seed', 'sound', 'auto_compliance'];

function schemaHas(schema, key) {
  return Boolean(schema && typeof schema === 'object' && Object.prototype.hasOwnProperty.call(schema, key));
}

function setSchemaDefaultFields(userInput, schema) {
  for (const key of DEFAULT_FIELD_CANDIDATES) {
    if (!schemaHas(schema, key)) continue;
    const field = schema[key];
    if (field && typeof field === 'object' && Object.prototype.hasOwnProperty.call(field, 'default')) {
      userInput[key] = field.default;
    }
  }
}

function setSchemaRatio(userInput, schema, ratio) {
  if (!ratio) return;
  const keys = RATIO_FIELD_CANDIDATES.filter((key) => schemaHas(schema, key));
  for (const key of keys.length ? keys : ['aspect_ratio']) userInput[key] = ratio;
}

function setSchemaDuration(userInput, schema, duration) {
  const value = Number(duration);
  if (!Number.isFinite(value) || value <= 0) return;
  const keys = DURATION_FIELD_CANDIDATES.filter((key) => schemaHas(schema, key));
  if (!keys.length) {
    userInput.duration = value;
    return;
  }
  for (const key of keys) {
    if (key === 'end_seconds' || key === 'max_clip_seconds') userInput[key] = value;
    else userInput[key] = value;
  }
  if (keys.includes('end_seconds') && schemaHas(schema, 'start_seconds')) userInput.start_seconds = 0;
}

function setSchemaImages(userInput, schema, images) {
  if (!Array.isArray(images) || !images.length) return;
  const keys = IMAGE_FIELD_CANDIDATES.filter((key) => schemaHas(schema, key));
  if (!keys.length) {
    userInput.images = images;
    return;
  }
  // 参考图与首帧/尾帧在 H3 等模型上是互斥的两条通道（schema 原文：与参考素材互斥），
  // 参考音频同样与首尾帧互斥；所以 schema 同时提供时只走参考图通道，不再填首尾帧。
  if (keys.includes('images')) {
    userInput.images = images;
    return;
  }
  if (keys.includes('reference_images')) userInput.reference_images = images;
  if (keys.includes('image1')) userInput.image1 = images[0];
  if (keys.includes('image2') && images[1]) userInput.image2 = images[1];
}

function setVideoPromptOptimize(userInput, schema) {
  if (!schemaHas(schema, 'optimizePrompt')) return;
  const options = Array.isArray(schema.optimizePrompt?.options) ? schema.optimizePrompt.options : [];
  const auto = options.find((option) => {
    const value = String(option?.value || '');
    const label = String(option?.label || '');
    return value === 'h3_video' || /auto/i.test(value) || /自动/.test(label);
  });
  if (auto) userInput.optimizePrompt = auto.value;
}

function audioFieldOf(schema) {
  if (schemaHas(schema, 'audios')) return 'audios';
  if (schemaHas(schema, 'audio')) return 'audio';
  return '';
}

/**
 * 音色参考音频：只接受 http(s) 地址，按模型 schema 的 maxFiles 截断。
 * 该字段与首尾帧互斥的模型（如 H3）依赖调用方不传 image1/image2。
 */
function setSchemaAudios(userInput, schema, audios) {
  const field = audioFieldOf(schema);
  if (!field || !Array.isArray(audios)) return;
  const limit = field === 'audio' ? 1 : (Number(schema?.[field]?.maxFiles) || 3);
  const urls = [...new Set(audios.map((url) => String(url || '').trim()).filter((url) => /^https?:\/\//i.test(url)))].slice(0, limit);
  if (!urls.length) return;
  // 单数 `audio` 字段是字符串，复数 `audios` 才是数组。
  userInput[field] = field === 'audio' ? urls[0] : urls;
}

function buildBaseUserInput(schema, { prompt, images, ratio, duration }) {
  const userInput = { prompt, sound: 'on' };
  setSchemaDefaultFields(userInput, schema);
  setSchemaRatio(userInput, schema, ratio);
  setSchemaDuration(userInput, schema, duration);
  setSchemaImages(userInput, schema, images);
  return userInput;
}

function appendVoiceBlock(prompt, block) {
  const text = String(prompt || '');
  if (!block) return text;
  // 音色说明属于正向提示，必须排在【负面提示词】之前，否则会被模型当成负面约束。
  const marker = '【负面提示词】';
  const at = text.indexOf(marker);
  if (at > 0) return `${text.slice(0, at).trimEnd()}\n${block}\n${text.slice(at)}`;
  return `${text}\n${block}`;
}

export function buildShotVideoItemFromParts(shot, prompt, images, cfg, duration, voice = null) {
  const ratio = String(cfg.defaultAspect || '');
  const schema = cfg.videoSchema || null;
  // 音色映射行由 planShotVoice 预先算好长度（超模型 prompt 上限时为空），这里只做拼接。
  const voiceBlock = String(voice?.promptBlock || '').trim();
  const finalPrompt = appendVoiceBlock(prompt, voiceBlock);
  const userInput = buildBaseUserInput(schema, { prompt: finalPrompt, images, ratio, duration });
  setSchemaAudios(userInput, schema, voice?.audios);
  if (voice?.audioVoice && schemaHas(schema, 'audio_voice')) userInput.audio_voice = voice.audioVoice;
  setVideoPromptOptimize(userInput, schema);
  const ratioInputs = ratio
    ? { ratio, aspectRatio: ratio, aspect_ratio: ratio, image_aspect_ratio: ratio, output_aspect_ratio: ratio }
    : {};
  return {
    shotId: shot.id,
    userInput,
    finalParameters: {
      menu: 'video',
      ...ratioInputs,
      outputType: 'video',
      targetType: 'shot_video',
      ...(Number(duration) > 0 ? { duration: Number(duration) } : {}),
    },
  };
}

export function buildShotVideoItem(shot, refMap, cfg, duration, voice = null) {
  const { prompt, images } = compileShotPrompt(shot.prompt || shot.description, refMap);
  return buildShotVideoItemFromParts(shot, prompt, images, cfg, duration, voice);
}

export function buildShotVideoTaskConfig(videoTool, cfg) {
  const ratio = String(cfg.defaultAspect || '');
  const ratioInputs = ratio
    ? { ratio, aspectRatio: ratio, aspect_ratio: ratio, image_aspect_ratio: ratio, output_aspect_ratio: ratio }
    : {};
  const userInput = buildBaseUserInput(videoTool?.userInputSchema || null, { ratio });
  setVideoPromptOptimize(userInput, videoTool?.userInputSchema || null);
  return {
    serviceId: videoTool.serviceId,
    promptResourceId: videoTool.id,
    taskType: 'video',
    promptField: 'prompt',
    userInput,
    finalParameters: {
      menu: 'video',
      model: cfg.videoModel,
      ...ratioInputs,
      modelId: videoTool.id,
      modelSlug: videoTool.slug,
      serviceId: videoTool.serviceId,
      serviceName: 'Seedance 自动合规网关',
      deployment: 'tv',
      outputType: 'video',
      targetType: 'shot_video',
      s3TargetRef: 'userStorageOss',
      source: 'story_workbench_auto_video',
    },
  };
}

import { compileShotPrompt } from './prompt.js';
import { insertVoicePromptBlock } from './voice.js';
import { pluginTaskTitle } from './task-title.js';

const RATIO_FIELD_CANDIDATES = ['aspect_ratio', 'ratio', 'aspectRatio', 'image_aspect_ratio', 'output_aspect_ratio'];
const DURATION_FIELD_CANDIDATES = ['duration', 'duration_seconds', 'target_duration_seconds', 'end_seconds', 'max_clip_seconds'];
const IMAGE_FIELD_CANDIDATES = ['images', 'reference_images', 'image1', 'image2'];
const DEFAULT_FIELD_CANDIDATES = ['resolution', 'seed', 'sound', 'auto_compliance'];

function schemaHas(schema, key) {
  return Boolean(schema && typeof schema === 'object' && Object.prototype.hasOwnProperty.call(schema, key));
}

function readSchemaOption(option) {
  if (typeof option === 'string' || typeof option === 'number' || typeof option === 'boolean') {
    const value = String(option).trim();
    return { value, label: value };
  }
  const value = String(option?.value ?? option?.label ?? '').trim();
  return { value, label: String(option?.label ?? option?.value ?? value).trim() };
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

/**
 * 解析/校验分镜视频的显式分辨率档位（如 480P / 720P / 1080P）。
 * 未指定时返回空值，由模型 schema 默认值决定；选项未命中时 value 为空，调用方应拦截下单。
 */
export function resolveShotVideoResolution(schema, requested) {
  const supported = schemaHas(schema, 'resolution');
  if (!supported) return { supported: false, value: '', options: [] };
  const field = schema.resolution && typeof schema.resolution === 'object' ? schema.resolution : {};
  const options = (Array.isArray(field.options) ? field.options : [])
    .map(readSchemaOption)
    .filter((option) => option.value);
  const raw = String(requested || '').trim();
  if (!raw) return { supported: true, value: String(field.default ?? '').trim(), options };
  if (!options.length) return { supported: true, value: raw, options };
  const wanted = raw.toLowerCase();
  const match = options.find((option) =>
    option.value.toLowerCase() === wanted || option.label.toLowerCase() === wanted,
  );
  return { supported: true, value: match?.value || '', options };
}

function setSchemaResolution(userInput, schema, resolution) {
  if (!schemaHas(schema, 'resolution')) return;
  const value = String(resolution || '').trim();
  if (value) userInput.resolution = value;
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
  // 固定槽位模板（如场景/角色A/角色B）会把 image1..image4 标为 required；
  // 按上传顺序填充必需槽位，剩余参考图再进 images，避免这些字段被静默漏掉。
  const requiredSlots = ['image1', 'image2', 'image3', 'image4'].filter((key) =>
    schemaHas(schema, key) && schema[key]?.required === true && schema[key]?.default === undefined,
  );
  if (requiredSlots.length) {
    let index = 0;
    for (const key of requiredSlots) {
      if (images[index]) {
        userInput[key] = images[index];
        index += 1;
      }
    }
    if (keys.includes('images') && images.length > index) userInput.images = images.slice(index);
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

/** 可见子模型字段（如 HappyWan Turbo 的 ...-480p/720p/1080p）跟随显式分辨率切换。 */
export function resolveShotVideoModelForResolution(schema, resolution) {
  const field = schema?.model;
  const raw = String(resolution || '').trim();
  if (!field || field.hidden === true || !raw) return '';
  const options = (Array.isArray(field.options) ? field.options : [])
    .map(readSchemaOption)
    .filter((option) => option.value);
  if (!options.length) return '';
  const current = String(field.default ?? '').trim();
  const lower = raw.toLowerCase();
  if (current) {
    const replaced = current.replace(/-(?:480p|720p|1080p|768p)$/i, `-${lower}`);
    if (replaced !== current) {
      const exact = options.find((option) => option.value.toLowerCase() === replaced.toLowerCase());
      if (exact) return exact.value;
    }
  }
  const matches = options.filter((option) =>
    option.value.toLowerCase().includes(lower) || option.label.toLowerCase().includes(lower),
  );
  return matches.length === 1 ? matches[0].value : '';
}

/** 从可见子模型名（如 ...-720p）反推模型分辨率，用于校验与 resolution 的一致性。 */
export function resolveShotVideoResolutionFromModel(schema, modelValue) {
  const token = String(modelValue || '').trim().match(/-(480p|720p|1080p|768p)$/i)?.[1] || '';
  if (!token) return '';
  return resolveShotVideoResolution(schema, token).value;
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
 * 不按值去重：不同角色可能绑定同一音色文件，每个角色一条占位，
 * 保持与提示词里「音频参考：…使用<<<audioN>>>中的音色」的下标一一对应（与 WebUI 提交口径一致）。
 * 该字段与首尾帧互斥的模型（如 H3）依赖调用方不传 image1/image2。
 */
function setSchemaAudios(userInput, schema, audios) {
  const field = audioFieldOf(schema);
  if (!field || !Array.isArray(audios)) return;
  const limit = field === 'audio' ? 1 : (Number(schema?.[field]?.maxFiles) || 3);
  const urls = audios
    .map((url) => String(url || '').trim())
    .filter((url) => /^https?:\/\//i.test(url))
    .slice(0, limit);
  if (!urls.length) return;
  // 单数 `audio` 字段是字符串，复数 `audios` 才是数组。
  userInput[field] = field === 'audio' ? urls[0] : urls;
}

function buildBaseUserInput(schema, { prompt, images, ratio, duration, resolution, extraInputs }) {
  const userInput = { prompt, sound: 'on' };
  setSchemaDefaultFields(userInput, schema);
  setSchemaRatio(userInput, schema, ratio);
  setSchemaDuration(userInput, schema, duration);
  setSchemaImages(userInput, schema, images);
  setSchemaResolution(userInput, schema, resolution);
  if (extraInputs && typeof extraInputs === 'object' && !Array.isArray(extraInputs)) {
    for (const [key, value] of Object.entries(extraInputs)) {
      if (value !== undefined) userInput[key] = value;
    }
  }
  return userInput;
}

export function buildShotVideoItemFromParts(shot, prompt, images, cfg, duration, voice = null) {
  const ratio = String(cfg.defaultAspect || '');
  const schema = cfg.videoSchema || null;
  // 音色映射行由 planShotVoice 预先算好长度（超模型 prompt 上限时为空），这里只做拼接。
  const voiceBlock = String(voice?.promptBlock || '').trim();
  const finalPrompt = insertVoicePromptBlock(prompt, voiceBlock);
  const userInput = buildBaseUserInput(schema, {
    prompt: finalPrompt, images, ratio, duration, resolution: cfg.resolution, extraInputs: cfg.extraInputs,
  });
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
  const userInput = buildBaseUserInput(videoTool?.userInputSchema || null, {
    ratio, resolution: cfg.resolution, extraInputs: cfg.extraInputs,
  });
  setVideoPromptOptimize(userInput, videoTool?.userInputSchema || null);
  return {
    serviceId: videoTool.serviceId,
    promptResourceId: videoTool.id,
    title: pluginTaskTitle('Story shot_video generation'),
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

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseVoiceTitle,
  normalizeVoiceLibrary,
  latestVoiceVersions,
  voiceCandidatesForCharacter,
  characterAgeBands,
  resolveAssetVoice,
  parseShotSpeakers,
  charactersInShots,
  voiceGate,
  planShotVoice,
  stripAutoVoiceReferenceInstructions,
  voiceTraitsOf,
  acceptLanguage,
  voicePreviewPath,
  isPrivateMediaUrl,
  voiceAudioUrl,
  findVoiceTool,
  pickDoubaoSpeaker,
  voiceMediaObjectKey,
  resolvePlayableVoiceUrl,
  generateAssetVoice,
} from '../lib/story/voice.js';
import { buildShotVideoItemFromParts } from '../lib/story/payload.js';

const LIBRARY = {
  data: {
    voices: [
      { pageId: 1, title: '温柔女声-青年', tags: ['女声', '青年'], voiceAssets: [{ url: 'https://cdn/x/1.mp3' }] },
      { pageId: 2, title: '温柔女声-青年_v2', tags: ['女声', '青年'], voiceAssets: [{ url: 'https://cdn/x/2.mp3' }] },
      { pageId: 3, title: '温柔女声-青年_v3', tags: ['女声', '青年'], voiceAssets: [{ url: 'https://cdn/x/3.mp3' }] },
      { pageId: 4, title: '沉稳男声-中年', tags: ['男声', '中年', '31to50岁'], voiceAssets: [{ url: 'https://cdn/x/4.mp3' }] },
      { pageId: 5, title: '苍老女声-中老年', tags: ['女声', '中老年女声'], voiceAssets: [{ url: 'https://cdn/x/5.mp3' }] },
      { pageId: 6, title: '无音频音色', tags: ['女声'], voiceAssets: [] },
      { pageId: 7, title: '冷艳女声-青年_v3', tags: ['女声', '青年', '18to30岁'], voiceAssets: [{ url: 'https://cdn/x/7.mp3' }] },
      { pageId: 8, title: '活泼女童_v3', tags: ['女声', '儿童', '5to10岁'], voiceAssets: [{ url: 'https://cdn/x/8.mp3' }] },
    ],
  },
};

const H3_SCHEMA = {
  model: { type: 'select' },
  prompt: { type: 'string', maxLength: 2000 },
  images: { type: 'images', maxFiles: 9 },
  image1: { type: 'image' },
  image2: { type: 'image' },
  audios: { type: 'audios', maxFiles: 3 },
  duration: { type: 'select', options: [{ value: 5 }, { value: 15 }] },
};

const SHOT_PROMPT = `【整体设定】
- 角色：(@徐牧·棍夫粗布短打造型 | 徐牧) 为 徐牧 作为角色参考图
- 角色：(@杀婆子·拐子堂主事老妇造型 | 杀婆子) 为 杀婆子 作为角色参考图

【分镜时序】
镜头 1（0-6s｜近景）
杀婆子面向徐牧，随即开口说，杀婆（冷笑试探）：{我都听说了。最近牧哥儿这性子，有点不对劲。}；徐牧只给前景肩背，闭嘴无口型。
镜头 2（6-15s｜近景）
徐牧面向杀婆子，随即开口说，徐牧（装怂拖延，嘴角敷衍）：{杀婆言重了。整个望州城都知道，我徐牧是个没胆的主。}

【负面提示词】
不出现未绑定人物；画面内只出现 3 个角色：徐牧、杀婆子、姜采薇。`;

function characters() {
  const assets = [
    {
      id: 'c-xumu',
      assetType: 'character',
      name: '徐牧',
      displayName: '徐牧',
      attributes: { gender: '男', age: '25岁', identity: '主角', voice: 'https://cdn/voice/xumu.mp3', voiceName: '沉稳男声-青年' },
    },
    {
      id: 'c-shapo',
      assetType: 'character',
      name: '杀婆子',
      displayName: '杀婆子',
      attributes: { gender: '女', age: '55岁', identity: '反派' },
    },
    {
      id: 'c-jiang',
      assetType: 'character',
      name: '姜采薇',
      displayName: '姜采薇',
      attributes: { gender: '女', age: '20岁', identity: '配角' },
    },
  ];
  return assets;
}

test('voice title version parsing prefers explicit _vN suffix', () => {
  assert.deepEqual(parseVoiceTitle('知性女声-中年_v3'), { title: '知性女声-中年_v3', base: '知性女声-中年', version: 3 });
  assert.deepEqual(parseVoiceTitle('温柔女声-青年'), { title: '温柔女声-青年', base: '温柔女声-青年', version: 0 });
  assert.equal(parseVoiceTitle('A-V12').version, 12);
});

test('library normalization derives gender, age bands and audio url', () => {
  const voices = normalizeVoiceLibrary(LIBRARY);
  assert.equal(voices.length, 8);
  const v3 = voices.find((voice) => voice.pageId === 3);
  assert.equal(v3.gender, '女');
  assert.deepEqual(v3.ageBands, ['青年']);
  assert.equal(v3.url, 'https://cdn/x/3.mp3');
  const old = voices.find((voice) => voice.pageId === 5);
  assert.deepEqual(old.ageBands.sort(), ['中年', '老年'].sort());
  assert.equal(voices.find((voice) => voice.pageId === 6).url, '');
});

test('same base keeps the newest version only', () => {
  const latest = latestVoiceVersions(normalizeVoiceLibrary(LIBRARY));
  const gentle = latest.filter((voice) => voice.base === '温柔女声-青年');
  assert.equal(gentle.length, 1);
  assert.equal(gentle[0].version, 3);
  assert.ok(latest.length < normalizeVoiceLibrary(LIBRARY).length);
});

test('candidates match gender/age as facts and still surface newest versions', () => {
  const voices = normalizeVoiceLibrary(LIBRARY);
  const female20 = voiceCandidatesForCharacter(voices, { gender: '女', age: '20岁' }, { limit: 3 });
  assert.ok(female20.length > 0);
  assert.ok(female20.every((candidate) => candidate.gender !== '男'), '男声不应排在女角色候选里');
  assert.equal(female20[0].title, '冷艳女声-青年_v3', '青年女角色应优先青年女声');
  assert.match(female20[0].reason, /性别匹配/);
  assert.ok(!female20.some((candidate) => candidate.title.includes('女童')), '儿童音色不应排进成年角色候选');

  const male40 = voiceCandidatesForCharacter(voices, { gender: '男', age: '40岁' }, { limit: 3 });
  assert.equal(male40[0].title, '沉稳男声-中年');
  assert.match(male40[0].reason, /年龄档接近/);

  assert.deepEqual(characterAgeBands('25-35岁'), ['青年', '中年']);
  assert.deepEqual(characterAgeBands('20岁'), ['青年']);
  assert.deepEqual(characterAgeBands('8岁'), ['儿童']);
  assert.deepEqual(characterAgeBands(''), []);
});

test('bound voice resolves into url / id / description modes', () => {
  assert.equal(resolveAssetVoice({ attributes: { voice: 'https://cdn/a.mp3', voiceName: '甲' } }).mode, 'audio_url');
  assert.equal(resolveAssetVoice({ attributes: { voice: 'kling-voice-778899' } }).mode, 'voice_id');
  assert.equal(resolveAssetVoice({ attributes: { voice: '低沉男中音，语速偏慢' } }).mode, 'description');
  assert.equal(resolveAssetVoice({ attributes: {} }), null);
});

test('speaker parsing skips the negative prompt section', () => {
  const speakers = parseShotSpeakers(SHOT_PROMPT, characters().map((asset) => ({
    assetId: asset.id,
    name: asset.displayName,
    assetName: asset.name,
    gender: asset.attributes.gender,
    age: asset.attributes.age,
    identity: asset.attributes.identity,
    role: '',
    personality: '',
    asset,
  })));
  assert.deepEqual(speakers.map((speaker) => speaker.character.name), ['杀婆子', '徐牧']);
});

test('short-name attribution picks the character whose name is closest, not the longest sharing the prefix', () => {
  const assets = [
    ...characters(),
    { id: 'c-gunfu', assetType: 'character', name: '杀婆手下棍夫', displayName: '杀婆手下棍夫', attributes: { gender: '男', age: '30岁' } },
  ];
  const searchable = assets.map((asset) => ({
    assetId: asset.id,
    name: asset.displayName,
    assetName: asset.name,
    gender: asset.attributes.gender,
    age: asset.attributes.age,
    identity: asset.attributes.identity,
    role: '',
    personality: '',
    asset,
  }));
  const prompt = '【场景锚点】\n杀婆手下棍夫站在杀婆子身后柴垛一侧。\n【分镜时序】\n杀婆子面向徐牧，随即开口说，杀婆（冷笑试探）：{我都听说了。}';
  const speakers = parseShotSpeakers(prompt, searchable);
  assert.deepEqual(speakers.map((speaker) => speaker.character.name), ['杀婆子']);
});

test('WebUI reference-tag speakers like 「(@变体 | 角色) 说：{台词}」 are recognized for voice injection', () => {
  const assets = [
    {
      id: 'c-linxia',
      assetType: 'character',
      name: '林夏',
      displayName: '林夏',
      attributes: { voice: 'https://gen.myreels.ai/public/wiki/10001248/files/assets/linxia.mp3', voiceName: '林夏音色' },
    },
  ];
  const prompt =
    '【整体设定】\n- 角色：(@深灰外套白内搭日常造型 | 林夏) 为 林夏 作为角色参考图\n' +
    '【分镜时序】\n镜头1（0—5秒｜(@深灰外套白内搭日常造型 | 林夏) 说：{你怎么回来了？}';
  const searchable = assets.map((asset) => ({
    assetId: asset.id,
    name: asset.name,
    assetName: asset.name,
    asset,
  }));
  const speakers = parseShotSpeakers(prompt, searchable);
  assert.deepEqual(speakers.map((speaker) => speaker.character.name), ['林夏']);
  const plan = planShotVoice({ prompt }, { assets, schema: H3_SCHEMA, prompt });
  assert.deepEqual(plan.audios, ['https://gen.myreels.ai/public/wiki/10001248/files/assets/linxia.mp3']);
  assert.equal(plan.promptBlock, '音频参考：林夏的台词配音使用<<<audio1>>>中的音色。');
});

test('shot voice plan injects bound audio urls, caps them and reports unbound speakers', () => {
  const plan = planShotVoice(
    { prompt: SHOT_PROMPT, durationSeconds: 15 },
    { assets: characters(), schema: H3_SCHEMA, prompt: SHOT_PROMPT },
  );
  assert.deepEqual(plan.audios, ['https://cdn/voice/xumu.mp3']);
  assert.equal(plan.promptBlock, '音频参考：徐牧的台词配音使用<<<audio1>>>中的音色。');
  assert.deepEqual(plan.facts.unbound, ['杀婆子']);
  assert.equal(plan.facts.promptSkipped, false);
});

test('multiple bound voices map each speaking character to its own <<<audioN>>> token (WebUI format)', () => {
  const assets = characters().map((asset) => ({
    ...asset,
    attributes: { ...asset.attributes, voice: `https://cdn/voice/${asset.id}.mp3`, voiceName: `${asset.name}音色` },
  }));
  const plan = planShotVoice({ prompt: SHOT_PROMPT }, { assets, schema: H3_SCHEMA, prompt: SHOT_PROMPT });
  assert.deepEqual(plan.audios, ['https://cdn/voice/c-shapo.mp3', 'https://cdn/voice/c-xumu.mp3']);
  assert.equal(
    plan.promptBlock,
    '音频参考：杀婆子的台词配音使用<<<audio1>>>中的音色。 音频参考：徐牧的台词配音使用<<<audio2>>>中的音色。',
  );
  assert.deepEqual(plan.facts.speakers, ['杀婆子', '徐牧']);
});

test('voice instruction names the character by asset name (WebUI characterName source)', () => {
  const assets = [
    { id: 'c-mu', assetType: 'character', name: '徐牧', displayName: '牧哥儿', attributes: { voice: 'https://cdn/voice/xumu.mp3' } },
  ];
  const prompt = '牧哥儿（低声）：{走吧。}';
  const plan = planShotVoice({ prompt }, { assets, schema: H3_SCHEMA, prompt });
  assert.equal(plan.promptBlock, '音频参考：徐牧的台词配音使用<<<audio1>>>中的音色。');
});

test('shot voice plan caps audios at schema maxFiles and reports the overflow', () => {
  const assets = characters().map((asset, index) => ({
    ...asset,
    attributes: { ...asset.attributes, voice: `https://cdn/voice/${index}.mp3`, voiceName: `音色${index}` },
  }));
  const plan = planShotVoice(
    { prompt: SHOT_PROMPT },
    { assets, schema: { ...H3_SCHEMA, audios: { maxFiles: 1 } }, prompt: SHOT_PROMPT },
  );
  assert.equal(plan.audios.length, 1);
  assert.deepEqual(plan.facts.capped, ['徐牧']);
  assert.equal(plan.promptBlock, '音频参考：杀婆子的台词配音使用<<<audio1>>>中的音色。');
  assert.doesNotMatch(plan.promptBlock, /<<<audio2>>>/);
});

test('shot voice plan drops the text block when the model prompt limit is tight', () => {
  const tight = { ...H3_SCHEMA, prompt: { type: 'string', maxLength: SHOT_PROMPT.length + 10 } };
  const plan = planShotVoice({ prompt: SHOT_PROMPT }, { assets: characters(), schema: tight, prompt: SHOT_PROMPT });
  assert.equal(plan.promptBlock, '');
  assert.deepEqual(plan.audios, ['https://cdn/voice/xumu.mp3'], '提示词放不下音色指令时，音频参数仍然照常注入');
  assert.equal(plan.facts.promptSkipped, true);
  assert.ok(plan.facts.overflow > 0);
});

test('description-mode voice becomes a text hint instead of an audio reference', () => {
  const assets = [
    { id: 'c1', assetType: 'character', name: '徐牧', displayName: '徐牧', attributes: { voice: '低哑中年男声', voiceName: '低哑男声' } },
  ];
  const plan = planShotVoice(
    { prompt: '徐牧（低声）：{走吧。}' },
    { assets, schema: H3_SCHEMA, prompt: '徐牧（低声）：{走吧。}' },
  );
  assert.deepEqual(plan.audios, []);
  assert.match(plan.promptBlock, /【音色】徐牧=低哑男声/);
  assert.equal(plan.facts.textOnly, 1);
});

test('video payload injects audios and keeps reference images off the first/last-frame fields', () => {
  const voiceBlock =
    '音频参考：徐牧的台词配音使用<<<audio1>>>中的音色。 音频参考：杀婆子的台词配音使用<<<audio2>>>中的音色。';
  const item = buildShotVideoItemFromParts(
    { id: 'shot-1' },
    '编译后的提示词',
    ['https://cdn/img/a.png', 'https://cdn/img/b.png'],
    { defaultAspect: '9:16', videoSchema: H3_SCHEMA },
    15,
    { audios: ['https://cdn/voice/xumu.mp3', 'https://cdn/voice/shapo.mp3'], promptBlock: voiceBlock },
  );
  assert.deepEqual(item.userInput.images, ['https://cdn/img/a.png', 'https://cdn/img/b.png']);
  assert.equal(item.userInput.image1, undefined, '参考图与首尾帧互斥，不应同时下发');
  assert.equal(item.userInput.image2, undefined);
  assert.deepEqual(item.userInput.audios, ['https://cdn/voice/xumu.mp3', 'https://cdn/voice/shapo.mp3']);
  assert.equal(item.userInput.prompt, `${voiceBlock}\n编译后的提示词`);
  assert.equal(item.finalParameters.targetType, 'shot_video');
});

test('video payload without a voice plan stays untouched', () => {
  const item = buildShotVideoItemFromParts(
    { id: 'shot-2' },
    '提示词',
    ['https://cdn/img/a.png'],
    { defaultAspect: '9:16', videoSchema: H3_SCHEMA },
    5,
  );
  assert.equal(item.userInput.audios, undefined);
  assert.equal(item.userInput.prompt, '提示词');
});

test('audios are skipped when the model has no audio field', () => {
  const schema = { prompt: { type: 'string' }, images: { type: 'images' }, duration: { type: 'select' } };
  const plan = planShotVoice({ prompt: SHOT_PROMPT }, { assets: characters(), schema, prompt: SHOT_PROMPT });
  assert.deepEqual(plan.audios, []);
  assert.equal(plan.facts.noAudioCapability, true);
  const item = buildShotVideoItemFromParts({ id: 'shot-3' }, 'x', [], { defaultAspect: '9:16', videoSchema: schema }, 5, plan);
  assert.equal(item.userInput.audios, undefined);
});

test('audios are skipped on first/last-frame-only models because the two inputs are exclusive', () => {
  const schema = { prompt: { type: 'string' }, image1: { type: 'image' }, image2: { type: 'image' }, audios: { type: 'audios', maxFiles: 3 } };
  const plan = planShotVoice({ prompt: SHOT_PROMPT }, { assets: characters(), schema, prompt: SHOT_PROMPT });
  assert.deepEqual(plan.audios, []);
  assert.equal(plan.facts.firstFrameOnly, true);
  assert.match(plan.promptBlock, /【音色】/);
});

test('voice gate covers characters that only appear as reference tags (no dialogue)', () => {
  const assets = characters();
  const shotWithTagOnly = { shotNo: 9, prompt: '【整体设定】\n- 场景：(@徐牧家院子·日间 | 徐牧家院子) 为 场景参考图\n- 角色：(@姜采薇·居家劳作造型 | 姜采薇) 为 角色参考图\n\n【分镜时序】\n姜采薇低头站着，一言不发。' };
  const present = charactersInShots([shotWithTagOnly], assets);
  assert.deepEqual(present.map((character) => character.name).sort(), ['姜采薇']);

  const gate = voiceGate({ shots: [shotWithTagOnly], assets });
  assert.equal(gate.blocked, true);
  assert.deepEqual(gate.unboundInShots, ['姜采薇']);
  assert.ok(gate.unboundAll.includes('杀婆子'), '项目里其它未绑定角色也要回报');
});

test('voice gate passes only when every character in the shots is bound', () => {
  const assets = characters().map((asset) => ({
    ...asset,
    attributes: { ...asset.attributes, voice: `https://cdn/${asset.id}.mp3`, voiceName: `${asset.name}音色` },
  }));
  const gate = voiceGate({ shots: [{ shotNo: 1, prompt: SHOT_PROMPT }], assets });
  assert.equal(gate.blocked, false);
  assert.deepEqual(gate.unboundInShots, []);
  assert.deepEqual(gate.unboundAll, []);
  assert.deepEqual(gate.referenced.sort(), ['杀婆子', '徐牧'].sort());
});

test('voice gate ignores characters that never appear in the shots', () => {
  const assets = [
    ...characters().map((asset) => ({
      ...asset,
      attributes: { ...asset.attributes, voice: `https://cdn/${asset.id}.mp3`, voiceName: `${asset.name}音色` },
    })),
    { id: 'c-unused', assetType: 'character', name: '未出场角色', displayName: '未出场角色', attributes: { gender: '男', age: '30岁' } },
  ];
  const gate = voiceGate({ shots: [{ shotNo: 1, prompt: SHOT_PROMPT }], assets });
  assert.equal(gate.blocked, false, '没出场的角色不阻塞');
  assert.deepEqual(gate.unboundInShots, []);
  assert.ok(gate.unboundAll.includes('未出场角色'), '仍然回报项目里其它未绑定角色');
});

test('characters sharing one voice file keep separate audio slots and tokens (WebUI alignment)', () => {
  const shared = 'https://cdn/voice/shared.mp3';
  const assets = characters().map((asset) => ({
    ...asset,
    attributes: { ...asset.attributes, voice: shared, voiceName: '共用音色' },
  }));
  const plan = planShotVoice({ prompt: SHOT_PROMPT }, { assets, schema: H3_SCHEMA, prompt: SHOT_PROMPT });
  const block =
    '音频参考：杀婆子的台词配音使用<<<audio1>>>中的音色。 音频参考：徐牧的台词配音使用<<<audio2>>>中的音色。';
  assert.deepEqual(plan.audios, [shared, shared], '同音色文件也不按值去重，保持角色↔audio 下标一一对应');
  assert.equal(plan.promptBlock, block);
  const item = buildShotVideoItemFromParts(
    { id: 'shot-shared' },
    '提示词',
    [],
    { defaultAspect: '9:16', videoSchema: H3_SCHEMA },
    15,
    plan,
  );
  assert.deepEqual(item.userInput.audios, [shared, shared]);
  assert.equal(item.userInput.prompt, `${block}\n提示词`);
});

test('audio url never leaks into the text hint when the model cannot take audio', () => {
  const schema = { prompt: { type: 'string' }, image1: { type: 'image' }, audios: { type: 'audios', maxFiles: 3 } };
  const assets = [
    { id: 'c1', assetType: 'character', name: '徐牧', displayName: '徐牧', attributes: { voice: 'https://cdn/voice/x.mp3' } },
  ];
  const plan = planShotVoice({ prompt: '徐牧（低声）：{走吧。}' }, { assets, schema, prompt: '徐牧（低声）：{走吧。}' });
  assert.deepEqual(plan.audios, []);
  assert.doesNotMatch(plan.promptBlock, /https?:\/\//);
  assert.deepEqual(plan.facts.unbound, []);
});

test('voice gate also catches characters referenced as (@name) without a pipe', () => {
  const gate = voiceGate({
    shots: [{ shotNo: 2, prompt: '(@姜采薇) 站在院中发呆。' }],
    assets: characters(),
  });
  assert.equal(gate.blocked, true);
  assert.deepEqual(gate.unboundInShots, ['姜采薇']);
});

test('personality/role traits steer candidates beyond gender and age', () => {
  const voices = normalizeVoiceLibrary({
    data: {
      voices: [
        { pageId: 21, title: '温柔女声-青年_v3', tags: ['女声', '青年', '温柔体贴'], voiceAssets: [{ url: 'https://cdn/21.mp3' }] },
        { pageId: 22, title: '冷艳女声-青年_v3', tags: ['女声', '青年', '冷艳高傲'], voiceAssets: [{ url: 'https://cdn/22.mp3' }] },
        { pageId: 23, title: '干练女声-中年_v3', tags: ['女声', '中年', '干练果断'], voiceAssets: [{ url: 'https://cdn/23.mp3' }] },
        { pageId: 24, title: '阴险男声-中年', tags: ['男声', '中年', '阴险狡诈'], voiceAssets: [{ url: 'https://cdn/24.mp3' }] },
        { pageId: 25, title: '阳光男声-青年_v3', tags: ['男声', '青年', '阳光开朗'], voiceAssets: [{ url: 'https://cdn/25.mp3' }] },
      ],
    },
  });

  const timid = voiceCandidatesForCharacter(voices, { gender: '女', age: '20岁', personality: '温顺怯懦，胆小怕事' }, { limit: 2 });
  assert.equal(timid[0].title, '温柔女声-青年_v3', '怯懦温顺应优先温柔音色');
  assert.match(timid[0].reason, /特质匹配（温柔/);

  const boss = voiceCandidatesForCharacter(voices, { gender: '女', age: '40岁', role: '拐子堂主事，掌事老妇，精明强势' }, { limit: 2 });
  assert.equal(boss[0].title, '干练女声-中年_v3', '掌事/强势应优先干练音色');
  assert.match(boss[0].reason, /特质匹配（干练/);

  const villain = voiceCandidatesForCharacter(voices, { gender: '男', age: '35岁', role: '打手，阴狠毒辣' }, { limit: 2 });
  assert.equal(villain[0].title, '阴险男声-中年', '阴狠打手应优先阴险音色');
});

test('trait words outside the voice library never break ranking', () => {
  const voices = normalizeVoiceLibrary({
    data: { voices: [{ pageId: 31, title: '普通男声-青年', tags: ['男声', '青年'], voiceAssets: [{ url: 'https://cdn/31.mp3' }] }] },
  });
  const candidates = voiceCandidatesForCharacter(voices, { gender: '男', age: '25岁', personality: '喜欢安静' }, { limit: 3 });
  assert.equal(candidates.length, 1);
  assert.doesNotMatch(candidates[0].reason, /特质匹配/);
});

test('voice traits are surfaced as facts for the agent', () => {
  const traits = voiceTraitsOf({
    name: '杀婆子',
    gender: '女',
    age: '50岁',
    identity: '反派',
    role: '拐子堂主事，阴狠精明',
    personality: '阴险狡诈',
  });
  assert.ok(traits.labels.includes('阴毒'));
  assert.ok(traits.labels.includes('干练') || traits.labels.includes('阴毒'));
  assert.ok(traits.tags.includes('阴险'));
});

test('憨厚 role maps to warm male voices, and comedic voices are demoted for serious characters', () => {
  const voices = normalizeVoiceLibrary({
    data: {
      voices: [
        { pageId: 41, title: '温柔男声-青年_v3', tags: ['男声', '青年', '温柔暖男'], voiceAssets: [{ url: 'https://cdn/41.mp3' }] },
        { pageId: 42, title: '搞笑男声', tags: ['男声', '搞笑', '滑稽搞笑'], voiceAssets: [{ url: 'https://cdn/42.mp3' }] },
        { pageId: 43, title: '阳光男声-青年_v3', tags: ['男声', '青年', '阳光开朗'], voiceAssets: [{ url: 'https://cdn/43.mp3' }] },
      ],
    },
  });
  const honest = voiceCandidatesForCharacter(voices, { gender: '男', age: '20岁', role: '憨厚老实的市井闲汉' }, { limit: 2 });
  assert.equal(honest[0].title, '温柔男声-青年_v3');

  const serious = voiceCandidatesForCharacter(voices, { gender: '男', age: '20岁', role: '沉默寡言的护卫' }, { limit: 3 });
  const comedyIndex = serious.findIndex((candidate) => candidate.title === '搞笑男声');
  assert.ok(comedyIndex === -1 || comedyIndex > 0, '严密角色不应把搞笑音色排第一');
});

test('occupation/identity traits cover non-modern and court roles', () => {
  const voices = normalizeVoiceLibrary({
    data: {
      voices: [
        { pageId: 51, title: '太监尖细', tags: ['男声', '不限', '太监', '尖细'], voiceAssets: [{ url: 'https://cdn/51.mp3' }] },
        { pageId: 52, title: '侍卫忠诚', tags: ['男声', '青年', '侍卫', '忠诚'], voiceAssets: [{ url: 'https://cdn/52.mp3' }] },
        { pageId: 53, title: '沉稳男声-中年_v3', tags: ['男声', '中年', '沉稳'], voiceAssets: [{ url: 'https://cdn/53.mp3' }] },
      ],
    },
  });
  const eunuch = voiceCandidatesForCharacter(voices, { gender: '男', age: '35岁', role: '宫里当差的老太监，谄媚' }, { limit: 1 });
  assert.equal(eunuch[0].title, '太监尖细');

  const guard = voiceCandidatesForCharacter(voices, { gender: '男', age: '22岁', occupation: '侍卫，忠心的护卫' }, { limit: 1 });
  assert.equal(guard[0].title, '侍卫忠诚');
});

test('narration voices are demoted for scene characters and boosted for narrators', () => {
  const voices = normalizeVoiceLibrary({
    data: {
      voices: [
        { pageId: 61, title: '播音腔男声_v3', tags: ['男声', '旁白', '央视播音', '正式'], voiceAssets: [{ url: 'https://cdn/61.mp3' }] },
        { pageId: 62, title: '成熟男声-青年_v3', tags: ['男声', '青年', '18to30岁', '沉稳'], voiceAssets: [{ url: 'https://cdn/62.mp3' }] },
      ],
    },
  });
  const engineer = voiceCandidatesForCharacter(voices, { gender: '男', age: '25岁', occupation: '现代土木工程师' }, { limit: 2 });
  assert.equal(engineer[0].title, '成熟男声-青年_v3', '工程师角色不该优先播音腔');

  const narrator = voiceCandidatesForCharacter(voices, { gender: '男', age: '30岁', role: '全片旁白，负责叙述' }, { limit: 2 });
  assert.equal(narrator[0].title, '播音腔男声_v3', '旁白角色应优先旁白音色');
});

test('50plus age tags map to the elderly band', () => {
  const voices = normalizeVoiceLibrary({
    data: { voices: [{ pageId: 71, title: '老年男声', tags: ['男声', '50plus岁'], voiceAssets: [{ url: 'https://cdn/71.mp3' }] }] },
  });
  assert.deepEqual(voices[0].ageBands, ['中年', '老年']);
});

test('a newer version without audio falls back to the newest version that has audio', () => {
  const voices = normalizeVoiceLibrary({
    data: {
      voices: [
        { pageId: 81, title: '温柔女声-青年_v3', tags: ['女声', '青年'], voiceAssets: [] },
        { pageId: 82, title: '温柔女声-青年', tags: ['女声', '青年'], voiceAssets: [{ url: 'https://cdn/82.mp3' }] },
      ],
    },
  });
  const latest = latestVoiceVersions(voices);
  assert.equal(latest.length, 1);
  assert.equal(latest[0].url, 'https://cdn/82.mp3');
});

test('user-uploaded voices use a freshly signed url instead of leaking the file id', () => {
  const assets = [
    { id: 'c-upload', assetType: 'character', name: '徐牧', displayName: '徐牧', attributes: { voiceFileId: 12345, voiceName: '我的音色' } },
  ];
  const withoutSign = planShotVoice({ prompt: '徐牧（低声）：{走吧。}' }, { assets, schema: H3_SCHEMA, prompt: '徐牧（低声）：{走吧。}' });
  assert.deepEqual(withoutSign.audios, []);
  assert.doesNotMatch(withoutSign.promptBlock, /story-user-file/);

  const signed = new Map([['c-upload', 'https://signed.example/voice.mp3']]);
  const withSign = planShotVoice({ prompt: '徐牧（低声）：{走吧。}' }, { assets, schema: H3_SCHEMA, prompt: '徐牧（低声）：{走吧。}', voiceUrls: signed });
  assert.deepEqual(withSign.audios, ['https://signed.example/voice.mp3']);

  const badSign = new Map([['c-upload', '/relative/voice.mp3']]);
  const withBadSign = planShotVoice({ prompt: '徐牧（低声）：{走吧。}' }, { assets, schema: H3_SCHEMA, prompt: '徐牧（低声）：{走吧。}', voiceUrls: badSign });
  assert.deepEqual(withBadSign.audios, [], '非 http(s) 地址不能占 audio 槽位，否则 token 与 audios 下标会错位');
  assert.doesNotMatch(withBadSign.promptBlock, /<<<audio\d+>>>/);
});

test('voice block is prepended at the top of the prompt (WebUI submission format)', () => {
  const block = '音频参考：徐牧的台词配音使用<<<audio1>>>中的音色。';
  const item = buildShotVideoItemFromParts(
    { id: 'shot-9' },
    '【分镜时序】\n徐牧开口：{走吧。}\n【负面提示词】\n不出字幕、不换脸',
    [],
    { defaultAspect: '9:16', videoSchema: H3_SCHEMA },
    5,
    { audios: [], promptBlock: block },
  );
  const prompt = String(item.userInput.prompt);
  assert.ok(prompt.startsWith(`${block}\n`), '音色指令必须在提示词最前面（与 WebUI 提交版一致）');
  assert.ok(prompt.indexOf(block) < prompt.indexOf('【分镜时序】'));
  assert.ok(prompt.endsWith('【负面提示词】\n不出字幕、不换脸'), '负面提示词仍留在正文末尾');
});

test('voice instruction follows the first-frame preface line (matches WebUI HappyWan submission example)', () => {
  const body =
    '首帧使用【<<<image1>>>】的画面，后续画面从该首帧开始延续运动\n' +
    '【整体设定】\n' +
    '- 角色：【<<<image2>>>】 为 林夏 作为角色参考图\n' +
    '【分镜时序】\n' +
    '林夏：{你怎么回来了？}';
  const assets = [
    {
      id: 'c-linxia',
      assetType: 'character',
      name: '林夏',
      displayName: '林夏',
      attributes: { voice: 'https://gen.myreels.ai/public/wiki/10001248/files/assets/voice.mp3', voiceName: '林夏音色' },
    },
  ];
  const schema = {
    prompt: { type: 'string', maxLength: 25000 },
    images: { type: 'images', maxFiles: 50 },
    audios: { type: 'audios', maxFiles: 10 },
    sound: { type: 'select', default: true },
    resolution: { type: 'select', default: '480P' },
    aspect_ratio: { type: 'select', default: '16:9' },
  };
  const plan = planShotVoice({ prompt: body }, { assets, schema, prompt: body });
  assert.equal(plan.promptBlock, '音频参考：林夏的台词配音使用<<<audio1>>>中的音色。');
  assert.deepEqual(plan.audios, ['https://gen.myreels.ai/public/wiki/10001248/files/assets/voice.mp3']);
  const item = buildShotVideoItemFromParts(
    { id: 'shot-linxia' },
    body,
    ['https://cdn/first-frame.png', 'https://cdn/linxia.png'],
    { defaultAspect: '16:9', videoSchema: schema },
    5,
    plan,
  );
  assert.equal(
    item.userInput.prompt,
    '首帧使用【<<<image1>>>】的画面，后续画面从该首帧开始延续运动\n' +
      '音频参考：林夏的台词配音使用<<<audio1>>>中的音色。\n' +
      '【整体设定】\n' +
      '- 角色：【<<<image2>>>】 为 林夏 作为角色参考图\n' +
      '【分镜时序】\n' +
      '林夏：{你怎么回来了？}',
  );
  assert.deepEqual(item.userInput.audios, ['https://gen.myreels.ai/public/wiki/10001248/files/assets/voice.mp3']);
  assert.equal(item.userInput.sound, true);
  assert.equal(item.userInput.resolution, '480P');
  assert.equal(item.userInput.aspect_ratio, '16:9');
  assert.equal(item.userInput.duration, 5);
});

test('stale auto voice instructions saved into a shot prompt are stripped before re-injecting (WebUI parity)', () => {
  const stale = '音频参考：周丽娜的台词配音使用<<<audio1>>>中的音色。 音频参考：民警甲的台词配音使用<<<audio2>>>中的音色。\n【整体设定】画风：摄影写实。';
  assert.equal(stripAutoVoiceReferenceInstructions(stale), '【整体设定】画风：摄影写实。');
  const legacy = '【周丽娜】声音参考<<<audio1>>>，口型与<<<audio1>>>同步\n角色走到警车旁。';
  assert.equal(stripAutoVoiceReferenceInstructions(legacy), '角色走到警车旁。');
  const plain = '【分镜时序】\n徐牧：{走吧。}';
  assert.equal(stripAutoVoiceReferenceInstructions(plain), plain, '没有旧自动指令的提示词原样保留（不做 trim/改写）');
});

test('webui uploaded voice (story-user-file:id) resolves to an audio file reference', () => {
  const resolved = resolveAssetVoice({ attributes: { voice: 'story-user-file:98765', voiceName: '我的音色' } });
  assert.equal(resolved.mode, 'audio_url');
  assert.equal(resolved.fileId, 98765);
  assert.equal(resolved.voice, '');
  assert.equal(resolved.voiceName, '我的音色');
});

test('elderly voices never outrank age-matching voices for a 35-year-old', () => {
  const voices = normalizeVoiceLibrary({
    data: {
      voices: [
        { pageId: 91, title: '沧桑男声-老年_v3', tags: ['男声', '老年', '50plus岁'], voiceAssets: [{ url: 'https://cdn/91.mp3' }] },
        { pageId: 92, title: '沧桑男声-中年_v3', tags: ['男声', '中年', '31to50岁'], voiceAssets: [{ url: 'https://cdn/92.mp3' }] },
        { pageId: 93, title: '阴险男声-反派', tags: ['男声', '阴险', '反派'], voiceAssets: [{ url: 'https://cdn/93.mp3' }] },
      ],
    },
  });
  const candidates = voiceCandidatesForCharacter(
    voices,
    { gender: '男', age: '25-35岁', role: '打手，凶悍粗横' },
    { limit: 3 },
  );
  const order = candidates.map((candidate) => candidate.title);
  assert.equal(order[0], '阴险男声-反派');
  assert.ok(order.indexOf('沧桑男声-中年_v3') < order.indexOf('沧桑男声-老年_v3'), '中年音色必须排在老年之前');
});

test('preview path points at the voice section of the asset preview page', () => {
  assert.equal(
    voicePreviewPath('99161595-90ce-46b2-a968-3989f517bb13'),
    '/plugins/myreels-studio/preview/99161595-90ce-46b2-a968-3989f517bb13/assets.html#voice',
  );
  assert.equal(voicePreviewPath('a/b'), '/plugins/myreels-studio/preview/a%2Fb/assets.html#voice');
});

test('private media urls are never passed to the player or the model unsigned', () => {
  assert.equal(isPrivateMediaUrl('https://image.myreels.ai/private/100081/upload_x.mp3'), true);
  assert.equal(isPrivateMediaUrl('https://image.myreels.tv/private/9/a.wav'), true);
  assert.equal(isPrivateMediaUrl('https://gen.myreels.ai/public/wiki/1/a.mp3'), false);
  // 私有地址即使存了 URL 也必须重新签名（fileId 或没有公有地址都不返回可直接用的 url）
  assert.equal(voiceAudioUrl({ mode: 'audio_url', voice: 'https://image.myreels.ai/private/100081/a.mp3', fileId: 0 }), '');
  assert.equal(voiceAudioUrl({ mode: 'audio_url', voice: 'https://image.myreels.ai/private/100081/a.mp3', fileId: 66072 }), '');
  assert.equal(voiceAudioUrl({ mode: 'audio_url', voice: 'https://gen.myreels.ai/public/wiki/1/a.mp3', fileId: 0 }), 'https://gen.myreels.ai/public/wiki/1/a.mp3');
});

test('voice tool picker prefers the project default audio model, then known working TTS', () => {
  const tools = [
    { id: 't-img', name: '图像', tags: ['t2i'], modelName: 'gpt-image' },
    { id: 't-audio-a', name: 'Inworld', tags: ['t2a'], modelName: 'inworld-voices-design' },
    { id: 't-audio-b', name: 'Doubao 3', tags: ['t2a'], modelName: 'seed-tts-3.0' },
  ];
  assert.equal(findVoiceTool(tools, {}).modelName, 'seed-tts-3.0');
  assert.equal(findVoiceTool(tools, { defaultVoiceModel: '在字面里不存在' }).modelName, 'seed-tts-3.0');
  assert.equal(findVoiceTool(tools, { defaultVoiceModel: 'inworld-voices-design' }).modelName, 'inworld-voices-design');
  assert.equal(findVoiceTool([{ id: 'x', tags: ['t2i'] }], {}), null);
  // 项目默认是“音频生成”模型（会生成音乐/音效）时，音色样本改用真正的 TTS 人声模型
  const withAudioGen = [
    { id: 't-audio-gen', tags: ['t2a'], modelName: 'seed-audio-1.0', userInputSchema: { prompt: { description: '时长由提示词控制，没有独立时长参数。请明确写出“总时长不超过 X 秒”' } } },
    { id: 't-audio-b', tags: ['t2a'], modelName: 'seed-tts-3.0' },
  ];
  assert.equal(findVoiceTool(withAudioGen, { defaultVoiceModel: 'seed-audio-1.0' }).modelName, 'seed-tts-3.0');
});

test('doubao speaker picker matches character gender and age', () => {
  const speakers = [
    { VoiceType: 'male_adult', Gender: '男', Age: '中年', Languages: [{ Language: 'zh-cn' }] },
    { VoiceType: 'female_child', Gender: '女', Age: '儿童', Languages: [{ Language: 'zh-cn' }] },
    { VoiceType: 'female_adult', Gender: '女', Age: '青年', Languages: [{ Language: 'zh-cn' }] },
    { VoiceType: 'en_only', Gender: '女', Age: '儿童', Languages: [{ Language: 'en-US' }] },
  ];
  assert.equal(pickDoubaoSpeaker(speakers, { gender: '女', age: '5岁' }).VoiceType, 'female_child');
  assert.equal(pickDoubaoSpeaker(speakers, { gender: '男', age: '40岁' }).VoiceType, 'male_adult');
  assert.equal(pickDoubaoSpeaker([], { gender: '女' }), null);
  const described = [
    { VoiceType: 'mature_male', Gender: '男', Age: '青年', Languages: [{ Language: 'zh-cn' }], Description: '声音磁性、成熟理性，做事有条理' },
    { VoiceType: 'neighbor_male', Gender: '男', Age: '青年', Languages: [{ Language: 'zh-cn' }], Description: '声线干净清爽、语气亲切，阳光开朗的少年音' },
  ];
  assert.equal(pickDoubaoSpeaker(described, { gender: '男', age: '20岁出头', personality: '老实木讷、话少' }).VoiceType, 'neighbor_male');
  // 年龄档优先于性格特质：40 岁温柔女角不能被“温柔”拉去选青年音色
  const agePriority = [
    { VoiceType: 'young_female', Gender: '女', Age: '青年', Languages: [{ Language: 'zh-cn' }], Description: '温柔治愈，邻家女孩' },
    { VoiceType: 'mid_female', Gender: '女', Age: '中年', Languages: [{ Language: 'zh-cn' }], Description: '沉稳大气' },
  ];
  assert.equal(pickDoubaoSpeaker(agePriority, { gender: '女', age: '40岁', personality: '温柔体贴' }).VoiceType, 'mid_female');
});

test('doubao speaker picker prefers Chinese voices over other languages', () => {
  const speakers = [
    { VoiceType: 'en_child_girl', Gender: '女', Age: '儿童', Languages: [{ Language: 'en-US' }] },
    { VoiceType: 'zh_young_female', Gender: '女', Age: '青年', Languages: [{ Language: 'zh-cn' }] },
  ];
  assert.equal(pickDoubaoSpeaker(speakers, { gender: '女', age: '5岁' }).VoiceType, 'zh_young_female');
  const noZh = speakers.filter((s) => s.VoiceType.startsWith('en_'));
  assert.equal(pickDoubaoSpeaker(noZh, { gender: '女', age: '5岁' }).VoiceType, 'en_child_girl');
});

test('性别写成“男性/女性”也按性别选音色', () => {
  const speakers = [
    { VoiceType: 'f', Gender: '女', Age: '青年', Description: '温柔亲切' },
    { VoiceType: 'm', Gender: '男', Age: '青年', Description: '沉稳' },
  ];
  assert.equal(pickDoubaoSpeaker(speakers, { gender: '男性', age: '20岁' }).VoiceType, 'm');
  assert.equal(pickDoubaoSpeaker([...speakers].reverse(), { gender: '女性', age: '20岁' }).VoiceType, 'f');
  assert.ok(pickDoubaoSpeaker(speakers, { gender: '男女皆有' }));
});

test('task result object keys fall back to the signed url path', () => {
  assert.equal(voiceMediaObjectKey({ s3Info: { r2_object_key: 'private/1/a.mp3' } }), 'private/1/a.mp3');
  assert.equal(
    voiceMediaObjectKey({ url: 'https://image.myreels.tv/private/1/audio_1_0.mp3?token=x' }),
    'private/1/audio_1_0.mp3',
  );
  assert.equal(voiceMediaObjectKey({ url: 'https://x/y.mp3' }), '');
  assert.equal(voiceMediaObjectKey(null), '');
});

test('playable voice url only returns public urls and flags missing files', async () => {
  assert.deepEqual(await resolvePlayableVoiceUrl('', '', null), { url: '', missing: false });
  assert.deepEqual(
    await resolvePlayableVoiceUrl('', '', { mode: 'audio_url', voice: 'https://gen.myreels.ai/public/wiki/1/a.mp3', fileId: 0 }),
    { url: 'https://gen.myreels.ai/public/wiki/1/a.mp3', missing: false },
  );
  assert.deepEqual(
    await resolvePlayableVoiceUrl('', '', { mode: 'description', voice: '低沉男声', fileId: 0 }),
    { url: '', missing: false },
  );
});

test('accept-language follows the requested library language', () => {
  assert.match(acceptLanguage('zh'), /^zh/);
  assert.match(acceptLanguage('ja'), /^ja/);
  assert.match(acceptLanguage('en'), /^en/);
  assert.match(acceptLanguage(''), /^zh/);
});

test('generateAssetVoice imports task audio into user-files when platform does not register it', async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  globalThis.fetch = async (url, options = {}) => {
    const target = String(url);
    const method = String(options.method || 'GET').toUpperCase();
    calls.push(`${method} ${target}`);
    if (target.endsWith('/api/v1/story-projects/proj-1/assets/generate-batch')) {
      return jsonResponse({ success: true, data: { items: [{ taskId: 'task-audio-1' }] } });
    }
    if (target.endsWith('/api/v1/tasks/task-audio-1')) {
      return jsonResponse({ success: true, data: {
        status: 'completed',
        resultUrls: [{ url: 'https://cdn.test/private/1/audio_1.mp3', s3Info: { r2_object_key: 'private/1/audio_1.mp3', file_type: 'audio/mpeg' }, mediaInfo: { duration: 6 } }],
      } });
    }
    if (target.includes('/api/v1/user-files?limit=100&file_type=audio')) return jsonResponse({ success: true, data: [] });
    if (target.includes('/api/v1/user-files?limit=50')) return jsonResponse({ success: true, data: [] });
    if (target === 'https://cdn.test/private/1/audio_1.mp3') return new Response(Buffer.from('fake-mp3-bytes'), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
    if (target.endsWith('/api/v1/user-files/upload')) return jsonResponse({ success: true, data: { uploadUrl: 'https://upload.test/put', objectKey: 'private/1/uploaded.mp3' }, objectKey: 'private/1/uploaded.mp3' });
    if (target === 'https://upload.test/put') return new Response('', { status: 200, headers: { etag: 'etag-1' } });
    if (target.endsWith('/api/v1/user-files/upload/confirm')) return jsonResponse({ success: true, data: { id: 777 } });
    if (target.endsWith('/api/v1/story-assets/asset-1/voice-binding')) return jsonResponse({ success: true });
    return jsonResponse({ success: false, message: `unexpected ${method} ${target}` }, 500);
  };
  try {
    const tools = [{ id: 'tool-audio', serviceId: 'svc-audio', tags: ['t2a'], modelName: 'seed-audio-1.0', slug: 'seed-audio-1.0' }];
    const result = await generateAssetVoice({
      base: 'https://api.test',
      token: 't',
      asset: { id: 'asset-1', name: '阿福', gender: '男', age: '25' },
      projectId: 'proj-1',
      metadata: { defaultVoiceModel: 'seed-audio-1.0' },
      tools,
      sampleText: '你好，我是阿福。',
      intervalMs: 1,
      maxRounds: 1,
    });
    assert.equal(result.ok, true);
    assert.equal(result.fileId, 777);
    assert.ok(calls.some((line) => line === 'POST https://api.test/api/v1/user-files/upload/confirm'));
    assert.ok(calls.some((line) => line === 'POST https://api.test/api/v1/story-assets/asset-1/voice-binding'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('generateAssetVoice restores role main image overwritten by audio task writeback', async () => {
  let currentAsset = {
    id: 'asset-1', name: '苏明漪', gender: '女', age: '25',
    referenceImageUrl: 'private/100081/image_old.png', referenceUserFileId: 69003,
    metadata: { taskId: 'old-task', custom: 'keep', resultFile: { url: 'private/100081/image_old.png' } },
  };
  let polluted = false;
  let putBody = null;
  let bindBody = null;
  const originalFetch = globalThis.fetch;
  const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  globalThis.fetch = async (url, options = {}) => {
    const target = String(url);
    const method = String(options.method || 'GET').toUpperCase();
    if (target.endsWith('/api/v1/story-projects/proj-1/assets/generate-batch')) {
      return jsonResponse({ success: true, data: { items: [{ taskId: 'task-audio-1' }] } });
    }
    if (target.endsWith('/api/v1/tasks/task-audio-1')) {
      if (!polluted) {
        polluted = true;
        currentAsset = {
          ...currentAsset,
          referenceImageUrl: 'https://image.myreels.tv/private/100081/audio_20261223135123882_0.mp3',
          referenceUserFileId: null,
          metadata: { editedBy: 'story_workbench', taskId: 'task-audio-1', resultFile: { url: 'https://image.myreels.tv/private/100081/audio_20261223135123882_0.mp3', s3Info: { file_type: 'audio/mpeg' } } },
        };
      }
      return jsonResponse({ success: true, data: { status: 'completed', resultUrls: [{ url: 'https://image.myreels.tv/private/100081/audio_20261223135123882_0.mp3', s3Info: { r2_object_key: 'private/100081/audio_20261223135123882_0.mp3', file_type: 'audio/mpeg' }, mediaInfo: { duration: 6 } }] } });
    }
    if (target.includes('/api/v1/user-files?limit=100&file_type=audio')) return jsonResponse({ success: true, data: [] });
    if (target.includes('/api/v1/user-files?limit=50')) return jsonResponse({ success: true, data: [] });
    if (target === 'https://image.myreels.tv/private/100081/audio_20261223135123882_0.mp3') return new Response(Buffer.from('fake-mp3'), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
    if (target.endsWith('/api/v1/user-files/upload')) return jsonResponse({ success: true, data: { uploadUrl: 'https://upload.test/put', objectKey: 'private/1/voice.mp3' }, objectKey: 'private/1/voice.mp3' });
    if (target === 'https://upload.test/put') return new Response('', { status: 200, headers: { etag: 'e1' } });
    if (target.endsWith('/api/v1/user-files/upload/confirm')) return jsonResponse({ success: true, data: { id: 700 } });
    if (target.endsWith('/api/v1/story-assets/asset-1') && method === 'GET') return jsonResponse({ success: true, data: currentAsset });
    if (target.endsWith('/api/v1/story-assets/asset-1') && method === 'PUT') {
      putBody = JSON.parse(String(options.body || '{}'));
      currentAsset = { ...currentAsset, referenceImageUrl: putBody.referenceImageUrl, referenceUserFileId: putBody.referenceUserFileId, metadata: putBody.metadata ?? currentAsset.metadata };
      return jsonResponse({ success: true, data: currentAsset });
    }
    if (target.endsWith('/api/v1/story-assets/asset-1/voice-binding')) {
      bindBody = JSON.parse(String(options.body || '{}'));
      return jsonResponse({ success: true });
    }
    return jsonResponse({ success: false, message: 'unexpected ' + method + ' ' + target }, 500);
  };
  try {
    const tools = [{ id: 'tool-audio', serviceId: 'svc-audio', tags: ['t2a'], modelName: 'seed-audio-1.0', slug: 'seed-audio-1.0' }];
    const result = await generateAssetVoice({
      base: 'https://api.test', token: 't', asset: { ...currentAsset }, projectId: 'proj-1',
      metadata: { defaultVoiceModel: 'seed-audio-1.0' }, tools, sampleText: '你好，我是苏明漪。', intervalMs: 1, maxRounds: 1,
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.mainImageRestored, true);
    assert.equal(bindBody?.voice, 'story-user-file:700');
    assert.equal(putBody?.referenceImageUrl, 'private/100081/image_old.png');
    assert.equal(putBody?.referenceUserFileId, 69003);
    assert.equal(putBody?.metadata?.taskId, 'old-task');
    assert.equal(putBody?.metadata?.custom, 'keep');
    assert.equal(putBody?.metadata?.resultFile?.url, 'private/100081/image_old.png');
    assert.equal(currentAsset.referenceImageUrl, 'private/100081/image_old.png');
    assert.equal(currentAsset.referenceUserFileId, 69003);
    assert.equal(currentAsset.attributes?.voice, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('generateAssetVoice falls back to reference-only PUT when metadata restore is rejected', async () => {
  let currentAsset = { id: 'asset-1', name: '苏明漪', gender: '女', age: '25', referenceImageUrl: 'private/100081/image_old.png', referenceUserFileId: 69003, metadata: { taskId: 'old-task' } };
  let polluted = false;
  const puts = [];
  const originalFetch = globalThis.fetch;
  const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  globalThis.fetch = async (url, options = {}) => {
    const target = String(url);
    const method = String(options.method || 'GET').toUpperCase();
    if (target.endsWith('/assets/generate-batch')) return jsonResponse({ success: true, data: { items: [{ taskId: 'task-audio-2' }] } });
    if (target.endsWith('/api/v1/tasks/task-audio-2')) {
      if (!polluted) {
        polluted = true;
        currentAsset = { ...currentAsset, referenceImageUrl: 'private/100081/audio_20261223135123882_0.mp3', referenceUserFileId: null, metadata: { taskId: 'task-audio-2' } };
      }
      return jsonResponse({ success: true, data: { status: 'completed', resultUrls: [{ url: 'https://cdn.test/private/100081/audio_20261223135123882_0.mp3', s3Info: { r2_object_key: 'private/100081/audio_20261223135123882_0.mp3', file_type: 'audio/mpeg' }, mediaInfo: { duration: 6 } }] } });
    }
    if (target.includes('/user-files?limit=100&file_type=audio')) return jsonResponse({ success: true, data: [] });
    if (target.includes('/user-files?limit=50')) return jsonResponse({ success: true, data: [] });
    if (target === 'https://cdn.test/private/100081/audio_20261223135123882_0.mp3') return new Response(Buffer.from('mp3'), { status: 200 });
    if (target.endsWith('/api/v1/user-files/upload')) return jsonResponse({ success: true, data: { uploadUrl: 'https://upload.test/put', objectKey: 'private/1/voice.mp3' }, objectKey: 'private/1/voice.mp3' });
    if (target === 'https://upload.test/put') return new Response('', { status: 200, headers: { etag: 'e1' } });
    if (target.endsWith('/api/v1/user-files/upload/confirm')) return jsonResponse({ success: true, data: { id: 701 } });
    if (target.endsWith('/api/v1/story-assets/asset-1') && method === 'GET') return jsonResponse({ success: true, data: currentAsset });
    if (target.endsWith('/api/v1/story-assets/asset-1') && method === 'PUT') {
      const body = JSON.parse(String(options.body || '{}'));
      puts.push(body);
      if (body.metadata) return jsonResponse({ success: false, message: 'metadata not allowed' }, 400);
      currentAsset = { ...currentAsset, referenceImageUrl: body.referenceImageUrl, referenceUserFileId: body.referenceUserFileId };
      return jsonResponse({ success: true, data: currentAsset });
    }
    if (target.endsWith('/api/v1/story-assets/asset-1/voice-binding')) return jsonResponse({ success: true });
    return jsonResponse({ success: false, message: 'unexpected ' + method + ' ' + target }, 500);
  };
  try {
    const tools = [{ id: 'tool-audio', serviceId: 'svc-audio', tags: ['t2a'], modelName: 'seed-audio-1.0', slug: 'seed-audio-1.0' }];
    const result = await generateAssetVoice({ base: 'https://api.test', token: 't', asset: { ...currentAsset }, projectId: 'proj-1', metadata: {}, tools, sampleText: '你好', intervalMs: 1, maxRounds: 1 });
    assert.equal(result.ok, true);
    assert.equal(result.mainImageRestored, true);
    assert.ok(puts.length >= 2);
    assert.equal(puts[0].referenceImageUrl, 'private/100081/image_old.png');
    assert.equal(puts[1].metadata, undefined);
    assert.equal(puts[1].referenceUserFileId, 69003);
    assert.equal(currentAsset.referenceImageUrl, 'private/100081/image_old.png');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('generateAssetVoice: legacy audio-polluted main is healed with an in-use costume image (never restores audio as main)', async () => {
  let currentAsset = {
    id: 'asset-1', name: '杀婆手下棍夫', gender: '男', age: '25-35岁',
    // 生成前主图就已经是旧 bug 写进去的音频
    referenceImageUrl: 'private/100081/audio_old_0.mp3', referenceUserFileId: null,
    metadata: { taskId: 'polluted-task', resultFile: { url: 'private/100081/audio_old_0.mp3' }, custom: 'keep' },
  };
  const variants = [
    { id: 'cand-1', variantType: 'asset_candidate', imageUrl: 'private/100081/audio_candidate.mp3', userFileId: null },
    { id: 'style-1', variantType: 'costume', name: '市井打手造型', imageUrl: 'private/100081/image_style.png', userFileId: 63247 },
  ];
  let polluted = false;
  const puts = [];
  let bindBody = null;
  const originalFetch = globalThis.fetch;
  const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  globalThis.fetch = async (url, options = {}) => {
    const target = String(url);
    const method = String(options.method || 'GET').toUpperCase();
    if (target.endsWith('/api/v1/story-projects/proj-1/assets/generate-batch')) return jsonResponse({ success: true, data: { items: [{ taskId: 'task-audio-3' }] } });
    if (target.endsWith('/api/v1/tasks/task-audio-3')) {
      if (!polluted) {
        polluted = true;
        currentAsset = { ...currentAsset, referenceImageUrl: 'https://image.myreels.tv/private/100081/audio_20261223151857438_0.mp3', referenceUserFileId: null };
      }
      return jsonResponse({ success: true, data: { status: 'completed', resultUrls: [{ url: 'https://cdn.test/private/100081/audio_20261223151857438_0.mp3', s3Info: { r2_object_key: 'private/100081/audio_20261223151857438_0.mp3', file_type: 'audio/mpeg' }, mediaInfo: { duration: 6 } }] } });
    }
    if (target.includes('/api/v1/user-files?limit=100&file_type=audio')) return jsonResponse({ success: true, data: [{ id: 801, r2_object_key: 'private/100081/audio_20261223151857438_0.mp3' }] });
    if (target.includes('/api/v1/user-files?limit=50')) return jsonResponse({ success: true, data: [] });
    if (target.includes('/api/v1/story-assets/asset-1/variants')) return jsonResponse({ success: true, data: { items: variants } });
    if (target.endsWith('/api/v1/story-assets/asset-1') && method === 'GET') return jsonResponse({ success: true, data: currentAsset });
    if (target.endsWith('/api/v1/story-assets/asset-1') && method === 'PUT') {
      const body = JSON.parse(String(options.body || '{}'));
      puts.push(body);
      currentAsset = { ...currentAsset, referenceImageUrl: body.referenceImageUrl, referenceUserFileId: body.referenceUserFileId, metadata: body.metadata ?? currentAsset.metadata };
      return jsonResponse({ success: true, data: currentAsset });
    }
    if (target.endsWith('/api/v1/story-assets/asset-1/voice-binding')) {
      bindBody = JSON.parse(String(options.body || '{}'));
      return jsonResponse({ success: true });
    }
    return jsonResponse({ success: false, message: 'unexpected ' + method + ' ' + target }, 500);
  };
  try {
    const tools = [{ id: 'tool-audio', serviceId: 'svc-audio', tags: ['t2a'], modelName: 'seed-audio-1.0', slug: 'seed-audio-1.0' }];
    const result = await generateAssetVoice({
      base: 'https://api.test', token: 't', asset: { ...currentAsset }, projectId: 'proj-1',
      metadata: { defaultVoiceModel: 'seed-audio-1.0' }, tools, sampleText: '你好，我是棍夫。', intervalMs: 1, maxRounds: 1,
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.mainImageRestored, true);
    assert.equal(puts.length, 1, '只写一次还原：主图应落到造型图，而不是先清空再写');
    assert.equal(puts[0].referenceImageUrl, 'private/100081/image_style.png', '应退回仍在用的造型图，而不是把音频写回主图');
    assert.equal(puts[0].referenceUserFileId, 63247);
    assert.equal(puts[0].metadata, undefined, '不再把被污染的旧 metadata 写回去');
    assert.equal(currentAsset.referenceImageUrl, 'private/100081/image_style.png');
    assert.equal(currentAsset.referenceUserFileId, 63247);
    assert.equal(bindBody?.voice, 'story-user-file:801');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('generateAssetVoice: empty main image before generation is healed with an in-use costume image as well', async () => {
  let currentAsset = { id: 'asset-1', name: '杀婆手下棍夫', gender: '男', age: '25-35岁', referenceImageUrl: null, referenceUserFileId: null, metadata: null };
  const variants = [
    { id: 'cand-1', variantType: 'variant_candidate', imageUrl: 'https://image.myreels.tv/private/100081/audio_candidate.mp3', userFileId: null },
    { id: 'style-1', variantType: 'costume', name: '市井打手造型', imageUrl: 'https://image.myreels.tv/private/100081/image_style.png', userFileId: 63247 },
  ];
  let polluted = false;
  const puts = [];
  let variantsRequested = 0;
  const originalFetch = globalThis.fetch;
  const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  globalThis.fetch = async (url, options = {}) => {
    const target = String(url);
    const method = String(options.method || 'GET').toUpperCase();
    if (target.endsWith('/api/v1/story-projects/proj-1/assets/generate-batch')) return jsonResponse({ success: true, data: { items: [{ taskId: 'task-audio-4' }] } });
    if (target.endsWith('/api/v1/tasks/task-audio-4')) {
      if (!polluted) {
        polluted = true;
        currentAsset = { ...currentAsset, referenceImageUrl: 'https://image.myreels.tv/private/100081/audio_20261223151857438_0.mp3', referenceUserFileId: null };
      }
      return jsonResponse({ success: true, data: { status: 'completed', resultUrls: [{ url: 'https://cdn.test/private/100081/audio_20261223151857438_0.mp3', s3Info: { r2_object_key: 'private/100081/audio_20261223151857438_0.mp3', file_type: 'audio/mpeg' }, mediaInfo: { duration: 6 } }] } });
    }
    if (target.includes('/api/v1/user-files?limit=100&file_type=audio')) return jsonResponse({ success: true, data: [{ id: 802, r2_object_key: 'private/100081/audio_20261223151857438_0.mp3' }] });
    if (target.includes('/api/v1/user-files?limit=50')) return jsonResponse({ success: true, data: [] });
    if (target.includes('/api/v1/story-assets/asset-1/variants')) { variantsRequested += 1; return jsonResponse({ success: true, data: { items: variants } }); }
    if (target.endsWith('/api/v1/story-assets/asset-1') && method === 'GET') return jsonResponse({ success: true, data: currentAsset });
    if (target.endsWith('/api/v1/story-assets/asset-1') && method === 'PUT') {
      const body = JSON.parse(String(options.body || '{}'));
      puts.push(body);
      currentAsset = { ...currentAsset, referenceImageUrl: body.referenceImageUrl, referenceUserFileId: body.referenceUserFileId, metadata: body.metadata ?? currentAsset.metadata };
      return jsonResponse({ success: true, data: currentAsset });
    }
    if (target.endsWith('/api/v1/story-assets/asset-1/voice-binding')) return jsonResponse({ success: true });
    return jsonResponse({ success: false, message: 'unexpected ' + method + ' ' + target }, 500);
  };
  try {
    const tools = [{ id: 'tool-audio', serviceId: 'svc-audio', tags: ['t2a'], modelName: 'seed-audio-1.0', slug: 'seed-audio-1.0' }];
    const result = await generateAssetVoice({
      base: 'https://api.test', token: 't', asset: { ...currentAsset }, projectId: 'proj-1',
      metadata: { defaultVoiceModel: 'seed-audio-1.0' }, tools, sampleText: '你好，我是棍夫。', intervalMs: 1, maxRounds: 1,
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.mainImageRestored, true);
    assert.ok(variantsRequested >= 1, '主图为空时应尝试从造型图兜底');
    assert.equal(puts.length, 1);
    assert.equal(puts[0].referenceImageUrl, 'private/100081/image_style.png');
    assert.equal(puts[0].referenceUserFileId, 63247);
    assert.equal(currentAsset.referenceImageUrl, 'private/100081/image_style.png');
    assert.equal(currentAsset.referenceUserFileId, 63247);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

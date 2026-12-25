import test from 'node:test';
import assert from 'node:assert/strict';
import { buildVersionSwitchPatch, summarizeVersion } from '../lib/canvas/actions/versions.js';
import { buildUploadElement, videoPreviewDisplaySize, probeLocalVideo, normalizeUploadUrl } from '../lib/canvas/actions/upload.js';
import { TYPE_DEFAULTS, computeTextNodeSize, computeGroupFrame, computeMoveUpdates } from '../lib/canvas/actions/write.js';
import {
  buildStoryShotElement, buildStoryAssetElement, storyWorkbenchContextOf, canonicalJson,
  resolveStoryCardSize, STORY_CARD_DEFAULT_SIZE, buildNativeStoryWallCard,
  NATIVE_STORY_CARD_STYLE, wrapNativeStoryDescription,
} from '../lib/canvas/actions/sync-story.js';
import { help } from '../lib/canvas/actions/meta.js';
import { toolSummary } from '../lib/canvas/actions/read.js';
import { mimeTypeOf, elementTypeOfMime, safeFileName } from '../lib/canvas/client/user-files-api.js';
import { CODES } from '../lib/canvas/core/errors.js';
import { computeLayout } from '../lib/canvas/core/layout.js';
import { computeStoryShotCardSize } from '../lib/canvas/actions/sync-story.js';

test('buildVersionSwitchPatch: 切换 active 同步顶层字段并删除缺失字段', () => {
  const el = {
    id: 'el-1', type: 'image',
    activeImageVersionId: 'v2', src: 'https://old', fileId: 1, size: { width: 10, height: 10 }, generator: { kind: 'image' }, taskId: 't1',
    imageVersions: [
      { id: 'v1', src: 'https://v1', fileId: 11, fileName: '1.png', size: { width: 512, height: 512 }, resultFilesReady: true, generator: { a: 1 }, createdAt: 1 },
      { id: 'v2', src: 'https://v2', size: { width: 256, height: 256 }, resultFilesReady: true, taskId: 't1', createdAt: 2 },
    ],
  };
  const r = buildVersionSwitchPatch(el, 'v1');
  assert.equal(r.patch.activeImageVersionId, 'v1');
  assert.equal(r.patch.src, 'https://v1');
  assert.equal(r.patch.fileId, 11);
  assert.equal(r.patch.fileName, '1.png');
  assert.deepEqual(r.patch.size, { width: 512, height: 512 });
  assert.equal(r.patch.resultFilesReady, true);
  assert.deepEqual(r.patch.generator, { a: 1 });
  assert.ok(r.deleteKeys.includes('taskId'));
  assert.equal(r.deleteKeys.includes('fileId'), false);
  assert.equal(r.patch.imageVersions.length, 2);
  // switch back to a version without fileId -> taskId restored, fileId deleted
  const r2 = buildVersionSwitchPatch(el, 'v2');
  assert.equal(r2.patch.taskId, 't1');
  assert.ok(r2.deleteKeys.includes('fileId'));
  assert.ok(r2.deleteKeys.includes('fileName'));
  assert.equal(r2.patch.resultFilesReady, true);
  // unknown version
  assert.throws(() => buildVersionSwitchPatch(el, 'nope'), (e) => e.code === CODES.NOT_FOUND);
  // summary flags active
  assert.equal(summarizeVersion(el.imageVersions[1], 'v1').active, false);
  assert.equal(summarizeVersion(el.imageVersions[0], 'v1').active, true);
});

test('mime 推断与上传元素构造', () => {
  assert.equal(mimeTypeOf('a.PNG'), 'image/png');
  assert.equal(mimeTypeOf('a.mp4'), 'video/mp4');
  assert.equal(mimeTypeOf('a.mp3'), 'audio/mpeg');
  assert.equal(mimeTypeOf('a.unknown'), 'application/octet-stream');
  assert.equal(elementTypeOfMime('image/png'), 'image');
  assert.equal(elementTypeOfMime('video/mp4'), 'video');
  assert.equal(elementTypeOfMime('audio/wav'), 'audio');
  assert.equal(elementTypeOfMime('application/octet-stream'), '');
  assert.equal(safeFileName('a/b\\c:d?.png'), 'a_b_c_d_.png');
  const el = buildUploadElement({ fileId: 9, url: 'https://x/a.png', fileName: 'a.png', type: 'image', mime: 'image/png', x: 10, y: 20, zIndex: 7 });
  assert.equal(el.type, 'image');
  assert.equal(el.fileId, 9);
  assert.equal(el.src, 'https://x/a.png');
  assert.deepEqual(el.position, { x: 10, y: 20 });
  assert.deepEqual(el.size, { width: 512, height: 512 });
  assert.equal(el.zIndex, 7);
  assert.equal(el.mediaMimeType, 'image/png');
  // 竖屏视频容器应按真实分辨率保持比例（对齐 WebUI getImagePreviewDisplaySize：长边 960，竖屏短边≤540）
  assert.deepEqual(videoPreviewDisplaySize(480, 854), { width: 540, height: 960 });
  assert.deepEqual(videoPreviewDisplaySize(1920, 1080), { width: 960, height: 540 });
  assert.deepEqual(videoPreviewDisplaySize(1080, 1920), { width: 540, height: 960 });
  assert.equal(videoPreviewDisplaySize(0, 100), null);
  assert.equal(probeLocalVideo('Z:\\definitely-missing-video.mp4'), null);
  const videoEl = buildUploadElement({ fileId: 10, url: 'https://x/v.mp4', fileName: 'v.mp4', type: 'video', mime: 'video/mp4', x: 1, y: 2, zIndex: 3, width: 540, height: 960, extra: { originalWidth: 480, originalHeight: 854, duration: 28.041667, mediaSize: 1234 } });
  assert.deepEqual(videoEl.size, { width: 540, height: 960 });
  assert.equal(videoEl.originalWidth, 480);
  assert.equal(videoEl.originalHeight, 854);
  assert.equal(videoEl.duration, 28.041667);
  assert.equal(videoEl.mediaSize, 1234);
  // 上传确认接口在 .tv 站点也可能返回 image.myreels.ai，节点 src 必须归一到当前站点媒体域
  assert.equal(normalizeUploadUrl('https://image.myreels.ai/private/100081/a.mp4', 'https://api.myreels.tv'), 'https://image.myreels.tv/private/100081/a.mp4');
  assert.equal(normalizeUploadUrl('https://image.myreels.tv/private/100081/a.mp4?x=1', 'https://api.myreels.ai'), 'https://image.myreels.ai/private/100081/a.mp4?x=1');
  assert.equal(normalizeUploadUrl('https://cdn.example.com/a.mp4', 'https://api.myreels.tv'), 'https://cdn.example.com/a.mp4');
  assert.equal(normalizeUploadUrl('', 'https://api.myreels.tv'), '');
});

test('story-shot 节点结构与 WebUI 同构；story-asset 字段齐全', () => {
  const swc = storyWorkbenchContextOf({ storyProjectId: 'p1', episodeId: 'e1', menu: 'shots', shotId: 's1' });
  assert.equal(swc.source, 'story_workbench');
  assert.equal(swc.shotId, 's1');
  const shot = buildStoryShotElement({ shotId: 's1', shotNo: 1, label: '4-1 杀婆上门', description: 'desc', storyProjectId: 'p1', episodeId: 'e1', zIndex: 5 });
  assert.equal(shot.type, 'story-shot');
  assert.equal(shot.storyShot.shotId, 's1');
  assert.equal(shot.storyShot.shotNo, 1);
  assert.equal(shot.storyShot.storyProjectId, 'p1');
  assert.equal(shot.storyShot.episodeId, 'e1');
  assert.equal(shot.fileName, '4-1 杀婆上门');
  assert.equal(shot.generator.kind, 'video');
  assert.equal(shot.fileMetadata.storyReference.source, 'story_workbench_shot_drag');
  assert.equal(shot.fileMetadata.storyReference.shotId, 's1');
  assert.equal(shot.fileMetadata.storyReference.assetType, 'shot');
  assert.equal(shot.position.x, 0);

  const asset = buildStoryAssetElement({ assetId: 'a1', assetType: 'character', variantType: '默认造型', label: '徐牧', description: 'd', referenceIds: [1, 2], storyProjectId: 'p1', episodeId: 'e1', zIndex: 3 });
  assert.equal(asset.type, 'story-asset');
  assert.equal(asset.storyAsset.assetId, 'a1');
  assert.equal(asset.storyAsset.assetType, 'character');
  assert.equal(asset.storyAsset.referenceIds.length, 2);
  assert.equal(asset.fileMetadata.storyReference.source, 'story_workbench_asset_drag');
  assert.equal(asset.generator.kind, 'image');
});

test('故事台卡片尺寸：默认与 WebUI 一致 640×400；旧的 360×240 过小尺寸自动升级，用户改大的尺寸保留', () => {
  assert.deepEqual({ ...STORY_CARD_DEFAULT_SIZE }, { width: 640, height: 400 });
  // builders use the WebUI default size (title 26px at y=20 + description 16px at y=50 needs 640 width to keep the title on one line)
  const shot = buildStoryShotElement({ shotId: 's1', shotNo: 1, label: '杀婆上门·卖妻逼问', description: 'd', storyProjectId: 'p1', episodeId: 'e1', zIndex: 1 });
  assert.deepEqual(shot.size, { width: 640, height: 400 });
  const asset = buildStoryAssetElement({ assetId: 'a1', assetType: 'character', label: '徐牧', storyProjectId: 'p1', episodeId: 'e1', zIndex: 1 });
  assert.deepEqual(asset.size, { width: 640, height: 400 });
  // legacy small sizes (our old 360×240 sync default / 480×270 add default) → upgraded
  assert.deepEqual(resolveStoryCardSize({ width: 360, height: 240 }), { width: 640, height: 400 });
  assert.deepEqual(resolveStoryCardSize({ width: 480, height: 270 }), { width: 640, height: 400 });
  assert.deepEqual(resolveStoryCardSize({ width: 560, height: 300 }), { width: 640, height: 400 });
  assert.deepEqual(resolveStoryCardSize(undefined), { width: 640, height: 400 });
  assert.deepEqual(resolveStoryCardSize(null), { width: 640, height: 400 });
  // default & user-enlarged sizes are kept (never shrink)
  assert.deepEqual(resolveStoryCardSize({ width: 640, height: 400 }), { width: 640, height: 400 });
  assert.deepEqual(resolveStoryCardSize({ width: 900, height: 520 }), { width: 900, height: 520 });
  // write.js add default for story types is also 640×400 (kept in sync with the WebUI card size)
  assert.deepEqual(TYPE_DEFAULTS['story-shot'], { width: 640, height: 400 });
  assert.deepEqual(TYPE_DEFAULTS['story-asset'], { width: 640, height: 400 });
});

test('canonicalJson: 键顺序无关，用于 sync_story 幂等比较', () => {
  assert.equal(canonicalJson({ a: 1, b: { c: 2, d: [1, { y: 2, x: 3 }] } }), canonicalJson({ b: { d: [1, { x: 3, y: 2 }], c: 2 }, a: 1 }));
  assert.notEqual(canonicalJson({ a: 1, b: 2 }), canonicalJson({ a: 1, b: 3 }));
  assert.equal(canonicalJson({ a: 1, b: undefined }), canonicalJson({ a: 1 }));
});

test('help: 返回给用户看的能力分组、示例与规则，data.text 可直接展示', async () => {
  const h = await help({});
  assert.equal(h.title, 'MyReels 画布能做什么');
  assert.ok(h.groups.length >= 5);
  assert.ok(h.groups.some((g) => /生成/.test(g.name) && g.examples.some((e) => /模型|生成/.test(e))));
  assert.ok(h.limits.some((l) => /点数/.test(l)));
  assert.ok(h.notAvailable.length >= 3);
  assert.ok(h.text.includes('我在画布上可以帮你做这些事'));
  assert.ok(h.text.includes('使用规则'));
  assert.ok(h.text.includes('暂时还做不到'));
  assert.ok(h.examples.length >= 8);
  // 面向用户的能力介绍只讲可操作能力/效果/规则，不暴露内部功能与实现术语
  assert.ok(!/子账号|权限控制|登录 token|实时通道|REST|refs|elementId|toolId|inputs\.lighting|doctor|jobs|schema|代码保留/.test(h.text));
  assert.equal(h.groups.some((g) => /检查|排查/.test(g.name)), false);
  assert.ok(h.notAvailable.includes('视频故事分析与视频故事生成（暂不提供）'));
});

test('computeTextNodeSize: 按 WebUI 5× 基准坐标计算文字节点尺寸，避免文字被裁切', () => {
  assert.deepEqual(computeTextNodeSize({ text: '商品海报', fontSize: 18 }), { width: 400, height: 140 });
  assert.deepEqual(computeTextNodeSize({ text: '商品海报', fontSize: 28 }), { width: 600, height: 210 });
  assert.deepEqual(computeTextNodeSize({ text: '第一行\n第二行', fontSize: 20 }), { width: 340, height: 270 });
  // 长文本最多 1800 宽，超出后自动换行并增加高度
  assert.deepEqual(computeTextNodeSize({ text: '中'.repeat(40), fontSize: 20 }), { width: 1800, height: 390 });
  // 只有 richTextHtml 时从 HTML 文本估算
  assert.deepEqual(computeTextNodeSize({ richTextHtml: '<p><strong>商品海报</strong></p>', fontSize: 28 }), { width: 600, height: 210 });
  // 空内容给最小可用尺寸
  assert.equal(computeTextNodeSize({ text: '', fontSize: 20 }).width, 100);
});

test('computeGroupFrame: 按 WebUI 规则取子元素绝对包围盒 + 28px 内边距，最小 320×220', () => {
  const a = { id: 'a', type: 'image', position: { x: -156, y: 13296 }, size: { width: 512, height: 512 } };
  const b = { id: 'b', type: 'image', position: { x: 1244, y: 13732 }, size: { width: 512, height: 288 } };
  assert.deepEqual(computeGroupFrame([a, b]), {
    position: { x: -184, y: 13268 },
    size: { width: 1968, height: 780 },
  });
  const small1 = { id: 's1', type: 'image', position: { x: 0, y: 0 }, size: { width: 50, height: 50 } };
  const small2 = { id: 's2', type: 'image', position: { x: 50, y: 0 }, size: { width: 50, height: 50 } };
  assert.deepEqual(computeGroupFrame([small1, small2]), {
    position: { x: -28, y: -28 },
    size: { width: 320, height: 220 },
  });
});

test('computeMoveUpdates: 移动分组时同步平移子元素/孙元素（绝对坐标），不重复更新', () => {
  const elements = [
    { id: 'g', type: 'group', position: { x: -184, y: 13268 }, size: { width: 1968, height: 780 } },
    { id: 'a', type: 'image', parentGroupId: 'g', position: { x: -156, y: 13296 }, size: { width: 512, height: 512 } },
    { id: 'sub', type: 'group', parentGroupId: 'g', position: { x: 100, y: 100 }, size: { width: 100, height: 100 } },
    { id: 'b', type: 'image', parentGroupId: 'sub', position: { x: 150, y: 150 }, size: { width: 50, height: 50 } },
    { id: 'other', type: 'image', position: { x: 0, y: 0 }, size: { width: 10, height: 10 } },
    { id: 'conn', type: 'connector', parentGroupId: 'g', position: { x: 1, y: 2 }, size: { width: 0, height: 0 } },
  ];
  const u = computeMoveUpdates(elements, ['g'], { dx: 20, dy: -30 });
  const byId = Object.fromEntries(u.map((x) => [x.elementId, x.position]));
  assert.deepEqual(byId.g, { x: -164, y: 13238 });
  assert.deepEqual(byId.a, { x: -136, y: 13266 });
  assert.deepEqual(byId.sub, { x: 120, y: 70 });
  assert.deepEqual(byId.b, { x: 170, y: 120 });
  assert.equal(byId.other, undefined);
  assert.equal(u.length, 4);
  // 使用绝对目标坐标移动 group 时：子元素跟随 group 的位移量，而不是各自跳到目标坐标
  const uxy = computeMoveUpdates(elements, ['g'], { x: -104, y: 13468 });
  const byIdXY = Object.fromEntries(uxy.map((x) => [x.elementId, x.position]));
  assert.deepEqual(byIdXY.g, { x: -104, y: 13468 });
  assert.deepEqual(byIdXY.a, { x: -76, y: 13496 });
  assert.deepEqual(byIdXY.sub, { x: 180, y: 300 });
  assert.deepEqual(byIdXY.b, { x: 230, y: 350 });
});

test('computeLayout auto: 按真实尺寸/分组有效包围盒排版，字幕保留 1200×800 并自动换行', () => {
  const elements = [
    { id: 'img1', type: 'image', position: { x: 1000, y: 1000 }, size: { width: 512, height: 512 } },
    { id: 'img2', type: 'image', position: { x: 0, y: 1100 }, size: { width: 360, height: 640 } },
    { id: 'sub', type: 'subtitle', position: { x: 2010, y: 1000 }, size: { width: 400, height: 80 } },
    { id: 'g', type: 'group', position: { x: 3000, y: 1000 }, size: { width: 700, height: 700 }, groupPadding: 28 },
    { id: 'gc', type: 'image', parentGroupId: 'g', position: { x: 3028, y: 1028 }, size: { width: 512, height: 512 } },
    { id: 'txt', type: 'text', parentGroupId: 'g', position: { x: 3100, y: 1100 }, size: { width: 200, height: 60 } },
    // 连接线由端点派生坐标，即使 parentGroupId 指向组也不参与组包围盒
    { id: 'conn', type: 'connector', parentGroupId: 'g', position: { x: -5000, y: -5000 }, size: { width: 0, height: 0 } },
  ];
  const updates = computeLayout(elements, { mode: 'auto' });
  assert.deepEqual(updates.map((u) => u.elementId), ['img1', 'sub', 'g', 'img2']);
  const m = Object.fromEntries(updates.map((u) => [u.elementId, u.position]));
  assert.deepEqual(m.img1, { x: 0, y: 996 });
  // 字幕实际占 1200×800：img1(512) 后放不下，换到第二行；group 也因字幕 800 高换到第三行
  assert.equal(m.sub.x, 0);
  assert.ok(m.sub.y > m.img1.y + 512);
  assert.equal(m.g.x, 0);
  assert.ok(m.g.y > m.sub.y + 800);
  assert.ok(m.img2.x > m.g.x + 700);
  assert.equal(m.gc, undefined);
  assert.equal(m.txt, undefined);
});

test('computeLayout auto + viewportBounds: 按视口宽高比选择列数并生成紧凑网格', () => {
  const elements = Array.from({ length: 6 }, (_, i) => ({
    id: `im${i}`, type: 'image', position: { x: 2000 + i * 37, y: 3000 + i * 53 }, size: { width: 256, height: 256 },
  }));
  const updates = computeLayout(elements, {
    mode: 'auto',
    viewportBounds: { minX: 0, minY: 0, maxX: 1600, maxY: 1000 },
    gapX: 160, gapY: 120, gridSize: 12,
  });
  const m = Object.fromEntries(updates.map((u) => [u.elementId, u.position]));
  // 3 列 × 2 行（1088×632，最贴近 1600×1000 视口比例且不溢出）
  assert.deepEqual(m.im0, { x: 0, y: 0 });
  assert.deepEqual(m.im1, { x: 420, y: 0 });
  assert.deepEqual(m.im2, { x: 828, y: 0 });
  assert.deepEqual(m.im3, { x: 0, y: 372 });
  assert.deepEqual(m.im4, { x: 420, y: 372 });
  assert.deepEqual(m.im5, { x: 828, y: 372 });
});

test('computeLayout auto + columns: 指定列数时严格按 N 列网格（行优先）排布', () => {
  const elements = Array.from({ length: 7 }, (_, i) => ({
    id: `p${i}`, type: 'image', position: { x: 100 + i * 13, y: 200 + i * 17 }, size: { width: 100, height: 80 },
  }));
  const updates = computeLayout(elements, {
    mode: 'auto', columns: 3,
    viewportBounds: { minX: 0, minY: 0, maxX: 1000, maxY: 1000 },
    gapX: 100, gapY: 100, gridSize: 1,
  });
  const m = Object.fromEntries(updates.map((u) => [u.elementId, u.position]));
  assert.deepEqual(m.p0, { x: 0, y: 0 });
  assert.deepEqual(m.p1, { x: 200, y: 0 });
  assert.deepEqual(m.p2, { x: 400, y: 0 });
  assert.deepEqual(m.p3, { x: 0, y: 180 });
  assert.deepEqual(m.p4, { x: 200, y: 180 });
  assert.deepEqual(m.p5, { x: 400, y: 180 });
  assert.deepEqual(m.p6, { x: 0, y: 360 });
});

test('computeLayout auto + prioritizeTypes: 图片/分组优先占据网格前面的行', () => {
  const elements = [
    { id: 'txt', type: 'text', position: { x: 0, y: 0 }, size: { width: 100, height: 60 } },
    { id: 'img1', type: 'image', position: { x: 200, y: 300 }, size: { width: 100, height: 80 } },
    { id: 'img2', type: 'image', position: { x: 300, y: 400 }, size: { width: 100, height: 80 } },
    { id: 'grp', type: 'group', position: { x: 500, y: 600 }, size: { width: 100, height: 80 } },
  ];
  const updates = computeLayout(elements, {
    mode: 'auto', columns: 2, prioritizeTypes: ['image', 'group'],
    viewportBounds: { minX: 0, minY: 0, maxX: 1000, maxY: 1000 }, gapX: 100, gapY: 100, gridSize: 1,
  });
  const m = Object.fromEntries(updates.map((u) => [u.elementId, u.position]));
  assert.deepEqual(m.img1, { x: 0, y: 0 });
  assert.deepEqual(m.img2, { x: 200, y: 0 });
  assert.deepEqual(m.grp, { x: 0, y: 180 });
  assert.deepEqual(m.txt, { x: 200, y: 180 });
});

test('computeStoryShotCardSize: 按当前缩放放大分镜卡世界尺寸，保证标题不压描述', () => {
  const small = computeStoryShotCardSize({
    label: '杀婆上门·卖妻逼问',
    description: '杀婆带手下上门施压，徐牧以无胆之辞推脱，杀婆直接抛出卖妻要求，徐牧反问。',
    zoom: 25,
  });
  assert.equal(small.meta.titleLines, 1);
  assert.ok(small.meta.descLines >= 1);
  assert.ok(small.width >= 1440);
  assert.ok(small.height >= 400);
  // 放大后屏幕上的字号与卡宽同比例，不再出现 640×400 在 25% 缩放下标题折三行压住描述的问题
  assert.ok(small.meta.screenWidth >= 360);
  const normal = computeStoryShotCardSize({ label: '短标题', description: '一句描述', zoom: 100 });
  assert.ok(normal.width >= 640 && normal.height >= 400);
});

test('buildNativeStoryWallCard: 原生分镜卡自动生成分组（背景+标题+描述同组）', () => {
  const card = buildNativeStoryWallCard({
    shotId: 's1', shotNo: 1, label: '杀婆上门·卖妻逼问',
    description: '杀婆带手下上门施压，徐牧以无胆之辞推脱，杀婆直接抛出卖妻要求，徐牧反问。',
    storyProjectId: 'p1', episodeId: 'e1', position: { x: 480, y: 120 }, zIndex: 10,
  });
  assert.equal(card.elements.length, 4);
  assert.equal(card.group.type, 'group');
  assert.equal(card.group.childrenIds.length, 3);
  assert.equal(card.group.nativeStoryWallCard.role, 'group');
  assert.equal(card.group.nativeStoryWallCard.cardKey, 'p1:e1:s1');
  assert.equal(card.group.position.x, 480 - NATIVE_STORY_CARD_STYLE.groupPadding);
  assert.equal(card.group.position.y, 120 - NATIVE_STORY_CARD_STYLE.groupPadding);
  assert.equal(card.group.size.width, 1600 + NATIVE_STORY_CARD_STYLE.groupPadding * 2);
  assert.equal(card.group.size.height, 640 + NATIVE_STORY_CARD_STYLE.groupPadding * 2);
  for (const child of card.children) {
    assert.equal(child.parentGroupId, card.group.id);
    assert.equal(child.nativeStoryWallCard.cardKey, 'p1:e1:s1');
  }
  const [shape, title, desc] = card.children;
  assert.equal(shape.type, 'shape');
  assert.deepEqual(shape.position, { x: 480, y: 120 });
  assert.deepEqual(shape.size, { width: 1600, height: 640 });
  assert.equal(title.type, 'text');
  assert.equal(title.text, '分镜 01 · 杀婆上门·卖妻逼问');
  assert.deepEqual(title.position, { x: 552, y: 168 });
  assert.equal(desc.text.includes('\n'), true);
  assert.deepEqual(desc.position, { x: 552, y: 320 });
  assert.equal(card.group.zIndex, 13);
});

test('wrapNativeStoryDescription: 长描述自动折行并尽量在标点处断句', () => {
  const wrapped = wrapNativeStoryDescription('杀婆带手下上门施压，徐牧以无胆之辞推脱，杀婆直接抛出卖妻要求，徐牧反问。');
  assert.ok(wrapped.includes('\n'));
  for (const line of wrapped.split('\n')) assert.ok(line.length <= 27);
  assert.equal(wrapped.replace(/\n/g, ''), '杀婆带手下上门施压，徐牧以无胆之辞推脱，杀婆直接抛出卖妻要求，徐牧反问。');
});

test('toolSummary: 工具对外摘要不暴露内部 slug（如 pr-a140e321）', () => {
  const summary = toolSummary({
    id: 'a140e321-0e9d-4db4-addb-ed5049c0c736', slug: 'pr-a140e321', name: '图片背景更换',
    userInputSchema: { source_image: { type: 'image' }, reference_image: { type: 'image' }, aspect_ratio: { type: 'select' } },
  }, {});
  assert.equal(summary.name, '图片背景更换');
  assert.equal('slug' in summary, false);
  assert.equal(JSON.stringify(summary).includes('pr-a140e321'), false);
  assert.equal(summary.rawKeys.includes('slug'), false);
});

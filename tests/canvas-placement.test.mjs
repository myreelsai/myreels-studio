import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PLACEMENT_DEFAULTS, normalizeViewportSize, resolveViewport, describeViewport,
  elementAabb, occupiedRectsOf, findNearestFreePosition, placeNewElement,
  parsePlacement, validatePlacementParam, withPlacementHints, withDefaultAnchorSpacing,
} from '../lib/canvas/core/placement.js';
import { CODES } from '../lib/canvas/core/errors.js';

const CFG = { viewportFallback: { width: 1440, height: 900 }, placementSpacing: 20 };

test('resolveViewport: zoom/panOffset→视口矩形与中心（与 WebUI canvasViewportBounds 公式一致），来源优先级 hint > canvas_data.viewport > fallback', () => {
  const base = resolveViewport({ doc: { zoom: 25, panOffset: { x: 0, y: 0 } }, config: CFG });
  assert.equal(base.scale, 0.25);
  assert.equal(base.source, 'assumed');
  assert.deepEqual(base.size, { width: 1440, height: 900 });
  assert.deepEqual(base.center, { x: 2880, y: 1800 });
  assert.deepEqual(base.visibleRect, { minX: 0, minY: 0, maxX: 5760, maxY: 3600 });

  const hint = resolveViewport({ doc: { zoom: 25, panOffset: { x: 0, y: 0 }, viewport: { width: 1200, height: 600 } }, viewportHint: { width: 1000, height: 800 }, config: CFG });
  assert.equal(hint.source, 'hint');
  assert.deepEqual(hint.center, { x: 2000, y: 1600 });
  assert.deepEqual(hint.visibleRect, { minX: 0, minY: 0, maxX: 4000, maxY: 3200 });

  const saved = resolveViewport({ doc: { zoom: 25, panOffset: { x: 0, y: 0 }, viewport: { width: 1200, height: 600 } }, config: CFG });
  assert.equal(saved.source, 'canvas_data');
  assert.deepEqual(saved.center, { x: 2400, y: 1200 });

  const panned = resolveViewport({ doc: { zoom: 25, panOffset: { x: -160, y: -100 } }, viewportHint: { width: 1000, height: 800 }, config: CFG });
  assert.deepEqual(panned.visibleRect, { minX: 640, minY: 400, maxX: 4640, maxY: 3600 });
  assert.deepEqual(panned.center, { x: 2640, y: 2000 });

  const custom = resolveViewport({ doc: { zoom: 50, panOffset: { x: 100, y: 50 } }, config: { viewportFallback: { width: 800, height: 600 } } });
  assert.equal(custom.source, 'assumed');
  assert.deepEqual(custom.center, { x: 600, y: 500 });

  assert.equal(normalizeViewportSize({ width: 0, height: 100 }), null);
  assert.equal(normalizeViewportSize('bad'), null);
  assert.deepEqual(normalizeViewportSize({ width: '1000', height: '800' }), { width: 1000, height: 800 });
});

test('describeViewport: 暴露给 Agent 的视口事实（含 source/assumed/note）', () => {
  const v = describeViewport({ doc: { zoom: 25, panOffset: { x: 0, y: 0 } }, config: CFG });
  assert.equal(v.source, 'assumed');
  assert.equal(v.assumed, true);
  assert.deepEqual(v.center, { x: 2880, y: 1800 });
  assert.equal(v.zoom, 25);
  assert.match(v.note, /zoom\/panOffset/);
  const saved = describeViewport({ doc: { zoom: 25, panOffset: { x: 0, y: 0 }, viewport: { width: 1440, height: 900 } }, config: CFG });
  assert.equal(saved.assumed, false);
  assert.equal(saved.source, 'canvas_data');
});

test('elementAabb/occupiedRectsOf: 忽略隐藏/连线/分组子元素/无效尺寸；顶层元素与 group 参与占位', () => {
  const els = [
    { id: 'a', type: 'image', position: { x: 10, y: 20 }, size: { width: 100, height: 80 } },
    { id: 'hid', type: 'image', isHidden: true, position: { x: 0, y: 0 }, size: { width: 50, height: 50 } },
    { id: 'k', type: 'connector', position: { x: 0, y: 0 }, size: { width: 0, height: 0 } },
    { id: 'child', type: 'image', parentGroupId: 'g', position: { x: 0, y: 0 }, size: { width: 50, height: 50 } },
    { id: 'bad', type: 'image', position: { x: 0, y: 0 }, size: { width: 0, height: 50 } },
    { id: 'g', type: 'group', position: { x: 300, y: 300 }, size: { width: 400, height: 200 } },
  ];
  assert.deepEqual(elementAabb(els[0]), { minX: 10, minY: 20, maxX: 110, maxY: 100 });
  const rects = occupiedRectsOf(els);
  assert.equal(rects.length, 2);
  assert.deepEqual(rects[1], { minX: 300, minY: 300, maxX: 700, maxY: 500 });
});

test('findNearestFreePosition: 空位=目标中心直接落位；被占=从障碍边缘生成候选取离目标中心最近的不重叠位置（不移动原节点）', () => {
  const free = findNearestFreePosition({ desiredCenter: { x: 300, y: 200 }, size: { width: 100, height: 100 }, occupiedRects: [] });
  assert.deepEqual(free, { x: 250, y: 150, moved: false, spacing: 20 });

  // obstacle exactly covers the initial position -> candidates tie at distance 120; first (right) wins
  const centerBlocked = findNearestFreePosition({
    desiredCenter: { x: 300, y: 200 }, size: { width: 100, height: 100 },
    occupiedRects: [{ minX: 250, minY: 150, maxX: 350, maxY: 250 }],
  });
  assert.deepEqual({ x: centerBlocked.x, y: centerBlocked.y, moved: centerBlocked.moved }, { x: 370, y: 150, moved: true });
  // spacing between new and existing is respected (370 - 350 = 20)

  // obstacle to the left of the desired center -> nearest free side is the right
  const right = findNearestFreePosition({
    desiredCenter: { x: 200, y: 200 }, size: { width: 100, height: 100 },
    occupiedRects: [{ minX: 100, minY: 100, maxX: 200, maxY: 300 }],
  });
  assert.deepEqual({ x: right.x, y: right.y, moved: right.moved }, { x: 220, y: 150, moved: true });
  assert.ok(right.x >= 200 + 20);

  // custom spacing pushes the right candidate further
  const spaced = findNearestFreePosition({
    desiredCenter: { x: 300, y: 200 }, size: { width: 100, height: 100 }, minSpacing: 40,
    occupiedRects: [{ minX: 250, minY: 150, maxX: 350, maxY: 250 }],
  });
  assert.deepEqual({ x: spaced.x, y: spaced.y, spacing: spaced.spacing }, { x: 390, y: 150, spacing: 40 });

  // multiple obstacles: result never overlaps any rect
  const rects = [
    { minX: 250, minY: 150, maxX: 350, maxY: 250 },
    { minX: 370, minY: 150, maxX: 450, maxY: 250 },
    { minX: 250, minY: 30, maxX: 350, maxY: 130 },
  ];
  const multi = findNearestFreePosition({ desiredCenter: { x: 300, y: 200 }, size: { width: 100, height: 100 }, occupiedRects: rects });
  for (const r of rects) {
    const overlap = !(multi.x + 100 + 20 <= r.minX || multi.x >= r.maxX + 20 || multi.y + 100 + 20 <= r.minY || multi.y >= r.maxY + 20);
    assert.equal(overlap, false, JSON.stringify({ multi, r }));
  }
  assert.equal(multi.moved, true);
});

test('findNearestFreePosition: 非法 center/size 返回 INVALID_INPUT(2)', () => {
  assert.throws(
    () => findNearestFreePosition({ desiredCenter: { x: NaN, y: 1 }, size: { width: 10, height: 10 } }),
    (e) => e.code === CODES.INVALID_INPUT,
  );
  assert.throws(
    () => findNearestFreePosition({ desiredCenter: { x: 1, y: 1 }, size: { width: 0, height: 10 } }),
    (e) => e.code === CODES.INVALID_INPUT,
  );
});

test('placeNewElement: 默认新节点放在视口中心附近（不再固定顶部右侧）；中心被占自动避让', () => {
  const doc = { zoom: 25, panOffset: { x: 0, y: 0 } };
  const r = placeNewElement({ doc, elements: [], size: { width: 512, height: 512 }, config: CFG });
  assert.deepEqual(r.position, { x: 2624, y: 1544 }); // center (2880,1800) - half 512
  assert.equal(r.info.mode, 'content-anchor');
  assert.equal(r.info.source, 'viewport-fallback');
  assert.deepEqual(r.info.requestedCenter, { x: 2880, y: 1800 });
  assert.deepEqual(r.info.center, { x: 2880, y: 1800 });
  assert.equal(r.info.moved, false);
  assert.equal(r.info.avoided, false);
  assert.equal(r.info.insideViewport, true);
  assert.equal(r.info.fullyVisible, true);
  assert.equal(r.info.viewport.source, 'assumed');
  assert.equal(r.info.viewport.zoom, 25);

  // with existing content, default content-anchor places the new node beside the latest element (right side)
  const elements = [{ id: 'img', type: 'image', position: { x: 2624, y: 1544 }, size: { width: 512, height: 512 } }];
  const blocked = placeNewElement({ doc, elements, size: { width: 512, height: 512 }, config: CFG });
  assert.deepEqual(blocked.position, { x: 3156, y: 1544 });
  assert.equal(blocked.info.mode, 'content-anchor');
  assert.equal(blocked.info.source, 'latest-element');
  assert.equal(blocked.info.moved, false);
  assert.equal(blocked.info.avoided, false);
  assert.equal(blocked.info.insideViewport, true);
  // no overlap with existing element + 20 spacing
  assert.ok(blocked.position.x >= 2624 + 512 + 20);
  // existing element untouched
  assert.deepEqual(elements[0].position, { x: 2624, y: 1544 });
});

test('placeNewElement: 显式 x/y 原样使用（不避让）；Agent 传 nearest-free + center 时按 center 找最近空位', () => {
  const doc = { zoom: 25, panOffset: { x: 0, y: 0 } };
  const elements = [{ id: 'img', type: 'image', position: { x: 0, y: 0 }, size: { width: 500, height: 500 } }];
  const explicit = placeNewElement({ doc, elements, size: { width: 100, height: 50 }, params: {}, explicit: { x: 10, y: 20 }, config: CFG });
  assert.deepEqual(explicit.position, { x: 10, y: 20 });
  assert.equal(explicit.info.mode, 'explicit');
  assert.equal(explicit.info.avoided, false);

  const agentCenter = placeNewElement({ doc, elements: [], size: { width: 100, height: 50 }, params: { placement: { mode: 'nearest-free', center: { x: 500, y: 400 } } }, config: CFG });
  assert.deepEqual(agentCenter.position, { x: 450, y: 375 });
  assert.equal(agentCenter.info.mode, 'nearest-free');
  assert.deepEqual(agentCenter.info.requestedCenter, { x: 500, y: 400 });
  assert.equal(agentCenter.info.moved, false);

  // placement.viewport hint beats fallback (50% zoom, pan 100/50, 1000x800 -> center 800/700)
  const hinted = placeNewElement({
    doc: { zoom: 50, panOffset: { x: 100, y: 50 } }, elements: [], size: { width: 200, height: 100 },
    params: { placement: { mode: 'viewport-center', viewport: { width: 1000, height: 800 } } }, config: CFG,
  });
  assert.deepEqual(hinted.position, { x: 700, y: 650 });
  assert.equal(hinted.info.viewport.source, 'hint');
  assert.deepEqual(hinted.info.viewport.visibleRect, { minX: -200, minY: -100, maxX: 1800, maxY: 1500 });
});

test('placeNewElement: flow 旧行为、非法 placement 报错、视口外给出 suggestedPanOffset', () => {
  const doc = { zoom: 25, panOffset: { x: 0, y: 0 } };
  const flow = placeNewElement({
    doc, elements: [{ id: 'a', type: 'image', position: { x: 100, y: 0 }, size: { width: 200, height: 100 } }],
    size: { width: 100, height: 50 }, params: { placement: { mode: 'flow' } }, config: CFG,
  });
  assert.deepEqual(flow.position, { x: 380, y: 160 });
  assert.equal(flow.info.mode, 'flow');

  assert.throws(
    () => placeNewElement({ doc, elements: [], size: { width: 10, height: 10 }, params: { placement: { mode: 'nope' } }, config: CFG }),
    (e) => e.code === CODES.INVALID_INPUT && /未知 placement\.mode/.test(e.message),
  );
  assert.throws(
    () => placeNewElement({ doc, elements: [], size: { width: 10, height: 10 }, params: { placement: { mode: 'nearest-free' } }, config: CFG }),
    (e) => e.code === CODES.INVALID_INPUT && /placement\.center/.test(e.message),
  );
  assert.throws(
    () => placeNewElement({ doc, elements: [], size: { width: 10, height: 10 }, params: { placement: { mode: 'explicit' } }, config: CFG }),
    (e) => e.code === CODES.INVALID_INPUT && /placement=explicit/.test(e.message),
  );

  // far away desired center -> no viewport coverage; suggestedPanOffset centers the node in the assumed viewport
  const outside = placeNewElement({
    doc: { zoom: 100, panOffset: { x: 0, y: 0 } }, elements: [], size: { width: 100, height: 100 },
    params: { placement: { mode: 'nearest-free', center: { x: 5000, y: 5000 } } }, config: CFG,
  });
  assert.deepEqual(outside.position, { x: 4950, y: 4950 });
  assert.equal(outside.info.insideViewport, false);
  assert.equal(outside.info.fullyVisible, false);
  assert.deepEqual(outside.info.suggestedPanOffset, { x: 720 - 5000, y: 450 - 5000 });
  assert.match(outside.info.hint, /不会自动平移/);
});

test('placeNewElement: 只传一个坐标轴时该轴按请求落位、另一轴按视口中心自动避让（不会落到 y=0 / x=0 顶部）', () => {
  const doc = { zoom: 25, panOffset: { x: 0, y: 0 } };
  const onlyX = placeNewElement({ doc, elements: [], size: { width: 200, height: 100 }, config: CFG, explicit: { x: 123 } });
  assert.deepEqual(onlyX.position, { x: 123, y: 1750 });
  assert.equal(onlyX.info.mode, 'content-anchor');
  assert.equal(onlyX.info.source, 'viewport-center');
  assert.deepEqual(onlyX.info.requestedCenter, { x: 223, y: 1800 });
  assert.equal(onlyX.info.partialExplicit, true);
  assert.equal(onlyX.info.insideViewport, true);

  const onlyY = placeNewElement({ doc, elements: [], size: { width: 200, height: 100 }, config: CFG, explicit: { y: 200 } });
  assert.deepEqual(onlyY.position, { x: 2780, y: 200 });
  assert.equal(onlyY.info.partialExplicit, true);

  // one axis given + blocked at the target spot -> avoids collision without changing the requested axis when possible
  const elements = [{ id: 'img', type: 'image', position: { x: 123, y: 1750 }, size: { width: 200, height: 100 } }];
  const blocked = placeNewElement({ doc, elements, size: { width: 200, height: 100 }, config: CFG, explicit: { x: 123 } });
  assert.equal(blocked.info.moved, true);
  assert.notDeepEqual(blocked.position, { x: 123, y: 1750 });

  // explicit mode requires both axes
  assert.throws(
    () => placeNewElement({ doc, elements: [], size: { width: 10, height: 10 }, params: { placement: { mode: 'explicit', center: { x: 1, y: 1 } } }, config: CFG }),
    (e) => e.code === CODES.INVALID_INPUT,
  );
});

test('placeNewElement: 隐藏/连线/分组子元素不参与占位；字符串 placement 与默认 spacing 配置可用', () => {
  const doc = { zoom: 25, panOffset: { x: 0, y: 0 } };
  const hiddenAtCenter = [
    { id: 'hid', type: 'image', isHidden: true, position: { x: 2624, y: 1544 }, size: { width: 512, height: 512 } },
    { id: 'conn', type: 'connector', position: { x: 2624, y: 1544 }, size: { width: 512, height: 512 } },
    { id: 'child', type: 'image', parentGroupId: 'g', position: { x: 2624, y: 1544 }, size: { width: 512, height: 512 } },
  ];
  const r = placeNewElement({ doc, elements: hiddenAtCenter, size: { width: 512, height: 512 }, config: CFG });
  assert.deepEqual(r.position, { x: 2624, y: 1544 });
  assert.equal(r.info.moved, false);
  assert.equal(r.info.occupiedCount, 0);

  const cfgSpacing = { viewportFallback: { width: 1440, height: 900 }, placementSpacing: 35 };
  const elements = [{ id: 'img', type: 'image', position: { x: 2624, y: 1544 }, size: { width: 512, height: 512 } }];
  const r2 = placeNewElement({ doc, elements, size: { width: 512, height: 512 }, params: { placement: 'viewport-center' }, config: cfgSpacing });
  assert.equal(r2.info.spacing, 35);
  assert.ok(r2.position.x >= 2624 + 512 + 35);
  assert.equal(PLACEMENT_DEFAULTS.spacing, 20);
});

test('placeNewElement: 零尺寸元素（如 add type=connector 默认 0×0）保留旧行为（显式坐标或 0,0），不因智能摆放报错', () => {
  const doc = { zoom: 25, panOffset: { x: 0, y: 0 } };
  const legacy = placeNewElement({ doc, elements: [], size: { width: 0, height: 0 }, config: CFG });
  assert.deepEqual(legacy.position, { x: 0, y: 0 });
  assert.equal(legacy.info.mode, 'legacy');
  assert.equal(legacy.info.avoided, false);

  const explicit = placeNewElement({ doc, elements: [], size: { width: 0, height: 0 }, explicit: { x: 12, y: 34 }, config: CFG });
  assert.deepEqual(explicit.position, { x: 12, y: 34 });
  assert.equal(explicit.info.mode, 'explicit');

  const partial = placeNewElement({ doc, elements: [], size: { width: 0, height: 0 }, explicit: { x: 12 }, config: CFG });
  assert.deepEqual(partial.position, { x: 12, y: 0 });
  assert.equal(partial.info.mode, 'legacy');

  assert.throws(
    () => placeNewElement({ doc, elements: [], size: { width: 0, height: 0 }, params: { placement: { mode: 'viewport-center' } }, config: CFG }),
    (e) => e.code === CODES.INVALID_INPUT,
  );

  // mode name is normalized to lower case
  const upper = placeNewElement({ doc, elements: [], size: { width: 100, height: 100 }, params: { placement: { mode: 'VIEWPORT-CENTER' } }, config: CFG });
  assert.equal(upper.info.mode, 'viewport-center');
});

test('validatePlacementParam/parsePlacement: 在估价确认与上传之前拦截非法 placement（无需 canvas 数据）', () => {
  assert.equal(parsePlacement(undefined).mode, 'content-anchor');
  assert.equal(parsePlacement({}).mode, 'content-anchor');
  assert.equal(parsePlacement({ center: { x: 1, y: 2 } }).mode, 'nearest-free');
  assert.equal(parsePlacement('flow').mode, 'flow');
  assert.equal(parsePlacement({ mode: 'near-element', elementId: 'e1' }).mode, 'near-element');
  assert.equal(parsePlacement(undefined).hasPlacement, false);
  assert.equal(parsePlacement({ mode: 'flow' }).hasPlacement, true);

  assert.doesNotThrow(() => validatePlacementParam({}));
  assert.doesNotThrow(() => validatePlacementParam({ placement: { mode: 'explicit' }, x: 1, y: 2 }));
  assert.doesNotThrow(() => validatePlacementParam({ placement: { mode: 'nearest-free', center: { x: 10, y: 20 } } }));
  assert.doesNotThrow(() => validatePlacementParam({ placement: { mode: 'near-element', elementId: 'e1', side: 'below' } }));
  assert.doesNotThrow(() => validatePlacementParam({ placement: { mode: 'content-anchor' } }));
  assert.doesNotThrow(() => validatePlacementParam({ x: 10 })); // partial axis without explicit mode is fine
  // explicit x+y wins over placement, matching placeNewElement
  assert.doesNotThrow(() => validatePlacementParam({ x: 1, y: 2, placement: { mode: 'bogus' } }));
  const explicitWins = placeNewElement({ doc: { zoom: 25 }, elements: [], size: { width: 10, height: 10 }, params: { placement: { mode: 'bogus' } }, explicit: { x: 3, y: 4 }, config: CFG });
  assert.equal(explicitWins.info.mode, 'explicit');

  for (const bad of [
    { placement: { mode: 'bogus' } },
    { placement: { mode: 'nearest-free' } },
    { placement: { mode: 'nearest-free', center: { x: 'a', y: 1 } } },
    { placement: { mode: 'near-element' } },
    { placement: { mode: 'near-element', elementId: 'e1', side: 'diagonal' } },
    { placement: 'explicit' },
    { placement: { mode: 'explicit' }, x: 1 },
    { placement: 42 },
  ]) {
    assert.throws(() => validatePlacementParam(bad), (e) => e.code === CODES.INVALID_INPUT, JSON.stringify(bad));
  }
});

test('placeNewElement: 视口中心可用区域被占时，优先选视口内最近空位（即使视口外候选更近），避免把节点放到屏幕外', () => {
  const doc = { zoom: 100, panOffset: { x: 0, y: 0 } }; // visibleRect=(0,0)-(1000,1000) with hint
  const elements = [{ id: 'big', type: 'image', position: { x: 400, y: 300 }, size: { width: 580, height: 400 } }];
  const params = { placement: { mode: 'nearest-free', center: { x: 950, y: 500 }, viewport: { width: 1000, height: 1000 } } };
  // Old nearest-only logic would pick (1000,450) (center (1050,500), distance 100) which is outside the viewport.
  const r = placeNewElement({ doc, elements, size: { width: 100, height: 100 }, params, config: CFG });
  assert.deepEqual(r.position, { x: 900, y: 720 });
  assert.equal(r.info.insideViewport, true);
  assert.equal(r.info.fullyVisible, true);
  assert.equal(r.info.moved, true);

  // If the agent intentionally targets a center outside the visible viewport, do not pull it back inside.
  const outsideParams = { placement: { mode: 'nearest-free', center: { x: 5000, y: 5000 }, viewport: { width: 1000, height: 1000 } } };
  const outside = placeNewElement({ doc, elements: [], size: { width: 100, height: 100 }, params: outsideParams, config: CFG });
  assert.deepEqual(outside.position, { x: 4950, y: 4950 });
  assert.equal(outside.info.insideViewport, false);
  assert.ok(outside.info.suggestedPanOffset);
});

test('placeNewElement: 默认 content-anchor 锚定最新/最高 zIndex 元素（多元素且锚点在最右时换列到内容簇左侧；不依赖过期保存视口）', () => {
  const doc = { zoom: 25, panOffset: { x: 0, y: 0 } };
  const elements = [
    { id: 'fox', type: 'image', position: { x: 0, y: 0 }, size: { width: 100, height: 100 }, zIndex: 1 },
    { id: 'poster', type: 'image', position: { x: 500, y: 300 }, size: { width: 200, height: 100 }, zIndex: 5 },
  ];
  const r = placeNewElement({ doc, elements, size: { width: 100, height: 80 }, config: CFG });
  // poster is the rightmost element of a multi-element cluster -> wrap to the left of the whole cluster,
  // aligned with anchor row: center x = 0 - 20 - 50 = -70, center y = 350 -> position (-120, 310)
  assert.deepEqual(r.position, { x: -120, y: 310 });
  assert.equal(r.info.mode, 'content-anchor');
  assert.equal(r.info.source, 'latest-element');
  assert.deepEqual(r.info.anchor, { elementId: 'poster', type: 'image', side: 'left', rect: { minX: 500, minY: 300, maxX: 700, maxY: 400 }, explicit: false, wrap: 'cluster-left' });
  assert.deepEqual(r.info.requestedCenter, { x: -70, y: 350 });
  assert.equal(r.info.moved, false);

  // explicit side=right on the same anchor keeps classic right-side placement
  const right = placeNewElement({ doc, elements, size: { width: 100, height: 80 }, params: { placement: { mode: 'content-anchor', anchorElementId: 'poster', side: 'right' } }, config: CFG });
  assert.deepEqual(right.position, { x: 720, y: 310 });
  assert.equal(right.info.anchor.side, 'right');
  assert.equal(right.info.anchor.wrap, undefined);

  // explicit anchorElementId + side below / left / above
  const below = placeNewElement({ doc, elements, size: { width: 100, height: 80 }, params: { placement: { mode: 'content-anchor', anchorElementId: 'fox', side: 'below' } }, config: CFG });
  // fox bottom 100 + 20 spacing + 40 = 160 center; x center 50 -> pos (0,120)
  assert.deepEqual(below.position, { x: 0, y: 120 });
  assert.equal(below.info.anchor.elementId, 'fox');
  assert.equal(below.info.source, 'anchor');
  const left = placeNewElement({ doc, elements, size: { width: 100, height: 80 }, params: { placement: { mode: 'content-anchor', anchorElementId: 'poster', side: 'left' } }, config: CFG });
  assert.deepEqual(left.position, { x: 380, y: 310 }); // center x = 500-20-50=430; y 350
  const above = placeNewElement({ doc, elements, size: { width: 100, height: 80 }, params: { placement: { mode: 'content-anchor', anchorElementId: 'poster', side: 'above' } }, config: CFG });
  assert.deepEqual(above.position, { x: 550, y: 200 }); // center y = 300-20-40=240 -> top 200

  // R33 real case: anchor lives outside the saved viewport (user panned/zoomed); saved viewport is stale
  // -> content anchor wins, no misleading insideViewport / suggestedPanOffset claims.
  const panned = [{ id: 'poster169', type: 'image', position: { x: -819.74, y: -156.1 }, size: { width: 640, height: 360 }, zIndex: 5 }];
  const stale = placeNewElement({ doc, elements: panned, size: { width: 640, height: 360 }, config: CFG });
  assert.deepEqual(stale.position, { x: -159.74, y: -156.1 });
  assert.equal(stale.info.source, 'latest-element');
  assert.equal(stale.info.viewportLikelyStale, true);
  assert.equal(stale.info.insideViewport, null);
  assert.equal(stale.info.fullyVisible, null);
  assert.equal(stale.info.suggestedPanOffset, undefined);
});

test('R34: 最新元素在最右且内容簇已有 5 个元素时，自动换列到内容簇左侧空白处（不再向右推出屏幕）', () => {
  const doc = { zoom: 25, panOffset: { x: 0, y: 0 } };
  const elements = [
    { id: 'fox1', type: 'image', position: { x: -1406.6, y: -161.66 }, size: { width: 512, height: 512 }, zIndex: 1 },
    { id: 'fox2', type: 'image', position: { x: -1404, y: -660 }, size: { width: 512, height: 512 }, zIndex: 2 },
    { id: 'p34', type: 'image', position: { x: -857.97, y: -711.95 }, size: { width: 512, height: 512 }, zIndex: 3 },
    { id: 'p169a', type: 'image', position: { x: -819.74, y: -156.1 }, size: { width: 640, height: 360 }, zIndex: 4 },
    { id: 'p169b', type: 'image', position: { x: -160, y: -156 }, size: { width: 640, height: 360 }, zIndex: 5 },
  ];
  const r = placeNewElement({ doc, elements, size: { width: 640, height: 360 }, config: CFG });
  // cluster minX=-1406.6 -> center x = -1406.6 - 20 - 320 = -1746.6 -> position -2066.6; anchor center y=24 -> top -156
  assert.deepEqual(r.position, { x: -2066.6, y: -156 });
  assert.equal(r.info.source, 'latest-element');
  assert.equal(r.info.anchor.elementId, 'p169b');
  assert.equal(r.info.anchor.side, 'left');
  assert.equal(r.info.anchor.wrap, 'cluster-left');
  assert.equal(r.info.viewportLikelyStale, true);
  assert.equal(r.info.insideViewport, null);

  // After the wrapped node becomes the newest (now at the left edge), the next default placement
  // keeps stacking on the left instead of jumping across/outside the cluster.
  const withWrapped = [...elements, { id: 'newleft', type: 'image', position: r.position, size: { width: 640, height: 360 }, zIndex: 6 }];
  const next = placeNewElement({ doc, elements: withWrapped, size: { width: 640, height: 360 }, config: CFG });
  assert.deepEqual(next.position, { x: -2726.6, y: -156 });
  assert.equal(next.info.anchor.elementId, 'newleft');
  assert.equal(next.info.anchor.side, 'left');
  assert.equal(next.info.anchor.wrap, 'cluster-left');
});

test('placeNewElement: near-element 以元素 id+side 定位（Agent 无需手算坐标）；缺失/不存在锚点报 INVALID_INPUT', () => {
  const doc = { zoom: 25, panOffset: { x: 0, y: 0 } };
  const elements = [
    { id: 'a', type: 'image', position: { x: 100, y: 100 }, size: { width: 200, height: 100 }, zIndex: 1 },
  ];
  const r = placeNewElement({ doc, elements, size: { width: 100, height: 100 }, params: { placement: { mode: 'near-element', elementId: 'a', side: 'right' } }, config: CFG });
  assert.deepEqual(r.position, { x: 320, y: 100 }); // center (370,150)
  assert.equal(r.info.mode, 'near-element');
  assert.equal(r.info.source, 'anchor');
  assert.equal(r.info.anchor.elementId, 'a');

  assert.throws(
    () => placeNewElement({ doc, elements, size: { width: 100, height: 100 }, params: { placement: { mode: 'near-element', elementId: 'missing' } }, config: CFG }),
    (e) => e.code === CODES.INVALID_INPUT && /锚点元素/.test(e.message),
  );
  assert.throws(
    () => validatePlacementParam({ placement: { mode: 'near-element' } }),
    (e) => e.code === CODES.INVALID_INPUT,
  );
});

test('withPlacementHints: 实时光标/选中提示仅在默认摆放时生效，显式 placement/x/y 不被覆盖', () => {
  const elements = [{ id: 'e1', type: 'image', position: { x: 10, y: 20 }, size: { width: 100, height: 80 } }];
  const sel = withPlacementHints({ params: {}, hints: { selectionElementIds: ['e1'] }, elements });
  assert.deepEqual(sel.placement, { mode: 'near-element', elementId: 'e1', side: 'right', source: 'selection' });

  const cur = withPlacementHints({ params: {}, hints: { cursor: { x: 1234, y: 567 } }, elements });
  assert.deepEqual(cur.placement, { mode: 'nearest-free', center: { x: 1234, y: 567 }, source: 'cursor' });

  // selection wins over cursor; invalid selection falls back to cursor
  const both = withPlacementHints({ params: {}, hints: { selectionElementIds: ['e1'], cursor: { x: 1, y: 2 } }, elements });
  assert.equal(both.placement.mode, 'near-element');
  const badSel = withPlacementHints({ params: {}, hints: { selectionElementIds: ['nope'], cursor: { x: 9, y: 8 } }, elements });
  assert.equal(badSel.placement.mode, 'nearest-free');
  assert.deepEqual(badSel.placement.center, { x: 9, y: 8 });

  // explicit placement / x/y / empty hints are never overridden
  const explicitPlacement = { mode: 'viewport-center' };
  assert.deepEqual(withPlacementHints({ params: { placement: explicitPlacement }, hints: { cursor: { x: 1, y: 1 } }, elements }).placement, explicitPlacement);
  assert.deepEqual(withPlacementHints({ params: { x: 5, y: 6 }, hints: { cursor: { x: 1, y: 1 } }, elements }, ).x, 5);
  assert.deepEqual(withPlacementHints({ params: {}, hints: null, elements }), {});
});

test('withDefaultAnchorSpacing: upload/add 锚定新节点默认留出连线级间距，显式 spacing/x,y/非锚定模式不改', () => {
  const anchor = { id: 'video_a', type: 'video', position: { x: 0, y: 0 }, size: { width: 540, height: 960 }, zIndex: 1 };
  const elements = [anchor];
  const newSize = { width: 540, height: 960 };
  // 默认 content-anchor：以前 20px 会紧贴源节点；现在按源节点宽度留 300px
  const spaced = withDefaultAnchorSpacing(elements, {}, newSize);
  assert.equal(spaced.placement.mode, 'content-anchor');
  assert.equal(spaced.placement.spacing, 300);
  const placed = placeNewElement({ doc: {}, elements, size: newSize, params: spaced, config: CFG });
  assert.equal(placed.info.spacing, 300);
  assert.deepEqual(placed.position, { x: 840, y: 0 });

  // 显式 spacing / x,y / nearest-free / 零尺寸（connector）保持原样
  const explicitSpacing = { placement: { mode: 'content-anchor', spacing: 20 } };
  assert.deepEqual(withDefaultAnchorSpacing(elements, explicitSpacing, newSize), explicitSpacing);
  const explicitXY = { x: 10, placement: {} };
  assert.deepEqual(withDefaultAnchorSpacing(elements, explicitXY, newSize), explicitXY);
  const nearest = { placement: { mode: 'nearest-free', center: { x: 10, y: 10 } } };
  assert.deepEqual(withDefaultAnchorSpacing(elements, nearest, newSize), nearest);
  assert.deepEqual(withDefaultAnchorSpacing(elements, {}, { width: 0, height: 0 }), {});

  // 靠近选中元素（near-element）且未显式 spacing 时也补齐
  const near = withDefaultAnchorSpacing(elements, { placement: { mode: 'near-element', elementId: 'video_a', side: 'right' } }, newSize);
  assert.equal(near.placement.spacing, 300);
  assert.equal(near.placement.elementId, 'video_a');
});

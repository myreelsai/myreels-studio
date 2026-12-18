import { httpJson, httpJsonPaged } from '../core/http.js';
import { normalizeAssetType, ASSET_TEMPLATE_LABELS } from './templates.js';

/**
 * 物品 / 生物在故事台（WebUI）里不渲染顶层资产：
 * 它只认「默认容器资产」（物品 / 生物，metadata.variantBackedPlaceholder=true），
 * 然后把该容器下的变体当成卡片展示。
 * 所以这两类资产必须建成容器变体，否则 API 里能查到、预览能看到，但故事台看不见。
 */
export const VARIANT_CONTAINER_TYPES = ['item', 'creature'];

const CONTAINER_DEFAULT_NAMES = { item: '物品', creature: '生物' };
const PLACEHOLDER_NAME_PATTERN = /^(default|默认|默认主体|默认资产|占位|placeholder)/i;
const HIDDEN_STATUS = ['deleted', 'merged', 'archived', 'removed'];

const recordOf = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});

export function usesVariantContainer(assetType) {
  return VARIANT_CONTAINER_TYPES.includes(normalizeAssetType(assetType));
}

/**
 * 0 = 明确标记为容器；1 = 名字像默认容器；2 = 普通实体资产（不作为容器）。
 * 口径与故事台 getDefaultVariantAssetPriority 保持一致。
 */
export function variantContainerPriority(asset, assetType) {
  const type = normalizeAssetType(assetType);
  if (!type) return 2;
  const metadata = recordOf(asset?.metadata);
  const attributes = recordOf(asset?.attributes);
  const markers = [
    attributes.variantBackedPlaceholder,
    attributes.variant_backed_placeholder,
    attributes.containsAssetType,
    attributes.contains_asset_type,
    metadata.variantBackedPlaceholder,
    metadata.variant_backed_placeholder,
    metadata.containsAssetType,
    metadata.contains_asset_type,
    metadata.isDefault,
    metadata.is_default,
    metadata.defaultAsset,
    metadata.default_asset,
    metadata.defaultSubject,
    metadata.default_subject,
    metadata.isDefaultSubject,
    metadata.is_default_subject,
    metadata.container,
    metadata.isContainer,
    metadata.is_container,
  ];
  if (markers.some((value) => value === true || value === type)) return 0;
  const names = [asset?.name, asset?.displayName, asset?.display_name]
    .map((value) => String(value || '').trim())
    .filter(Boolean);
  if (names.some((value) => value === CONTAINER_DEFAULT_NAMES[type])) return 1;
  if (names.some((value) => PLACEHOLDER_NAME_PATTERN.test(value))) return 1;
  return 2;
}

export function isHiddenAsset(asset) {
  return HIDDEN_STATUS.includes(String(asset?.status || '').toLowerCase());
}

export function findVariantContainer(assets, assetType) {
  const type = normalizeAssetType(assetType);
  if (!type) return null;
  return (Array.isArray(assets) ? assets : [])
    .filter((asset) => normalizeAssetType(asset?.assetType) === type)
    .filter((asset) => !isHiddenAsset(asset))
    .map((asset) => ({ asset, priority: variantContainerPriority(asset, type) }))
    .filter((entry) => entry.priority < 2)
    .sort((left, right) => left.priority - right.priority)[0]?.asset || null;
}

/**
 * 拿到（必要时创建）物品 / 生物的默认容器资产。
 * 优先走后端 default-variant-container 接口；老环境没有该接口时退化为直接建占位资产。
 */
export async function ensureVariantContainer({ base, token, projectId, assetType, assets }) {
  const type = normalizeAssetType(assetType);
  if (!usesVariantContainer(type)) {
    return { asset: null, created: false, source: 'not-container-type', status: 0, blockers: [] };
  }
  const existing = findVariantContainer(assets, type);
  if (existing) return { asset: existing, created: false, source: 'existing', status: 200, blockers: [] };

  const ensured = await httpJson(`${base}/api/v1/story-projects/${projectId}/assets/default-variant-container`, {
    method: 'POST',
    token,
    body: { assetType: type },
  });
  const ensuredAsset = ensured.json?.data;
  if (ensured.status >= 200 && ensured.status < 300 && ensuredAsset?.id) {
    return { asset: ensuredAsset, created: true, source: 'api', status: ensured.status, blockers: [] };
  }

  const label = ASSET_TEMPLATE_LABELS[type] || type;
  const created = await httpJson(`${base}/api/v1/story-projects/${projectId}/assets`, {
    method: 'POST',
    token,
    body: {
      assetType: type,
      name: CONTAINER_DEFAULT_NAMES[type],
      description: `项目${label}统一入口，具体${label}实体存放在变体表。`,
      aliasNames: [],
      metadata: { source: 'dsh-agent', containsAssetType: type, variantBackedPlaceholder: true },
    },
  });
  const createdAsset = created.json?.data;
  if (created.status >= 200 && created.status < 300 && createdAsset?.id) {
    return { asset: createdAsset, created: true, source: 'asset-fallback', status: created.status, blockers: [] };
  }
  return {
    asset: null,
    created: false,
    source: 'failed',
    status: ensured.status || created.status || 0,
    blockers: [`默认${label}容器创建失败（default-variant-container ${ensured.status}，assets ${created.status}）`],
  };
}

/** 容器模式下，变体才是故事台里的实体本身，名字直接用实体名。 */
export function containerVariantName(name, variantName) {
  const entity = String(name || '').trim();
  const variant = String(variantName || '').trim();
  if (!variant || variant === '默认造型' || variant === '默认视角') return entity || variant;
  if (!entity) return variant;
  return variant.startsWith(`${entity}·`) ? variant : `${entity}·${variant}`;
}
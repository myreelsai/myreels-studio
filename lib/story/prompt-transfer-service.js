/**
 * 分镜提示词批量导出/导入的在线服务层：拉取故事台数据、读写本地文件、PUT 回写。
 * 纯格式/解析/参考图修复逻辑在 prompt-transfer.js；这里只做 I/O 与冲突保护。
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { httpJson, httpJsonPaged } from '../core/http.js';
import { mapConcurrent } from '../core/util.js';
import { runsRoot, slugify } from '../storage/layout.js';
import { fetchVariantsByAsset } from './client.js';
import { buildRefIndex } from './refs.js';
import { findVideoTool } from './video-model.js';
import { shotPreflight } from './preflight.js';
import {
  PROMPT_TRANSFER_MANIFEST_KIND,
  buildPromptCatalog,
  buildPromptExportPackage,
  canonicalPromptText,
  parsePromptImport,
  promptHash,
  repairPromptReferences,
  auditPromptReferenceMatch,
} from './prompt-transfer.js';
import { dialogueDiff } from './shot-prompt-guard.js';

export const MAX_PROMPT_IMPORT_BYTES = 20 * 1024 * 1024;

/** 工具参数 → 导入服务选项：缺省开启安全修复，只有显式传 false 才关闭。 */
export function promptImportOptionsFromArgs(args = {}) {
  const source = args && typeof args === 'object' ? args : {};
  return {
    dryRun: source.dryRun !== false,
    allowDialogueChange: source.allowDialogueChange === true,
    force: source.force === true,
    repairRefs: source.repairRefs !== false,
    bindMentions: source.bindMentions !== false,
  };
}

const pad2 = (value) => String(value).padStart(2, '0');

function localStamp(date = new Date()) {
  return `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}-${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`;
}

function rangeLabel(episodeNos = []) {
  const list = [...new Set((episodeNos || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))].sort((a, b) => a - b);
  if (!list.length) return '全部集';
  if (list.length === 1) return `EP${pad2(list[0])}`;
  return `EP${pad2(list[0])}-EP${pad2(list[list.length - 1])}`;
}

export function manifestPathForTxt(txtPath) {
  const full = resolve(String(txtPath || ''));
  if (/\.txt$/i.test(full)) return full.replace(/\.txt$/i, '.manifest.json');
  return `${full}.manifest.json`;
}

/** 根据 outPath（可空）解析 TXT 与同名清单路径，并创建目录。 */
export function resolvePromptExportPaths({
  outPath = '',
  projectTitle = '',
  projectId = '',
  episodeNos = [],
  runsRootDir = runsRoot(),
  now = new Date(),
} = {}) {
  const stamp = localStamp(now);
  const range = rangeLabel(episodeNos);
  const defaultDir = join(runsRootDir, slugify(projectTitle || projectId || 'project'), '提示词导出');
  const defaultName = `${range}_分镜提示词_${stamp}.txt`;
  let txtPath = '';
  if (String(outPath || '').trim()) {
    const raw = String(outPath).trim();
    const resolved = resolve(raw);
    let isDir = /[\\/]$/.test(raw);
    try { isDir = isDir || (existsSync(resolved) && statSync(resolved).isDirectory()); } catch { /* ignore */ }
    if (isDir) txtPath = join(resolved, defaultName);
    else txtPath = /\.txt$/i.test(resolved) ? resolved : `${resolved}.txt`;
  } else {
    txtPath = join(defaultDir, defaultName);
  }
  const manifestPath = manifestPathForTxt(txtPath);
  mkdirSync(dirname(txtPath), { recursive: true });
  return { txtPath, manifestPath };
}

export async function fetchProjectEpisodes(base, token, projectId) {
  const res = await httpJsonPaged(`${base}/api/v1/story-projects/${projectId}/episodes?page=1&limit=200`, { token });
  return {
    status: res.status,
    items: res.json?.data?.items || [],
  };
}

export async function fetchProjectPromptCatalog(base, token, projectId) {
  const assetsRes = await httpJsonPaged(`${base}/api/v1/story-projects/${projectId}/assets?page=1&limit=100`, { token });
  if (assetsRes.status !== 200) {
    return { status: assetsRes.status, assets: [], catalog: [], error: `读取项目资产失败（HTTP ${assetsRes.status}）` };
  }
  const assets = assetsRes.json?.data?.items || [];
  const variantsByAsset = await fetchVariantsByAsset(base, token, assets, { concurrency: 8 });
  // 与 refcheck/run_advance 同口径：只有 userFileId、还没有 imageUrl 的在用变体也算有图；
  // refIndex 仅用于校验/解析，实际生成时 run_advance 会把 userFileId 换成签名 URL。
  const variantsForIndex = new Map([...variantsByAsset.entries()].map(([id, list]) => [
    id,
    (list || []).map((variant) => ({
      ...variant,
      imageUrl: variant.imageUrl || (variant.userFileId ? `user-file:${variant.userFileId}` : ''),
    })),
  ]));
  return {
    status: 200,
    assets,
    catalog: buildPromptCatalog(assets, variantsByAsset),
    refIndex: buildRefIndex(assets, variantsForIndex),
    error: '',
  };
}

/** 从项目视频模型 schema 提取导出/导入共用的硬限制（模型未找到时返回 null，不阻断）。 */
export function videoLimitsFromTools(toolsRes, project) {
  const tools = toolsRes?.json?.data?.items || [];
  const meta = project?.metadata && typeof project.metadata === 'object' ? project.metadata : {};
  const tool = findVideoTool(tools, meta);
  if (!tool) return null;
  const schema = tool.userInputSchema && typeof tool.userInputSchema === 'object' ? tool.userInputSchema : {};
  const durations = (schema.duration?.options || []).map((option) => Number(option?.value)).filter((value) => value > 0);
  return {
    modelName: String(tool.name || tool.displayName || tool.modelName || tool.slug || ''),
    promptMaxLength: Number(schema.prompt?.maxLength) || 0,
    maxImages: Number(schema.images?.maxFiles) || 0,
    maxDurationSec: durations.length ? Math.max(...durations) : 0,
    schema,
  };
}

/**
 * 导出多集分镜提示词到 TXT + 同名 manifest。
 * episodeNos 为空表示导出项目下所有有分镜的集。
 */
export async function exportPromptBatch({
  base,
  token,
  projectId,
  projectTitle = '',
  episodeNos = [],
  outPath = '',
  runsRootDir = runsRoot(),
  now = new Date(),
} = {}) {
  const result = {
    ok: false,
    filePath: '',
    manifestPath: '',
    batchId: '',
    projectId: String(projectId || ''),
    projectTitle: String(projectTitle || ''),
    episodes: [],
    shots: 0,
    bytes: 0,
    catalogCount: 0,
    skippedEpisodes: [],
    blockers: [],
  };
  if (!projectId) {
    result.blockers.push('缺少 projectId（或提供可用 runId）');
    return result;
  }
  if (!token) {
    result.blockers.push('登录态无效：请点击 DSH 左栏的【MyReels Studio】，在任务列表面板点【登录】按钮，用 MyReels 网页授权后重试（不要给用户发本机地址/插件路由链接）');
    return result;
  }

  const [projectRes, episodesRes, catalogData, toolsRes] = await Promise.all([
    httpJson(`${base}/api/v1/story-projects/${projectId}`, { token }),
    fetchProjectEpisodes(base, token, projectId),
    fetchProjectPromptCatalog(base, token, projectId),
    httpJson(`${base}/api/v1/tools?limit=400`, { token }).catch(() => null),
  ]);
  if (projectRes.status !== 200) {
    result.blockers.push(`读取故事项目失败（HTTP ${projectRes.status}）`);
    return result;
  }
  if (episodesRes.status !== 200) {
    result.blockers.push(`读取项目集列表失败（HTTP ${episodesRes.status}）`);
    return result;
  }
  if (catalogData.status !== 200) {
    result.blockers.push(catalogData.error || `读取项目资产失败（HTTP ${catalogData.status}）`);
    return result;
  }

  const project = projectRes.json?.data || {};
  const title = String(projectTitle || project.title || projectId);
  result.projectTitle = title;
  const allEpisodes = episodesRes.items;
  const requested = [...new Set((episodeNos || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  const byEpisodeNo = new Map(allEpisodes.map((episode) => [Number(episode.episodeNo), episode]));
  let targetEpisodes = requested.length
    ? requested.map((no) => byEpisodeNo.get(no)).filter(Boolean)
    : [...allEpisodes];
  for (const no of requested) {
    if (!byEpisodeNo.has(no)) result.skippedEpisodes.push(`第${no}集（项目中不存在）`);
  }
  targetEpisodes = targetEpisodes
    .filter((episode) => Number(episode.episodeNo) > 0)
    .sort((a, b) => Number(a.episodeNo) - Number(b.episodeNo));
  if (!targetEpisodes.length) {
    result.blockers.push(requested.length ? `所选集在项目中不存在：${requested.join('、')}` : '项目里没有可导出的集');
    return result;
  }

  const shotLists = await mapConcurrent(targetEpisodes, 4, async (episode) => {
    const res = await httpJsonPaged(`${base}/api/v1/story-episodes/${episode.id}/shots`, { token });
    return { episode, status: res.status, shots: res.json?.data?.items || [] };
  });
  const failed = shotLists.find((item) => item.status !== 200);
  if (failed) {
    result.blockers.push(`读取第${failed.episode.episodeNo}集分镜失败（HTTP ${failed.status}）；整批未导出，避免文件缺集`);
    return result;
  }
  const preparedEpisodes = [];
  for (const { episode, shots } of shotLists) {
    if (!shots.length) {
      result.skippedEpisodes.push(`第${episode.episodeNo}集（没有分镜）`);
      continue;
    }
    preparedEpisodes.push({
      id: episode.id,
      episodeId: episode.id,
      episodeNo: Number(episode.episodeNo),
      title: episode.title || `第${episode.episodeNo}集`,
      shots: [...shots]
        .sort((a, b) => Number(a.shotNo) - Number(b.shotNo))
        .map((shot) => ({
          ...shot,
          prompt: String(shot.prompt || shot.description || ''),
        })),
    });
  }
  if (!preparedEpisodes.length) {
    result.blockers.push('所选集都还没有分镜，无法导出提示词');
    return result;
  }

  const batchId = `${localStamp(now)}-${randomBytes(3).toString('hex')}`;
  const limits = videoLimitsFromTools(toolsRes, project);
  const videoLimits = limits ? {
    modelName: limits.modelName,
    promptMaxLength: limits.promptMaxLength,
    maxDurationSec: limits.maxDurationSec,
    maxImages: limits.maxImages,
  } : null;
  const pkg = buildPromptExportPackage({
    projectId,
    projectTitle: title,
    batchId,
    exportedAt: now.toISOString(),
    episodes: preparedEpisodes,
    catalog: catalogData.catalog,
    videoLimits,
  });
  const paths = resolvePromptExportPaths({
    outPath,
    projectTitle: title,
    projectId,
    episodeNos: preparedEpisodes.map((episode) => episode.episodeNo),
    runsRootDir,
    now,
  });
  writeFileSync(paths.txtPath, `\uFEFF${pkg.text}`, 'utf8');
  writeFileSync(paths.manifestPath, `${JSON.stringify(pkg.manifest, null, 2)}\n`, 'utf8');

  result.ok = true;
  result.filePath = paths.txtPath;
  result.manifestPath = paths.manifestPath;
  result.batchId = batchId;
  result.episodes = preparedEpisodes.map((episode) => episode.episodeNo);
  result.shots = pkg.shotCount;
  result.bytes = Buffer.byteLength(pkg.text, 'utf8');
  result.catalogCount = pkg.catalogCount;
  return result;
}

function collectUsedAssetRefs(shot) {
  const out = [];
  for (const variant of shot?.variants || []) {
    const groups = variant?.usedAssets && typeof variant.usedAssets === 'object' ? Object.values(variant.usedAssets) : [];
    for (const group of groups) {
      if (!Array.isArray(group)) continue;
      for (const item of group) {
        if (!item || typeof item !== 'object') continue;
        out.push({
          assetId: item.assetId || '',
          assetName: item.assetName || item.name || '',
          variantId: item.variantId || '',
          variantName: item.variantName || item.name || '',
        });
      }
    }
  }
  return out;
}

function labelOf(episodeNo, shotNo) {
  return `第${episodeNo}集 分镜${shotNo}`;
}

function emptyImportResult(dryRun) {
  return {
    ok: false,
    dryRun,
    filePath: '',
    manifestPath: '',
    projectId: '',
    projectTitle: '',
    episodes: [],
    totalEntries: 0,
    matched: 0,
    planned: 0,
    updated: 0,
    unchanged: 0,
    refsAdded: 0,
    refsNormalized: 0,
    shotsWithRefsRepaired: [],
    applied: [],
    blocked: [],
    failed: [],
    ignored: [],
    unresolvedRefs: [],
    warnings: [],
    blockers: [],
  };
}

/**
 * 导入优化后的提示词文件。
 * dryRun=true（默认）只做匹配、冲突检查、台词保真与参考图修复预演，不 PUT。
 */
export async function importPromptBatch({
  base,
  token,
  filePath,
  manifestPath = '',
  projectId = '',
  episodeNo = 0,
  dryRun = true,
  allowDialogueChange = false,
  force = false,
  repairRefs = true,
  bindMentions = true,
  concurrency = 4,
  now = () => new Date(),
} = {}) {
  const result = emptyImportResult(dryRun !== false);
  const runDry = dryRun !== false;
  if (!filePath) {
    result.blockers.push('缺少 filePath（要导入的 TXT 路径）');
    return result;
  }
  if (!token) {
    result.blockers.push('登录态无效：请点击 DSH 左栏的【MyReels Studio】，在任务列表面板点【登录】按钮，用 MyReels 网页授权后重试（不要给用户发本机地址/插件路由链接）');
    return result;
  }
  const txtPath = resolve(String(filePath));
  result.filePath = txtPath;
  let text = '';
  try {
    const info = statSync(txtPath);
    if (!info.isFile()) throw new Error('不是文件');
    if (info.size > MAX_PROMPT_IMPORT_BYTES) {
      result.blockers.push(`文件过大：${(info.size / 1024 / 1024).toFixed(1)} MB > ${MAX_PROMPT_IMPORT_BYTES / 1024 / 1024} MB`);
      return result;
    }
    text = readFileSync(txtPath, 'utf8');
  } catch (error) {
    result.blockers.push(`读取提示词文件失败：${error?.message || error}`);
    return result;
  }

  let manifest = null;
  const autoManifest = manifestPathForTxt(txtPath);
  const wantedManifest = manifestPath ? resolve(String(manifestPath)) : autoManifest;
  if (existsSync(wantedManifest)) {
    try {
      const parsed = JSON.parse(readFileSync(wantedManifest, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.episodes)) {
        throw new Error('缺少 episodes');
      }
      if (parsed.kind && parsed.kind !== PROMPT_TRANSFER_MANIFEST_KIND) {
        result.warnings.push(`清单 kind=${parsed.kind}，按分镜提示词清单继续校验`);
      }
      manifest = parsed;
      result.manifestPath = wantedManifest;
    } catch (error) {
      result.blockers.push(`读取导出清单失败（${basename(wantedManifest)}）：${error?.message || error}`);
      return result;
    }
  } else if (manifestPath) {
    result.blockers.push(`找不到指定的清单文件：${wantedManifest}`);
    return result;
  } else {
    result.warnings.push('未找到同名导出清单（.manifest.json）：按集号+分镜号匹配，无法检测导出后被并发修改的分镜');
  }

  const parsed = parsePromptImport(text);
  if (!parsed.ok) {
    for (const error of parsed.errors) result.blockers.push(`文件解析失败：${error}`);
    return result;
  }
  result.totalEntries = parsed.entries.length;
  if (manifest?.projectId && projectId && String(manifest.projectId) !== String(projectId)) {
    result.blockers.push(`projectId 不一致：清单=${manifest.projectId}，参数=${projectId}`);
    return result;
  }
  const targetProjectId = String(projectId || manifest?.projectId || '');
  if (!targetProjectId) {
    result.blockers.push('无法确定故事项目：批量文件需要随文件导出的 manifest.json，或显式传 projectId/runId');
    return result;
  }
  result.projectId = targetProjectId;

  const [projectRes, episodesRes, catalogData, toolsRes] = await Promise.all([
    httpJson(`${base}/api/v1/story-projects/${targetProjectId}`, { token }),
    fetchProjectEpisodes(base, token, targetProjectId),
    fetchProjectPromptCatalog(base, token, targetProjectId),
    httpJson(`${base}/api/v1/tools?limit=400`, { token }).catch(() => null),
  ]);
  if (projectRes.status !== 200) {
    result.blockers.push(`读取故事项目失败（HTTP ${projectRes.status}）`);
    return result;
  }
  if (episodesRes.status !== 200) {
    result.blockers.push(`读取项目集列表失败（HTTP ${episodesRes.status}）`);
    return result;
  }
  if (catalogData.status !== 200) {
    result.blockers.push(catalogData.error || `读取项目资产失败（HTTP ${catalogData.status}）`);
    return result;
  }
  const project = projectRes.json?.data || {};
  result.projectTitle = String(project.title || manifest?.projectTitle || '');
  const limits = videoLimitsFromTools(toolsRes, project);
  const videoSchema = limits?.schema || null;
  const episodes = episodesRes.items.map((episode) => ({
    ...episode,
    episodeNo: Number(episode.episodeNo),
  }));
  const byEpisodeNo = new Map(episodes.map((episode) => [episode.episodeNo, episode]));
  const catalog = catalogData.catalog;

  const entries = parsed.entries.map((entry) => ({ ...entry }));
  if (!parsed.hasEpisodeHeader) {
    let fallbackEpisodeNo = 0;
    if (manifest?.episodes?.length === 1) fallbackEpisodeNo = Number(manifest.episodes[0].episodeNo) || 0;
    if (!fallbackEpisodeNo && Number(episodeNo) > 0) fallbackEpisodeNo = Number(episodeNo);
    if (!fallbackEpisodeNo && episodes.length === 1) fallbackEpisodeNo = episodes[0].episodeNo;
    if (!fallbackEpisodeNo) {
      result.blockers.push('文件没有“=== 第 N 集 ===”集标记：请传 episodeNo，或使用带同名 manifest 的导出文件');
      return result;
    }
    if (!byEpisodeNo.has(fallbackEpisodeNo)) {
      result.blockers.push(`第${fallbackEpisodeNo}集在项目中不存在`);
      return result;
    }
    for (const entry of entries) entry.episodeNo = fallbackEpisodeNo;
  }
  result.episodes = [...new Set(entries.map((entry) => entry.episodeNo).filter((n) => Number.isInteger(n) && n > 0))].sort((a, b) => a - b);

  // manifest 索引：有清单时按导出的稳定 shotId 对应，避免分镜重新编号后错配。
  const manifestShotIndex = new Map();
  for (const episode of manifest?.episodes || []) {
    const epNo = Number(episode.episodeNo);
    for (const shot of episode.shots || []) {
      manifestShotIndex.set(`${epNo}:${Number(shot.shotNo)}`, shot);
    }
  }
  const grouped = new Map();
  for (const entry of entries) {
    const list = grouped.get(entry.episodeNo) || [];
    list.push(entry);
    grouped.set(entry.episodeNo, list);
  }
  for (const [epNo, list] of grouped) {
    if (!byEpisodeNo.has(epNo)) {
      for (const entry of list) result.ignored.push(`${labelOf(epNo, entry.shotNo)}：项目中不存在第${epNo}集，已忽略`);
    }
  }
  const existingEpisodeNos = [...grouped.keys()].filter((epNo) => byEpisodeNo.has(epNo));
  if (!existingEpisodeNos.length) {
    result.blockers.push('文件中的集在当前项目中都不存在，未导入');
    return result;
  }
  const liveShotResults = await mapConcurrent(existingEpisodeNos, 4, async (epNo) => {
    const episode = byEpisodeNo.get(epNo);
    const res = await httpJsonPaged(`${base}/api/v1/story-episodes/${episode.id}/shots`, { token });
    return { epNo, status: res.status, shots: res.json?.data?.items || [] };
  });
  const shotsByEpisodeNo = new Map();
  for (const item of liveShotResults) {
    if (item.status !== 200) {
      result.blockers.push(`读取第${item.epNo}集分镜失败（HTTP ${item.status}）`);
      continue;
    }
    shotsByEpisodeNo.set(item.epNo, item.shots);
  }
  if (result.blockers.length) return result;

  const targets = [];
  for (const entry of [...entries].sort((a, b) => (a.episodeNo - b.episodeNo) || (a.shotNo - b.shotNo))) {
    const epNo = entry.episodeNo;
    const shots = shotsByEpisodeNo.get(epNo);
    if (!shots) continue;
    const label = labelOf(epNo, entry.shotNo);
    const incoming = canonicalPromptText(entry.prompt);
    if (!incoming) {
      result.blocked.push(`${label}：导入的提示词为空，已跳过`);
      continue;
    }
    let shot = null;
    let manifestShot = null;
    if (manifest) {
      manifestShot = manifestShotIndex.get(`${epNo}:${entry.shotNo}`) || null;
      if (!manifestShot) {
        result.ignored.push(`${label}：不在导出清单中，已忽略`);
        continue;
      }
      shot = shots.find((item) => String(item.id) === String(manifestShot.shotId)) || null;
      if (!shot) {
        result.ignored.push(`${label}：导出清单记录的分镜已不存在，已忽略`);
        continue;
      }
    } else {
      shot = shots.find((item) => Number(item.shotNo) === entry.shotNo) || null;
      if (!shot) {
        result.ignored.push(`${label}：当前集没有编号 ${entry.shotNo} 的分镜，已忽略`);
        continue;
      }
    }
    if (targets.some((target) => target.shot.id === shot.id)) {
      result.ignored.push(`${label}：与清单中其它条目指向同一分镜，已忽略重复项`);
      continue;
    }
    result.matched += 1;
    const currentPrompt = canonicalPromptText(String(shot.prompt || shot.description || ''));
    const repair = repairPromptReferences({
      incomingPrompt: incoming,
      currentPrompt,
      catalog,
      boundRefs: collectUsedAssetRefs(shot),
      restoreMissing: repairRefs !== false,
      bindMentions: repairRefs !== false && bindMentions !== false,
    });
    const candidate = repair.prompt;
    if (!candidate) {
      result.blocked.push(`${label}：修复参考图绑定后提示词为空，已跳过`);
      continue;
    }
    for (const item of repair.ambiguousMentions || []) {
      result.warnings.push(`${label}：正文提到${item.assetTypeLabel}「${item.assetName}」，但有多个可用变体，未自动绑定；候选：${(item.candidates || []).join('、')}`);
    }
    for (const item of repair.rebound || []) {
      result.warnings.push(`${label}：${item.assetTypeLabel}参考图已变更 ${item.from} → ${item.to}；请核对新造型/时段与剧本、画面一致（绑定准确性优先）`);
    }
    // 参考图绑定准确性优先：任何未解析/缺图/歧义标签都视为硬阻断，不写入后让生成阶段才发现缺图。
 if ((repair.unresolved || []).length) {
      const details = repair.unresolved.map((issue) => {
        const suggestions = issue.candidates?.length ? `，候选：${issue.candidates.join('、')}` : '';
        const text = `${issue.raw || issue.tag || '(标签)'} — ${issue.status}${suggestions}`;
        result.unresolvedRefs.push(`${label}：${text}`);
        return text;
      });
      result.blocked.push(`${label}：参考图绑定无法解析（${details.join('；')}），已拒绝写入；必须改为目录中存在且有图的变体标签或删除该标签后再导入`);
  continue;
 }
 // 回写前预检模型硬约束（提示词超长、参考图数量超限等）：不满足就不写，避免回写后还要二次调整。
    if (videoSchema && catalogData.refIndex) {
      const check = shotPreflight({ ...shot, prompt: candidate }, catalogData.refIndex, videoSchema);
      const errors = (check.issues || []).filter((issue) => issue.level === 'error');
      if (errors.length) {
        result.blocked.push(`${label}：修复参考图后仍不满足模型硬约束（${errors.map((issue) => issue.message).join('；')}），已拒绝写入；请按导出文件头部的模型限制精简/调整优化稿（不得删改台词）后再导入`);
        continue;
      }
    }
    // 冲突以「修复后的最终文本」比较：已经导入并补好标签的分镜再次导入应视为无需改动，而不是哈希冲突。
    if (manifestShot?.promptHash && promptHash(currentPrompt) !== manifestShot.promptHash && candidate !== currentPrompt && !force) {
      result.blocked.push(`${label}：导出后故事台提示词已被修改（与清单哈希不一致），为防止覆盖已跳过；确认要覆盖请传 force=true`);
      continue;
    }
 if (candidate === currentPrompt) {
  result.unchanged += 1;
  continue;
 }
 // 正文与参考图匹配采用“事实提醒”：只对实际发生变化的更新生成提醒，
 // 未变化的历史分镜保持原样；是否必须补绑/是否只是背景提及由 Agent 对照剧本判断，不硬拦截。
 const mentionIssues = auditPromptReferenceMatch({ prompt: candidate, catalog });
 if (mentionIssues.length) {
  // 代码只回报可疑提及等事实，是否必须绑定/属于背景元素由 Agent 对照剧本和画面判断，不硬拦截。
  result.warnings.push(`${label}：正文/参考图匹配提醒（${mentionIssues.map((issue) => issue.message).join('；')}）；请 Agent 对照剧本与画面确认是否需要补绑或精简该描述后再生成`);
 }
    const diff = dialogueDiff(currentPrompt, candidate);
    if (diff.changed && allowDialogueChange !== true) {
      result.blocked.push(`${label}：台词有改动，已拒绝写入（新增：${diff.added.join(' / ') || '无'}；删除：${diff.removed.join(' / ') || '无'}）。分镜台词须与剧本逐字一致；确需改台词请先征得用户同意，再传 allowDialogueChange=true`);
      continue;
    }
    const refSummary = [];
    for (const item of repair.added) {
      result.refsAdded += 1;
      refSummary.push(`${item.reason === 'restored' ? '补回' : '补绑'}${item.tag}`);
    }
    for (const item of repair.normalized) {
      result.refsNormalized += 1;
      refSummary.push(`规范为${item.to}`);
    }
    if (refSummary.length) result.shotsWithRefsRepaired.push(`${label}：${refSummary.join('；')}`);
    targets.push({ entry, shot, label, candidate, repair });
  }
  if (result.matched === 0) {
    result.blockers.push('文件中的分镜都没有匹配到当前故事台分镜（详见 ignored）；未写入任何内容');
  }
  result.planned = targets.length;

  if (!runDry && targets.length) {
    const limit = Math.max(1, Math.min(8, Math.floor(Number(concurrency) || 4)));
    await mapConcurrent(targets, limit, async (target) => {
      const updatedAt = now().toISOString();
      const currentMeta = target.shot.metadata && typeof target.shot.metadata === 'object' ? target.shot.metadata : {};
      // 与 WebUI 单集导入写同一组字段：故事台草稿/videoPrompt 优先于旧 shot.prompt，必须同步刷新。
      const metadata = {
        ...currentMeta,
        videoPrompt: target.candidate,
        videoPromptUpdatedAt: updatedAt,
        videoPromptSource: 'story_workbench_prompt_import',
        storyWorkbenchDraftPrompt: target.candidate.trim(),
        storyWorkbenchDraftPromptUpdatedAt: updatedAt,
      };
      const res = await httpJson(`${base}/api/v1/story-shots/${target.shot.id}`, {
        method: 'PUT',
        token,
        body: {
          description: target.candidate,
          prompt: target.candidate,
          metadata,
        },
      }).catch((error) => ({ status: 'ERR', json: null, text: String(error?.message || error) }));
      if (res.status === 200) {
        result.updated += 1;
        result.applied.push(`${target.label}（${target.shot.id}）`);
      } else {
        result.failed.push(`${target.label}：写入失败（HTTP ${res.status}${res.text ? `：${String(res.text).slice(0, 120)}` : ''}）`);
      }
    });
    result.applied.sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true }));
  }
  result.ok = result.blockers.length === 0 && result.blocked.length === 0 && result.failed.length === 0;
  return result;
}

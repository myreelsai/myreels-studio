/**
 * 分镜显式重做闸门：默认流程只生成、生成后不抽帧验收也不重抽。
 * 仅当用户明确点名要求重做某个已有视频的分镜时，才用这里的计数/上限做保护；
 * 具体要不要重做、怎么改由用户决定，Agent 不得主动触发。
 */
export const MAX_AUTO_REROLLS_PER_SHOT = 1;

export function evaluateShotReroll({ used = 0, confirmed = false, max = MAX_AUTO_REROLLS_PER_SHOT } = {}) {
  const count = Math.max(0, Math.floor(Number(used) || 0));
  const limit = Math.max(0, Math.floor(Number(max) || 0));
  if (count < limit) return { allow: true, needsConfirm: false, used: count, max: limit, reason: '' };
  if (confirmed) return { allow: true, needsConfirm: false, confirmed: true, used: count, max: limit, reason: '' };
  return {
    allow: false,
    needsConfirm: true,
    used: count,
    max: limit,
    reason: `该分镜已重抽 ${count} 次（上限 ${limit} 次/镜）：需人工确认后再抽（传 confirmReroll=true），并先说明要改哪里`,
  };
}

/** 读取某分镜的历史重抽记录。 */
export function shotRerollRecord(shotRerolls, shotNo) {
  const key = String(shotNo ?? '');
  const map = shotRerolls && typeof shotRerolls === 'object' ? shotRerolls : {};
  const row = map[key] && typeof map[key] === 'object' ? map[key] : {};
  return {
    count: Math.max(0, Math.floor(Number(row.count) || 0)),
    points: Math.max(0, Number(row.points) || 0),
    lastAt: String(row.lastAt || ''),
  };
}

/** 累加一次重抽记录（返回新的 map，不改入参）。 */
export function recordShotReroll(shotRerolls, shotNo, { points = 0, at = new Date().toISOString() } = {}) {
  const key = String(shotNo ?? '');
  const map = shotRerolls && typeof shotRerolls === 'object' ? { ...shotRerolls } : {};
  const prev = shotRerollRecord(map, key);
  map[key] = { count: prev.count + 1, points: prev.points + Math.max(0, Number(points) || 0), lastAt: at };
  return map;
}

/** 汇总成一句事实文案（给消息/回报用）。 */
export function rerollSummaryText(shotRerolls, shotNos = []) {
  const parts = [];
  for (const no of shotNos) {
    const row = shotRerollRecord(shotRerolls, no);
    if (row.count > 0) parts.push(`分镜 ${no} 已重抽 ${row.count} 次/累计 ${row.points} 点`);
  }
  return parts.join('；');
}
/** 把 qualityNotes（字符串或数组）规范成行列表。 */
export function qualityNoteList(notes) {
  const list = Array.isArray(notes) ? notes : [notes];
  return list.map((n) => String(n ?? '').trim()).filter(Boolean);
}

/**
 * 交付报告用的「重抽记录与已知瑕疵」小节（markdown 行）。
 * 用于 finish 的 review.md 与 report.md：即使某镜重抽后仍不合格，也照常合成并在这里留痕。
 */
export function rerollReportLines(shotRerolls = {}, qualityNotes = []) {
  const lines = [];
  const map = shotRerolls && typeof shotRerolls === 'object' ? shotRerolls : {};
  const rows = Object.keys(map)
    .map((k) => ({ shotNo: k, ...shotRerollRecord(map, k) }))
    .filter((row) => row.count > 0)
    .sort((a, b) => {
      const na = Number(a.shotNo);
      const nb = Number(b.shotNo);
      const va = Number.isFinite(na) ? na : Number.MAX_SAFE_INTEGER;
      const vb = Number.isFinite(nb) ? nb : Number.MAX_SAFE_INTEGER;
      return va - vb;
    });
  for (const row of rows) {
    lines.push(`- 镜 ${row.shotNo}：已重抽 ${row.count} 次，累计 ${row.points} 点`);
  }
  for (const note of qualityNoteList(qualityNotes)) lines.push(`- 备注：${note}`);
  if (rows.length) lines.push('- 以上镜头重抽过仍保留，建议在剪映里重点复核。');
  return lines;
}

/**
 * 就地累加一次重抽（并发提交安全：读-改-写之间没有 await）。
 * 返回同一个 map，便于调用方直接挂回 state。
 */
export function bumpShotReroll(shotRerolls, shotNo, { points = 0, at = new Date().toISOString() } = {}) {
  const map = shotRerolls && typeof shotRerolls === 'object' ? shotRerolls : {};
  const key = String(shotNo ?? '');
  const prev = map[key] && typeof map[key] === 'object' ? map[key] : { count: 0, points: 0 };
  map[key] = {
    count: Math.max(0, Math.floor(Number(prev.count) || 0)) + 1,
    points: Math.max(0, Number(prev.points) || 0) + Math.max(0, Number(points) || 0),
    lastAt: String(at || ''),
  };
  return map;
}

/**
 * 生成分镜前的提示词自检：只返回事实与建议，不下单、不阻断。
 * 目标是提高一次成功率：参考图占位、否定句锚错、长度接近上限。
 */
export function promptReadinessIssues({ prompt = '', imageCount = 0, maxLength = 0 } = {}) {
  const text = String(prompt || '');
  const issues = [];
  const hasImageTag = /<<<image\d+>>>/.test(text);
  const known = Number.isFinite(Number(imageCount)) && Number(imageCount) >= 0;
  const images = known ? Math.floor(Number(imageCount)) : -1;
  if (images > 0 && !hasImageTag) {
    issues.push(`编译后带 ${images} 张参考图，但提示词里没有 <<<imageN>>> 占位，模型可能忽略参考图`);
  }
  if (images === 0) {
    issues.push('该镜没有可用参考图（纯文本生成），角色/场景一致性风险高');
  }
  // images = -1 表示调用方拿不到参考图数量：跳过与参考图相关的判断，避免误报。
  const negations = (text.match(/不是|不要|不能|禁止|避免|切勿/g) || []).length;
  if (negations >= 3) {
    issues.push(`否定表述 ${negations} 处，模型容易锚错；建议改成正向描述（“是/只有/保持”）`);
  }
  const limit = Math.max(0, Math.floor(Number(maxLength) || 0));
  if (limit > 0 && text.length > limit * 0.9) {
    issues.push(`提示词 ${text.length} 字已接近上限 ${limit} 字，建议先精简`);
  }
  return issues;
}

/**
 * 剧本保真检查（只给事实）：提示词相对剧本节选是否新增了数量事实、台词是否对得上。
 * 目的：优化提示词提高一次成功率时，不能脱离剧本内容。
 */
export function promptFidelityIssues({ prompt = '', scriptExcerpt = '' } = {}) {
  const p = String(prompt || '');
  const src = String(scriptExcerpt || '');
  const issues = [];
  if (!p.trim() || !src.trim()) return issues;

  // 1) 数量事实：阿拉伯数字 / 中文数字 + 量词，剧本节选里没有的提示可能新增了事实
  const tokens = new Set();
  for (const m of p.matchAll(/(\d{1,3})\s*(根|岁|个|张|次|块|枚|件|人|位)/g)) tokens.add(m[0].replace(/\s+/g, ''));
  for (const m of p.matchAll(/([一二三四五六七八九十两]{1,3})\s*(根|岁|个|张|次|块|枚|件)/g)) tokens.add(m[0].replace(/\s+/g, ''));
  const zhMap = { 1: '一', 2: '两', 3: '三', 4: '四', 5: '五', 6: '六', 7: '七', 8: '八', 9: '九', 10: '十' };
  const arMap = Object.fromEntries(Object.entries(zhMap).map(([k, v]) => [v, k]));
  const missing = [...tokens].filter((token) => {
    const num = token.replace(/[^0-9一二三四五六七八九十两]/g, '');
    const unit = token.slice(num.length);
    if (!unit) return true;
    const candidates = new Set([num]);
    if (/^\d+$/.test(num)) {
      if (zhMap[Number(num)]) candidates.add(zhMap[Number(num)]);
      if (Number(num) === 2) candidates.add('二');
    } else if (arMap[num]) {
      candidates.add(arMap[num]);
    }
    // 数字（阿拉伯/中文写法互换后）+ 单位出现即视为对得上；完全没有才算可能新增事实
    return ![...candidates].some((n) => src.includes(n) && src.includes(unit));
  });
  if (missing.length) {
    issues.push({
      code: 'fidelity-quantity',
      level: 'warn',
      message: `提示词里的数量「${missing.slice(0, 4).join('、')}」未在剧本节选中找到，确认没有新增事实（保真优先，以剧本为准）`,
    });
  }

  // 2) 引号台词：提示词里有对白但剧本节选完全对不上，提示核对台词来源
  const lines = [...p.matchAll(/[“"]([^”"]{4,})[”"]/g)].map((m) => m[1].trim()).filter(Boolean);
  if (lines.length) {
    const matched = lines.filter((line) => {
      const key = line.slice(0, 8);
      return key && src.includes(key);
    });
    if (!matched.length) {
      issues.push({
        code: 'fidelity-dialogue',
        level: 'warn',
        message: '提示词含引号台词，但没一句能在剧本节选里对上；请核对台词是否来自剧本',
      });
    }
  }
  return issues;
}

export function summarizePoints(balancePayload) {
  const data = balancePayload?.data ?? balancePayload;
  if (!Array.isArray(data)) return null;
  let total = 0;
  for (const bucket of data) {
    total += Number(bucket?.base_points || 0) + Number(bucket?.bonus_points || 0);
  }
  return total;
}

export function parsePathList(payload) {
  const data = payload?.data ?? payload;
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.items)) return data.items;
  return [];
}

export function parseEpisodeNo(text) {
  const m = String(text || '').match(/第\s*(\d+)\s*集/);
  return m ? Number(m[1]) : 1;
}

export function compactNulls(value) {
  // 深度去掉 null/undefined：工具输出必须是无损 JSON，undefined 键会被序列化丢掉，
  // Harness 会判定 "not lossless JSON" 而整次调用失败。
  if (Array.isArray(value)) {
    return value.map((item) => compactNulls(item)).filter((item) => item !== undefined);
  }
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) {
      const item = compactNulls(value[key]);
      if (item === null || item === undefined) delete value[key];
      else value[key] = item;
    }
  }
  return value;
}

/**
 * 有界并发 map：结果顺序与输入一致，最多同时跑 limit 个 worker。
 * 用于把「逐个资产/变体」的独立网络请求并行化，避免延迟随数量线性叠加；
 * 与 Promise.all(items.map(...)) 的区别是不会一次性打满接口。
 */
export async function mapConcurrent(items, limit, worker) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return [];
  const max = Math.max(1, Math.min(Number(limit) || 1, list.length));
  const results = new Array(list.length);
  let cursor = 0;
  let firstError = null;
  const runners = Array.from({ length: max }, async () => {
    while (!firstError && cursor < list.length) {
      const index = cursor;
      cursor += 1;
      try {
        results[index] = await worker(list[index], index);
      } catch (error) {
        if (!firstError) firstError = error;
      }
    }
  });
  // 等所有已启动 worker 完全退出后再抛错，避免调用方 finally 清理临时目录时
  // 仍有 ffmpeg 等子任务在写文件（Windows 会抛 EBUSY 并掩盖原始错误）。
  await Promise.all(runners);
  if (firstError) throw firstError;
  return results;
}

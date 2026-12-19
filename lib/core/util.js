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

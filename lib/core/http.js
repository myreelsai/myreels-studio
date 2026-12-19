export class ApiError extends Error {
  constructor(status, text, json) {
    super(`HTTP ${status}`);
    this.name = 'ApiError';
    this.status = status;
    this.text = text;
    this.json = json;
  }
}

const RETRYABLE = new Set([429, 502, 503, 504]);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * JSON 请求：网络异常/429/5xx 自动重试 2 次（指数退避），最终失败返回
 * `{ status:'ERR', ok:false, error }`，调用方仍可用 status 判断，额外拿到 error 详情。
 */
export async function httpJson(url, { method = 'GET', token = '', body = null, timeout = 20000, apiKey = '', headers: extraHeaders = null } = {}, attempt = 0) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const headers = { Accept: 'application/json', ...(extraHeaders || {}) };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (apiKey) headers['X-API-Key'] = apiKey;
    if (body) headers['Content-Type'] = 'application/json';
    const res = await fetch(url, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* keep null */
    }
    if (RETRYABLE.has(res.status) && attempt < 2) {
      clearTimeout(timer);
      await sleep(500 * (attempt + 1));
      return httpJson(url, { method, token, body, timeout, apiKey, headers: extraHeaders }, attempt + 1);
    }
    return { ok: res.ok, status: res.status, json, text };
  } catch (error) {
    if (attempt < 2) {
      clearTimeout(timer);
      await sleep(500 * (attempt + 1));
      return httpJson(url, { method, token, body, timeout, apiKey, headers: extraHeaders }, attempt + 1);
    }
    return { ok: false, status: 'ERR', json: null, text: String(error?.message || error), error };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 分页拉全：按服务端 data.pagination.hasMore 逐页取，直到取完或达到 maxPages。
 * 返回形状与 httpJson 一致（{ status, json }）；json.data.items 为合并后的全量，
 * 额外给出 pagination.total / fetched / truncated，方便调用方做一致性校验。
 */
export async function httpJsonPaged(url, { token = "", limit = 100, maxPages = 50, timeout = 20000 } = {}) {
  const all = [];
  let total = null;
  let last = null;
  for (let page = 1; page <= maxPages; page += 1) {
    let target = url;
    try {
      const u = new URL(url);
      u.searchParams.set("page", String(page));
      u.searchParams.set("limit", String(limit));
      target = u.toString();
    } catch { /* 非标准 URL 原样使用 */ }
    const r = await httpJson(target, { token, timeout });
    last = r;
    const d = r.json?.data || {};
    const items = Array.isArray(d.items) ? d.items : [];
    all.push(...items);
    if (typeof d.pagination?.total === "number") total = d.pagination.total;
    if (!d.pagination?.hasMore || !items.length) break;
  }
  const fetched = all.length;
  const truncated = total != null && fetched < total;
  return {
    status: last?.status ?? "ERR",
    ok: last?.ok ?? false,
    text: last?.text ?? "",
    json: { ...(last?.json || {}), data: { items: all, pagination: { total: total ?? fetched, fetched, truncated } } },
  };
}

export async function fetchBinary(url) {
  const res = await fetch(url);
  if (!res.ok) return null;
  return Buffer.from(await res.arrayBuffer());
}

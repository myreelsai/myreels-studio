/**
 * Single-shot JSON HTTP for canvas module.
 * NEVER retries: non-idempotent writes (POST /tasks, PUT canvas) must not be replayed on ambiguity.
 * GETs are also single-shot here; callers may retry read-only requests explicitly if needed.
 */
export async function fetchJsonOnce(url, { method = 'GET', token = '', apiKey = '', body = null, timeout = 20000, headers: extraHeaders = null } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const headers = { Accept: 'application/json', ...(extraHeaders || {}) };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (apiKey) headers['X-API-Key'] = apiKey;
    if (body !== null && body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(url, {
      method,
      headers,
      body: body !== null && body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* keep null */
    }
    return { ok: res.ok, status: res.status, json, text };
  } catch (error) {
    return { ok: false, status: 'ERR', json: null, text: String(error?.message || error), error };
  } finally {
    clearTimeout(timer);
  }
}

export function isAuthStatus(status) {
  return status === 401 || status === 403;
}

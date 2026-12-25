import { CODES, CanvasError } from './errors.js';

export const SCHEMA_VERSION = 2;

function baseMeta(meta = {}) {
  const out = { schemaVersion: SCHEMA_VERSION };
  for (const key of ['invocationId', 'requestId', 'operationRef', 'durationMs']) {
    if (meta[key] !== undefined && meta[key] !== null && meta[key] !== '') out[key] = meta[key];
  }
  return out;
}

export function ok(data = {}, meta = {}) {
  return { schemaVersion: SCHEMA_VERSION, ok: true, data: data && typeof data === 'object' ? data : { value: data }, meta: baseMeta(meta) };
}

export function fail(code, message, opts = {}) {
  const err = {
    code: Number.isFinite(Number(code)) ? Number(code) : CODES.INTERNAL,
    message: String(message || 'Canvas error'),
    stage: opts.stage || 'validate',
  };
  if (opts.reason) err.reason = String(opts.reason);
  if (opts.httpStatus !== undefined && opts.httpStatus !== null) err.httpStatus = opts.httpStatus;
  if (opts.requestId) err.requestId = String(opts.requestId);
  if (Array.isArray(opts.diagnostics) && opts.diagnostics.length) err.diagnostics = opts.diagnostics;
  const env = { schemaVersion: SCHEMA_VERSION, ok: false, error: err, meta: baseMeta(opts.meta || {}) };
  if (opts.extra && typeof opts.extra === 'object') env.data = opts.extra;
  return env;
}

export function fromError(error, meta = {}) {
  if (error instanceof CanvasError) {
    return fail(error.code, error.message, {
      stage: error.stage,
      reason: error.reason,
      httpStatus: error.httpStatus,
      requestId: error.httpRequestId || error.requestId,
      diagnostics: error.diagnostics,
      extra: error.extra,
      meta,
    });
  }
  return fail(CODES.INTERNAL, String(error?.message || error || 'Unexpected canvas error'), {
    stage: 'io',
    diagnostics: [String(error?.stack || error || '').slice(0, 800)].filter(Boolean).map((detail) => ({ detail })),
    meta,
  });
}

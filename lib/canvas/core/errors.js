/** Stable numeric error codes (mirrors dreamina-like exit-code semantics). */
export const CODES = Object.freeze({
  OK: 0,
  INTERNAL: 1,
  INVALID_INPUT: 2,
  NOT_FOUND: 3,
  CONFLICT: 4,
  NEEDS_CONFIRM: 10,
  NEEDS_LOGIN: 11,
  BLOCKED: 13,
  UNKNOWN: 20,
});

export const STAGES = Object.freeze([
  'resolve', 'auth', 'validate', 'fetch', 'conflict', 'backup', 'submit', 'poll', 'apply', 'io', 'permission', 'realtime',
]);

export class CanvasError extends Error {
  constructor(code, message, opts = {}) {
    super(String(message || 'Canvas error'));
    this.name = 'CanvasError';
    this.code = Number.isFinite(Number(code)) ? Number(code) : CODES.INTERNAL;
    this.stage = opts.stage || 'validate';
    this.diagnostics = Array.isArray(opts.diagnostics) ? opts.diagnostics : [];
    this.httpStatus = opts.httpStatus;
    this.requestId = opts.requestId;
    this.reason = opts.reason || '';
    this.extra = opts.extra && typeof opts.extra === 'object' ? opts.extra : undefined;
    this.httpRequestId = opts.httpRequestId || '';
  }
}

export function canvasError(code, message, opts) {
  return new CanvasError(code, message, opts);
}

export function diag(detail, suggestion) {
  return suggestion ? { detail: String(detail), suggestion: String(suggestion) } : { detail: String(detail) };
}

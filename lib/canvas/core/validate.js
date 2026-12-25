import { CODES, canvasError } from './errors.js';

const TYPE_CHECKS = {
  string: (v) => typeof v === 'string',
  number: (v) => typeof v === 'number' && Number.isFinite(v),
  integer: (v) => typeof v === 'number' && Number.isInteger(v),
  boolean: (v) => typeof v === 'boolean',
  object: (v) => !!v && typeof v === 'object' && !Array.isArray(v),
  array: (v) => Array.isArray(v),
};

/**
 * Validate params against a descriptor's param schema.
 * Only structural checks (required/type/enum/min/max) — never business defaults.
 */
export function validateParams(descriptor, params) {
  const spec = descriptor && descriptor.params && typeof descriptor.params === 'object' ? descriptor.params : {};
  const input = params && typeof params === 'object' && !Array.isArray(params) ? params : {};
  const diagnostics = [];
  for (const [name, rule] of Object.entries(spec)) {
    const value = input[name];
    const present = value !== undefined && value !== null && value !== '';
    if (rule.required && !present) {
      diagnostics.push({ detail: `缺少必填参数 params.${name}` });
      continue;
    }
    if (!present) continue;
    const check = TYPE_CHECKS[rule.type || 'string'];
    if (check && !check(value)) {
      diagnostics.push({ detail: `params.${name} 类型应为 ${rule.type}` });
      continue;
    }
    if (Array.isArray(rule.enum) && !rule.enum.includes(value)) {
      diagnostics.push({ detail: `params.${name} 只能是 ${rule.enum.join(' / ')}` });
    }
    if (typeof value === 'number') {
      if (typeof rule.min === 'number' && value < rule.min) diagnostics.push({ detail: `params.${name} 不能小于 ${rule.min}` });
      if (typeof rule.max === 'number' && value > rule.max) diagnostics.push({ detail: `params.${name} 不能大于 ${rule.max}` });
    }
  }
  if (diagnostics.length) {
    throw canvasError(CODES.INVALID_INPUT, `参数校验失败：${diagnostics[0].detail}`, { stage: 'validate', diagnostics });
  }
  return input;
}

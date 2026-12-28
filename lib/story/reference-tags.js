const OPEN_TO_CLOSE = { '(': ')', '（': '）' };

function isAtStart(source, index) {
  if (source[index] !== '(' && source[index] !== '（') return false;
  let i = index + 1;
  while (i < source.length && /\s/.test(source[i])) i += 1;
  return source[i] === '@' || source[i] === '＠';
}

function splitParts(inner) {
  let depth = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch === '(' || ch === '（') depth += 1;
    else if (ch === ')' || ch === '）') depth = Math.max(0, depth - 1);
    else if ((ch === '|' || ch === '｜') && depth === 0) {
      return {
        variant: inner.slice(0, i).trim(),
        asset: inner.slice(i + 1).trim(),
        hasSeparator: true,
      };
    }
  }
  return { variant: inner.trim(), asset: '', hasSeparator: false };
}

/**
 * 解析 (@变体 | 资产) 参考标签。资产/变体名称本身可以包含中文或英文括号，
 * 解析时会按嵌套括号找到真正的标签结尾，而不是遇到第一个右括号就截断。
 */
export function parseReferenceTags(text, { requireSeparator = true } = {}) {
  const source = String(text ?? '');
  const tags = [];
  for (let i = 0; i < source.length; i += 1) {
    if (!isAtStart(source, i)) continue;
    let at = i + 1;
    while (at < source.length && /\s/.test(source[at])) at += 1;
    const innerStart = at + 1;
    const stack = [OPEN_TO_CLOSE[source[i]]];
    let closeIndex = -1;
    for (let j = at + 1; j < source.length; j += 1) {
      const ch = source[j];
      if (ch === '(' || ch === '（') {
        stack.push(OPEN_TO_CLOSE[ch]);
      } else if (ch === ')' || ch === '）') {
        if (stack[stack.length - 1] === ch) {
          stack.pop();
          if (!stack.length) {
            closeIndex = j;
            break;
          }
        }
      }
    }
    if (closeIndex < 0) continue;
    const parts = splitParts(source.slice(innerStart, closeIndex));
    if (requireSeparator && !parts.hasSeparator) continue;
    if (requireSeparator && !parts.asset) continue;
    if (!parts.variant && !parts.asset) continue;
    tags.push({
      start: i,
      end: closeIndex + 1,
      raw: source.slice(i, closeIndex + 1),
      variant: parts.variant,
      asset: parts.asset,
      hasSeparator: parts.hasSeparator,
    });
    i = closeIndex;
  }
  return tags;
}

export function replaceReferenceTags(text, replacer, options = {}) {
  const source = String(text ?? '');
  const tags = parseReferenceTags(source, options);
  if (!tags.length) return source;
  let out = '';
  let cursor = 0;
  for (const tag of tags) {
    out += source.slice(cursor, tag.start);
    out += String(replacer(tag) ?? tag.raw);
    cursor = tag.end;
  }
  return out + source.slice(cursor);
}

/**
 * 分镜提示词改动护栏：只判断「台词有没有被改」，不改写任何内容。
 *
 * 背景（用户口径）：分镜提示词的运镜、构图、参考图绑定可以优化；
 * 但台词必须与剧本逐字一致，Agent 未经用户同意不得借优化之机改台词。
 * 这里只给事实（新增/删除了哪些台词行），由 shotfix 决定是否放行。
 */
// 与 voice.js 的台词抽取保持同一口径，另外补上全角花括号；
// 单字台词（如「走。」）也算台词，宁可拦一下也不要漏改。
const DIALOGUE_RE = /\{([^{}]+)\}|｛([^｛｝]+)｝|[“"]([^”"]+)[”"]|「([^」]+)」/g;

/** 抽出提示词里的台词片段（去空白、保序）。 */
export function dialogueLines(text) {
  const out = [];
  const source = String(text || '');
  DIALOGUE_RE.lastIndex = 0;
  let match;
  while ((match = DIALOGUE_RE.exec(source))) {
    const line = String(match[1] || match[2] || match[3] || match[4] || '').replace(/\s+/g, ' ').trim();
    if (line) out.push(line);
  }
  return out;
}

/** 对比改动前后的台词：返回新增与被删的行（同一句重复出现按次数算）。 */
export function dialogueDiff(beforeText, afterText) {
  const before = dialogueLines(beforeText);
  const after = dialogueLines(afterText);
  const pool = new Map();
  for (const line of before) pool.set(line, (pool.get(line) || 0) + 1);
  const added = [];
  for (const line of after) {
    const count = pool.get(line) || 0;
    if (count > 0) pool.set(line, count - 1);
    else added.push(line);
  }
  const removed = [];
  for (const [line, count] of pool) for (let i = 0; i < count; i += 1) removed.push(line);
  return { changed: added.length > 0 || removed.length > 0, added, removed, beforeCount: before.length, afterCount: after.length };
}

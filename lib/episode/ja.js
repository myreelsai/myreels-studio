/**
 * 日文断行：走 MeCab(fugashi) 的词边界，避免把同一个词切到两行（如长音、小假名、片假名词）。
 * 分词失败时自动退回按字数切，保证渲染不中断。
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const SCRIPT = join(HERE, '../../scripts/jp_segment.py');
const cache = new Map();

/** 批量把日文文本按词边界切成若干行（每行 <= limit 字符）。 */
export function splitJaTexts(texts, limit = 13, hard = 26) {
  const list = Array.isArray(texts) ? texts : [texts];
  const results = new Array(list.length);
  const pending = [];
  list.forEach((text, index) => {
    const key = `${limit}/${hard}:${text}`;
    if (cache.has(key)) {
      results[index] = cache.get(key);
      return;
    }
    pending.push({ index, key, text });
  });
  if (pending.length) {
    try {
      const payload = JSON.stringify({
        items: pending.map((item) => ({ id: String(item.index), text: item.text, soft: limit, hard })),
      });
      const python = process.env.MYREELS_PYTHON || 'python';
      const r = spawnSync(python, [SCRIPT], { input: payload, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 120000 });
      const parsed = r.status === 0 ? JSON.parse(String(r.stdout || '{}')) : {};
      const map = parsed.results || {};
      for (const item of pending) {
        const lines = map[String(item.index)];
        const value = Array.isArray(lines) && lines.length ? lines : hardSplit(item.text, limit);
        cache.set(item.key, value);
        results[item.index] = value;
      }
    } catch {
      for (const item of pending) {
        const value = hardSplit(item.text, limit);
        cache.set(item.key, value);
        results[item.index] = value;
      }
    }
  }
  return results;
}

function hardSplit(text, limit) {
  const chars = Array.from(String(text || ''));
  const out = [];
  for (let i = 0; i < chars.length; i += limit) out.push(chars.slice(i, i + limit).join(''));
  return out;
}
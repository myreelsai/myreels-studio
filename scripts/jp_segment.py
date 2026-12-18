#!/usr/bin/env python
"""日文断行：用 MeCab(fugashi) 在词边界切分，而不是按字数硬切。

stdin:  {"items": [{"id": "1", "text": "...", "limit": 13}], "maxLines": 2}
stdout: {"results": {"1": ["第一行", "第二行"]}}

只做换行/切段，不改一个字。
"""
import json
import sys

_TAGGER = None


def tagger():
    global _TAGGER
    if _TAGGER is None:
        import fugashi

        _TAGGER = fugashi.Tagger()
    return _TAGGER


def tokens_of(text: str):
    return [w.surface for w in tagger()(text)]


def split_tokens(tokens, limit):
    """按词边界均匀装箱：先算需要几行，再按均分宽度断行，避免只剩一两个字的尾巴。"""
    total = sum(len(t) for t in tokens)
    if total <= limit:
        return [''.join(tokens)]
    lines_needed = (total + limit - 1) // limit
    target = total / lines_needed
    lines = []
    current = ''
    for index, token in enumerate(tokens):
        remaining_lines = lines_needed - len(lines)
        # 超长单词（少见）：硬切
        if len(token) > limit:
            if current:
                lines.append(current)
                current = ''
            while len(token) > limit:
                lines.append(token[:limit])
                token = token[limit:]
            current = token
            continue
        if current and len(current) + len(token) > limit:
            lines.append(current)
            current = token
            continue
        if current and len(current) >= target - 0.5 and remaining_lines > 1:
            lines.append(current)
            current = token
            continue
        current += token
    if current:
        lines.append(current)

    # 助词不起头：能塞进上一行（允许 +1）就塞
    PARTICLES = set('はがをにでとへものやかねよ')
    merged = []
    for line in lines:
        if merged and line and line[0] in PARTICLES and len(merged[-1]) + 1 <= limit + 1:
            merged[-1] += line[0]
            line = line[1:]
        if line:
            merged.append(line)
    return merged


def main() -> int:
    payload = json.load(sys.stdin)
    items = payload.get('items') or []
    results = {}
    for item in items:
        text = str(item.get('text') or '').strip()
        limit = int(item.get('limit') or 13)
        if not text:
            results[str(item.get('id'))] = []
            continue
        try:
            results[str(item.get('id'))] = split_tokens(tokens_of(text), limit)
        except Exception:  # noqa: BLE001 - 分词失败就退回按长度硬切
            chunks = [text[i:i + limit] for i in range(0, len(text), limit)]
            results[str(item.get('id'))] = chunks
    json.dump({'results': results}, sys.stdout, ensure_ascii=False)
    return 0


if __name__ == '__main__':
    sys.exit(main())
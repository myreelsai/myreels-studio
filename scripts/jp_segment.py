#!/usr/bin/env python
"""日文切分：按「句读子句」切，优先一条一行（<= soft 字），必要时允许两行（<= hard 字）。

stdin:  {"items": [{"id": "1", "text": "...", "soft": 13, "hard": 26}]}
stdout: {"results": {"1": ["第一组", "第二组"]}}

规则：
1. 先按标点（、。！？…—）切成语义子句，标点跟在前一句末尾；
2. 子句 <= soft → 单独成组（一行显示）；
3. soft < 子句 <= hard → 保留（两行显示）；
4. 子句 > hard → 用 MeCab 词边界切成若干组（每组 <= hard）。
不修改任何文字。
"""
import json
import sys

PUNCT = set('、。！？，,.!?;:…—」』）')
_TAGGER = None


def tagger():
    global _TAGGER
    if _TAGGER is None:
        import fugashi

        _TAGGER = fugashi.Tagger()
    return _TAGGER


def tokens_of(text: str):
    out = []
    try:
        words = [w.surface for w in tagger()(text)]
    except Exception:  # noqa: BLE001 - 分词失败退回按字切
        words = list(text)
    for surface in words:
        if out and surface and surface[0] in PUNCT:
            out[-1] += surface
        else:
            out.append(surface)
    return out


def clauses_of(tokens):
    clauses = []
    current = ''
    for token in tokens:
        current += token
        if current and current[-1] in PUNCT:
            clauses.append(current)
            current = ''
    if current:
        clauses.append(current)
    return clauses


def pack_words(text, hard):
    """把超长子句按词边界均匀装箱，每组 <= hard。"""
    tokens = tokens_of(text)
    total = sum(len(t) for t in tokens)
    if total <= hard:
        return [text]
    groups = (total + hard - 1) // hard
    target = total / groups
    out = []
    current = ''
    for token in tokens:
        if len(token) > hard:
            if current:
                out.append(current)
                current = ''
            while len(token) > hard:
                out.append(token[:hard])
                token = token[hard:]
            current = token
            continue
        if current and len(current) + len(token) > hard:
            out.append(current)
            current = token
            continue
        if current and len(current) >= target - 0.5 and groups - len(out) > 1:
            out.append(current)
            current = token
            continue
        current += token
    if current:
        out.append(current)
    return out


def split_text(text, soft, hard):
    groups = []
    for clause in clauses_of(tokens_of(text)):
        length = len(clause)
        if length <= soft:
            groups.append(clause)
        elif length <= hard:
            groups.append(clause)
        else:
            groups.extend(pack_words(clause, hard))
    # 太短的尾巴并回上一组（避免只闪一两个字）
    merged = []
    for group in groups:
        if len(group) <= 2 and merged:
            merged[-1] += group
        else:
            merged.append(group)
    # 助词不起头
    particles = set('はがをにでとへものやかねよ')
    final = []
    for group in merged:
        if final and group and group[0] in particles and len(final[-1]) < soft:
            final[-1] += group[0]
            group = group[1:]
        if group:
            final.append(group)
    return final


def main() -> int:
    payload = json.load(sys.stdin)
    items = payload.get('items') or []
    results = {}
    for item in items:
        text = str(item.get('text') or '').strip()
        soft = int(item.get('soft') or 13)
        hard = int(item.get('hard') or soft * 2)
        key = str(item.get('id'))
        results[key] = [] if not text else split_text(text, soft, hard)
    json.dump({'results': results}, sys.stdout, ensure_ascii=False)
    return 0


if __name__ == '__main__':
    sys.exit(main())
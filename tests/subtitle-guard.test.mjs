import test from 'node:test';
import assert from 'node:assert/strict';
import { fitBlock, wrapSrt, enforceMinCueDuration, auditCueLanguage, resolveRenderProfile } from '../lib/episode/finish.js';

const norm = (s) => String(s).replace(/\s/g, '');

const SAMPLES = [
  'これはテスト用の台詞です。',
  'もし山でクマに出会ったら、走って逃げない、背中を見せない、ゆっくり後ろに下がる。万が一、襲われて倒れてしまったら——',
  '桃太郎は犬と猿とキジにきびだんごを分けてあげて、みんなで仲間になって、悪い鬼を退治しました。',
  'あ'.repeat(60),
  'い'.repeat(120),
  '中'.repeat(41),
  'Hello world this is a fairly long English subtitle line that should wrap by words without losing characters.',
];

const PROFILES = [
  { wrap: 13, maxLines: 2, fontSize: 10, lang: 'ja' },
  { wrap: 20, maxLines: 2, fontSize: 12, lang: 'ja' },
  { wrap: 13, maxLines: 2, fontSize: 10, lang: 'en' },
  { wrap: 20, maxLines: 2, fontSize: 12, lang: 'en' },
  { wrap: 16, maxLines: 2, fontSize: 10, lang: 'zh' },
];

test('fitBlock：任何长度都不丢字、不超行数', () => {
  for (const text of SAMPLES) {
    for (const p of PROFILES) {
      const fitted = fitBlock(text, p);
      assert.equal(norm(fitted.rows.join('')), norm(text), `丢字: ${p.lang}/${p.wrap}/${text.slice(0, 12)}`);
      assert.ok(fitted.rows.length <= p.maxLines, `超行: ${p.lang}/${p.wrap} rows=${fitted.rows.length} :: ${text.slice(0, 12)}`);
      assert.ok(fitted.fontSize >= 6);
    }
  }
});

test('wrapSrt：保留 SRT 结构、正文一字不丢、超长自动拆成多条不超行', () => {
  const body = 'もしもし'.repeat(20);
  const out = wrapSrt(`1\n00:00:01,000 --> 00:00:05,000\n${body}`, 20, 2, 'ja', 12);
  const blocks = out.split('\n\n').filter(Boolean);
  assert.ok(blocks.length > 1, '超长正文应拆成多条字幕');
  const text = blocks.map((b) => b.split('\n').slice(2).join('')).join('').replace(/\{\\fs\d+\}/g, '');
  assert.equal(norm(text), norm(body));
  for (const block of blocks) {
    const lines = block.split('\n');
    assert.ok(lines.slice(2).length <= 2, '每条最多 2 行');
    assert.match(lines[1], /^\d\d:\d\d:\d\d,\d{3} --> \d\d:\d\d:\d\d,\d{3}$/);
  }
});

test('enforceMinCueDuration：可借位时补到最短时长，且不合并文字', () => {
  const cues = [
    { start: 0, end: 8, text: 'A' },
    { start: 8.1, end: 8.4, text: 'B' },
    { start: 8.5, end: 14, text: 'C' },
  ];
  const r = enforceMinCueDuration(cues, { minSec: 0.9 });
  assert.ok(r.cues[1].end - r.cues[1].start >= 0.9 - 1e-6);
  assert.equal(r.cues.map((c) => c.text).join(''), 'ABC');
  assert.equal(r.cues[1].start, 8.1);
  assert.ok(r.cues[2].start >= r.cues[1].end);
});

test('enforceMinCueDuration：挤不出时间时如实上报，不篡改台词', () => {
  const cues = [
    { start: 20, end: 20.2, text: 'D' },
    { start: 20.25, end: 20.5, text: 'E' },
  ];
  const r = enforceMinCueDuration(cues, { minSec: 0.9 });
  assert.equal(r.short.length, 1);
  assert.equal(r.short[0].text, 'D');
  assert.equal(r.cues.map((c) => c.text).join(''), 'DE');
});

test('auditCueLanguage：日语项目里抓中文动作，纯汉字日文不误报', () => {
  const issues = auditCueLanguage([
    { text: '没看小朋友B的脸，视线往下偏' },
    { text: '3時間前 熊本' },
    { text: 'これはテスト用の台詞です' },
    { text: '一排黄帽子，一个饲养员' },
  ], 'ja');
  assert.deepEqual(issues.map((i) => i.text), ['没看小朋友B的脸，视线往下偏', '一排黄帽子，一个饲养员']);
  assert.ok(issues.every((i) => i.code === 'lang-mismatch'));
});

test('resolveRenderProfile：16:9 用横屏档位（1920×1080 / 12 号 / 每行 20 / 2 行）', () => {
  const p = resolveRenderProfile({ aspect: '16:9', cfg: {} });
  assert.deepEqual([p.width, p.height, p.fontSize, p.wrap, p.maxLines], [1920, 1080, 12, 20, 2]);
});

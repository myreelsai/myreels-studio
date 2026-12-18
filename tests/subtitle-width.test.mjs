import test from 'node:test';
import assert from 'node:assert/strict';
import { fitBlock } from '../lib/episode/finish.js';

test('fitBlock：日文折行不超行宽（不被画面裁切）', () => {
  const text = 'これはテスト用の字幕で、文字数を確認するための文章です';
  const r = fitBlock(text, { wrap: 13, maxLines: 2, lang: 'ja', fontSize: 10 });
  assert.ok(r.rows.length <= 2);
  for (const row of r.rows) assert.ok(Array.from(row).length <= 14, row);
  assert.equal(r.rows.join(''), text);
});

test('fitBlock：日文 26 字内两行', () => {
  const text = 'これはテスト用の文章で、長さを確認するためのものです。';
  const r = fitBlock(text, { wrap: 13, maxLines: 2, lang: 'ja', fontSize: 10 });
  assert.ok(r.rows.length <= 2);
  assert.equal(r.rows.join(''), text);
});
test('fitBlock：折行不丢字、不超过 2 行（中日英样本）', () => {
  const cases = [
    ['これはテスト用の台詞で、実際のプロジェクトとは関係のない文章です。', 'ja'],
    ['これはテスト用の字幕で、文字数を確認するための文章です', 'ja'],
    ['这是测试字幕用的第一句话，用来验证分段与折行逻辑，第二句话稍微长一点，确保能够超过单行限制。', 'zh'],
    ['This is the five taels of silver she gave me yesterday.', 'en'],
  ];
  for (const [text, lang] of cases) {
    const r = fitBlock(text, { wrap: 13, maxLines: 2, lang, fontSize: 10 });
    assert.equal(r.rows.join(lang === 'en' ? ' ' : '').replace(/\s+/g, ' '), text.replace(/\s+/g, ' '), `${lang} 丢字: ${text}`);
    assert.ok(r.rows.length <= 2, `${lang} 超过 2 行`);
  }
});

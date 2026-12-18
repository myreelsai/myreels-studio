import test from 'node:test';
import assert from 'node:assert/strict';
import { fitBlock } from '../lib/episode/finish.js';

test('fitBlock：日文折行不超行宽（不被画面裁切）', () => {
  const text = 'これ以上お父さんとお母さんに恥をかかせないで';
  const r = fitBlock(text, { wrap: 13, maxLines: 2, lang: 'ja', fontSize: 10 });
  assert.ok(r.rows.length <= 2);
  for (const row of r.rows) assert.ok(Array.from(row).length <= 14, row);
  assert.equal(r.rows.join(''), text);
});

test('fitBlock：日文 26 字内两行', () => {
  const text = '専門の医療チームがついています。';
  const r = fitBlock(text, { wrap: 13, maxLines: 2, lang: 'ja', fontSize: 10 });
  assert.ok(r.rows.length <= 2);
  assert.equal(r.rows.join(''), text);
});
test('fitBlock：折行不丢字、不超过 2 行（中日英样本）', () => {
  const cases = [
    ['入札会のあと、外では佐藤家のしつけはどうなっているんだと騒いでいる。', 'ja'],
    ['これ以上お父さんとお母さんに恥をかかせないで', 'ja'],
    ['这是前天，有个落难的千金给我的五两银子，让我帮她寻个带苦籍的夫君。', 'zh'],
    ['This is the five taels of silver she gave me yesterday.', 'en'],
  ];
  for (const [text, lang] of cases) {
    const r = fitBlock(text, { wrap: 13, maxLines: 2, lang, fontSize: 10 });
    assert.equal(r.rows.join(lang === 'en' ? ' ' : '').replace(/\s+/g, ' '), text.replace(/\s+/g, ' '), `${lang} 丢字: ${text}`);
    assert.ok(r.rows.length <= 2, `${lang} 超过 2 行`);
  }
});

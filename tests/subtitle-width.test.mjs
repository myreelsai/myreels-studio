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

import test from 'node:test';
import assert from 'node:assert/strict';
import { compareSemver, pluginInstallInfo } from '../lib/update-check.js';

test('compareSemver：三段的比较', () => {
  assert.equal(compareSemver('0.2.0', '0.1.9'), 1);
  assert.equal(compareSemver('0.1.1', '0.1.1'), 0);
  assert.equal(compareSemver('0.1.0', '0.1.1'), -1);
});

test('pluginInstallInfo：能读到版本号与提交号', () => {
  const info = pluginInstallInfo();
  assert.ok(info.version && /\d+\.\d+\.\d+/.test(info.version));
  assert.ok(info.sha === '' || /^[0-9a-f]{4,}$/.test(info.sha));
});

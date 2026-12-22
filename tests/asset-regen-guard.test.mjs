import test from 'node:test';
import assert from 'node:assert/strict';
import { assetHasMainImage, variantHasImage } from '../lib/story/image-state.js';

test('assetHasMainImage：url 或 fileId 任一存在就算已有主图（只能抽卡，不再生成）', () => {
  assert.equal(assetHasMainImage({ referenceImageUrl: 'https://x/a.png' }), true);
  assert.equal(assetHasMainImage({ referenceUserFileId: 123 }), true);
  assert.equal(assetHasMainImage({ referenceImageUrl: '', referenceUserFileId: 0 }), false);
  assert.equal(assetHasMainImage({}), false);
  assert.equal(assetHasMainImage(null), false);
});

test('variantHasImage：已有图的变体不允许原地重生成', () => {
  assert.equal(variantHasImage({ imageUrl: 'https://x/a.png' }), true);
  assert.equal(variantHasImage({ userFileId: 9 }), true);
  assert.equal(variantHasImage({ thumbnailUrl: 'https://x/t.png' }), true);
  assert.equal(variantHasImage({ imageUrl: '', userFileId: 0, thumbnailUrl: '' }), false);
  assert.equal(variantHasImage(null), false);
});

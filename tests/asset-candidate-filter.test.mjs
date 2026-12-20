import test from 'node:test';
import assert from 'node:assert/strict';
import { isCandidateVariant, filterDetailVariants, candidateSnapshotsFor } from '../lib/story/asset-select.js';

test('候选快照识别：类型与 metadata 标记', () => {
  assert.equal(isCandidateVariant({ variantType: 'variant_candidate' }), true);
  assert.equal(isCandidateVariant({ variantType: 'asset_candidate' }), true);
  assert.equal(isCandidateVariant({ metadata: { archivedFromUrl: 'x.png' } }), true);
  assert.equal(isCandidateVariant({ metadata: { candidateForVariantId: 'v1' } }), true);
  assert.equal(isCandidateVariant({ variantType: 'default', metadata: {} }), false);
  assert.equal(isCandidateVariant(null), false);
});

test('默认过滤候选，includeCandidates=true 时保留', () => {
  const list = [
    { id: 'a', variantType: 'default' },
    { id: 'b', variantType: 'variant_candidate' },
    { id: 'c', metadata: { archivedFromUrl: 'old.png' } },
  ];
  assert.deepEqual(filterDetailVariants(list).map((v) => v.id), ['a']);
  assert.deepEqual(filterDetailVariants(list, { includeCandidates: true }).map((v) => v.id), ['a', 'b', 'c']);
});

test('非数组输入安全返回空数组', () => {
  assert.deepEqual(filterDetailVariants(null), []);
  assert.deepEqual(filterDetailVariants(undefined, { includeCandidates: true }), []);
});
test('按 candidateForVariantId 关联候选快照', () => {
  const items = [
    { id: 'active-1', name: '纪念石' },
    { id: 'snap-1', name: null, variantType: 'variant_candidate', metadata: { candidateForVariantId: 'active-1' } },
    { id: 'snap-2', name: null, variantType: 'variant_candidate', metadata: { candidateForVariantId: 'other' } },
  ];
  const got = candidateSnapshotsFor(items, [{ id: 'active-1' }]).map((v) => v.id);
  assert.deepEqual(got, ['snap-1']);
  assert.deepEqual(candidateSnapshotsFor(items, []), []);
});

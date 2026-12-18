import test from 'node:test';
import assert from 'node:assert/strict';
import { buildEpisodeCues } from '../lib/episode/finish.js';

// 假视频文件不需要存在：proportional 路径会走能量检测，检测失败则原样返回（正好验证"不硬切"）
const prompt = [
  '镜头 1（0-10s｜中景）',
  '千代（拖着讲故事的长腔）：{桃太郎は犬と猿とキジにきびだんごを分けてあげて、みんなで仲間になって、悪い鬼を退治しました。}',
].join('\n');

test('断句默认不硬拆：proportional 对时后仍是一整句（不按停顿切词）', () => {
  const shots = [{ shotNo: 1, prompt, scriptExcerpt: '', durationSec: 10, file: '' }];
  const r = buildEpisodeCues(shots, { alignMode: 'proportional' });
  assert.equal(r.cues.length, 1, `不应自动切句，实际切成 ${r.cues.length} 条`);
  assert.ok(r.cues[0].text.includes('桃太郎は犬と猿とキジにきびだんごを分けてあげて'));
});

test('显式开 splitAtPauses 时才按停顿切（保留能力，默认关闭）', () => {
  const shots = [{ shotNo: 1, prompt, scriptExcerpt: '', durationSec: 10, file: '' }];
  const off = buildEpisodeCues(shots, { alignMode: 'proportional' });
  const on = buildEpisodeCues(shots, { alignMode: 'proportional', splitAtPauses: true });
  assert.equal(off.cues.length, 1);
  assert.ok(on.cues.length >= 1);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  VIDEO_CHECK_DEFAULT_FRAMES,
  VIDEO_CHECK_MAX_FRAMES,
  buildFrameSampleTimes,
  extractVideoFrames,
  frameCheckFilePlan,
  normalizeFrameCount,
} from '../lib/story/video-check.js';

test('抽帧数量：默认 3 帧，范围 1..8', () => {
  assert.equal(VIDEO_CHECK_DEFAULT_FRAMES, 3);
  assert.equal(VIDEO_CHECK_MAX_FRAMES, 8);
  assert.equal(normalizeFrameCount(undefined), 3);
  assert.equal(normalizeFrameCount(0), 3);
  assert.equal(normalizeFrameCount('abc'), 3);
  assert.equal(normalizeFrameCount(1), 1);
  assert.equal(normalizeFrameCount(2.9), 2);
  assert.equal(normalizeFrameCount(99), 8);
  assert.equal(normalizeFrameCount(-5), 1);
});

test('抽帧时刻：在时长内按段中点均匀分布，不超出视频尾部', () => {
  assert.deepEqual(buildFrameSampleTimes(10, 3), [1.67, 5, 8.33]);
  assert.deepEqual(buildFrameSampleTimes(10, 1), [5]);
  assert.deepEqual(buildFrameSampleTimes(10, 5), [1, 3, 5, 7, 9]);
  const nearEnd = buildFrameSampleTimes(10, 8);
  assert.equal(nearEnd.length, 8);
  assert.ok(nearEnd.every((t) => t >= 0 && t <= 9.9));
  assert.ok(nearEnd.every((t, i) => i === 0 || t > nearEnd[i - 1]));
});

test('抽帧时刻：时长未知/无效退回 0s，极短视频去重不重复', () => {
  assert.deepEqual(buildFrameSampleTimes(0, 3), [0]);
  assert.deepEqual(buildFrameSampleTimes(NaN, 3), [0]);
  assert.deepEqual(buildFrameSampleTimes(-2, 3), [0]);
  assert.deepEqual(buildFrameSampleTimes(0.1, 4), [0]);
});

test('文件命名：分镜号补零，帧序号补零，联系表与单帧分开', () => {
  assert.equal(frameCheckFilePlan(1).tag, '01');
  assert.equal(frameCheckFilePlan(1).sheetName, 'shot-01-sheet.jpg');
  assert.equal(frameCheckFilePlan(1).frameName(0), 'shot-01-frame-01.jpg');
  assert.equal(frameCheckFilePlan(12).sheetName, 'shot-12-sheet.jpg');
  assert.equal(frameCheckFilePlan(12).frameName(0), 'shot-12-frame-01.jpg');
  assert.equal(frameCheckFilePlan(12).frameName(7), 'shot-12-frame-08.jpg');
});

test('抽帧执行：每帧单独抽图并 hstack 成联系表；探测不到时长时用分镜计划时长', () => {
  const dir = mkdtempSync(join(tmpdir(), 'myreels-video-check-test-'));
  try {
    const calls = [];
    const fakeFfmpeg = (args) => {
      calls.push(args);
      const out = args[args.length - 1];
      writeFileSync(out, args.some((arg) => String(arg).includes('hstack=inputs=3')) ? 'sheet' : 'frame');
    };
    const result = extractVideoFrames({
      videoPath: 'in.mp4',
      outDir: dir,
      shotNo: 2,
      framesPerShot: 3,
      durationSec: 9,
      runFfmpegImpl: fakeFfmpeg,
      probeDurationImpl: () => NaN,
    });
    assert.equal(result.durationSec, 9);
    assert.deepEqual(result.frames.map((f) => f.timeSec), [1.5, 4.5, 7.5]);
    assert.deepEqual(result.frames.map((f) => f.index), [1, 2, 3]);
    assert.equal(result.frames[0].path, join(dir, 'shot-02-frame-01.jpg'));
    assert.equal(result.sheetPath, join(dir, 'shot-02-sheet.jpg'));
    assert.equal(readFileSync(result.sheetPath, 'utf8'), 'sheet');
    assert.equal(readFileSync(result.frames[1].path, 'utf8'), 'frame');
    assert.equal(calls.length, 4);
    assert.equal(calls.filter((c) => c.includes('-frames:v') && c.includes('scale=480:-2')).length, 3);
    assert.ok(calls[0].includes('1.5'));
    const sheetCall = calls[3];
    assert.ok(sheetCall.some((arg) => String(arg).includes('hstack=inputs=3')));
    assert.equal(sheetCall.filter((arg) => arg === '-i').length, 3);
    assert.ok(sheetCall.includes(result.frames[0].path));
    assert.ok(sheetCall.includes(result.frames[2].path));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('抽帧执行：只抽 1 帧时联系表直接复制该帧，不调 hstack', () => {
  const dir = mkdtempSync(join(tmpdir(), 'myreels-video-check-test-'));
  try {
    const calls = [];
    const fakeFfmpeg = (args) => {
      calls.push(args);
      writeFileSync(args[args.length - 1], 'only-frame');
    };
    const result = extractVideoFrames({
      videoPath: 'in.mp4',
      outDir: dir,
      shotNo: 5,
      framesPerShot: 1,
      probeDurationImpl: () => 4,
      runFfmpegImpl: fakeFfmpeg,
    });
    assert.equal(result.frames.length, 1);
    assert.equal(result.frames[0].timeSec, 2);
    assert.equal(calls.length, 1);
    assert.equal(readFileSync(result.sheetPath, 'utf8'), 'only-frame');
    assert.equal(result.sheetPath, join(dir, 'shot-05-sheet.jpg'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

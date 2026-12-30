import test from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import {
  isAllowedMediaPath,
  openWithSystemPlayer,
  OPENABLE_MEDIA_EXTENSIONS,
} from '../lib/core/open-media.js';

test('本地播放只允许成片目录内的受支持视频文件', () => {
  const dir = resolve(join('runs', '剧名', '成片'));
  const inside = join(dir, 'ep09.jianying_v3.mp4');
  assert.deepEqual(OPENABLE_MEDIA_EXTENSIONS, ['.mp4', '.webm', '.mov', '.m4v', '.mkv']);
  assert.equal(isAllowedMediaPath(inside, [dir]), true);
  assert.equal(isAllowedMediaPath(join(dir, 'sub', 'ep10.webm'), [dir]), true);
  assert.equal(isAllowedMediaPath(join(dir, '..', 'secret.mp4'), [dir]), false);
  assert.equal(isAllowedMediaPath(join(dir, 'evil.exe'), [dir]), false);
  assert.equal(isAllowedMediaPath(join(`${dir}2`, 'ep09.mp4'), [dir]), false);
  assert.equal(isAllowedMediaPath('', [dir]), false);
  assert.equal(isAllowedMediaPath(inside, []), false);
});

test('本地播放路径校验兼容 Windows 大小写和成片目录前缀陷阱', () => {
  const dir = 'E:\\dsh-harness\\myreels-runs\\一品布衣\\成片';
  assert.equal(isAllowedMediaPath('e:\\DSH-HARNESS\\myreels-runs\\一品布衣\\成片\\EP09.MP4', [dir], { caseInsensitive: true }), true);
  assert.equal(isAllowedMediaPath('E:\\dsh-harness\\myreels-runs\\一品布衣\\成片2\\ep09.mp4', [dir], { caseInsensitive: true }), false);
  assert.equal(isAllowedMediaPath('/tmp/runs/成片/ep09.mp4', ['/tmp/runs/成片'], { caseInsensitive: false }), true);
  assert.equal(isAllowedMediaPath('/tmp/runs/成片/ep09.mp4', ['/tmp/runs/Films'], { caseInsensitive: false }), false);
});

test('系统默认播放器命令按平台生成且不阻塞', () => {
  const calls = [];
  let unrefs = 0;
  let errorListeners = 0;
  const spawnImpl = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return {
      on(event) { if (event === 'error') errorListeners += 1; },
      unref() { unrefs += 1; },
    };
  };
  const file = 'E:\\a b\\ep09.mp4';
  assert.equal(openWithSystemPlayer(file, { spawnImpl, platform: 'win32' }), 'Windows 默认播放器');
  assert.equal(calls[0].cmd, 'explorer.exe');
  assert.deepEqual(calls[0].args, [file]);
  assert.equal(calls[0].opts.detached, true);
  assert.equal(calls[0].opts.stdio, 'ignore');
  assert.equal(calls[0].opts.windowsHide, true);

  assert.equal(openWithSystemPlayer('/tmp/ep09.mp4', { spawnImpl, platform: 'darwin' }), 'macOS 默认播放器');
  assert.equal(calls[1].cmd, 'open');
  assert.deepEqual(calls[1].args, ['/tmp/ep09.mp4']);
  assert.equal(calls[1].opts.detached, true);

  assert.equal(openWithSystemPlayer('/tmp/ep09.mp4', { spawnImpl, platform: 'linux' }), '系统默认播放器');
  assert.equal(calls[2].cmd, 'xdg-open');
  assert.deepEqual(calls[2].args, ['/tmp/ep09.mp4']);
  assert.equal(calls[2].opts.detached, true);
  assert.equal(unrefs, 3);
  assert.equal(errorListeners, 3);
});

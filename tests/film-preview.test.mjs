import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import {
  ensureFilmPreviewAsync,
  ensureFilmPreviewSync,
  filmPreviewCachePath,
  filmPreviewFfmpegArgs,
} from '../lib/story/film-preview.js';

test('成片预览缓存放在成片旁的 .preview-cache，按文件指纹稳定命名', () => {
  const dir = mkdtempSync(join(tmpdir(), 'myreels-film-preview-'));
  try {
    const film = join(dir, '成片', 'ep13.mp4');
    mkdirSync(dirname(film), { recursive: true });
    writeFileSync(film, Buffer.alloc(1024, 1));
    const p1 = filmPreviewCachePath(film);
    assert.equal(dirname(p1), join(dirname(film), '.preview-cache'));
    assert.match(basename(p1), /^ep13\.preview-v1-1024-\d+\.mp4$/);
    assert.equal(filmPreviewCachePath(film), p1);

    writeFileSync(film, Buffer.alloc(2048, 2));
    const p2 = filmPreviewCachePath(film);
    assert.notEqual(p2, p1);
    assert.match(basename(p2), /^ep13\.preview-v1-2048-\d+\.mp4$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('已有之和成片指纹匹配的预览缓存会被直接复用（不再调用 ffmpeg）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'myreels-film-preview-'));
  try {
    const film = join(dir, 'ep01.nosub.mp4');
    writeFileSync(film, Buffer.alloc(512, 3));
    const cache = filmPreviewCachePath(film);
    mkdirSync(dirname(cache), { recursive: true });
    writeFileSync(cache, 'cached-preview');

    assert.equal(ensureFilmPreviewSync(film), cache);
    assert.equal(readFileSync(cache, 'utf8'), 'cached-preview');
    assert.equal(await ensureFilmPreviewAsync(film), cache);
    assert.equal(readFileSync(cache, 'utf8'), 'cached-preview');
    assert.ok(statSync(film).size > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('成片预览转码参数固定为 480p H.264/AAC faststart', () => {
  const args = filmPreviewFfmpegArgs('in.mp4', 'out.mp4');
  assert.ok(args.includes("scale='min(480,iw)':-2"));
  assert.ok(args.includes('libx264'));
  assert.ok(args.includes('aac'));
  assert.ok(args.includes('+faststart'));
  assert.equal(args[args.length - 1], 'out.mp4');
});

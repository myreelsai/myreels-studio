import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveAssetReferenceImage, isPrivateMediaReference } from '../lib/story/asset-reference.js';

function jsonResponse(value, status = 200) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
    json: async () => (typeof value === 'string' ? JSON.parse(value) : value),
  });
}

async function withFetch(routes, fn) {
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    calls.push({ url: u, options });
    for (const [pattern, handler] of routes) {
      if (pattern instanceof RegExp ? pattern.test(u) : u.includes(pattern)) {
        return typeof handler === 'function' ? handler(u, options) : jsonResponse(handler);
      }
    }
    return jsonResponse({ success: false, message: `unexpected ${u}` }, 404);
  };
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = realFetch;
  }
}

test('isPrivateMediaReference: relative/private CDN/OSS URLs need signing; public/external/data URLs do not', () => {
  assert.equal(isPrivateMediaReference('private/100081/a.png'), true);
  assert.equal(isPrivateMediaReference('/private/100081/a.png'), true);
  assert.equal(isPrivateMediaReference('https://image.myreels.tv/private/100081/ai_input_1_a.png'), true);
  assert.equal(isPrivateMediaReference('https://image.myreels.ai/private/100081/a.png?token=x'), true);
  assert.equal(isPrivateMediaReference('https://beautyai-oss.oss-cn-beijing.aliyuncs.com/private/100081/a.png'), true);
  assert.equal(isPrivateMediaReference('https://image.myreels.tv/public/100081/a.png'), false);
  assert.equal(isPrivateMediaReference('https://cdn.example.com/a.png'), false);
  assert.equal(isPrivateMediaReference('data:image/png;base64,AAAA'), false);
});

test('absolute private URL without referenceUserFileId gets a fresh media token (the reported 401 case)', async () => {
  const base = 'https://api.myreels.tv';
  await withFetch([
    [/\/api\/v1\/media\/url-token$/, { success: true, data: { token: 'media-token' } }],
  ], async (calls) => {
    const asset = {
      referenceUserFileId: null,
      referenceImageUrl: 'https://image.myreels.tv/private/100767/ai_input_6967786622_%E5%B0%8F%E6%9C%88.png',
    };
    const url = await resolveAssetReferenceImage(base, 'login-token', asset);
    assert.equal(
      url,
      'https://image.myreels.tv/private/100767/ai_input_6967786622_%E5%B0%8F%E6%9C%88.png?token=media-token',
    );
    assert.equal(calls.filter((c) => c.url.includes('/media/url-token')).length, 1);
    assert.equal(calls[0].options.headers.Authorization, 'Bearer login-token');
  });
});

test('relative private URL with fileId is signed through media token and follows the current site host', async () => {
  const base = 'https://api.myreels.ai';
  await withFetch([
    [/\/api\/v1\/user-files\/download\/42$/, { success: true, data: 'https://image.myreels.tv/private/100081/a.png?token=old-token' }],
    [/\/api\/v1\/media\/url-token$/, { success: true, data: { token: 'fresh-token' } }],
  ], async () => {
    const url = await resolveAssetReferenceImage(base, 'login-token', {
      referenceUserFileId: 42,
      referenceImageUrl: 'private/100081/a.png',
    });
    assert.equal(url, 'https://image.myreels.ai/private/100081/a.png?token=fresh-token');
  });
});

test('OSS/R2 direct private URL without fileId is rewritten to site media CDN and signed', async () => {
  const base = 'https://api.myreels.tv';
  await withFetch([
    [/\/api\/v1\/media\/url-token$/, { success: true, data: { token: 'media-token' } }],
  ], async () => {
    const url = await resolveAssetReferenceImage(base, 'login-token', {
      referenceUserFileId: null,
      referenceImageUrl: 'https://beautyai-oss.oss-cn-beijing.aliyuncs.com/private/100081/ai_input_1_a.png?X-Amz-Signature=old',
    });
    assert.equal(url, 'https://image.myreels.tv/private/100081/ai_input_1_a.png?token=media-token');
  });
});

test('when fileId download fails, raw private URL is still signed instead of submitted unsigned', async () => {
  const base = 'https://api.myreels.tv';
  await withFetch([
    [/\/api\/v1\/user-files\/download\/99$/, { success: false, message: 'not found' }, 404],
    [/\/api\/v1\/media\/url-token$/, { success: true, data: { token: 'media-token' } }],
  ], async () => {
    const url = await resolveAssetReferenceImage(base, 'login-token', {
      referenceUserFileId: 99,
      referenceImageUrl: 'https://image.myreels.tv/private/100081/a.png',
    });
    assert.equal(url, 'https://image.myreels.tv/private/100081/a.png?token=media-token');
  });
});

test('never returns an unsigned private URL when media token is unavailable', async () => {
  const base = 'https://api.myreels.tv';
  await withFetch([
    [/\/api\/v1\/media\/url-token$/, { success: false, message: 'denied' }, 403],
    [/\/api\/v1\/user-files\?/, { success: true, data: { items: [] } }],
  ], async () => {
    const url = await resolveAssetReferenceImage(base, 'login-token', {
      referenceUserFileId: null,
      referenceImageUrl: 'https://image.myreels.tv/private/100081/a.png',
    });
    assert.equal(url, '');
    const emptyTokenUrl = await resolveAssetReferenceImage(base, 'login-token', {
      referenceUserFileId: null,
      referenceImageUrl: 'https://image.myreels.tv/private/100081/a.png?token=',
    });
    assert.equal(emptyTokenUrl, '');
  });
});

test('media token unavailable falls back to fileId download URL when URL reverse lookup finds the file', async () => {
  const base = 'https://api.myreels.tv';
  await withFetch([
    [/\/api\/v1\/media\/url-token$/, { success: false, message: 'denied' }, 403],
    [/\/api\/v1\/user-files\?limit=1000$/, { success: true, data: { items: [{ id: 77, r2_object_key: 'private/100081/x.png' }] } }],
    [/\/api\/v1\/user-files\/download\/77$/, { success: true, data: 'https://image.myreels.tv/private/100081/x.png?token=download-token' }],
  ], async () => {
    const url = await resolveAssetReferenceImage(base, 'login-token', {
      referenceUserFileId: null,
      referenceImageUrl: 'private/100081/x.png',
    });
    assert.equal(url, 'https://image.myreels.tv/private/100081/x.png?token=download-token');
  });
});

test('public external URL is returned untouched; data URL is not sent to the generator', async () => {
  const base = 'https://api.myreels.tv';
  await withFetch([], async (calls) => {
    assert.equal(await resolveAssetReferenceImage(base, 'login-token', {
      referenceImageUrl: 'https://cdn.example.com/ref.png',
    }), 'https://cdn.example.com/ref.png');
    assert.equal(await resolveAssetReferenceImage(base, 'login-token', {
      referenceImageUrl: 'data:image/png;base64,AAAA',
    }), '');
    assert.equal(calls.length, 0);
  });
});

test('fileId download failure still allows URL reverse lookup when media token is unavailable', async () => {
  const base = 'https://api.myreels.tv';
  await withFetch([
    [/\/api\/v1\/user-files\/download\/99$/, { success: false, message: 'not found' }, 404],
    [/\/api\/v1\/media\/url-token$/, { success: false, message: 'denied' }, 403],
    [/\/api\/v1\/user-files\?limit=1000$/, { success: true, data: { items: [{ id: 77, r2_object_key: 'private/100081/x.png' }] } }],
    [/\/api\/v1\/user-files\/download\/77$/, { success: true, data: 'https://image.myreels.tv/private/100081/x.png?token=download-token' }],
  ], async () => {
    const url = await resolveAssetReferenceImage(base, 'login-token', {
      referenceUserFileId: 99,
      referenceImageUrl: 'private/100081/x.png',
    });
    assert.equal(url, 'https://image.myreels.tv/private/100081/x.png?token=download-token');
  });
});

test('valid signed download URL is kept when media token is temporarily unavailable', async () => {
  const base = 'https://api.myreels.tv';
  await withFetch([
    [/\/api\/v1\/user-files\/download\/42$/, { success: true, data: 'https://image.myreels.tv/private/100081/a.png?token=download-token' }],
    [/\/api\/v1\/media\/url-token$/, { success: false, message: 'denied' }, 403],
  ], async () => {
    const url = await resolveAssetReferenceImage(base, 'login-token', {
      referenceUserFileId: 42,
      referenceImageUrl: 'private/100081/a.png',
    });
    assert.equal(url, 'https://image.myreels.tv/private/100081/a.png?token=download-token');
  });
});

test('caller-supplied mediaToken is reused without another url-token request', async () => {
  const base = 'https://api.myreels.tv';
  await withFetch([], async (calls) => {
    const url = await resolveAssetReferenceImage(base, 'login-token', {
      referenceImageUrl: 'https://image.myreels.tv/private/100081/a.png',
    }, { mediaToken: 'shared-token' });
    assert.equal(url, 'https://image.myreels.tv/private/100081/a.png?token=shared-token');
    assert.equal(calls.length, 0);
  });
});

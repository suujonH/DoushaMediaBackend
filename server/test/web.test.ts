import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Router } from '../src/http/router.ts';
import { dispatch } from '../src/http/context.ts';
import type { Handler } from '../src/http/context.ts';
import { KvWebAssets, contentType } from '../src/web/assets.ts';
import { registerWebRoutes } from '../src/web/routes.ts';
import { makeDeps } from './support/deps.ts';

class FakeKv implements KVNamespace {
  readonly store = new Map<string, string | Uint8Array>();
  gets = 0;
  get(key: string, type: 'text'): Promise<string | null>;
  get(key: string, type: 'arrayBuffer'): Promise<ArrayBuffer | null>;
  async get(key: string, type: 'text' | 'arrayBuffer'): Promise<string | ArrayBuffer | null> {
    this.gets++;
    const value = this.store.get(key);
    if (value === undefined) return null;
    const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
    if (type === 'text') return new TextDecoder().decode(bytes);
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  }
}

function setup(withIndex = true) {
  const kv = new FakeKv();
  kv.store.set('web/current', 'v1');
  if (withIndex) kv.store.set('web/v1/index.html', '<html>app</html>');
  kv.store.set('web/v1/assets/app.js', 'console.log(1)');
  kv.store.set('web/v1/favicon.ico', new Uint8Array([1, 2, 3]));
  const deps = makeDeps({ web: new KvWebAssets(kv, () => deps.now()) });
  const router = new Router<Handler>();
  registerWebRoutes(router);
  const get = async (path: string) => {
    const res = await dispatch(router, deps, new Request('http://test.local' + path));
    assert.ok(res);
    return res;
  };
  return { kv, deps, router, get };
}

test('contentType table', () => {
  assert.equal(contentType('a/b.HTML'), 'text/html; charset=utf-8');
  assert.equal(contentType('x.js'), 'text/javascript; charset=utf-8');
  assert.equal(contentType('x.woff2'), 'font/woff2');
  assert.equal(contentType('x.webmanifest'), 'application/manifest+json; charset=utf-8');
  assert.equal(contentType('x.unknown'), 'application/octet-stream');
  assert.equal(contentType('noext'), 'application/octet-stream');
});

test('redirects / and /web to /web/', async () => {
  const { get } = setup();
  for (const p of ['/', '/web', '/WEB']) {
    const res = await get(p);
    assert.equal(res.status, 302, p);
    assert.equal(res.headers.get('location'), '/web/');
  }
});

test('serves index, files and SPA fallback with cache headers', async () => {
  const { get } = setup();
  const index = await get('/web/');
  assert.equal(index.status, 200);
  assert.equal(await index.text(), '<html>app</html>');
  assert.equal(index.headers.get('cache-control'), 'no-cache');
  assert.match(index.headers.get('content-type')!, /^text\/html/);

  const js = await get('/web/assets/app.js');
  assert.equal(await js.text(), 'console.log(1)');
  assert.equal(js.headers.get('cache-control'), 'public, max-age=31536000, immutable');

  const ico = await get('/web/favicon.ico');
  assert.deepEqual([...new Uint8Array(await ico.arrayBuffer())], [1, 2, 3]);
  assert.equal(ico.headers.get('cache-control'), 'no-cache');

  const fallback = await get('/web/missing/route');
  assert.equal(await fallback.text(), '<html>app</html>');
});

test('config.json is generated from the request origin', async () => {
  const { get } = setup();
  const res = await get('/web/config.json');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-cache');
  assert.deepEqual(await res.json(), { defaultServerURLs: ['http://test.local'], allowServerSelection: false, routerMode: 'hash' });
});

test('404 when web is not deployed or path escapes', async () => {
  const none = makeDeps();
  const router = new Router<Handler>();
  registerWebRoutes(router);
  const res = await dispatch(router, none, new Request('http://test.local/web/'));
  assert.equal(res?.status, 404);
  assert.deepEqual(await res?.json(), { error: '网页未部署' });

  const noIndex = setup(false);
  assert.equal((await noIndex.get('/web/')).status, 404);

  const { get } = setup();
  assert.equal((await get('/web/a/..%2Findex.html')).status, 404);
});

test('KvWebAssets caches web/current for 60 seconds', async () => {
  const { kv, deps } = setup();
  const assets = new KvWebAssets(kv, () => deps.now());
  assert.ok(await assets.get('index.html'));
  const after = kv.gets;
  kv.store.set('web/current', 'v2');
  kv.store.set('web/v2/index.html', 'two');
  assert.ok(await assets.get('index.html'));
  assert.equal(kv.gets, after + 1); // only the file read
  deps.clock.now += 61_000;
  const fresh = await assets.get('index.html');
  assert.equal(new TextDecoder().decode(fresh!.body), 'two');
});

test('KvWebAssets returns null without web/current', async () => {
  const kv = new FakeKv();
  assert.equal(await new KvWebAssets(kv, () => 0).get('index.html'), null);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureSchema } from '../src/db/schema.ts';
import { dispatch } from '../src/http/context.ts';
import type { Handler } from '../src/http/context.ts';
import { Router } from '../src/http/router.ts';
import { StorageUnavailable, createStorageAccess, mediaSignature, objectUrl, secretName } from '../src/storage/access.ts';
import { registerMediaRoutes } from '../src/storage/routes.ts';
import type { BackendConfig, StorageConfig } from '../src/sync/config.ts';
import { saveConfig } from '../src/sync/config.ts';
import { FakeS3 } from './support/fakeS3.ts';
import { makeDeps } from './support/deps.ts';

const SECRET = JSON.stringify({ accessKeyId: 'minio', secretAccessKey: 'minio-secret', sessionToken: null });
const ID = 'aaaa-bbbb-1234';

function storage(over: Partial<StorageConfig> = {}): StorageConfig {
  return {
    id: ID, kind: 'S3', bucket: 'media', host: 'minio.local:9000', region: 'us-east-1', useHttp: true,
    forcePathStyle: true, accessMode: 'Worker', delivery: 'Hmac', hmacTtlSeconds: 600, cacheControl: null,
    isDefaultStreaming: true, ...over,
  };
}

async function setup(over: Partial<StorageConfig> = {}) {
  const deps = makeDeps();
  await ensureSchema(deps.db);
  const s3 = new FakeS3();
  s3.put('media', 'media/job 1/a b.m3u8', '#EXTM3U', 'application/vnd.apple.mpegurl');
  s3.put('media', 'media/job1/seg.ts', '0123456789', 'video/mp2t');
  deps.setFetch(r => s3.handle(r));
  deps.secrets.set(secretName(ID), SECRET);
  const s = storage(over);
  const config: BackendConfig = { storages: [s], workers: [], updatedAt: 1 };
  await saveConfig(deps.db, config);
  const router = new Router<Handler>();
  registerMediaRoutes(router);
  return { deps, s3, s, config, access: createStorageAccess(deps, config, 'https://svc.example'), router };
}

test('secretName strips dashes and upper-cases', () => {
  assert.equal(secretName('ab-cd-ef'), 'STORAGE_ABCDEF');
});

test('objectUrl path style and virtual host style encode the key', () => {
  assert.equal(objectUrl(storage(), 'a b/c$.ts').href, 'http://minio.local:9000/media/a%20b/c%24.ts');
  const v = objectUrl(storage({ forcePathStyle: false, useHttp: false, host: 's3.eu-west-1.amazonaws.com' }), 'x/y');
  assert.equal(v.href, 'https://media.s3.eu-west-1.amazonaws.com/x/y');
});

test('Hmac url is a presigned URL that FakeS3 accepts, and is cached', async () => {
  const { access, s, s3, deps } = await setup();
  const url = await access.url(s, 'media/job1/seg.ts');
  assert.match(url, /X-Amz-Signature=/);
  const res = await fetch_(deps, url);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), '0123456789');
  assert.equal(await access.url(s, 'media/job1/seg.ts'), url);
  assert.equal(s3.requests.length, 1);
  // Expired cache entry is regenerated with a new date.
  deps.clock.now += 600_000;
  assert.notEqual(await access.url(s, 'media/job1/seg.ts'), url);
});

test('presigned URL with a tampered path is rejected by FakeS3', async () => {
  const { access, s, deps } = await setup();
  const url = await access.url(s, 'media/job1/seg.ts');
  const res = await fetch_(deps, url.replace('seg.ts', 'seg2.ts'));
  assert.equal(res.status, 403);
});

test('session token is signed and verified', async () => {
  const { deps, s3, access, s } = await setup();
  s3.credentials.sessionToken = 'tok';
  assert.equal((await fetch_(deps, await access.url(s, 'media/job1/seg.ts'))).status, 403); // cached URL lacks the token? new URL below
  deps.clock.now += 10_000_000;
  deps.secrets.set(secretName(ID), JSON.stringify({ accessKeyId: 'minio', secretAccessKey: 'minio-secret', sessionToken: 'tok' }));
  assert.equal((await fetch_(deps, await access.url(s, 'media/job1/seg.ts'))).status, 200);
});

test('getText reads signed, returns null on 404, caches', async () => {
  const { access, s, s3 } = await setup();
  assert.equal(await access.getText(s, 'media/job 1/a b.m3u8'), '#EXTM3U');
  assert.equal(await access.getText(s, 'media/job 1/a b.m3u8'), '#EXTM3U');
  assert.equal(s3.requests.length, 1);
  assert.equal(await access.getText(s, 'missing'), null);
});

test('getText with wrong secret fails with a status error', async () => {
  const { access, s, deps } = await setup();
  deps.secrets.set(secretName(ID), JSON.stringify({ accessKeyId: 'minio', secretAccessKey: 'wrong', sessionToken: null }));
  await assert.rejects(() => access.getText(s, 'media/job1/seg.ts'), /HTTP 403/);
});

test('missing or broken credentials give 503, also for Backend mode', async () => {
  const { access, s, deps } = await setup();
  deps.secrets.delete(secretName(ID));
  await assert.rejects(() => access.url(s, 'k'), (e: unknown) => e instanceof StorageUnavailable && e.status === 503);
  deps.secrets.set(secretName(ID), 'not json');
  await assert.rejects(() => access.getText(s, 'k'), StorageUnavailable);
  deps.secrets.set(secretName(ID), '{"accessKeyId":1}');
  await assert.rejects(() => access.getText(s, 'k'), StorageUnavailable);
  const b = await setup({ accessMode: 'Backend' });
  b.deps.secrets.delete(secretName(ID));
  await assert.rejects(() => b.access.getText(b.s, 'k'), (e: unknown) => e instanceof StorageUnavailable && e.status === 503);
});

test('virtual-host style storage works', async () => {
  const { access, s, deps, s3 } = await setup({ forcePathStyle: false, host: 'minio.local:9000' });
  assert.equal(await access.getText(s, 'media/job1/seg.ts'), '0123456789');
  assert.equal(new URL(s3.requests[0]!.url).host, 'media.minio.local:9000');
  assert.equal((await fetch_(deps, await access.url(s, 'media/job1/seg.ts'))).status, 200);
});

test('Proxy url is signed and served by the media route with Range passthrough', async () => {
  const { access, s, deps, s3, router } = await setup({ delivery: 'Proxy', cacheControl: 'public, max-age=5' });
  const url = await access.url(s, 'media/job 1/a b.m3u8');
  assert.match(url, /^https:\/\/svc\.example\/media\/aaaa-bbbb-1234\/media\/job%201\/a%20b\.m3u8\?e=\d+&s=/);
  const res = await dispatch(router, deps, new Request(url));
  assert.equal(res!.status, 200);
  assert.equal(await res!.text(), '#EXTM3U');
  assert.equal(res!.headers.get('cache-control'), 'public, max-age=5');
  assert.equal(res!.headers.get('content-type'), 'application/vnd.apple.mpegurl');

  const segUrl = await access.url(s, 'media/job1/seg.ts');
  const ranged = await dispatch(router, deps, new Request(segUrl, { headers: { range: 'bytes=2-5' } }));
  assert.equal(ranged!.status, 206);
  assert.equal(ranged!.headers.get('content-range'), 'bytes 2-5/10');
  assert.equal(await ranged!.text(), '2345');
  assert.equal(s3.requests.at(-1)!.headers.get('range'), 'bytes=2-5');

  const head = await dispatch(router, deps, new Request(segUrl, { method: 'HEAD' }));
  assert.equal(head!.status, 200);
  assert.equal(await head!.text(), '');
  assert.equal(head!.headers.get('content-length'), '10');

  const etag = (await dispatch(router, deps, new Request(segUrl)))!.headers.get('etag')!;
  const cached = await dispatch(router, deps, new Request(segUrl, { headers: { 'if-none-match': etag } }));
  assert.equal(cached!.status, 304);

  const missing = await mediaUrl(deps, 'nothing');
  const gone = await dispatch(router, deps, new Request(missing));
  assert.equal(gone!.status, 404);
  assert.match(await gone!.text(), /存储返回 HTTP 404/);
});

test('media route rejects bad, tampered or expired signatures and unknown storages', async () => {
  const { access, s, deps, router } = await setup({ delivery: 'Proxy' });
  const good = new URL(await access.url(s, 'media/job1/seg.ts'));
  const status = async (u: URL | string) => (await dispatch(router, deps, new Request(u)))!.status;
  assert.equal(await status(good), 200);

  const noSig = new URL(good); noSig.searchParams.delete('s');
  assert.equal(await status(noSig), 403);
  const badSig = new URL(good); badSig.searchParams.set('s', 'AAAA');
  assert.equal(await status(badSig), 403);
  const otherKey = new URL(good.href.replace('seg.ts', 'seg2.ts'));
  assert.equal(await status(otherKey), 403);
  const badE = new URL(good); badE.searchParams.set('e', 'abc');
  assert.equal(await status(badE), 403);
  const extended = new URL(good); extended.searchParams.set('e', String(Number(good.searchParams.get('e')) + 3600));
  assert.equal(await status(extended), 403);

  const unknownUrl = new URL(good.href.replace(ID, 'zzzz'));
  const exp = Number(good.searchParams.get('e'));
  unknownUrl.searchParams.set('s', await mediaSignature(deps, 'zzzz', 'media/job1/seg.ts', exp));
  assert.equal(await status(unknownUrl), 404);

  deps.clock.now = exp * 1000 + 1;
  assert.equal(await status(good), 403);
});

test('without ADMIN_SECRET proxy URLs cannot be made', async () => {
  const { access, s, deps } = await setup({ delivery: 'Proxy' });
  deps.secrets.delete('ADMIN_SECRET');
  await assert.rejects(() => access.url(s, 'k'), StorageUnavailable);
});

test('find resolves default and by id (case-insensitive)', async () => {
  const { access } = await setup();
  assert.equal(access.find(null)?.id, ID);
  assert.equal(access.find(ID.toUpperCase())?.id, ID);
  assert.equal(access.find('nope'), null);
});

async function fetch_(deps: { fetch(r: Request): Promise<Response> }, url: string): Promise<Response> {
  return deps.fetch(new Request(url));
}

async function mediaUrl(deps: Parameters<typeof mediaSignature>[0], key: string): Promise<string> {
  const exp = Math.ceil((deps.now() / 1000 + 21600) / 3600) * 3600;
  return `https://svc.example/media/${ID}/${key}?e=${exp}&s=${await mediaSignature(deps, ID, key, exp)}`;
}

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { base64, pbkdf2Sha256 } from '../../src/util/crypto.ts';
import { Ids } from '../../src/jellyfin/ids.ts';
import { secretName } from '../../src/storage/access.ts';
import { TEST_STORAGE, seed, standardRows } from '../support/fixtures.ts';
import { DB_KINDS } from '../support/deps.ts';
import type { DbKind } from '../support/deps.ts';
import { createHarness } from '../support/harness.ts';
import type { Harness } from '../support/harness.ts';

const M3U8 = 'application/vnd.apple.mpegurl';
const PLAYLIST = '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nseg0.ts\n#EXT-X-ENDLIST\n';
const SECRET = JSON.stringify({ accessKeyId: 'minio', secretAccessKey: 'minio-secret', sessionToken: null });
const n = (id: string): string => Ids.n(id);

const configBody = (token: string, delivery: 'Hmac' | 'Proxy') => ({
  token,
  storages: [{
    id: TEST_STORAGE.id, kind: 'S3', bucket: 'media', endpoint: 's3.test', region: 'us-east-1', useHttp: true, forcePathStyle: true,
    accessMode: 'Worker', delivery, hmacTtlSeconds: 3600, cacheControl: null, isDefaultStreaming: true,
  }],
  workers: [{ id: 'w-1', name: 'worker', tokenHash: 'x' }],
});

// Seeds the catalog rows, then pushes the storage config through the real sync route.
async function setup(kind: DbKind, delivery: 'Hmac' | 'Proxy' = 'Hmac') {
  const h = createHarness({ kind });
  const { rows, ids } = standardRows();
  await seed(h.deps.db, rows);
  h.deps.secrets.set(secretName(TEST_STORAGE.id), SECRET);
  const lease = await (await h.request('POST', '/sync/v1/lease', { json: { centerId: 'c1', token: null }, token: 'test-admin' })).json() as { token: string };
  const put = await h.request('PUT', '/sync/v1/config', { json: configBody(lease.token, delivery), token: 'test-admin' });
  assert.equal(put.status, 200);
  h.s3.put('media', 'v/1080.m3u8', PLAYLIST, M3U8);
  h.s3.put('media', 'v/seg0.ts', 'segment-0', 'video/mp2t');
  h.s3.put('media', `images/${ids.shaPoster}/1280`, 'small', 'image/jpeg');
  h.s3.put('media', `images/${ids.shaPoster}/2560`, 'large', 'image/jpeg');
  return { h, ids };
}

async function login(h: Harness): Promise<string> {
  assert.equal((await h.request('POST', '/Startup/User', { json: { Name: 'admin', Password: 'pw' } })).status, 204);
  assert.equal((await h.request('POST', '/Startup/Complete')).status, 204);
  const auth = await h.request('POST', '/Users/AuthenticateByName', {
    json: { Username: 'admin', Pw: 'pw' },
    headers: { authorization: 'MediaBrowser Client="Test", Device="Dev", DeviceId="d1", Version="1"' },
  });
  assert.equal(auth.status, 200);
  return ((await auth.json()) as { AccessToken: string }).AccessToken;
}

for (const kind of DB_KINDS) {
  describe(`playback through the whole app (${kind})`, () => {
    test('wizard, login, browse, PlaybackInfo, master and media playlists', async () => {
      const { h, ids } = await setup(kind);
      const token = await login(h);
      const get = (path: string) => h.request('GET', path, { headers: { 'x-emby-token': token } });

      const views = await (await get('/UserViews')).json() as { Items: { Id: string; Name: string }[] };
      assert.ok(views.Items.some(v => v.Name === '电影' && v.Id === n(ids.libMovies!)));
      const items = await (await get(`/Items?ParentId=${n(ids.libMovies!)}`)).json() as { Items: { Id: string; Name: string }[] };
      assert.ok(items.Items.some(i => i.Id === n(ids.movie!) && i.Name === 'The Movie'));

      const info = await h.request('POST', `/Items/${n(ids.movie!)}/PlaybackInfo`, { json: {}, headers: { 'x-emby-token': token } });
      assert.equal(info.status, 200);
      const url = ((await info.json()) as any).MediaSources[0].TranscodingUrl as string;
      assert.ok(url.startsWith(`/videos/${n(ids.movie!)}/master.m3u8?`), url);

      // The URL carries ApiKey; lower-case and mixed-case paths both work.
      const master = await h.request('GET', url);
      assert.equal(master.status, 200);
      assert.equal(master.headers.get('content-type'), M3U8);
      assert.equal((await h.request('GET', url.replace('/videos/', '/Videos/'))).status, 200);
      const text = await master.text();
      const variant = text.split('\n').find(l => l.includes('hls/v/1080.m3u8'))!;
      assert.ok(variant, text);

      const media = await h.request('GET', `/videos/${n(ids.movie!)}/${variant}`);
      assert.equal(media.status, 200);
      const segment = (await media.text()).split('\n').find(l => l.includes('seg0.ts'))!;
      assert.ok(segment.startsWith('http://s3.test/media/v/seg0.ts?'), segment);
      assert.ok(segment.includes('X-Amz-Signature='));
      assert.equal(await (await h.deps.fetch(new Request(segment))).text(), 'segment-0');
    });

    test('dousha extension routes', async () => {
      const { h, ids } = await setup(kind);
      const token = await login(h);
      const get = (path: string) => h.request('GET', path, { headers: { 'x-emby-token': token } });
      const version = await (await get('/dousha/v1/catalog/version')).json() as { version: string };
      assert.equal(typeof version.version, 'string');
      const libs = await (await get('/dousha/v1/libraries')).json() as { name: string }[];
      assert.ok(libs.some(l => l.name === '电影'));
      const children = ((await (await get(`/dousha/v1/items/${n(ids.libMovies!)}/children`)).json()) as { items: { name: string }[] }).items;
      assert.ok(children.some(c => c.name === 'The Movie'));
      const mediaInfo = await (await get(`/dousha/v1/items/${n(ids.movie!)}/media`)).json() as { masterUrl: string; trickplay: unknown[] };
      assert.ok(mediaInfo.masterUrl.startsWith(`/videos/${n(ids.movie!)}/master.m3u8?`));
      assert.deepEqual(mediaInfo.trickplay, []);
    });

    test('images: Hmac redirects, Proxy streams and falls back from 2560 to 1280', async () => {
      const hmac = await setup(kind);
      const hmacToken = await login(hmac.h);
      const redirect = await hmac.h.request('GET', `/dousha/v1/images/${hmac.ids.shaPoster}`, { headers: { 'x-emby-token': hmacToken } });
      assert.equal(redirect.status, 302);
      assert.ok(redirect.headers.get('location')!.includes(`/images/${hmac.ids.shaPoster}/1280?`));

      const proxy = await setup(kind, 'Proxy');
      const headers = { 'x-emby-token': await login(proxy.h) };
      const small = await proxy.h.request('GET', `/dousha/v1/images/${proxy.ids.shaPoster}`, { headers });
      assert.equal(small.status, 200);
      assert.equal(await small.text(), 'small');
      assert.equal(await (await proxy.h.request('GET', `/dousha/v1/images/${proxy.ids.shaPoster}?full=1`, { headers })).text(), 'large');
      proxy.h.s3.objects.delete(`media/images/${proxy.ids.shaPoster}/2560`);
      assert.equal(await (await proxy.h.request('GET', `/dousha/v1/images/${proxy.ids.shaPoster}?full=1`, { headers })).text(), 'small');
    });

    test('a user created with the C# hash format can log in', async () => {
      const { h } = await setup(kind);
      const salt = new Uint8Array(16).fill(7);
      const hash = await pbkdf2Sha256('hunter2', salt, 100000, 32);
      await h.deps.db.run(
        'INSERT INTO User (Id, Name, PasswordHash, IsAdmin, CreatedAt) VALUES (?, ?, ?, 1, 1)',
        'a'.repeat(32), 'legacy', `pbkdf2-sha256$100000$${base64(salt)}$${base64(hash)}`);
      const headers = { authorization: 'MediaBrowser Client="Test", Device="Dev", DeviceId="d2", Version="1"' };
      const ok = await h.request('POST', '/Users/AuthenticateByName', { json: { Username: 'legacy', Pw: 'hunter2' }, headers });
      assert.equal(ok.status, 200);
      const bad = await h.request('POST', '/Users/AuthenticateByName', { json: { Username: 'legacy', Pw: 'nope' }, headers });
      assert.equal(bad.status, 401);
    });

    test('missing storage credentials surface as 503', async () => {
      const { h, ids } = await setup(kind);
      h.deps.secrets.delete(secretName(TEST_STORAGE.id));
      const token = await login(h);
      const res = await h.request('GET', `/Videos/${n(ids.movie!)}/hls/v/1080.m3u8`, { headers: { 'x-emby-token': token } });
      assert.equal(res.status, 503);
      assert.equal(typeof ((await res.json()) as { error: string }).error, 'string');
    });
  });
}

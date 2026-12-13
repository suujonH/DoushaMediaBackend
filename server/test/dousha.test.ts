import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureSchema } from '../src/db/schema.ts';
import { dispatch } from '../src/http/context.ts';
import type { Handler } from '../src/http/context.ts';
import { Router } from '../src/http/router.ts';
import { Ids } from '../src/jellyfin/ids.ts';
import { StateStore } from '../src/jellyfin/state.ts';
import { registerDoushaRoutes } from '../src/dousha/routes.ts';
import { secretName } from '../src/storage/access.ts';
import type { StorageConfig } from '../src/sync/config.ts';
import { saveConfig } from '../src/sync/config.ts';
import { FakeS3 } from './support/fakeS3.ts';
import { DB_KINDS, makeDeps } from './support/deps.ts';
import type { DbKind } from './support/deps.ts';
import { TEST_CONFIG, TEST_STORAGE, seed, standardRows } from './support/fixtures.ts';

const SECRET = JSON.stringify({ accessKeyId: 'minio', secretAccessKey: 'minio-secret', sessionToken: null });
const n = (id: string): string => Ids.n(id);

async function setup(kind: DbKind, storage: Partial<StorageConfig> = {}) {
  const deps = makeDeps({ kind });
  const { rows, ids } = standardRows();
  await seed(deps.db, rows);
  await ensureSchema(deps.db);
  await saveConfig(deps.db, { ...TEST_CONFIG, storages: [{ ...TEST_STORAGE, ...storage }] });
  deps.secrets.set(secretName(TEST_STORAGE.id), SECRET);
  const s3 = new FakeS3();
  deps.setFetch(r => s3.handle(r));
  const state = new StateStore(deps.db, deps.now);
  const user = await state.createUser('bob', null, false);
  const token = (await state.createToken(user.id, 'dev', 'Dev', 'Web', '1')).token;
  await state.updateUserData(user.id, [n(ids.movie!)], d => { d.isFavorite = true; d.playbackPositionTicks = 5; });
  const router = new Router<Handler>();
  registerDoushaRoutes(router);
  const get = async (path: string, auth: string | null = token): Promise<Response> => {
    const headers: Record<string, string> = {};
    if (auth !== null) headers.authorization = `MediaBrowser Token="${auth}"`;
    const res = await dispatch(router, deps, new Request('http://test.local' + path, { headers }));
    assert.ok(res, 'route not found: ' + path);
    return res;
  };
  return { deps, ids, s3, token, get };
}

for (const kind of DB_KINDS) {
  describe(`dousha routes (${kind})`, () => {
    test('requires a session', async () => {
      const { get, ids } = await setup(kind);
      for (const path of ['/dousha/v1/catalog/version', '/dousha/v1/libraries', `/dousha/v1/items/${n(ids.movie!)}`]) {
        assert.equal((await get(path, null)).status, 401);
        assert.equal((await get(path, 'nope')).status, 401);
      }
    });

    test('catalog version and libraries', async () => {
      const { get, ids } = await setup(kind);
      const version = await (await get('/dousha/v1/catalog/version')).json() as { version: string; generatedAt: number };
      assert.equal(typeof version.version, 'string');
      assert.equal(typeof version.generatedAt, 'number');
      const libs = await (await get('/dousha/v1/libraries')).json() as Record<string, unknown>[];
      assert.deepEqual(libs.map(l => l.name), ['未分类', '电影', '剧集', '相册', '音乐', '空库']);
      const movies = libs.find(l => l.name === '电影')!;
      assert.equal(movies.id, n(ids.libMovies!));
      assert.equal(movies.category, 'Video');
      assert.equal(movies.collectionType, 'movies');
      assert.equal(typeof movies.sortOrder, 'number');
      assert.ok((movies.childCount as number) > 0);
      assert.ok(libs.every(l => Object.values(l).every(v => v !== null))); // null members are omitted
    });

    test('item JSON: fields, extra tags, images and user data', async () => {
      const { get, ids } = await setup(kind);
      const res = await get(`/dousha/v1/items/${n(ids.movie!)}`);
      assert.equal(res.status, 200);
      const item = await res.json() as Record<string, any>;
      assert.equal(item.id, n(ids.movie!));
      assert.equal(item.libraryId, n(ids.libMovies!));
      assert.equal(item.kind, 'Video');
      assert.equal(item.jellyfinType, 'Movie');
      assert.equal(item.name, 'The Movie');
      assert.equal(item.year, 2020);
      assert.equal(item.duration, 7_200_000);
      assert.equal(item.width, 3840);
      assert.equal(item.height, 2160);
      assert.equal('childCount' in item, false);
      assert.equal('parentId' in item, false);
      assert.ok(Array.isArray(item.extra));
      assert.ok(item.extra.length > 0);
      for (const f of item.extra) assert.deepEqual(Object.keys(f).sort(), ['name', 'value']);
      assert.deepEqual(item.images.find((i: any) => i.type === 'Primary'), { type: 'Primary', ordinal: 0, imageId: ids.shaPoster, width: 600, height: 900 });
      assert.equal(item.images.find((i: any) => i.type === 'Thumb'), undefined); // no ImageInfo: not part of the catalog
      assert.deepEqual(item.userData, { played: false, isFavorite: true, playbackPositionTicks: 5 });

      // dashed ids work too; unknown ids are 404
      assert.equal((await get(`/dousha/v1/items/${ids.movie}`)).status, 200);
      assert.equal((await get(`/dousha/v1/items/${'f'.repeat(32)}`)).status, 404);
      assert.equal((await get('/dousha/v1/items/bogus')).status, 404);

      const show = await (await get(`/dousha/v1/items/${n(ids.show!)}`)).json() as Record<string, any>;
      assert.equal(show.kind, 'Collection');
      assert.equal(show.childCount, 1);
      const photo = await (await get(`/dousha/v1/items/${n(ids.albumPhoto!)}`)).json() as Record<string, any>;
      assert.equal(photo.width, 600); // kind Image: primary image size
      assert.equal(photo.height, 900);
      assert.equal(photo.parentId, n(ids.album!));
    });

    test('children: library roots, folders, kinds filter and sorting', async () => {
      const { get, ids } = await setup(kind);
      const names = async (path: string): Promise<string[]> => {
        const res = await get(path);
        assert.equal(res.status, 200);
        return ((await res.json()) as { items: { name: string }[] }).items.map(i => i.name);
      };
      assert.deepEqual(await names(`/dousha/v1/items/${n(ids.libShows!)}/children`), ['The Show']);
      assert.deepEqual(await names(`/dousha/v1/items/${n(ids.season!)}/children`), ['Episode One', 'Episode Two']);
      assert.deepEqual(await names(`/dousha/v1/items/${n(ids.season!)}/children?sort=-name`), ['Episode Two', 'Episode One']);
      assert.deepEqual(await names(`/dousha/v1/items/${n(ids.season!)}/children?sort=datecreated`), ['Episode One', 'Episode Two']);
      assert.deepEqual(await names(`/dousha/v1/items/${n(ids.season!)}/children?sort=-datecreated`), ['Episode Two', 'Episode One']);
      assert.deepEqual(await names(`/dousha/v1/items/${n(ids.album!)}/children`), ['In album']); // Image kinds hidden from Jellyfin are included; pictures without ImageInfo are not in the catalog
      assert.deepEqual(await names(`/dousha/v1/items/${n(ids.libMovies!)}/children?kinds=Video`), ['The Movie']);
      assert.deepEqual(await names(`/dousha/v1/items/${n(ids.libMovies!)}/children?kinds=collection,Session`), []);
      assert.deepEqual(await names(`/dousha/v1/items/${n(ids.libEmpty!)}/children`), []);
      assert.equal((await get(`/dousha/v1/items/${'f'.repeat(32)}/children`)).status, 404);
      const first = (await (await get(`/dousha/v1/items/${n(ids.libMovies!)}/children`)).json() as { items: { sortOrder: number }[] }).items;
      assert.deepEqual(first.map(i => i.sortOrder), [...first.map(i => i.sortOrder)].sort((a, b) => a - b));
    });

    test('media info: urls with token, tracks, subtitle extension, empty trickplay', async () => {
      const { get, ids, token } = await setup(kind);
      const id = n(ids.movie!);
      const res = await get(`/dousha/v1/items/${id}/media?videoCodec=h265`);
      assert.equal(res.status, 200);
      const m = await res.json() as Record<string, any>;
      assert.equal(m.itemId, id);
      assert.equal(m.masterUrl, `/videos/${id}/master.m3u8?MediaSourceId=${id}&ApiKey=${token}&VideoCodec=h265`);
      assert.equal(m.duration, 7_200_000);
      assert.equal(m.sourceSha256, ids.shaMovie);
      assert.equal(m.video.length, 2);
      assert.deepEqual(Object.keys(m.video[0]).sort(), ['bitRate', 'codec', 'codecs', 'frameRate', 'height', 'id', 'peakBitRate', 'width']);
      assert.deepEqual(m.audio.map((a: any) => a.index), [1, 2]);
      assert.equal(m.audio[0].url, `/audio/${id}/universal?ApiKey=${token}`);
      assert.equal(m.subtitles.length, 1);
      assert.equal(m.subtitles[0].index, 3);
      assert.equal(m.subtitles[0].url, `/Videos/${id}/${id}/Subtitles/3/0/Stream.vtt?ApiKey=${token}`);
      assert.equal(m.subtitles[0].isForced, true);
      assert.deepEqual(m.chapters.map((c: any) => [c.index, c.start]), [[0, 0], [1, 600_000], [2, 1_200_000]]);
      assert.deepEqual(m.trickplay, []);

      const plain = await (await get(`/dousha/v1/items/${id}/media`)).json() as Record<string, any>;
      assert.ok(!plain.masterUrl.includes('VideoCodec'));
      const song = await (await get(`/dousha/v1/items/${n(ids.song!)}/media`)).json() as Record<string, any>;
      assert.ok(song.masterUrl.startsWith(`/audio/${n(ids.song!)}/master.m3u8?`));
      assert.equal((await get(`/dousha/v1/items/${n(ids.show!)}/media`)).status, 404);
      assert.equal((await get(`/dousha/v1/items/${'f'.repeat(32)}/media`)).status, 404);
    });

    test('image: Hmac redirects to the 1280 / 2560 presigned URL', async () => {
      const { get, ids, s3, deps } = await setup(kind);
      s3.put('media', `images/${ids.shaPoster}/1280`, 'small', 'image/jpeg');
      s3.put('media', `images/${ids.shaPoster}/2560`, 'large', 'image/jpeg');
      const small = await get(`/dousha/v1/images/${ids.shaPoster}`);
      assert.equal(small.status, 302);
      const smallUrl = small.headers.get('location')!;
      assert.ok(smallUrl.includes(`/images/${ids.shaPoster}/1280?`), smallUrl);
      assert.equal(await (await deps.fetch(new Request(smallUrl))).text(), 'small');
      const full = await get(`/dousha/v1/images/${ids.shaPoster!.toUpperCase()}?full=1`);
      assert.equal(full.status, 302);
      const fullUrl = full.headers.get('location')!;
      assert.ok(fullUrl.includes(`/images/${ids.shaPoster}/2560?`), fullUrl);
      assert.equal(await (await deps.fetch(new Request(fullUrl))).text(), 'large');
      // images the catalog does not know
      assert.equal((await get(`/dousha/v1/images/${ids.shaNoInfo}`)).status, 404);
      assert.equal((await get('/dousha/v1/images/zz')).status, 404);
    });

    test('image: Proxy streams the object and falls back from 2560 to 1280', async () => {
      const { get, ids, s3 } = await setup(kind, { delivery: 'Proxy' });
      s3.put('media', `images/${ids.shaPoster}/1280`, 'small', 'image/jpeg');
      const small = await get(`/dousha/v1/images/${ids.shaPoster}`);
      assert.equal(small.status, 200);
      assert.equal(small.headers.get('content-type'), 'image/jpeg');
      assert.equal(await small.text(), 'small');
      // 2560 is missing: falls back to 1280
      const fallback = await get(`/dousha/v1/images/${ids.shaPoster}?full=1`);
      assert.equal(fallback.status, 200);
      assert.equal(await fallback.text(), 'small');
      s3.put('media', `images/${ids.shaPoster}/2560`, 'large', 'image/jpeg');
      assert.equal(await (await get(`/dousha/v1/images/${ids.shaPoster}?full=1`)).text(), 'large');
      // neither exists: the upstream 404 is returned
      assert.equal((await get(`/dousha/v1/images/${ids.shaBackdrop}?full=1`)).status, 404);
    });

    test('image: no default streaming storage -> 404', async () => {
      const { get, ids } = await setup(kind, { isDefaultStreaming: false });
      assert.equal((await get(`/dousha/v1/images/${ids.shaPoster}`)).status, 404);
    });
  });
}

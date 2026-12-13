import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { buildCatalog } from '../src/catalog/build.ts';
import { createStorageAccess } from '../src/storage/access.ts';
import type { Ctx } from '../src/http/context.ts';
import { Query } from '../src/http/request.ts';
import { effectiveUserId, findItem, toSessionDto, toUserDto, view as viewOf } from '../src/jellyfin/context.ts';
import { Ids } from '../src/jellyfin/ids.ts';
import type { UserView } from '../src/jellyfin/itemMapper.ts';
import { fromMs, itemDto, libraryDto, mediaStreams, toFloat32 } from '../src/jellyfin/itemMapper.ts';
import { page, qFields, qList, runItemQuery } from '../src/jellyfin/itemQuery.ts';
import type { UserItemData } from '../src/jellyfin/state.ts';
import { StateStore } from '../src/jellyfin/state.ts';
import { stringifyOmitNull } from '../src/util/json.ts';
import { DB_KINDS, makeDeps } from './support/deps.ts';
import { TEST_CONFIG, seed, standardRows } from './support/fixtures.ts';
import { ensureSchema } from '../src/db/schema.ts';
import { saveConfig } from '../src/sync/config.ts';

function setup(data: Map<string, UserItemData> = new Map()) {
  const { rows, ids } = standardRows();
  const catalog = buildCatalog(rows, TEST_CONFIG, '5', 1234);
  const deps = makeDeps();
  const view: UserView = {
    catalog, userId: 'u'.repeat(32), data, serverId: 'srv', access: createStorageAccess(deps, TEST_CONFIG, 'http://x'),
  };
  return { catalog, ids, view };
}

const q = (qs: string): Query => new Query(new URLSearchParams(qs));
const nid = (id: string): string => Ids.n(id);
const names = (r: { Items: { Name: string }[] }): string[] => r.Items.map(i => i.Name);

describe('ids / formatting helpers', () => {
  test('dates and floats serialize like System.Text.Json', () => {
    assert.equal(fromMs(Date.UTC(2024, 0, 2, 3, 4, 5)), '2024-01-02T03:04:05Z');
    assert.equal(fromMs(Date.UTC(2024, 0, 2, 3, 4, 5, 120)), '2024-01-02T03:04:05.12Z');
    assert.equal(toFloat32(7.3), 7.3);
    assert.equal(toFloat32(23.976), 23.976);
    assert.equal(toFloat32(7.5), 7.5);
    assert.equal(Ids.dashed(Ids.n('00000000-0000-4000-8000-000000000001')), '00000000-0000-4000-8000-000000000001');
  });
});

describe('itemMapper', () => {
  test('movie DTO', () => {
    const { catalog, ids, view } = setup();
    const dto = itemDto(catalog.items.get(ids.movie!)!, view, null);
    assert.equal(dto.Id, nid(ids.movie!));
    assert.equal(dto.Type, 'Movie');
    assert.equal(dto.MediaType, 'Video');
    assert.equal(dto.ParentId, nid(ids.libMovies!));
    assert.equal(dto.ImageTags!.Primary, ids.shaPoster);
    assert.equal(dto.ImageTags!.Thumb, undefined); // no ImageInfo for that sha
    assert.deepEqual(dto.BackdropImageTags, [ids.shaBackdrop]);
    assert.equal(dto.PrimaryImageAspectRatio, 600 / 900);
    assert.equal(dto.CommunityRating, 7.5);
    assert.equal(dto.RunTimeTicks, 72_000_000_000);
    assert.equal(dto.Width, 3840);
    assert.equal(dto.IsHD, true);
    assert.equal(dto.GenreItems![0]!.Id, Ids.forName('genre', '动作'));
    assert.equal(dto.People![1]!.Type, 'Director');
    assert.equal(dto.Chapters!.length, 3);
    assert.equal(dto.Chapters![1]!.StartPositionTicks, 6_000_000_000);
    const media = catalog.items.get(ids.movie!)!.media!;
    assert.equal(dto.MediaSources![0]!.Id, dto.Id);
    assert.equal(dto.MediaSources![0]!.DefaultAudioStreamIndex, 2); // video 0, audio 1 (jpn after edit), audio 2? see streams
    const types = dto.MediaStreams!.map(s => s.Type);
    assert.deepEqual(types, ['Video', 'Audio', 'Audio', 'Subtitle']);
    assert.equal(dto.MediaStreams![0]!.Codec, 'hevc');
    assert.equal(dto.MediaStreams![3]!.DeliveryUrl, `/Videos/${dto.Id}/${dto.Id}/Subtitles/3/0/Stream.vtt`);
  });

  test('JSON output omits nulls and unsupported members', () => {
    const { catalog, ids, view } = setup();
    for (const id of [ids.movie, ids.show, ids.ep1, ids.photo]) {
      const text = stringifyOmitNull(itemDto(catalog.items.get(id!)!, view, null));
      assert.ok(!text.includes('ImageBlurHashes'));
      assert.ok(!text.includes('Trickplay'));
      assert.ok(!text.includes(':null'), text);
    }
    const lib = JSON.parse(stringifyOmitNull(libraryDto(catalog.libraryById.get(ids.libMovies!)!, view)));
    assert.equal(lib.Type, 'CollectionFolder');
    assert.equal(lib.CollectionType, 'movies');
    assert.deepEqual(lib.ImageTags, {});
  });

  test('optional fields follow Fields (empty set = none)', () => {
    const { catalog, ids, view } = setup();
    const movie = catalog.items.get(ids.movie!)!;
    const none = itemDto(movie, view, new Set());
    assert.equal(none.MediaSources, undefined);
    assert.equal(none.Chapters, undefined);
    const some = itemDto(movie, view, new Set(['mediasources']));
    assert.equal(some.MediaSources!.length, 1);
    assert.equal(some.Chapters, undefined);
  });

  test('episode carries series context; folders count playable children', () => {
    const { catalog, ids, view } = setup();
    const ep = itemDto(catalog.items.get(ids.ep1!)!, view, new Set());
    assert.equal(ep.Type, 'Episode');
    assert.equal(ep.SeriesId, nid(ids.show!));
    assert.equal(ep.SeasonId, nid(ids.season!));
    assert.equal(ep.SeriesName, 'The Show');
    assert.equal(ep.IndexNumber, 1);
    const show = itemDto(catalog.items.get(ids.show!)!, view, new Set());
    assert.equal(show.Type, 'Series');
    assert.equal(show.IsFolder, true);
    assert.equal(show.RecursiveItemCount, 2);
    assert.equal(show.UserData!.UnplayedItemCount, 2);
  });

  test('user data: played, resume position, folder percentage', () => {
    const { catalog, ids } = setup();
    const data = new Map<string, UserItemData>([
      [nid(ids.ep1!), { itemId: nid(ids.ep1!), playbackPositionTicks: 0, playCount: 1, played: true, isFavorite: false, lastPlayedAt: 1_700_000_000_000 }],
      [nid(ids.movie!), { itemId: nid(ids.movie!), playbackPositionTicks: 36_000_000_000, playCount: 0, played: false, isFavorite: true, lastPlayedAt: null }],
    ]);
    const { view } = setup(data);
    const v: UserView = { ...view, catalog, data };
    const movie = itemDto(catalog.items.get(ids.movie!)!, v, new Set());
    assert.equal(movie.UserData!.PlayedPercentage, 50);
    assert.equal(movie.UserData!.IsFavorite, true);
    const show = itemDto(catalog.items.get(ids.show!)!, v, new Set());
    assert.equal(show.UserData!.PlayedPercentage, 50);
    assert.equal(show.UserData!.UnplayedItemCount, 1);
    assert.equal(show.UserData!.Played, false);
    const ep = itemDto(catalog.items.get(ids.ep1!)!, v, new Set());
    assert.equal(ep.UserData!.LastPlayedDate, '2023-11-14T22:13:20Z');
    const resumable = runItemQuery(v, q('Recursive=true&Filters=IsResumable'));
    assert.deepEqual(names(resumable), ['The Movie']);
    assert.deepEqual(names(runItemQuery(v, q('Recursive=true&IncludeItemTypes=Episode&IsPlayed=true'))), ['Episode One']);
  });

  test('media streams use the shown rendition and escape the api key', () => {
    const { catalog, ids } = setup();
    const item = catalog.items.get(ids.movie!)!;
    const streams = mediaStreams(item, item.media!.video[0]!, "a b'c");
    assert.equal(streams[0]!.Codec, item.media!.video[0]!.codec === 'h265' ? 'hevc' : 'h264');
    assert.ok(streams[3]!.DeliveryUrl!.endsWith('?ApiKey=a%20b%27c'));
  });
});

describe('itemQuery', () => {
  test('root lists libraries; paging', () => {
    const { view } = setup();
    const all = runItemQuery(view, q(''));
    assert.deepEqual(names(all), ['未分类', '电影', '剧集', '相册', '音乐', '空库']);
    const p = runItemQuery(view, q('StartIndex=1&Limit=2'));
    assert.deepEqual(names(p), ['电影', '剧集']);
    assert.equal(p.TotalRecordCount, 6);
    assert.equal(p.StartIndex, 1);
  });

  test('parent browsing, recursion and type filters', () => {
    const { view, ids } = setup();
    assert.deepEqual(names(runItemQuery(view, q(`ParentId=${nid(ids.libMovies!)}`))), ['The Movie']);
    assert.deepEqual(names(runItemQuery(view, q(`ParentId=${nid(ids.libShows!)}&Recursive=true`))), ['The Show', 'Season One', 'Episode One', 'Episode Two']);
    assert.deepEqual(names(runItemQuery(view, q(`ParentId=${nid(ids.show!)}&Recursive=true&IncludeItemTypes=Episode&SortBy=IndexNumber&SortOrder=Descending`))), ['Episode Two', 'Episode One']);
    assert.deepEqual(names(runItemQuery(view, q(`ParentId=${nid(ids.season!)}`))), ['Episode One', 'Episode Two']);
    assert.equal(runItemQuery(view, q('ParentId=' + 'f'.repeat(32))).TotalRecordCount, 0);
    assert.deepEqual(names(runItemQuery(view, q(`Ids=${nid(ids.movie!)},${ids.ep1}`))), ['The Movie', 'Episode One']);
    assert.deepEqual(names(runItemQuery(view, q(`Ids=${nid(ids.libMovies!)}`))), ['电影']);
  });

  test('filters: genres, years, search, name ranges, media types, folders', () => {
    const { view } = setup();
    const r = (qs: string): string[] => names(runItemQuery(view, q('Recursive=true&' + qs)));
    assert.deepEqual(r('Genres=%E7%A7%91%E5%B9%BB'), ['The Movie']);
    assert.deepEqual(r('Years=2020'), ['The Movie']);
    assert.deepEqual(r('SearchTerm=episode+t'), ['Episode Two']);
    assert.deepEqual(r('NameStartsWith=episode'), ['Episode One', 'Episode Two']);
    assert.deepEqual(r('NameLessThan=b&IncludeItemTypes=Audio,Photo,Movie'), ['A Song']);
    assert.deepEqual(r('MediaTypes=Audio'), ['A Song']);
    assert.deepEqual(r('Filters=IsFolder&IncludeItemTypes=Series,Season'), ['The Show', 'Season One']);
    assert.deepEqual(r('IsFolder=false&IncludeItemTypes=Episode&SeriesIds=' + 'f'.repeat(32)), []);
  });

  test('sorting: name, date created, multiple keys', () => {
    const { view } = setup();
    const r = (qs: string): string[] => names(runItemQuery(view, q('Recursive=true&IncludeItemTypes=Episode&' + qs)));
    assert.deepEqual(r('SortBy=SortName&SortOrder=Descending'), ['Episode Two', 'Episode One']);
    assert.deepEqual(r('SortBy=DateCreated'), ['Episode One', 'Episode Two']);
    assert.deepEqual(r('SortBy=ParentIndexNumber,IndexNumber&SortOrder=Ascending,Descending'), ['Episode Two', 'Episode One']);
    assert.equal(r('SortBy=Random').length, 2);
  });

  test('query helpers', () => {
    assert.deepEqual(qList(q('a=1,2&A=3'), 'a'), ['1', '2', '3']);
    assert.deepEqual([...qFields(q('Fields=Chapters,MediaSources'))], ['chapters', 'mediasources']);
    assert.deepEqual(page([1, 2, 3], q('Limit=0')).Items, []);
  });
});

for (const kind of DB_KINDS) {
  describe(`context (${kind})`, () => {
    test('view loads catalog and play state; admins may act for another user', async () => {
      const deps = makeDeps({ kind });
      const { rows, ids } = standardRows();
      await seed(deps.db, rows);
      await ensureSchema(deps.db);
      await saveConfig(deps.db, TEST_CONFIG);
      const state = new StateStore(deps.db, deps.now);
      const admin = await state.createUser('root', 'pw', true);
      const bob = await state.createUser('bob', null, false);
      await state.updateUserData(bob.id, [nid(ids.movie!)], d => { d.isFavorite = true; });
      const ctxFor = (user: typeof admin, qs: string): Ctx => ({
        req: new Request('http://host/Items'), url: new URL('http://host/Items?' + qs), params: {}, query: q(qs), deps,
        session: { user, tokenRecord: null, client: { client: null, device: null, deviceId: null, version: null, token: 't' }, accessToken: 't' },
      });

      const own = await viewOf(ctxFor(admin, ''));
      assert.equal(own.userId, admin.id);
      assert.equal(own.catalog.items.size, 10);
      assert.equal(own.data.size, 0);
      assert.equal((await state.getServerId()), own.serverId);

      const other = await viewOf(ctxFor(admin, `userId=${bob.id}`));
      assert.equal(other.userId, bob.id);
      assert.equal(other.data.get(nid(ids.movie!))?.isFavorite, true);
      assert.equal(runItemQuery(other, q('Recursive=true&Filters=IsFavorite')).Items[0]!.Name, 'The Movie');

      // a non-admin cannot impersonate
      assert.equal(effectiveUserId(ctxFor(bob, `userId=${admin.id}`)), bob.id);
      assert.equal(findItem(own, nid(ids.movie!))?.name, 'The Movie');
      assert.equal(findItem(own, ids.movie!)?.name, 'The Movie');
      assert.equal(findItem(own, 'bogus'), null);

      const dto = toUserDto(admin, own.serverId, 'S');
      assert.equal(dto.Policy.IsAdministrator, true);
      assert.equal(dto.HasPassword, true);
      assert.equal(dto.Id, admin.id);
      const session = await toSessionDto(null, admin, { client: 'Web', device: 'Fox', deviceId: 'd', version: '1', token: null }, own.serverId, deps.now());
      assert.equal(session.Id, '0'.repeat(32));
      assert.equal(session.Client, 'Web');
      assert.equal(session.LastActivityDate, fromMs(deps.now()));
    });
  });
}


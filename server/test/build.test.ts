import { test } from 'node:test';
import assert from 'node:assert/strict';
import { UNSORTED_LIBRARY_ID, buildCatalog, loadRows } from '../src/catalog/build.ts';
import type { SyncRows } from '../src/catalog/build.ts';
import { getCatalog } from '../src/catalog/cache.ts';
import type { Catalog, CatalogItem } from '../src/catalog/models.ts';
import { saveConfig } from '../src/sync/config.ts';
import { stmt } from '../src/db/db.ts';
import { DB_KINDS, makeDeps } from './support/deps.ts';
import { TEST_CONFIG, emptyRows, seed, standardRows } from './support/fixtures.ts';

const build = (rows: SyncRows): Catalog => buildCatalog(rows, TEST_CONFIG, '5', 1234);

function must<T>(value: T | undefined | null): T {
  assert.ok(value !== undefined && value !== null);
  return value;
}

for (const kind of DB_KINDS) {
  test(`[${kind}] loadRows reads every synced table back`, async () => {
    const deps = makeDeps({ kind });
    const { rows } = standardRows();
    await seed(deps.db, rows);
    const loaded = await loadRows(deps.db);
    for (const table of Object.keys(rows) as (keyof SyncRows)[]) {
      assert.equal(loaded[table].length, rows[table].length, table);
    }
    const catalog = build(loaded);
    assert.equal(catalog.items.size, build(rows).items.size);
  });

  test(`[${kind}] standard library maps like catalog.db did`, async () => {
    const deps = makeDeps({ kind });
    const { rows, ids } = standardRows();
    await seed(deps.db, rows);
    const catalog = build(await loadRows(deps.db));

    assert.equal(catalog.version, '5');
    assert.equal(catalog.generatedAt, 1234);
    assert.deepEqual(catalog.libraries.map(l => l.name), ['未分类', '电影', '剧集', '相册', '音乐', '空库']);
    assert.deepEqual(catalog.libraries.map(l => l.collectionType), ['movies', 'movies', 'tvshows', 'photos', 'music', 'movies']);

    const dropped = [ids.noOutput, ids.emptyBox, ids.unknownStorage, ids.badManifest, ids.orphan, ids.ghostLibrary, ids.albumMissing];
    for (const id of dropped) assert.equal(catalog.items.has(id!), false, id);
    for (const id of [ids.movie, ids.show, ids.season, ids.ep1, ids.ep2, ids.song, ids.photo, ids.album, ids.albumPhoto, ids.unsorted]) {
      assert.ok(catalog.items.has(id!), id);
    }
    assert.equal(catalog.items.size, 10);

    const movie = must(catalog.items.get(ids.movie!));
    assert.equal(movie.jellyfinType, 'Movie');
    assert.equal(movie.name, 'The Movie'); // a file title edit does not rename library items
    assert.equal(movie.sortName, 'the movie');
    assert.deepEqual(movie.genres, ['动作', '科幻']);
    assert.deepEqual(movie.people, [
      { name: 'Jane Doe', role: 'Hero', type: 'Actor' },
      { name: 'John Roe', role: null, type: 'Director' },
    ]);
    assert.deepEqual(movie.providerIds, { Imdb: 'tt0000001' });
    assert.equal(movie.communityRating, 7.5);
    assert.equal(movie.dateModified, 1_600_000_001_000);
    assert.deepEqual(movie.extra, [
      { name: '发行商', value: 'Probed Pub' },
      { name: '专辑', value: 'Some Album' },
      { name: 'source', value: 'bluray' },
    ]);

    const media = must(movie.media);
    assert.equal(media.sourceSha256, ids.shaMovie);
    assert.equal(media.durationMs, 7_200_000);
    assert.equal(media.storagePrefix, 'media/job-o-movie-1/');
    assert.equal(media.storageId, 'st-1');
    assert.equal(media.bitrateKey, 'v/bitrate.json');
    assert.deepEqual(media.video.map(v => [v.renditionId, v.codecs, v.peakBitRate]), [
      ['1080', 'avc1.640032', 6_000_000],
      ['hevc', 'hvc1.2.4.L120.90', 9_000_000],
    ]);
    assert.deepEqual(media.audio.map(a => [a.trackIndex, a.language, a.title, a.isDefault, a.codecs]), [
      [0, 'eng', null, false, 'mp4a.40.2'],
      [1, 'ja', null, true, 'mp4a.40.2'],
    ]);
    assert.deepEqual(media.subtitles.map(s => [s.language, s.isForced, s.isDefault]), [['eng', true, false]]);
    assert.deepEqual(media.chapters, [
      { chapterIndex: 0, startMs: 0, name: 'First', imageId: null },
      { chapterIndex: 1, startMs: 600_000, name: 'Second', imageId: null },
      { chapterIndex: 2, startMs: 1_200_000, name: null, imageId: null },
    ]);
    // The Thumb points to a picture with no ImageInfo.
    assert.deepEqual(movie.images, [
      { type: 'Backdrop', ordinal: 0, imageId: ids.shaBackdrop },
      { type: 'Primary', ordinal: 0, imageId: ids.shaPoster },
    ]);
    assert.deepEqual(catalog.images.get(must(ids.shaPoster))?.mime, 'image/png');
    assert.equal(catalog.images.get(must(ids.shaBackdrop))?.mime, 'image/webp');
    assert.equal(catalog.images.get(must(ids.shaBackdrop))?.width, 1920);
    assert.equal(catalog.images.has(must(ids.shaNoInfo)), false);

    // Series: show > season > episodes in SortOrder; legacy prefix and default storage on the second episode.
    const show = must(catalog.items.get(ids.show!));
    assert.equal(show.jellyfinType, 'Series');
    assert.deepEqual(show.genres, []);
    assert.deepEqual(show.studios, []);
    assert.deepEqual(show.providerIds, {});
    const season = must(catalog.items.get(ids.season!));
    assert.equal(season.jellyfinType, 'Season');
    assert.equal(season.indexNumber, 1);
    assert.deepEqual(season.children.map(c => c.id), [ids.ep1, ids.ep2]);
    const ep2 = must(catalog.items.get(ids.ep2!));
    assert.equal(ep2.jellyfinType, 'Episode');
    assert.equal(ep2.indexNumber, 2);
    assert.equal(ep2.parentIndexNumber, 1);
    assert.equal(ep2.series, show);
    assert.equal(ep2.season, season);
    assert.equal(must(ep2.media).storagePrefix, `media/${ids.shaEp2}/`);
    assert.equal(must(ep2.media).storageId, 'st-1');
    assert.equal(must(must(catalog.items.get(ids.ep1!)).media).storagePrefix, 'media/job-o-ep1-1/');

    // Tree order is depth-first across libraries.
    const order = [...catalog.items.values()].sort((a, b) => a.treeOrder - b.treeOrder).map(i => i.id);
    assert.deepEqual(order, [ids.unsorted, ids.movie, ids.show, ids.season, ids.ep1, ids.ep2, ids.photo, ids.album, ids.albumPhoto, ids.song]);

    // 未分类 holds the loose video even though its output is retired.
    assert.equal(must(catalog.libraryById.get(UNSORTED_LIBRARY_ID)).rootItems.length, 1);

    // Photos: own picture as Primary when no poster was chosen; hidden when inside an album (Session).
    const photo = must(catalog.items.get(ids.photo!));
    assert.equal(photo.jellyfinType, 'Photo');
    assert.equal(photo.hiddenFromJellyfin, false);
    assert.deepEqual(photo.images, [{ type: 'Primary', ordinal: 0, imageId: ids.shaPhoto }]);
    assert.equal(photo.media, null);
    const albumPhoto = must(catalog.items.get(ids.albumPhoto!));
    assert.equal(albumPhoto.hiddenFromJellyfin, true);
    assert.deepEqual(albumPhoto.images, [{ type: 'Primary', ordinal: 0, imageId: ids.shaPoster }]);
    assert.equal(must(catalog.items.get(ids.album!)).jellyfinType, 'Folder');
    assert.equal(catalog.images.has(must(ids.shaAlbumPhoto)), false); // a chosen poster replaces the picture itself

    const song = must(catalog.items.get(ids.song!));
    assert.equal(song.jellyfinType, 'Audio');
    assert.equal(must(song.media).video.length, 0);
    assert.equal(must(song.media).audio.length, 1);

    // The empty library still exists; only 未分类 is conditional.
    assert.equal(must(catalog.libraryById.get(must(ids.libEmpty))).rootItems.length, 0);
    assert.equal(must(catalog.libraryById.get(must(ids.libMovies))).dateCreated, 1_600_000_000_000);
  });
}

test('an empty 未分类 is not published', () => {
  const { rows, ids } = standardRows();
  rows.Item = rows.Item.filter(r => r.LibraryId !== UNSORTED_LIBRARY_ID);
  const catalog = build(rows);
  assert.equal(catalog.libraryById.has(UNSORTED_LIBRARY_ID), false);
  assert.equal(catalog.libraries.length, 5);
  assert.ok(catalog.items.has(must(ids.movie)));
  assert.equal(build(emptyRows()).libraries.length, 0);
});

test('items do not play from unknown storage, and the default storage fills an empty StorageId', () => {
  const { rows, ids } = standardRows();
  const unknown = rows.TranscodeOutput.find(r => r.Id === 'o-unknown')!;
  unknown.StorageId = 'ST-1'; // storage ids match case-insensitively
  let catalog = build(rows);
  assert.equal(must(catalog.items.get(ids.unknownStorage!)).media?.storageId, 'st-1');
  catalog = buildCatalog(rows, { ...TEST_CONFIG, storages: [] }, '1', 0);
  assert.deepEqual([...catalog.items.values()].filter(i => i.media).length, 0);
});

test('a manifest edit and probed publisher rules', () => {
  const { rows, ids } = standardRows();
  rows.MediaEdit.push({ Sha256: ids.shaMovie!, Stream: 'file', TrackIndex: 0, Field: 'publisher', Value: 'Edited Pub' });
  const movie = must(build(rows).items.get(ids.movie!));
  assert.deepEqual(movie.extra[0], { name: '发行商', value: 'Edited Pub' });
  rows.MediaEdit.find(r => r.Field === 'publisher')!.Value = '';
  assert.equal(must(build(rows).items.get(ids.movie!)).extra.some(f => f.name === '发行商'), false);
  // Video items never carry Extra when they are containers or images.
  assert.deepEqual(must(build(rows).items.get(ids.photo!)).extra, []);
});

test('resolve() is repeatable', () => {
  const catalog = build(standardRows().rows);
  const before = [...catalog.items.values()].map((i: CatalogItem) => [i.id, i.children.length, i.treeOrder]);
  catalog.resolve();
  assert.deepEqual([...catalog.items.values()].map(i => [i.id, i.children.length, i.treeOrder]), before);
});

for (const kind of DB_KINDS) {
  test(`[${kind}] getCatalog caches per version and config`, async () => {
    const deps = makeDeps({ kind });
    const { rows, ids } = standardRows();
    await seed(deps.db, rows);
    await saveConfig(deps.db, TEST_CONFIG);
    await deps.db.batch([stmt("UPDATE SyncMeta SET Value = '7' WHERE Key = 'CatalogVersion'"), stmt("UPDATE SyncMeta SET Value = '4242' WHERE Key = 'LastSyncAt'")]);

    const [a, b] = await Promise.all([getCatalog(deps), getCatalog(deps)]);
    assert.equal(a, b);
    assert.equal(a.version, '7');
    assert.equal(a.generatedAt, 4242);
    assert.ok(a.items.has(must(ids.movie)));
    assert.equal(await getCatalog(deps), a);

    // New catalog version -> rebuilt from the changed rows.
    await deps.db.batch([stmt('DELETE FROM "Item" WHERE "Id" = ?', must(ids.movie)), stmt("UPDATE SyncMeta SET Value = '8' WHERE Key = 'CatalogVersion'")]);
    const c = await getCatalog(deps);
    assert.notEqual(c, a);
    assert.equal(c.version, '8');
    assert.equal(c.items.has(must(ids.movie)), false);

    // A different database has its own cache.
    const other = makeDeps({ kind });
    const empty = await getCatalog(other);
    assert.equal(empty.items.size, 0);
    assert.notEqual(empty, c);
  });
}

test('a video shows the details of the media it is in', () => {
  const { rows, ids } = standardRows();
  const media = 'aaaaaaaa-0000-4000-8000-000000000001';
  const video = rows.Item.find(i => i.Id === ids.unsorted)!;
  const source = rows.Item.find(i => i.Id === ids.movie)!;
  const details = {
    Overview: 'About it.', Year: 2011, PremiereDate: 1_314_316_800_000, Studios: '["Maker"]', Genres: '["剧情"]', People: '[{"name":"Someone","type":"Actor"}]',
  };
  rows.Item.push({ ...video, Id: media, LibraryId: ids.libMovies, Kind: 'Collection', Name: 'Media', ...details });
  Object.assign(video, { LibraryId: ids.libMovies, ParentId: media, Year: null, PremiereDate: null, Overview: null, Studios: '["Own"]' });
  rows.ItemImage.push(
    { ItemId: video.Id, Type: 'Primary', Ordinal: 0, Sha256: ids.shaPhoto },
    { ItemId: media, Type: 'Primary', Ordinal: 0, Sha256: ids.shaPoster },
    { ItemId: media, Type: 'Backdrop', Ordinal: 0, Sha256: ids.shaBackdrop },
  );
  const catalog = build(rows);
  const alone = must(catalog.items.get(ids.unsorted!));
  assert.deepEqual([alone.jellyfinType, alone.overview, alone.year, alone.premiereDate], ['Movie', 'About it.', 2011, 1_314_316_800_000]);
  assert.deepEqual([alone.genres, alone.studios, alone.people.map(p => p.name)], [['剧情'], ['Own'], ['Someone']]);
  assert.deepEqual(alone.images.map(i => [i.type, i.imageId]), [['Backdrop', ids.shaBackdrop], ['Primary', ids.shaPoster]]);
  catalog.resolve(); // again changes nothing
  assert.equal(must(catalog.items.get(ids.unsorted!)).images.length, 2);

  // One of several videos keeps its own picture.
  Object.assign(source, { ParentId: media });
  const several = build(rows);
  assert.deepEqual(must(several.items.get(ids.unsorted!)).images.map(i => [i.type, i.imageId]), [['Backdrop', ids.shaBackdrop], ['Primary', ids.shaPhoto]]);
  assert.equal(must(several.items.get(ids.movie!)).year, 2020);

  // Episodes are not touched.
  assert.deepEqual(must(several.items.get(ids.ep1!)).images, []);
});

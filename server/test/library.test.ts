import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { DB_KINDS } from './support/deps.ts';
import { n, setupJellyfinApp } from './support/jellyfinApp.ts';

const names = (r: { Items: { Name: string }[] }): string[] => r.Items.map(i => i.Name);

for (const kind of DB_KINDS) {
  describe(`jellyfin library routes (${kind})`, () => {
    test('every route needs a session; paths are case-insensitive', async () => {
      const { get, ids } = await setupJellyfinApp(kind);
      for (const path of ['/UserViews', '/Items', '/Items/Counts', `/Items/${n(ids.movie!)}`, '/Shows/NextUp', '/Genres']) {
        assert.equal((await get(path, null)).status, 401, path);
        assert.equal((await get(path, 'bad-token')).status, 401, path);
      }
      assert.equal((await get('/items/counts')).status, 200);
    });

    test('views list the libraries, also under /Users/{id}', async () => {
      const { getJson, user, ids } = await setupJellyfinApp(kind);
      const views = await getJson('/UserViews');
      assert.equal(views.TotalRecordCount, views.Items.length);
      assert.ok(names(views).includes('电影'));
      const movies = views.Items.find((i: any) => i.Name === '电影');
      assert.equal(movies.Id, n(ids.libMovies!));
      assert.deepEqual(names(await getJson(`/Users/${user.id}/Views`)), names(views));
      assert.deepEqual(names(await getJson('/Library/MediaFolders')), names(views));
      assert.deepEqual(await getJson('/UserViews/GroupingOptions'), []);
      assert.deepEqual(await getJson(`/Users/${user.id}/GroupingOptions`), []);
    });

    test('items query and single item / library lookup', async () => {
      const { getJson, get, user, ids } = await setupJellyfinApp(kind);
      assert.deepEqual(names(await getJson(`/Items?ParentId=${n(ids.libMovies!)}`)), ['The Movie']);
      assert.deepEqual(names(await getJson(`/Users/${user.id}/Items?ParentId=${n(ids.libMovies!)}`)), ['The Movie']);
      const movie = await getJson(`/Items/${n(ids.movie!)}`);
      assert.equal(movie.Name, 'The Movie');
      assert.equal(movie.ImageTags.Primary, ids.shaPoster);
      assert.equal((await getJson(`/Users/${user.id}/Items/${ids.movie!}`)).Id, n(ids.movie!)); // dashed ids work too
      const lib = await getJson(`/Items/${n(ids.libMovies!)}`);
      assert.equal(lib.Name, '电影');
      assert.equal(lib.IsFolder, true);
      assert.equal((await get(`/Items/${'f'.repeat(32)}`)).status, 404);
      assert.equal((await get('/Items/not-an-id')).status, 404);
    });

    test('ancestors run from parent to library', async () => {
      const { getJson, get, ids } = await setupJellyfinApp(kind);
      assert.deepEqual(names({ Items: await getJson(`/Items/${n(ids.ep1!)}/Ancestors`) }), ['Season One', 'The Show', '剧集']);
      assert.equal((await get(`/Items/${'f'.repeat(32)}/Ancestors`)).status, 404);
    });

    test('seasons and episodes of a series', async () => {
      const { getJson, get, ids } = await setupJellyfinApp(kind);
      const show = n(ids.show!);
      assert.deepEqual(names(await getJson(`/Shows/${show}/Seasons`)), ['Season One']);
      assert.deepEqual(names(await getJson(`/Shows/${show}/Episodes`)), ['Episode One', 'Episode Two']);
      assert.deepEqual(names(await getJson(`/Shows/${show}/Episodes?SortBy=SortName&SortOrder=Descending`)), ['Episode Two', 'Episode One']);
      assert.deepEqual(names(await getJson(`/Shows/${show}/Episodes?SeasonId=${n(ids.season!)}`)), ['Episode One', 'Episode Two']);
      assert.deepEqual(names(await getJson(`/Shows/${show}/Episodes?SeasonId=${n(ids.libMovies!)}`)), []);
      assert.deepEqual(names(await getJson(`/Shows/${show}/Episodes?StartItemId=${n(ids.ep2!)}`)), ['Episode Two']);
      const paged = await getJson(`/Shows/${show}/Episodes?Limit=1&StartIndex=1`);
      assert.deepEqual(names(paged), ['Episode Two']);
      assert.equal(paged.TotalRecordCount, 2);
      assert.equal(paged.StartIndex, 1);
      assert.equal((await get(`/Shows/${'f'.repeat(32)}/Seasons`)).status, 404);
      assert.equal((await get(`/Shows/${'f'.repeat(32)}/Episodes`)).status, 404);
    });

    test('resume lists started items by recency', async () => {
      const { getJson, state, user, ids } = await setupJellyfinApp(kind);
      assert.deepEqual((await getJson('/UserItems/Resume')).Items, []);
      await state.updateUserData(user.id, [n(ids.movie!)], d => { d.playbackPositionTicks = 100; d.lastPlayedAt = 1000; });
      await state.updateUserData(user.id, [n(ids.ep1!)], d => { d.playbackPositionTicks = 100; d.lastPlayedAt = 2000; });
      assert.deepEqual(names(await getJson('/UserItems/Resume')), ['Episode One', 'The Movie']);
      assert.deepEqual(names(await getJson(`/Users/${user.id}/Items/Resume`)), ['Episode One', 'The Movie']);
      assert.deepEqual(names(await getJson(`/UserItems/Resume?ParentId=${n(ids.libMovies!)}`)), ['The Movie']);
      assert.deepEqual(names(await getJson(`/UserItems/Resume?ParentId=${n(ids.show!)}`)), ['Episode One']);
    });

    test('latest groups episodes by series and honours limits and played state', async () => {
      const { getJson, state, user, ids } = await setupJellyfinApp(kind);
      const shows = await getJson(`/Items/Latest?ParentId=${n(ids.libShows!)}`);
      assert.equal(shows.length, 1);
      assert.equal(shows[0].Type, 'Series');
      const episodes = await getJson(`/Items/Latest?ParentId=${n(ids.libShows!)}&GroupItems=false`);
      assert.deepEqual(episodes.map((e: any) => e.Name), ['Episode Two', 'Episode One']);
      const typed = await getJson(`/Users/${user.id}/Items/Latest?ParentId=${n(ids.libShows!)}&IncludeItemTypes=Episode`);
      assert.equal(typed.length, 2);
      assert.equal((await getJson(`/Items/Latest?ParentId=${n(ids.libShows!)}&GroupItems=false&Limit=1`)).length, 1);
      await state.updateUserData(user.id, [n(ids.ep1!), n(ids.ep2!)], d => { d.played = true; });
      assert.equal((await getJson(`/Items/Latest?ParentId=${n(ids.libShows!)}`)).length, 0);
      assert.equal((await getJson(`/Items/Latest?ParentId=${n(ids.libShows!)}&IsPlayed=true`)).length, 1);
    });

    test('next up follows the last played episode', async () => {
      const { getJson, state, user, ids } = await setupJellyfinApp(kind);
      assert.deepEqual((await getJson('/Shows/NextUp')).Items, []); // nothing watched yet
      assert.deepEqual(names(await getJson(`/Shows/NextUp?SeriesId=${n(ids.show!)}`)), ['Episode One']);
      await state.updateUserData(user.id, [n(ids.ep1!)], d => { d.played = true; d.lastPlayedAt = 5; });
      assert.deepEqual(names(await getJson('/Shows/NextUp')), ['Episode Two']);
      assert.deepEqual(names(await getJson(`/Shows/NextUp?ParentId=${n(ids.libShows!)}`)), ['Episode Two']);
      assert.deepEqual((await getJson(`/Shows/NextUp?ParentId=${n(ids.libMovies!)}`)).Items, []);
      await state.updateUserData(user.id, [n(ids.ep2!)], d => { d.played = true; });
      assert.deepEqual((await getJson('/Shows/NextUp')).Items, []);
    });

    test('counts and filters', async () => {
      const { getJson, ids } = await setupJellyfinApp(kind);
      const counts = await getJson('/Items/Counts');
      assert.equal(counts.EpisodeCount, 2);
      assert.equal(counts.SeriesCount, 1);
      assert.ok(counts.MovieCount >= 1);
      assert.equal(counts.SongCount, 1);
      assert.ok(counts.ItemCount >= counts.MovieCount + counts.SeriesCount + counts.EpisodeCount + counts.SongCount);
      const all = await getJson('/Items/Filters');
      assert.deepEqual(all.Genres, ['动作', '科幻']);
      assert.deepEqual(all.Years, [2020]);
      assert.deepEqual(all.OfficialRatings, ['PG-13']);
      assert.deepEqual(all.Tags, []);
      assert.deepEqual((await getJson(`/Items/Filters2?ParentId=${n(ids.libShows!)}`)).Years, []);
    });

    test('unsupported features answer with empty results', async () => {
      const { getJson, user, ids } = await setupJellyfinApp(kind);
      const id = n(ids.movie!);
      for (const path of ['/Shows/Upcoming', `/Items/${id}/Similar`, `/Movies/${id}/Similar`, `/Shows/${id}/Similar`, `/Items/${id}/Intros`,
        `/Users/${user.id}/Items/${id}/Intros`, `/Items/${id}/ThemeSongs`, `/Items/${id}/ThemeVideos`, `/Items/${id}/MediaSegments`,
        `/MediaSegments/${id}`, '/Genres', '/MusicGenres', '/Studios', '/Persons', '/Artists', '/Artists/AlbumArtists', '/Channels', '/Playlists']) {
        assert.deepEqual(await getJson(path), { Items: [], TotalRecordCount: 0, StartIndex: 0 }, path);
      }
      for (const path of ['/Movies/Recommendations', `/Items/${id}/SpecialFeatures`, `/Users/${user.id}/Items/${id}/SpecialFeatures`,
        `/Items/${id}/LocalTrailers`, `/Users/${user.id}/Items/${id}/LocalTrailers`]) {
        assert.deepEqual(await getJson(path), [], path);
      }
      const theme = await getJson(`/Items/${id}/ThemeMedia`);
      assert.deepEqual(Object.keys(theme).sort(), ['SoundtrackSongsResult', 'ThemeSongsResult', 'ThemeVideosResult']);
    });

    test('LiveTv routes are gone', async () => {
      const { call, token } = await setupJellyfinApp(kind);
      assert.equal(await call('GET', '/LiveTv/Programs/Recommended', token), null);
      assert.equal(await call('GET', '/LiveTv/Channels', token), null);
    });
  });
}

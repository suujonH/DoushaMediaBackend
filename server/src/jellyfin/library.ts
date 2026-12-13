// Ported from DoushaMediaBackend Jellyfin/LibraryEndpoints.cs (LiveTv routes removed).
import { descendants } from '../catalog/models.ts';
import type { CatalogItem } from '../catalog/models.ts';
import type { Ctx, Handler } from '../http/context.ts';
import type { Query } from '../http/request.ts';
import { errorJson, jellyfinJson } from '../http/response.ts';
import type { Router } from '../http/router.ts';
import { requireJellyfinAuth } from './auth.ts';
import { view } from './context.ts';
import { findItem } from './context.ts';
import type { BaseItemDto, QueryResult } from './dtos.ts';
import { Ids } from './ids.ts';
import type { UserView } from './itemMapper.ts';
import { dataOf, isPlayed, isResumable, itemDto, libraryDto } from './itemMapper.ts';
import { filterItems, page, qBool, qFields, qGet, qInt, qList, runItemQuery, sortItems } from './itemQuery.ts';

const emptyResult = (): QueryResult<BaseItemDto> => ({ Items: [], TotalRecordCount: 0, StartIndex: 0 });
const emptyList = (): unknown[] => [];
const lower = (s: string): string => s.toLowerCase();
const compare = (a: string, b: string): number => a.localeCompare(b);

function pageOf(items: CatalogItem[], v: UserView, q: Query): QueryResult<BaseItemDto> {
  const p = page(items, q);
  const fields = qFields(q);
  return { Items: p.Items.map(i => itemDto(i, v, fields)), TotalRecordCount: p.TotalRecordCount, StartIndex: p.StartIndex };
}

export function episodesOf(series: CatalogItem): CatalogItem[] {
  return [...descendants(series)].filter(d => d.jellyfinType === 'Episode').sort((a, b) => a.treeOrder - b.treeOrder);
}

function scope(v: UserView, q: Query): CatalogItem[] {
  const parentId = Ids.parse(qGet(q, 'ParentId'));
  if (parentId !== null) {
    const key = Ids.dashed(parentId);
    const lib = v.catalog.libraryById.get(key);
    if (lib) return lib.rootItems.flatMap(r => [r, ...descendants(r)]);
    const parent = v.catalog.items.get(key);
    return parent ? [...descendants(parent)] : [];
  }
  return [...v.catalog.items.values()];
}

export function getResume(v: UserView, q: Query): QueryResult<BaseItemDto> {
  const items = scope(v, q).filter(i => !i.hiddenFromJellyfin && i.media !== null && isResumable(v, i));
  const list = filterItems(items, v, q).sort((a, b) => (dataOf(v, b)?.lastPlayedAt ?? 0) - (dataOf(v, a)?.lastPlayedAt ?? 0));
  return pageOf(list, v, q);
}

export function getLatest(v: UserView, q: Query): BaseItemDto[] {
  const limit = qInt(q, 'Limit') ?? 20;
  const include = new Set(qList(q, 'IncludeItemTypes').map(lower));
  const group = (qBool(q, 'GroupItems') ?? true) && !include.has('episode');
  const played = qBool(q, 'IsPlayed');
  const candidates = scope(v, q)
    .filter(i => !i.hiddenFromJellyfin && i.media !== null)
    .filter(i => (played === null ? !isPlayed(v, i) : isPlayed(v, i) === played))
    .sort((a, b) => b.dateCreated - a.dateCreated || a.treeOrder - b.treeOrder);

  const result: CatalogItem[] = [];
  const seen = new Set<string>();
  for (const item of candidates) {
    const shown = group && item.series ? item.series : item;
    if (include.size > 0 && !include.has(lower(shown.jellyfinType))) continue;
    if (!seen.has(shown.id)) {
      seen.add(shown.id);
      result.push(shown);
      if (result.length >= limit) break;
    }
  }
  const fields = qFields(q);
  return result.map(i => itemDto(i, v, fields));
}

export function getNextUp(v: UserView, q: Query): QueryResult<BaseItemDto> {
  const seriesFilter = Ids.parse(qGet(q, 'SeriesId'));
  const parentId = Ids.parse(qGet(q, 'ParentId'));
  let series = [...v.catalog.items.values()].filter(i => i.jellyfinType === 'Series');
  if (seriesFilter !== null) series = series.filter(s => Ids.n(s.id) === seriesFilter);
  else if (parentId !== null) series = series.filter(s => Ids.n(s.libraryId) === parentId || (s.parent !== null && Ids.n(s.parent.id) === parentId));

  const found: { episode: CatalogItem; lastPlayed: number }[] = [];
  for (const s of series) {
    const episodes = episodesOf(s);
    let lastPlayedIndex = -1;
    let lastPlayedAt = 0;
    episodes.forEach((e, i) => {
      const data = dataOf(v, e);
      if (!data) return;
      if (data.played) lastPlayedIndex = i;
      lastPlayedAt = Math.max(lastPlayedAt, data.lastPlayedAt ?? 0);
    });
    if (lastPlayedIndex < 0 && seriesFilter === null) continue;
    const next = episodes.slice(lastPlayedIndex + 1).find(e => dataOf(v, e)?.played !== true);
    if (next) found.push({ episode: next, lastPlayed: lastPlayedAt });
  }
  const list = found.sort((a, b) => b.lastPlayed - a.lastPlayed).map(f => f.episode);
  return pageOf(list, v, q);
}

function filters(v: UserView, q: Query): unknown {
  let items = [...v.catalog.items.values()].filter(i => !i.hiddenFromJellyfin);
  const pid = Ids.parse(q.get('ParentId'));
  if (pid !== null) items = items.filter(i => Ids.n(i.libraryId) === pid || (i.parent !== null && Ids.n(i.parent.id) === pid));
  const genres = new Map<string, string>();
  for (const g of items.flatMap(i => i.genres)) if (!genres.has(lower(g))) genres.set(lower(g), g);
  return {
    Genres: [...genres.values()].sort(compare),
    Tags: [],
    OfficialRatings: [...new Set(items.map(i => i.officialRating).filter((r): r is string => r !== null))].sort(compare),
    Years: [...new Set(items.map(i => i.year).filter((y): y is number => y !== null))].sort((a, b) => a - b),
  };
}

export function registerLibraryRoutes(router: Router<Handler>): void {
  const get = (pattern: string, handler: Handler): void => router.add('GET', pattern, requireJellyfinAuth(handler));
  const constant = (pattern: string, body: () => unknown): void => get(pattern, () => jellyfinJson(body()));

  async function views(ctx: Ctx, userId: string | null): Promise<Response> {
    const v = await view(ctx, userId);
    const items = v.catalog.libraries.map(l => libraryDto(l, v));
    return jellyfinJson({ Items: items, TotalRecordCount: items.length, StartIndex: 0 });
  }
  get('/UserViews', ctx => views(ctx, null));
  get('/Users/{userId}/Views', ctx => views(ctx, ctx.params.userId ?? null));
  get('/Library/MediaFolders', ctx => views(ctx, null));
  constant('/UserViews/GroupingOptions', emptyList);
  constant('/Users/{userId}/GroupingOptions', emptyList);

  get('/Items', async ctx => jellyfinJson(runItemQuery(await view(ctx), ctx.query)));
  get('/Users/{userId}/Items', async ctx => jellyfinJson(runItemQuery(await view(ctx, ctx.params.userId ?? null), ctx.query)));

  get('/UserItems/Resume', async ctx => jellyfinJson(getResume(await view(ctx), ctx.query)));
  get('/Users/{userId}/Items/Resume', async ctx => jellyfinJson(getResume(await view(ctx, ctx.params.userId ?? null), ctx.query)));

  get('/Items/Latest', async ctx => jellyfinJson(getLatest(await view(ctx), ctx.query)));
  get('/Users/{userId}/Items/Latest', async ctx => jellyfinJson(getLatest(await view(ctx, ctx.params.userId ?? null), ctx.query)));

  async function getItem(ctx: Ctx, userId: string | null): Promise<Response> {
    const v = await view(ctx, userId);
    const itemId = ctx.params.itemId ?? '';
    const id = Ids.parse(itemId);
    const lib = id === null ? undefined : v.catalog.libraryById.get(Ids.dashed(id));
    if (lib) return jellyfinJson(libraryDto(lib, v));
    const item = findItem(v, itemId);
    return item ? jellyfinJson(itemDto(item, v)) : errorJson(404, '未找到');
  }
  get('/Items/{itemId}', ctx => getItem(ctx, null));
  get('/Users/{userId}/Items/{itemId}', ctx => getItem(ctx, ctx.params.userId ?? null));

  get('/Items/{itemId}/Ancestors', async ctx => {
    const v = await view(ctx);
    const item = findItem(v, ctx.params.itemId);
    if (!item) return errorJson(404, '未找到');
    const list: BaseItemDto[] = [];
    for (let p = item.parent; p !== null; p = p.parent) list.push(itemDto(p, v, new Set()));
    list.push(libraryDto(item.library, v));
    return jellyfinJson(list);
  });

  get('/Shows/{seriesId}/Seasons', async ctx => {
    const v = await view(ctx);
    const series = findItem(v, ctx.params.seriesId);
    if (!series) return errorJson(404, '未找到');
    const seasons = filterItems(series.children.filter(c => c.jellyfinType === 'Season'), v, ctx.query);
    const fields = qFields(ctx.query);
    const dtos = seasons.map(s => itemDto(s, v, fields));
    return jellyfinJson({ Items: dtos, TotalRecordCount: dtos.length, StartIndex: 0 });
  });

  get('/Shows/{seriesId}/Episodes', async ctx => {
    const v = await view(ctx);
    const q = ctx.query;
    const series = findItem(v, ctx.params.seriesId);
    if (!series) return errorJson(404, '未找到');
    let episodes = episodesOf(series);
    const seasonId = Ids.parse(qGet(q, 'SeasonId'));
    const seasonNumber = qInt(q, 'Season');
    if (seasonId !== null) episodes = episodes.filter(e => e.season !== null && Ids.n(e.season.id) === seasonId);
    else if (seasonNumber !== null) episodes = episodes.filter(e => e.parentIndexNumber === seasonNumber);

    let list = filterItems(episodes, v, q);
    if (qList(q, 'SortBy').length > 0) list = sortItems(list, v, qList(q, 'SortBy'), qList(q, 'SortOrder'));
    const startId = Ids.parse(qGet(q, 'StartItemId'));
    if (startId !== null) {
      const at = list.findIndex(e => Ids.n(e.id) === startId);
      if (at > 0) list = list.slice(at);
    }
    return jellyfinJson(pageOf(list, v, q));
  });

  get('/Shows/NextUp', async ctx => jellyfinJson(getNextUp(await view(ctx), ctx.query)));
  constant('/Shows/Upcoming', emptyResult);

  // Features this server does not have: answer with empty results so clients render normally.
  constant('/Items/{itemId}/Similar', emptyResult);
  constant('/Movies/{itemId}/Similar', emptyResult);
  constant('/Shows/{itemId}/Similar', emptyResult);
  constant('/Movies/Recommendations', emptyList);
  constant('/Items/{itemId}/Intros', emptyResult);
  constant('/Users/{userId}/Items/{itemId}/Intros', emptyResult);
  constant('/Items/{itemId}/SpecialFeatures', emptyList);
  constant('/Users/{userId}/Items/{itemId}/SpecialFeatures', emptyList);
  constant('/Items/{itemId}/LocalTrailers', emptyList);
  constant('/Users/{userId}/Items/{itemId}/LocalTrailers', emptyList);
  constant('/Items/{itemId}/ThemeMedia', () => ({
    ThemeVideosResult: emptyResult(),
    ThemeSongsResult: emptyResult(),
    SoundtrackSongsResult: emptyResult(),
  }));
  constant('/Items/{itemId}/ThemeSongs', emptyResult);
  constant('/Items/{itemId}/ThemeVideos', emptyResult);
  constant('/Items/{itemId}/MediaSegments', emptyResult);
  constant('/MediaSegments/{itemId}', emptyResult);
  get('/Items/Filters', async ctx => jellyfinJson(filters(await view(ctx), ctx.query)));
  get('/Items/Filters2', async ctx => jellyfinJson(filters(await view(ctx), ctx.query)));
  for (const path of ['/Genres', '/MusicGenres', '/Studios', '/Persons', '/Artists', '/Artists/AlbumArtists', '/Channels', '/Playlists']) {
    constant(path, emptyResult);
  }

  get('/Items/Counts', async ctx => {
    const items = [...(await view(ctx)).catalog.items.values()].filter(i => !i.hiddenFromJellyfin);
    const count = (type: string): number => items.filter(i => i.jellyfinType === type).length;
    return jellyfinJson({
      MovieCount: count('Movie'), SeriesCount: count('Series'), EpisodeCount: count('Episode'), ArtistCount: 0,
      ProgramCount: 0, TrailerCount: 0, SongCount: count('Audio'), AlbumCount: 0, MusicVideoCount: 0,
      BoxSetCount: count('BoxSet'), BookCount: 0, ItemCount: items.length,
    });
  });
}

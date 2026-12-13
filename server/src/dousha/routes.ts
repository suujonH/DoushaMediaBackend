// Ported from DoushaMediaBackend Dousha/DoushaEndpoints.cs: the /dousha/v1 extension API for DoushaMediaWeb.
// JSON is camelCase, null members are omitted, ids use the Jellyfin "N" format.
import type { CatalogItem } from '../catalog/models.ts';
import { effectiveSortName, isFolder, ItemKinds } from '../catalog/models.ts';
import type { Handler } from '../http/context.ts';
import { errorJson, jellyfinJson, redirect } from '../http/response.ts';
import type { Router } from '../http/router.ts';
import { requireJellyfinAuth, sessionOf } from '../jellyfin/auth.ts';
import { view as viewOf } from '../jellyfin/context.ts';
import { Ids } from '../jellyfin/ids.ts';
import type { UserView } from '../jellyfin/itemMapper.ts';
import { dataOf, escapeDataString, isPlayed, mediaStreams } from '../jellyfin/itemMapper.ts';
import { qList } from '../jellyfin/itemQuery.ts';

const notFound = (): Response => errorJson(404, '未找到');
const compareNames = (a: string, b: string): number => a.localeCompare(b, undefined, { sensitivity: 'accent' });
const imageKey = (imageId: string, size: number): string => `images/${imageId}/${size}`;

function itemJson(item: CatalogItem, view: UserView): object {
  const data = dataOf(view, item);
  const primary = item.images.find(i => i.type.toLowerCase() === 'primary' && i.ordinal === 0)?.imageId ?? null;
  const primaryMeta = primary === null ? null : view.catalog.images.get(primary.toLowerCase());
  const widths = item.media?.video.map(v => v.width) ?? [];
  const heights = item.media?.video.map(v => v.height) ?? [];
  const isImage = item.kind === ItemKinds.Image;
  return {
    id: Ids.n(item.id),
    libraryId: Ids.n(item.libraryId),
    parentId: item.parent === null ? null : Ids.n(item.parent.id),
    kind: item.kind,
    jellyfinType: item.jellyfinType,
    name: item.name,
    sortName: item.sortName,
    sortOrder: item.sortOrder,
    overview: item.overview,
    year: item.year,
    premiereDate: item.premiereDate,
    officialRating: item.officialRating,
    communityRating: item.communityRating,
    genres: item.genres,
    studios: item.studios,
    people: item.people.map(p => ({ name: p.name, role: p.role, type: p.type })),
    providerIds: item.providerIds,
    // Published for later processing; the Web UI does not show them.
    extra: item.extra.map(f => ({ name: f.name, value: f.value })),
    dateCreated: item.dateCreated,
    dateModified: item.dateModified,
    childCount: isFolder(item) ? item.children.length : null,
    indexNumber: item.indexNumber,
    duration: item.media?.durationMs ?? null,
    width: isImage ? primaryMeta?.width ?? null : widths.length > 0 ? Math.max(...widths) : null,
    height: isImage ? primaryMeta?.height ?? null : heights.length > 0 ? Math.max(...heights) : null,
    images: item.images.map(i => {
      const meta = view.catalog.images.get(i.imageId.toLowerCase());
      return { type: i.type, ordinal: i.ordinal, imageId: i.imageId, width: meta?.width ?? null, height: meta?.height ?? null };
    }),
    userData: {
      played: isPlayed(view, item),
      isFavorite: data?.isFavorite === true,
      playbackPositionTicks: data?.playbackPositionTicks ?? 0,
      lastPlayedAt: data?.lastPlayedAt ?? null,
    },
  };
}

const catalogVersion: Handler = async ctx => {
  const { catalog } = await viewOf(ctx);
  return jellyfinJson({ version: catalog.version, generatedAt: catalog.generatedAt });
};

const libraries: Handler = async ctx => {
  const { catalog } = await viewOf(ctx);
  return jellyfinJson(catalog.libraries.map(l => ({
    id: Ids.n(l.id),
    name: l.name,
    category: l.category,
    sortOrder: l.sortOrder,
    collectionType: l.collectionType,
    childCount: l.rootItems.length,
  })));
};

const getItem: Handler = async ctx => {
  const view = await viewOf(ctx);
  const n = Ids.parse(ctx.params.id);
  const item = n === null ? null : view.catalog.items.get(Ids.dashed(n)) ?? null;
  return item === null ? notFound() : jellyfinJson(itemJson(item, view));
};

const children: Handler = async ctx => {
  const view = await viewOf(ctx);
  const n = Ids.parse(ctx.params.id);
  const lib = n === null ? undefined : view.catalog.libraryById.get(Ids.dashed(n));
  const item = n === null ? undefined : view.catalog.items.get(Ids.dashed(n));
  let list: CatalogItem[];
  if (lib) list = lib.rootItems;
  else if (item) list = item.children;
  else return notFound();

  const kinds = new Set(qList(ctx.query, 'kinds').map(k => k.toLowerCase()));
  if (kinds.size > 0) list = list.filter(c => kinds.has(c.kind.toLowerCase()));
  const sort = (ctx.query.get('sort') ?? '').toLowerCase();
  const desc = sort.startsWith('-');
  const byName = (a: CatalogItem, b: CatalogItem): number => compareNames(effectiveSortName(a), effectiveSortName(b));
  let compare: (a: CatalogItem, b: CatalogItem) => number;
  switch (sort.replace(/^-+/, '')) {
    case 'name': compare = byName; break;
    case 'datecreated': compare = (a, b) => a.dateCreated - b.dateCreated; break;
    case 'year': compare = (a, b) => (a.year ?? 0) - (b.year ?? 0); break;
    default: compare = (a, b) => a.sortOrder - b.sortOrder || byName(a, b);
  }
  const sorted = [...list].sort(compare);
  if (desc) sorted.reverse();
  return jellyfinJson({ items: sorted.map(c => itemJson(c, view)) });
};

// Thumbnails live in the default streaming storage as images/<sha>/1280 and images/<sha>/2560 (full=1).
const image: Handler = async ctx => {
  const view = await viewOf(ctx);
  const id = (ctx.params.imageId ?? '').toLowerCase();
  if (!view.catalog.images.has(id)) return notFound();
  const storage = view.access.find(null);
  if (!storage) return notFound();
  const full = ctx.query.get('full') === '1';
  if (storage.delivery === 'Hmac') return redirect(await view.access.url(storage, imageKey(id, full ? 2560 : 1280)));
  if (full) {
    const large = await view.access.fetchObject(storage, imageKey(id, 2560), ctx.req);
    if (large.status !== 404) return large;
  }
  return view.access.fetchObject(storage, imageKey(id, 1280), ctx.req);
};

const media: Handler = async ctx => {
  const view = await viewOf(ctx);
  const n = Ids.parse(ctx.params.id);
  const item = n === null ? null : view.catalog.items.get(Ids.dashed(n)) ?? null;
  const m = item?.media;
  if (!item || !m) return notFound();

  const token = escapeDataString(sessionOf(ctx).accessToken);
  const itemId = Ids.n(item.id);
  const root = m.video.length > 0 ? 'videos' : 'audio';
  const codec = ctx.query.get('videoCodec');
  const master = `/${root}/${itemId}/master.m3u8?MediaSourceId=${itemId}&ApiKey=${token}` + (codec === null ? '' : '&VideoCodec=' + escapeDataString(codec));
  const streams = mediaStreams(item, null, null);
  const audioStreams = streams.filter(s => s.Type === 'Audio');
  const subtitleStreams = streams.filter(s => s.Type === 'Subtitle');
  return jellyfinJson({
    itemId,
    masterUrl: master,
    duration: m.durationMs,
    sourceSha256: m.sourceSha256,
    video: m.video.map(v => ({
      id: v.renditionId, codec: v.codec, codecs: v.codecs, width: v.width, height: v.height,
      frameRate: v.frameRate, bitRate: v.bitRate, peakBitRate: v.peakBitRate,
    })),
    audio: m.audio.map((a, i) => ({
      index: audioStreams[i]!.Index, trackIndex: a.trackIndex, codec: a.codec, channels: a.channels, bitRate: a.bitRate,
      language: a.language, title: a.title, isDefault: a.isDefault,
      url: `/audio/${itemId}/universal?ApiKey=${token}`,
    })),
    subtitles: m.subtitles.map((s, i) => ({
      index: subtitleStreams[i]!.Index, trackIndex: s.trackIndex, format: s.format, language: s.language, title: s.title,
      isDefault: s.isDefault, isForced: s.isForced,
      url: `/Videos/${itemId}/${itemId}/Subtitles/${subtitleStreams[i]!.Index}/0/Stream.${s.format === 'webvtt' ? 'vtt' : 'sup'}?ApiKey=${token}`,
    })),
    chapters: m.chapters.map(c => ({ index: c.chapterIndex, start: c.startMs, name: c.name, imageId: c.imageId })),
    trickplay: [], // not supported by the TS backend
  });
};

export function registerDoushaRoutes(router: Router<Handler>): void {
  const get = (path: string, handler: Handler): void => router.add('GET', '/dousha/v1' + path, requireJellyfinAuth(handler));
  get('/catalog/version', catalogVersion);
  get('/libraries', libraries);
  get('/items/{id}', getItem);
  get('/items/{id}/children', children);
  get('/items/{id}/media', media);
  get('/images/{imageId}', image);
}

// Ported from DoushaMediaBackend Jellyfin/MediaEndpoints.cs (Trickplay routes removed; storage via StorageAccess).
import { getCatalog } from '../catalog/cache.ts';
import type { Catalog, CatalogItem, CatalogMedia } from '../catalog/models.ts';
import type { Ctx, Handler } from '../http/context.ts';
import { errorJson, jellyfinJson, redirect } from '../http/response.ts';
import type { Router } from '../http/router.ts';
import { VideoCodecs, buildMaster, rewriteMedia, selectRenditions } from '../playback/hls.ts';
import type { StorageAccess } from '../storage/access.ts';
import { StorageUnavailable, createStorageAccess } from '../storage/access.ts';
import type { StorageConfig } from '../sync/config.ts';
import { getConfig } from '../sync/config.ts';
import { randomUuidN } from '../util/crypto.ts';
import { requireJellyfinAuth, sessionOf } from './auth.ts';
import { view } from './context.ts';
import { findItem } from './context.ts';
import type { PlaybackInfoResponse } from './dtos.ts';
import { Ids } from './ids.ts';
import { audioByStreamIndex, escapeDataString, mediaSourceOf, mediaStreams, subtitleByStreamIndex } from './itemMapper.ts';
import { qGet, qInt, qLong } from './itemQuery.ts';

const M3U8 = 'application/vnd.apple.mpegurl';

const text = (body: string, contentType: string, cacheControl: string): Response =>
  new Response(body, { headers: { 'content-type': contentType, 'cache-control': cacheControl } });

// ---- Lenient JSON body access (clients send PascalCase or camelCase; a bad body counts as empty) ----

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

async function readBody(ctx: Ctx): Promise<Json> {
  try {
    const parsed: unknown = JSON.parse(await ctx.req.text());
    return isObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function prop(obj: unknown, name: string): unknown {
  if (!isObject(obj)) return undefined;
  const key = Object.keys(obj).find(k => k.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : obj[key];
}

function jsonStr(obj: unknown, name: string): string | null {
  const v = prop(obj, name);
  return typeof v === 'string' ? v : null;
}

function jsonLong(obj: unknown, name: string): number | null {
  const v = prop(obj, name);
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === 'string' && /^[+-]?\d+$/.test(v.trim())) return Number(v.trim());
  return null;
}

/** Video codecs of the HLS video transcoding profiles of a Jellyfin DeviceProfile. */
export function clientCodecs(profile: unknown): Set<string> | null {
  const list = prop(profile, 'TranscodingProfiles');
  if (!Array.isArray(list)) return null;
  let codecs: Set<string> | null = null;
  for (const entry of list) {
    if (jsonStr(entry, 'Type')?.toLowerCase() !== 'video' || jsonStr(entry, 'Protocol')?.toLowerCase() !== 'hls') continue;
    codecs ??= new Set();
    for (const c of VideoCodecs.parse(jsonStr(entry, 'VideoCodec')) ?? []) codecs.add(c);
  }
  return codecs;
}

// ---- Storage helpers ----

async function storageOf(ctx: Ctx): Promise<{ catalog: Catalog; access: StorageAccess }> {
  const [catalog, config] = await Promise.all([getCatalog(ctx.deps), getConfig(ctx.deps.db, ctx.deps.now())]);
  return { catalog, access: createStorageAccess(ctx.deps, config, ctx.url.origin) };
}

function storageFor(access: StorageAccess, id: string | null): StorageConfig {
  const storage = access.find(id);
  if (!storage) throw new StorageUnavailable(id === null ? '未设置默认流媒体存储' : `存储 ${id} 不存在`);
  return storage;
}

/** Hmac delivery redirects to a presigned URL; Proxy delivery streams the object through this server. */
async function deliver(ctx: Ctx, access: StorageAccess, storage: StorageConfig, key: string): Promise<Response> {
  if (storage.delivery === 'Hmac') return redirect(await access.url(storage, key));
  return access.fetchObject(storage, key, ctx.req);
}

function mediaItem(catalog: Catalog, itemId: string | undefined): { item: CatalogItem; media: CatalogMedia } | null {
  const id = Ids.parse(itemId);
  const item = id === null ? undefined : catalog.items.get(Ids.dashed(id));
  return item?.media ? { item, media: item.media } : null;
}

const notFound = (): Response => errorJson(404, '未找到');

// ---- Handlers ----

async function playbackInfo(ctx: Ctx): Promise<Response> {
  const v = await view(ctx);
  const item = findItem(v, ctx.params.itemId);
  const media = item?.media;
  if (!item || !media) return notFound();

  const q = ctx.query;
  const body = ctx.req.method === 'POST' ? await readBody(ctx) : {};
  const maxBitrate = qLong(q, 'MaxStreamingBitrate') ?? jsonLong(body, 'MaxStreamingBitrate');
  const audioIndex = qLong(q, 'AudioStreamIndex') ?? jsonLong(body, 'AudioStreamIndex');
  const subtitleIndex = qLong(q, 'SubtitleStreamIndex') ?? jsonLong(body, 'SubtitleStreamIndex');
  const codecs = clientCodecs(prop(body, 'DeviceProfile')) ?? VideoCodecs.parse(qGet(q, 'VideoCodec'));

  const selectedAudio = audioByStreamIndex(media, audioIndex);
  const renditions = selectRenditions(media.video, codecs, maxBitrate, selectedAudio?.bitRate ?? media.audio[0]?.bitRate ?? 0);
  const token = sessionOf(ctx).accessToken;
  const streams = mediaStreams(item, renditions[0] ?? null, token);
  const playSessionId = randomUuidN();

  let url = `${media.video.length > 0 ? '/videos/' : '/audio/'}${Ids.n(item.id)}/master.m3u8`;
  url += `?MediaSourceId=${Ids.n(item.id)}&PlaySessionId=${playSessionId}`;
  if (codecs !== null && codecs.size > 0) {
    url += '&VideoCodec=' + [...codecs].sort().reverse().map(VideoCodecs.toClientName).join(',');
  }
  if (selectedAudio !== null) url += `&AudioStreamIndex=${audioIndex}`;
  if (maxBitrate !== null && maxBitrate > 0) url += `&MaxStreamingBitrate=${maxBitrate}`;
  url += '&ApiKey=' + escapeDataString(token);

  const source = mediaSourceOf(item, streams, url);
  if (selectedAudio !== null) source.DefaultAudioStreamIndex = audioIndex;
  if (subtitleIndex !== null && (subtitleIndex === -1 || streams.some(s => s.Type === 'Subtitle' && s.Index === subtitleIndex))) {
    source.DefaultSubtitleStreamIndex = subtitleIndex;
  }
  const response: PlaybackInfoResponse = { MediaSources: [source], PlaySessionId: playSessionId };
  return jellyfinJson(response);
}

async function master(ctx: Ctx): Promise<Response> {
  const found = mediaItem(await getCatalog(ctx.deps), ctx.params.itemId);
  if (!found) return notFound();
  const { media } = found;
  const q = ctx.query;
  const codecs = VideoCodecs.parse(qGet(q, 'VideoCodec'));
  const audio = audioByStreamIndex(media, qInt(q, 'AudioStreamIndex'));
  const renditions = selectRenditions(media.video, codecs, qLong(q, 'MaxStreamingBitrate'), audio?.bitRate ?? 0);
  const token = escapeDataString(sessionOf(ctx).accessToken);
  // Variant playlists always go through this server: their segment URLs are signed per request.
  const playlist = buildMaster(
    renditions,
    media.audio,
    audio?.trackIndex ?? null,
    v => `hls/v/${encodeURIComponent(v.renditionId)}.m3u8?ApiKey=${token}`,
    a => `hls/a/${a.trackIndex}.m3u8?ApiKey=${token}`,
  );
  return text(playlist, M3U8, 'no-cache');
}

async function mediaPlaylist(ctx: Ctx, renditionId: string | null, audioTrack: number | null): Promise<Response> {
  const { catalog, access } = await storageOf(ctx);
  const found = mediaItem(catalog, ctx.params.itemId);
  if (!found) return notFound();
  const { media } = found;
  const key = renditionId !== null
    ? media.video.find(v => v.renditionId === renditionId)?.playlistKey
    : media.audio.find(a => a.trackIndex === audioTrack)?.playlistKey;
  if (key === undefined) return notFound();

  const storage = storageFor(access, media.storageId);
  const source = await access.getText(storage, key);
  if (source === null) return notFound();

  // rewriteMedia is synchronous, so collect the keys first and sign them all before the real rewrite.
  const keys = new Set<string>();
  rewriteMedia(source, key, k => { keys.add(k); return k; });
  const urls = new Map<string, string>();
  await Promise.all([...keys].map(async k => { urls.set(k, await access.url(storage, k)); }));
  return text(rewriteMedia(source, key, k => urls.get(k) ?? k), M3U8, 'private, max-age=600');
}

async function audioFile(ctx: Ctx): Promise<Response> {
  const { catalog, access } = await storageOf(ctx);
  const found = mediaItem(catalog, ctx.params.itemId);
  const track = found?.media.audio[0];
  if (!found || !track) return notFound();
  return deliver(ctx, access, storageFor(access, found.media.storageId), track.key);
}

async function subtitle(ctx: Ctx): Promise<Response> {
  const { catalog, access } = await storageOf(ctx);
  const found = mediaItem(catalog, ctx.params.itemId);
  const track = found ? subtitleByStreamIndex(found.media, Number(ctx.params.index)) : null;
  if (!found || !track) return notFound();

  const storage = storageFor(access, found.media.storageId);
  if (track.format.toLowerCase() !== 'webvtt') return deliver(ctx, access, storage, track.key);
  // Text subtitles are proxied so web players need no CORS on the bucket.
  const body = await access.getText(storage, track.key);
  return body === null ? notFound() : new Response(body, { headers: { 'content-type': 'text/vtt; charset=utf-8' } });
}

async function image(ctx: Ctx): Promise<Response> {
  const { catalog, access } = await storageOf(ctx);
  const id = Ids.parse(ctx.params.itemId);
  const item = id === null ? undefined : catalog.items.get(Ids.dashed(id));
  if (!item) return notFound();

  const type = (ctx.params.type ?? '').toLowerCase();
  const index = ctx.params.index === undefined ? null : Number(ctx.params.index);
  let imageId: string | null | undefined;
  if (type === 'chapter') {
    imageId = item.media?.chapters.find(c => c.chapterIndex === (index ?? 0))?.imageId;
  } else {
    const ofType = item.images.filter(i => i.type.toLowerCase() === type).sort((a, b) => a.ordinal - b.ordinal);
    imageId = (index === null ? ofType[0] : ofType[index])?.imageId;
  }
  if (!imageId) return notFound();

  // The image id is the source sha; MediaCenter published scaled copies to the default streaming storage.
  const storage = access.find(null);
  if (!storage) return notFound();
  return deliver(ctx, access, storage, `images/${imageId}/1280`);
}

async function imageList(ctx: Ctx): Promise<Response> {
  const catalog = await getCatalog(ctx.deps);
  const id = Ids.parse(ctx.params.itemId);
  const item = id === null ? undefined : catalog.items.get(Ids.dashed(id));
  if (!item) return notFound();
  return jellyfinJson(item.images.map(i => {
    const info = catalog.images.get(i.imageId.toLowerCase());
    return {
      ImageType: i.type,
      ImageIndex: i.type.toLowerCase() === 'backdrop' ? i.ordinal : null,
      ImageTag: i.imageId,
      Path: '',
      Width: info?.width ?? null,
      Height: info?.height ?? null,
    };
  }));
}

export function registerMediaPlaybackRoutes(router: Router<Handler>): void {
  const get = (pattern: string, handler: Handler): void => router.add('GET', pattern, requireJellyfinAuth(handler));

  get('/Items/{itemId}/PlaybackInfo', playbackInfo);
  router.add('POST', '/Items/{itemId}/PlaybackInfo', requireJellyfinAuth(playbackInfo));

  for (const root of ['/Videos', '/Audio']) {
    get(`${root}/{itemId}/master.m3u8`, master);
    get(`${root}/{itemId}/main.m3u8`, master);
    get(`${root}/{itemId}/hls/v/{renditionId}.m3u8`, ctx => mediaPlaylist(ctx, ctx.params.renditionId ?? '', null));
    get(`${root}/{itemId}/hls/a/{track:int}.m3u8`, ctx => mediaPlaylist(ctx, null, Number(ctx.params.track)));
  }

  // Progressive audio: the audio product is a single fMP4 file.
  get('/Audio/{itemId}/universal', audioFile);
  get('/Audio/{itemId}/stream', audioFile);
  get('/Audio/{itemId}/stream.{container}', audioFile);

  get('/Videos/{itemId}/{sourceId}/Subtitles/{index:int}/Stream.{format}', subtitle);
  get('/Videos/{itemId}/{sourceId}/Subtitles/{index:int}/{startTicks:long}/Stream.{format}', subtitle);

  // Images are requested by <img> tags without headers, so they stay public (ids are unguessable hashes).
  router.add(['GET', 'HEAD'], '/Items/{itemId}/Images/{type}', image);
  router.add(['GET', 'HEAD'], '/Items/{itemId}/Images/{type}/{index:int}', image);
  get('/Items/{itemId}/Images', imageList);
}

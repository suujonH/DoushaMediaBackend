import type { AudioTrack, Catalog, CatalogItem, CatalogLibrary, CatalogMedia, SubtitleTrack, VideoRendition } from '../catalog/models.ts';
import { descendants, effectiveSortName, imageId, isFolder, runTimeTicks, visibleChildren } from '../catalog/models.ts';
import { VideoCodecs } from '../playback/hls.ts';
import type { StorageAccess } from '../storage/access.ts';
import type { BaseItemDto, ChapterInfoDto, MediaSourceInfo, MediaStreamDto, UserItemDataDto } from './dtos.ts';
import { mediaSource, mediaStream, userItemData } from './dtos.ts';
import { Ids } from './ids.ts';
import type { UserItemData } from './state.ts';

/** Per-request view: the catalog snapshot plus the user's play state (keyed by N-format item id). */
export interface UserView {
  catalog: Catalog;
  userId: string;
  data: Map<string, UserItemData>;
  serverId: string;
  /** Storage access for media / image URLs of this request. */
  access: StorageAccess;
}

export const dataOf = (view: UserView, item: CatalogItem): UserItemData | undefined => view.data.get(Ids.n(item.id));

export function playableDescendants(item: CatalogItem): CatalogItem[] {
  return [...descendants(item)].filter(d => !d.hiddenFromJellyfin && d.media !== null);
}

export function isPlayed(view: UserView, item: CatalogItem): boolean {
  if (!isFolder(item)) return dataOf(view, item)?.played === true;
  const playable = playableDescendants(item);
  return playable.length > 0 && playable.every(p => dataOf(view, p)?.played === true);
}

export const isFavorite = (view: UserView, item: CatalogItem): boolean => dataOf(view, item)?.isFavorite === true;

export function isResumable(view: UserView, item: CatalogItem): boolean {
  const d = dataOf(view, item);
  return d !== undefined && d.playbackPositionTicks > 0 && !d.played;
}

/** Like C# DateTime serialization: ISO 8601 UTC, fraction only when non-zero, trailing zeros trimmed. */
export function fromMs(ms: number): string {
  return new Date(ms).toISOString().replace(/\.?0+Z$/, 'Z');
}

/** Shortest decimal text of the float32 nearest to `value`, as a number (C# serializes float members this way). */
export function toFloat32(value: number): number {
  const target = Math.fround(value);
  if (!Number.isFinite(target)) return target;
  for (let p = 1; p <= 9; p++) {
    const candidate = Number(target.toPrecision(p));
    if (Math.fround(candidate) === target) return candidate;
  }
  return target;
}

export function mediaTypeOf(item: CatalogItem): string | null {
  switch (item.jellyfinType) {
    case 'Movie': case 'Episode': case 'Video': return 'Video';
    case 'Audio': return 'Audio';
    case 'Photo': return 'Photo';
    default: return null;
  }
}

function topVideo(media: CatalogMedia): VideoRendition | undefined {
  return [...media.video].sort((a, b) => b.height - a.height || b.bitRate - a.bitRate)[0];
}

const isBackdrop = (type: string): boolean => type.toLowerCase() === 'backdrop';

export function libraryDto(lib: CatalogLibrary, view: UserView): BaseItemDto {
  let recursive = 0;
  for (const i of view.catalog.items.values()) if (i.library === lib && !i.hiddenFromJellyfin) recursive++;
  const id = Ids.n(lib.id);
  return {
    Name: lib.name,
    ServerId: view.serverId,
    Id: id,
    Etag: view.catalog.version,
    DateCreated: fromMs(lib.dateCreated),
    SortName: lib.name,
    Type: 'CollectionFolder',
    CollectionType: lib.collectionType,
    IsFolder: true,
    ChildCount: lib.rootItems.filter(i => !i.hiddenFromJellyfin).length,
    RecursiveItemCount: recursive,
    DisplayPreferencesId: id,
    PlayAccess: 'Full',
    LocationType: 'FileSystem',
    Path: '/' + lib.name,
    ImageTags: {},
    BackdropImageTags: [],
    LockedFields: [],
    EnableMediaSourceDisplay: true,
    CanDelete: false,
    CanDownload: false,
    UserData: userItemData({ Key: id, ItemId: id }),
  };
}

function normalizeImageType(type: string): string {
  switch (type.toLowerCase()) {
    case 'primary': return 'Primary';
    case 'thumb': return 'Thumb';
    case 'logo': return 'Logo';
    case 'banner': return 'Banner';
    case 'art': return 'Art';
    case 'disc': return 'Disc';
    default: return type;
  }
}

export function itemDto(item: CatalogItem, view: UserView, fields: ReadonlySet<string> | null = null): BaseItemDto {
  const catalog = view.catalog;
  const folder = isFolder(item);
  const premiereYear = item.premiereDate !== null ? new Date(item.premiereDate).getUTCFullYear() : null;
  const dto: BaseItemDto = {
    Name: item.name,
    ServerId: view.serverId,
    Id: Ids.n(item.id),
    Etag: String(item.dateModified),
    DateCreated: fromMs(item.dateCreated),
    SortName: effectiveSortName(item),
    PremiereDate: item.premiereDate !== null ? fromMs(item.premiereDate) : null,
    OfficialRating: item.officialRating,
    CommunityRating: item.communityRating !== null ? toFloat32(item.communityRating) : null,
    ProductionYear: item.year ?? premiereYear,
    IndexNumber: item.indexNumber,
    ParentIndexNumber: item.parentIndexNumber,
    IsFolder: folder,
    ParentId: Ids.n(item.parent?.id ?? item.libraryId),
    Type: item.jellyfinType,
    CollectionType: item.jellyfinType === 'BoxSet' ? 'boxsets' : null,
    MediaType: mediaTypeOf(item),
    LocationType: 'FileSystem',
    PlayAccess: 'Full',
    DisplayPreferencesId: Ids.n(item.id),
    CanDelete: false,
    CanDownload: false,
    LocalTrailerCount: 0,
    LockedFields: [],
    EnableMediaSourceDisplay: true,
    Tags: [],
    Overview: item.overview,
    Genres: item.genres,
    GenreItems: item.genres.map(g => ({ Name: g, Id: Ids.forName('genre', g) })),
    Studios: item.studios.map(s => ({ Name: s, Id: Ids.forName('studio', s) })),
    People: item.people.map(p => ({ Name: p.name, Id: Ids.forName('person', p.name), Role: p.role, Type: p.type ?? 'Actor' })),
    ProviderIds: item.providerIds,
  };

  // `fields` holds lower-cased names; null means every optional field.
  const want = (field: string): boolean => fields === null || fields.has(field.toLowerCase());

  if (folder) {
    dto.ChildCount = visibleChildren(item).length;
    dto.RecursiveItemCount = [...descendants(item)].filter(d => !d.hiddenFromJellyfin && !isFolder(d)).length;
    if (item.jellyfinType === 'Series') dto.Status = 'Ended';
  }

  // Images: the tag is the image sha, the same id the image routes resolve.
  const tags: Record<string, string> = {};
  const byType = new Map<string, { ordinal: number; imageId: string }>();
  for (const i of item.images) {
    if (isBackdrop(i.type)) continue;
    const key = i.type.toLowerCase();
    const best = byType.get(key);
    if (!best || i.ordinal < best.ordinal) byType.set(key, { ordinal: i.ordinal, imageId: i.imageId });
  }
  for (const i of item.images) {
    if (isBackdrop(i.type)) continue;
    const best = byType.get(i.type.toLowerCase());
    if (best) tags[normalizeImageType(i.type)] = best.imageId;
  }
  dto.ImageTags = tags;
  dto.BackdropImageTags = item.images.filter(i => isBackdrop(i.type)).sort((a, b) => a.ordinal - b.ordinal).map(i => i.imageId);
  const primary = tags.Primary;
  const img = primary ? catalog.images.get(primary.toLowerCase()) : undefined;
  if (img && img.height > 0) dto.PrimaryImageAspectRatio = img.width / img.height;

  // Series / season context for seasons and episodes.
  const series = item.series;
  if (series) {
    dto.SeriesId = Ids.n(series.id);
    dto.SeriesName = series.name;
    dto.SeriesPrimaryImageTag = imageId(series, 'Primary');
    if (item.season) {
      dto.SeasonId = Ids.n(item.season.id);
      dto.SeasonName = item.season.name;
    }
    const backdrops = series.images.filter(i => isBackdrop(i.type)).map(i => i.imageId);
    if (backdrops.length > 0) {
      dto.ParentBackdropItemId = Ids.n(series.id);
      dto.ParentBackdropImageTags = backdrops;
    }
    const thumb = imageId(series, 'Thumb');
    if (thumb) {
      dto.ParentThumbItemId = Ids.n(series.id);
      dto.ParentThumbImageTag = thumb;
    }
    const parentWithPrimary = item.season && imageId(item.season, 'Primary') !== null ? item.season : series;
    const pp = imageId(parentWithPrimary, 'Primary');
    if (pp) {
      dto.ParentPrimaryImageItemId = Ids.n(parentWithPrimary.id);
      dto.ParentPrimaryImageTag = pp;
    }
  }

  const media = item.media;
  if (media) {
    dto.RunTimeTicks = runTimeTicks(media);
    dto.Container = 'mp4';
    dto.VideoType = media.video.length > 0 ? 'VideoFile' : null;
    const top = topVideo(media);
    if (top) {
      dto.Width = top.width;
      dto.Height = top.height;
      dto.IsHD = top.height >= 720;
    }
    dto.HasSubtitles = media.subtitles.length > 0;
    if (want('MediaSources') || want('MediaStreams')) {
      const streams = mediaStreams(item, null, null);
      dto.MediaStreams = streams;
      dto.MediaSources = [mediaSourceOf(item, streams, null)];
    }
    if (want('Chapters')) {
      dto.Chapters = media.chapters.map((c): ChapterInfoDto => ({
        StartPositionTicks: c.startMs * 10_000,
        Name: c.name,
        ImageTag: c.imageId,
        ImageDateModified: fromMs(item.dateModified),
      }));
    }
    if (item.jellyfinType === 'Audio') {
      dto.Album = item.parent?.name ?? null;
      dto.Artists = item.people.filter(p => p.type === null || p.type === 'Artist' || p.type === 'AlbumArtist').map(p => p.name);
    }
  }

  dto.UserData = userData(item, view);
  return dto;
}

export function userData(item: CatalogItem, view: UserView): UserItemDataDto {
  const data = dataOf(view, item);
  const id = Ids.n(item.id);
  const dto = userItemData({
    Key: id,
    ItemId: id,
    IsFavorite: data?.isFavorite === true,
    PlayCount: data?.playCount ?? 0,
    LastPlayedDate: data?.lastPlayedAt != null ? fromMs(data.lastPlayedAt) : null,
  });
  if (isFolder(item)) {
    const playable = playableDescendants(item);
    const unplayed = playable.filter(p => dataOf(view, p)?.played !== true).length;
    dto.UnplayedItemCount = unplayed;
    dto.Played = playable.length > 0 && unplayed === 0;
    if (playable.length > 0) dto.PlayedPercentage = 100.0 * (playable.length - unplayed) / playable.length;
  } else {
    dto.Played = data?.played === true;
    dto.PlaybackPositionTicks = data?.playbackPositionTicks ?? 0;
    if (item.media && item.media.durationMs > 0 && dto.PlaybackPositionTicks > 0) {
      dto.PlayedPercentage = Math.min(100.0, 100.0 * dto.PlaybackPositionTicks / runTimeTicks(item.media));
    }
  }
  return dto;
}

export function channelLayout(channels: number): string | null {
  switch (channels) {
    case 1: return 'mono';
    case 2: return 'stereo';
    case 6: return '5.1';
    case 8: return '7.1';
    default: return null;
  }
}

// Uri.EscapeDataString (RFC 3986): everything but A-Z a-z 0-9 - . _ ~ is escaped.
export function escapeDataString(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

const joinNonEmpty = (parts: (string | null | undefined)[]): string => parts.filter(s => s !== null && s !== undefined && s !== '').join(' - ');

/** Streams of the single HLS source. Index 0 is video (when present), then audio tracks, then subtitles. */
export function mediaStreams(item: CatalogItem, shownVideo: VideoRendition | null, accessToken: string | null): MediaStreamDto[] {
  const media = item.media!;
  const list: MediaStreamDto[] = [];
  let index = 0;
  const video = shownVideo ?? topVideo(media);
  if (video) {
    const hevc = video.codec === VideoCodecs.H265;
    list.push(mediaStream({
      Type: 'Video',
      Index: index++,
      Codec: VideoCodecs.toClientName(video.codec),
      CodecTag: video.codecs.split('.')[0],
      Profile: hevc ? 'Main' : 'High',
      Width: video.width,
      Height: video.height,
      BitRate: video.bitRate,
      AverageFrameRate: toFloat32(video.frameRate),
      RealFrameRate: toFloat32(video.frameRate),
      AspectRatio: video.height > 0 ? `${video.width}:${video.height}` : null,
      IsDefault: true,
      VideoRange: 'SDR',
      VideoRangeType: 'SDR',
      DisplayTitle: `${video.height}p ${hevc ? 'HEVC' : 'H264'}`,
    }));
  }

  for (const a of media.audio) {
    list.push(mediaStream({
      Type: 'Audio',
      Index: index++,
      Codec: a.codec,
      Language: a.language,
      Title: a.title,
      DisplayTitle: joinNonEmpty([a.title ?? a.language, a.codec.toUpperCase(), channelLayout(a.channels)]),
      Channels: a.channels,
      ChannelLayout: channelLayout(a.channels),
      BitRate: a.bitRate,
      SampleRate: 48000,
      IsDefault: a.isDefault,
    }));
  }

  for (const s of media.subtitles) {
    const text = s.format.toLowerCase() === 'webvtt';
    const streamIndex = index++;
    const ext = text ? 'vtt' : 'sup';
    let url = `/Videos/${Ids.n(item.id)}/${Ids.n(item.id)}/Subtitles/${streamIndex}/0/Stream.${ext}`;
    if (accessToken) url += '?ApiKey=' + escapeDataString(accessToken);
    list.push(mediaStream({
      Type: 'Subtitle',
      Index: streamIndex,
      Codec: text ? 'webvtt' : 'pgssub',
      Language: s.language,
      Title: s.title,
      DisplayTitle: joinNonEmpty([s.title ?? s.language, text ? 'WEBVTT' : 'PGS', s.isForced ? 'Forced' : null]),
      IsDefault: s.isDefault,
      IsForced: s.isForced,
      IsExternal: true,
      IsTextSubtitleStream: text,
      SupportsExternalStream: true,
      DeliveryMethod: 'External',
      DeliveryUrl: url,
      IsExternalUrl: false,
      Path: s.key,
    }));
  }
  return list;
}

export function mediaSourceOf(item: CatalogItem, streams: MediaStreamDto[], transcodingUrl: string | null): MediaSourceInfo {
  const media = item.media!;
  const top = topVideo(media);
  // OrderByDescending(IsDefault) is stable: the first default audio stream, else the first audio stream.
  const audioStreams = streams.filter(s => s.Type === 'Audio');
  const defaultAudio = audioStreams.find(s => s.IsDefault) ?? audioStreams[0];
  const defaultSub = streams.find(s => s.Type === 'Subtitle' && (s.IsDefault || s.IsForced));
  return mediaSource({
    Id: Ids.n(item.id),
    Name: item.name,
    Path: media.storagePrefix,
    Container: 'mp4',
    Protocol: 'Http',
    IsRemote: false,
    ETag: media.sourceSha256,
    RunTimeTicks: runTimeTicks(media),
    Bitrate: (top?.bitRate ?? 0) + (media.audio[0]?.bitRate ?? 0),
    MediaStreams: streams,
    SupportsDirectPlay: false,
    SupportsDirectStream: false,
    SupportsTranscoding: true,
    TranscodingUrl: transcodingUrl,
    TranscodingSubProtocol: 'hls',
    TranscodingContainer: 'mp4',
    VideoType: top ? 'VideoFile' : null,
    DefaultAudioStreamIndex: defaultAudio?.Index ?? null,
    DefaultSubtitleStreamIndex: defaultSub?.Index ?? -1,
  });
}

/** Maps a Jellyfin MediaStream index back to an audio track. */
export function audioByStreamIndex(media: CatalogMedia, streamIndex: number | null): AudioTrack | null {
  if (streamIndex === null) return null;
  const i = streamIndex - (media.video.length > 0 ? 1 : 0);
  return i >= 0 && i < media.audio.length ? media.audio[i]! : null;
}

export function subtitleByStreamIndex(media: CatalogMedia, streamIndex: number): SubtitleTrack | null {
  const i = streamIndex - ((media.video.length > 0 ? 1 : 0) + media.audio.length);
  return i >= 0 && i < media.subtitles.length ? media.subtitles[i]! : null;
}

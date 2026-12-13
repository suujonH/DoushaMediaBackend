// Ported from DoushaMediaBackend Catalog/CatalogModels.cs. Guids are lower-case hyphenated uuid strings.

export const ItemKinds = {
  Collection: 'Collection',
  Session: 'Session',
  Video: 'Video',
  Image: 'Image',
  Audio: 'Audio',
} as const;
export type ItemKind = typeof ItemKinds[keyof typeof ItemKinds];

export interface CatalogLibrary {
  id: string;
  name: string;
  category: string;
  sortOrder: number;
  /** Jellyfin CollectionType (movies, tvshows, music, photos) or null for mixed content. */
  collectionType: string | null;
  rootItems: CatalogItem[];
  /** Unix milliseconds. */
  dateCreated: number;
}

export interface CatalogPerson { name: string; role: string | null; type: string | null }

/** A tag the user set on the source file in MediaCenter (发行商, or a field of their own). */
export interface CatalogField { name: string; value: string }

export interface CatalogImageRef { type: string; ordinal: number; imageId: string }

export interface VideoRendition {
  renditionId: string; codec: string; codecs: string; width: number; height: number; frameRate: number;
  bitRate: number; peakBitRate: number; key: string; playlistKey: string;
}

export interface AudioTrack {
  trackIndex: number; codec: string; codecs: string; channels: number; bitRate: number; language: string | null;
  title: string | null; isDefault: boolean; key: string; playlistKey: string;
}

export interface SubtitleTrack {
  trackIndex: number; format: string; language: string | null; title: string | null; isDefault: boolean;
  isForced: boolean; key: string;
}

export interface CatalogChapter { chapterIndex: number; startMs: number; name: string | null; imageId: string | null }

export interface CatalogMedia {
  sourceSha256: string;
  durationMs: number;
  storagePrefix: string;
  storageId: string;
  bitrateKey: string | null;
  video: VideoRendition[];
  audio: AudioTrack[];
  subtitles: SubtitleTrack[];
  chapters: CatalogChapter[];
}

export interface CatalogItem {
  id: string;
  libraryId: string;
  parentId: string | null;
  kind: string;
  name: string;
  sortName: string | null;
  sortOrder: number;
  overview: string | null;
  year: number | null;
  premiereDate: number | null;
  officialRating: string | null;
  communityRating: number | null;
  genres: string[];
  studios: string[];
  people: CatalogPerson[];
  providerIds: Record<string, string>;
  extra: CatalogField[];
  dateCreated: number;
  dateModified: number;

  // Resolved after load.
  library: CatalogLibrary;
  parent: CatalogItem | null;
  children: CatalogItem[];
  images: CatalogImageRef[];
  media: CatalogMedia | null;

  /** Jellyfin BaseItemKind this item is exposed as. */
  jellyfinType: string;
  /** Hidden from the Jellyfin-compatible API (Image/Audio inside a Session). */
  hiddenFromJellyfin: boolean;
  indexNumber: number | null;
  parentIndexNumber: number | null;
  /** Position in a depth-first walk of all libraries (the catalog's own order). */
  treeOrder: number;
  series: CatalogItem | null;
  season: CatalogItem | null;
}

export interface CatalogImage { id: string; mime: string; width: number; height: number }

export function isFolder(item: Pick<CatalogItem, 'kind'>): boolean {
  return item.kind === ItemKinds.Collection || item.kind === ItemKinds.Session;
}

export function effectiveSortName(item: Pick<CatalogItem, 'sortName' | 'name'>): string {
  return item.sortName ? item.sortName : item.name;
}

export function visibleChildren(item: CatalogItem): CatalogItem[] {
  return item.children.filter(c => !c.hiddenFromJellyfin);
}

export function imageId(item: CatalogItem, type: string, ordinal = 0): string | null {
  const t = type.toLowerCase();
  return item.images.find(i => i.type.toLowerCase() === t && i.ordinal === ordinal)?.imageId ?? null;
}

export function* descendants(item: CatalogItem): Generator<CatalogItem> {
  for (const child of item.children) {
    yield child;
    yield* descendants(child);
  }
}

export function runTimeTicks(media: Pick<CatalogMedia, 'durationMs'>): number {
  return media.durationMs * 10_000;
}

/** Public surface of the in-memory catalog (CatalogSnapshot without mediaBaseUrl / readImage). */
export interface Catalog {
  version: string;
  generatedAt: number;
  libraries: CatalogLibrary[];
  libraryById: Map<string, CatalogLibrary>;
  items: Map<string, CatalogItem>;
  /** Keyed by lower-cased image id. */
  images: Map<string, CatalogImage>;
  /** Builds the tree and applies the Jellyfin mapping (ARCHITECTURE §6). */
  resolve(): void;
}

// Builds the in-memory Catalog from the synced tables. Mirrors what MediaCenter's catalog.db writer
// (CatalogWriter.cs / LibraryWriter.cs) produced and what CatalogSnapshot.cs read back from it.
import type { Db, Row, SqlValue } from '../db/db.ts';
import { SYNC_TABLES, q } from '../sync/tables.ts';
import type { BackendConfig } from '../sync/config.ts';
import { findStorage } from '../sync/config.ts';
import type {
  AudioTrack, Catalog, CatalogChapter, CatalogField, CatalogImage, CatalogImageRef, CatalogItem, CatalogLibrary, CatalogMedia,
  CatalogPerson, SubtitleTrack, VideoRendition,
} from './models.ts';
import { ItemKinds, descendants } from './models.ts';
import { tagName } from './tags.ts';

export const UNSORTED_LIBRARY_ID = '00000000-0000-4000-8000-000000000001';

export interface SyncRows {
  Library: Row[]; Item: Row[]; ItemFile: Row[]; ItemImage: Row[]; File: Row[]; TranscodeOutput: Row[];
  MediaEdit: Row[]; MediaInfo: Row[]; AudioInfo: Row[]; SubtitleInfo: Row[]; Chapter: Row[]; ImageInfo: Row[];
}

const ROW_TABLES: readonly (keyof SyncRows)[] = [
  'Library', 'Item', 'ItemFile', 'ItemImage', 'File', 'TranscodeOutput',
  'MediaEdit', 'MediaInfo', 'AudioInfo', 'SubtitleInfo', 'Chapter', 'ImageInfo',
];

export async function loadRows(db: Db): Promise<SyncRows> {
  const rows = {} as SyncRows;
  for (const table of ROW_TABLES) {
    const columns = SYNC_TABLES[table]!.columns.map(q).join(', ');
    rows[table] = await db.all(`SELECT ${columns} FROM ${q(table)}`);
  }
  return rows;
}

// ---- value helpers (synced columns are untyped) ----

const str = (v: SqlValue | undefined): string | null => (v === null || v === undefined ? null : String(v));
function num(v: SqlValue | undefined): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}
const int = (v: SqlValue | undefined, fallback = 0): number => {
  const n = num(v);
  return n === null ? fallback : Math.trunc(n);
};
const truthy = (v: SqlValue | undefined): boolean => {
  const n = num(v);
  return n !== null && n !== 0;
};
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Lower-case hyphenated uuid, or null when the text is no uuid (Guid.Parse accepts the 32-digit form as well). */
function guid(v: SqlValue | undefined): string | null {
  const s = str(v)?.trim().toLowerCase();
  if (!s) return null;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(s)) return s;
  if (/^[0-9a-f]{32}$/.test(s)) return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
  return null;
}

function parseJson(text: string | null): unknown {
  if (text === null || text.trim() === '') return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function stringArray(text: string | null): string[] {
  const value = parseJson(text);
  return Array.isArray(value) && value.every(x => typeof x === 'string') ? (value as string[]) : [];
}

function stringMap(text: string | null): Record<string, string> {
  const value = parseJson(text);
  if (!isObject(value)) return {};
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== 'string') return {};
    result[k] = v;
  }
  return result;
}

function readPeople(text: string | null): CatalogPerson[] {
  const value = parseJson(text);
  if (!Array.isArray(value)) return [];
  const people: CatalogPerson[] = [];
  for (const p of value) {
    if (!isObject(p)) continue;
    const get = (name: string): string | null => {
      for (const [k, v] of Object.entries(p)) if (k.toLowerCase() === name && typeof v === 'string') return v;
      return null;
    };
    const name = get('name');
    if (name) people.push({ name, role: get('role'), type: get('type') });
  }
  return people;
}

const compareText = (a: string, b: string): number => a.localeCompare(b, undefined, { sensitivity: 'accent' });
const compareOrdinal = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

// ---- manifests and edits ----

interface ManifestVideo { id: string; codec: string; width: number; height: number; frameRate: number; bitRate: number; peakBitRate: number; key: string; playlistKey: string; codecs: string | null }
interface ManifestAudio { trackIndex: number; codec: string; channels: number; bitRate: number; language: string | null; title: string | null; isDefault: boolean; key: string; playlistKey: string; codecs: string | null }
interface ManifestSubtitle { trackIndex: number; format: string; language: string | null; title: string | null; isDefault: boolean; isForced: boolean; key: string }
interface Manifest { durationMs: number; video: ManifestVideo[]; audio: ManifestAudio[]; subtitles: ManifestSubtitle[]; bitrateKey: string | null }

const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const optText = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const number = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

function objectList(v: unknown): Record<string, unknown>[] | null {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || !v.every(isObject)) return null;
  return v as Record<string, unknown>[];
}

/** Null when the manifest cannot be read (the output is then skipped, like EntriesFrom does). */
function parseManifest(source: string | null): Manifest | null {
  const root = parseJson(source);
  if (!isObject(root)) return null;
  const video = objectList(root.video);
  const audio = objectList(root.audio);
  const subtitles = objectList(root.subtitles);
  if (!video || !audio || !subtitles) return null;
  return {
    durationMs: number(root.durationMs),
    bitrateKey: optText(root.bitrateKey),
    video: video.map(v => ({
      id: text(v.id), codec: text(v.codec), width: number(v.width), height: number(v.height), frameRate: number(v.frameRate),
      bitRate: number(v.bitRate), peakBitRate: number(v.peakBitRate), key: text(v.key), playlistKey: text(v.playlistKey), codecs: optText(v.codecs),
    })),
    audio: audio.map(a => ({
      trackIndex: number(a.trackIndex), codec: text(a.codec), channels: number(a.channels), bitRate: number(a.bitRate),
      language: optText(a.language), title: optText(a.title), isDefault: a.isDefault === true, key: text(a.key),
      playlistKey: text(a.playlistKey), codecs: optText(a.codecs),
    })),
    subtitles: subtitles.map(s => ({
      trackIndex: number(s.trackIndex), format: text(s.format), language: optText(s.language), title: optText(s.title),
      isDefault: s.isDefault === true, isForced: s.isForced === true, key: text(s.key),
    })),
  };
}

function defaultCodecs(codec: string): string {
  switch (codec) {
    case 'h264': return 'avc1.640028';
    case 'h265': return 'hvc1.2.4.L120.90';
    case 'aac': return 'mp4a.40.2';
    default: return codec;
  }
}

interface FileEdits {
  byField: Map<string, string>;
  /** Stream 'file' edits (any track), for Extra. */
  file: { field: string; value: string }[];
}
const editKey = (stream: string, track: number, field: string): string => `${stream}\u0000${track}\u0000${field}`;

function groupEdits(rows: Row[]): Map<string, FileEdits> {
  const map = new Map<string, FileEdits>();
  for (const row of rows) {
    const sha = str(row.Sha256)?.toLowerCase();
    const stream = str(row.Stream);
    const field = str(row.Field);
    const value = str(row.Value);
    if (!sha || stream === null || field === null || value === null) continue;
    let edits = map.get(sha);
    if (!edits) map.set(sha, (edits = { byField: new Map(), file: [] }));
    edits.byField.set(editKey(stream, int(row.TrackIndex), field), value);
    if (stream === 'file') edits.file.push({ field, value });
  }
  return map;
}

/** CatalogWriter.ApplyEdits: track edits plus the file tags that go into Item.Extra. */
function applyEdits(manifest: Manifest, edits: FileEdits | undefined, probedTags: Record<string, unknown> | null): { manifest: Manifest; extra: CatalogField[] } {
  const extra: CatalogField[] = [];
  const edited = edits?.byField.get(editKey('file', 0, 'publisher'));
  let probed: string | null = null;
  if (probedTags) {
    for (const [k, v] of Object.entries(probedTags)) if (k.toLowerCase() === 'publisher' && typeof v === 'string') probed = v.trim();
  }
  const publisher = edited !== undefined ? edited : probed;
  if (publisher) extra.push({ name: tagName('publisher'), value: publisher });
  if (edits) {
    const tags = [...edits.file].sort((a, b) => compareOrdinal(a.field, b.field));
    for (const { field, value } of tags) {
      const lower = field.toLowerCase();
      if (value.length > 0 && lower !== 'title' && lower !== 'publisher') extra.push({ name: tagName(field), value });
    }
  }
  if (!edits || edits.byField.size === 0) return { manifest, extra };

  const get = (stream: string, track: number, field: string): string | undefined => edits.byField.get(editKey(stream, track, field));
  const orNull = (value: string): string | null => (value.length === 0 ? null : value);
  return {
    extra,
    manifest: {
      ...manifest,
      audio: manifest.audio.map(a => {
        const language = get('audio', a.trackIndex, 'language');
        const title = get('audio', a.trackIndex, 'title');
        const isDefault = get('audio', a.trackIndex, 'default');
        return {
          ...a,
          language: language !== undefined ? orNull(language) : a.language,
          title: title !== undefined ? orNull(title) : a.title,
          isDefault: isDefault !== undefined ? isDefault === '1' : a.isDefault,
        };
      }),
      subtitles: manifest.subtitles.map(s => {
        const language = get('subtitle', s.trackIndex, 'language');
        const title = get('subtitle', s.trackIndex, 'title');
        const isDefault = get('subtitle', s.trackIndex, 'default');
        const isForced = get('subtitle', s.trackIndex, 'forced');
        return {
          ...s,
          language: language !== undefined ? orNull(language) : s.language,
          title: title !== undefined ? orNull(title) : s.title,
          isDefault: isDefault !== undefined ? isDefault === '1' : s.isDefault,
          isForced: isForced !== undefined ? isForced === '1' : s.isForced,
        };
      }),
    },
  };
}

interface Entry { sha: string; media: CatalogMedia; extra: CatalogField[] }

function imageMime(format: string | null): string {
  switch ((format ?? '').toLowerCase()) {
    case 'png': return 'image/png';
    case 'webp': return 'image/webp';
    case 'gif': return 'image/gif';
    default: return 'image/jpeg'; // jpeg, jpg, mjpeg and anything unknown
  }
}

export function buildCatalog(rows: SyncRows, config: BackendConfig, version: string, generatedAt: number): Catalog {
  const lc = (v: SqlValue | undefined): string | null => str(v)?.toLowerCase() ?? null;

  // Source file of each item.
  const sources = new Map<string, string>();
  for (const r of rows.ItemFile) {
    const itemId = guid(r.ItemId);
    const sha = lc(r.Sha256);
    if (str(r.Role) === 'Source' && itemId && sha && !sources.has(itemId)) sources.set(itemId, sha);
  }

  // Images the catalog can serve (picture info is known), by sha.
  const imageInfo = new Map<string, CatalogImage>();
  for (const r of rows.ImageInfo) {
    const sha = lc(r.Sha256);
    if (sha) imageInfo.set(sha, { id: sha, mime: imageMime(str(r.Format)), width: int(r.Width), height: int(r.Height) });
  }
  const images = new Map<string, CatalogImage>();
  const useImage = (sha: string): string | null => {
    const image = imageInfo.get(sha);
    if (!image) return null;
    images.set(sha, image);
    return sha;
  };

  // Playable outputs by source sha: File.OutputId -> TranscodeOutput (Retired does not matter, the pointer decides).
  const outputs = new Map<string, Row>();
  for (const r of rows.TranscodeOutput) {
    const id = str(r.Id);
    if (id !== null) outputs.set(id, r);
  }
  const outputOf = new Map<string, Row>();
  for (const r of rows.File) {
    const sha = lc(r.Sha256);
    const outputId = str(r.OutputId);
    const output = outputId !== null ? outputs.get(outputId) : undefined;
    if (sha && output) outputOf.set(sha, output);
  }

  const edits = groupEdits(rows.MediaEdit);
  const probed = new Map<string, Record<string, unknown> | null>();
  for (const r of rows.MediaInfo) {
    const sha = lc(r.Sha256);
    if (!sha) continue;
    const tags = parseJson(str(r.Tags));
    probed.set(sha, isObject(tags) ? tags : null);
  }
  const chapters = new Map<string, Row[]>();
  for (const r of rows.Chapter) {
    const sha = lc(r.Sha256);
    if (!sha) continue;
    const list = chapters.get(sha);
    if (list) list.push(r);
    else chapters.set(sha, [r]);
  }

  const entries = new Map<string, Entry | null>();
  const entryOf = (sha: string): Entry | null => {
    if (entries.has(sha)) return entries.get(sha)!;
    const entry = makeEntry(sha);
    entries.set(sha, entry);
    return entry;
  };
  function makeEntry(sha: string): Entry | null {
    const output = outputOf.get(sha);
    if (!output) return null;
    const manifest = parseManifest(str(output.Manifest));
    if (!manifest) return null;
    const storageId = str(output.StorageId);
    const storage = findStorage(config, storageId === null || storageId === '' ? null : storageId);
    if (!storage) return null;
    const applied = applyEdits(manifest, edits.get(sha), probed.get(sha) ?? null);
    const m = applied.manifest;
    const prefix = str(output.Prefix);
    const video: VideoRendition[] = m.video.map(v => ({
      renditionId: v.id, codec: v.codec, codecs: v.codecs ?? defaultCodecs(v.codec), width: v.width, height: v.height,
      frameRate: v.frameRate, bitRate: v.bitRate, peakBitRate: Math.max(v.peakBitRate, v.bitRate), key: v.key, playlistKey: v.playlistKey,
    }));
    const audio: AudioTrack[] = m.audio.map(a => ({
      trackIndex: a.trackIndex, codec: a.codec, codecs: a.codecs ?? defaultCodecs(a.codec), channels: a.channels, bitRate: a.bitRate,
      language: a.language, title: a.title, isDefault: a.isDefault, key: a.key, playlistKey: a.playlistKey,
    })).sort((a, b) => a.trackIndex - b.trackIndex);
    const subtitles: SubtitleTrack[] = m.subtitles.map(s => ({
      trackIndex: s.trackIndex, format: s.format, language: s.language, title: s.title, isDefault: s.isDefault, isForced: s.isForced, key: s.key,
    })).sort((a, b) => a.trackIndex - b.trackIndex);
    const chapterRows = [...(chapters.get(sha) ?? [])].sort((a, b) => int(a.ChapterIndex) - int(b.ChapterIndex));
    const chapterList: CatalogChapter[] = chapterRows.map((c, index) => {
      const tags = parseJson(str(c.Tags));
      const title = isObject(tags) && typeof tags.title === 'string' ? tags.title : null;
      return { chapterIndex: index, startMs: int(c.Start), name: title, imageId: null };
    });
    return {
      sha,
      extra: applied.extra,
      media: {
        sourceSha256: sha,
        durationMs: m.durationMs,
        storagePrefix: prefix !== null && prefix !== '' ? prefix : `media/${sha}/`,
        storageId: storage.id,
        bitrateKey: m.bitrateKey,
        video, audio, subtitles,
        chapters: chapterList,
      },
    };
  }

  // ---- libraries and items ----
  const libraryRows = new Map<string, CatalogLibrary>();
  for (const r of rows.Library) {
    const id = guid(r.Id);
    if (!id || libraryRows.has(id)) continue;
    libraryRows.set(id, {
      id, name: str(r.Name) ?? '', category: str(r.Category) ?? 'Video', sortOrder: int(r.SortOrder),
      collectionType: null, rootItems: [], dateCreated: 0,
    });
  }

  interface Raw { row: Row; id: string; libraryId: string; parentId: string | null }
  const raws: Raw[] = [];
  const seen = new Set<string>();
  for (const row of rows.Item) {
    const id = guid(row.Id);
    const libraryId = guid(row.LibraryId);
    if (!id || !libraryId || seen.has(id) || !libraryRows.has(libraryId)) continue;
    const parentText = str(row.ParentId);
    const parentId = parentText === null || parentText === '' ? null : guid(parentText);
    if (parentText !== null && parentText !== '' && parentId === null) continue;
    seen.add(id);
    raws.push({ row, id, libraryId, parentId });
  }
  const children = new Map<string | null, Raw[]>();
  for (const raw of raws) {
    const list = children.get(raw.parentId);
    if (list) list.push(raw);
    else children.set(raw.parentId, [raw]);
  }

  // LibraryWriter.Keep: playable items and containers holding any.
  const kept = new Set<string>();
  const keep = (raw: Raw): boolean => {
    let any = false;
    for (const child of children.get(raw.id) ?? []) any = keep(child) || any;
    const kind = str(raw.row.Kind);
    const sha = sources.get(raw.id);
    let playable: boolean;
    if (kind === ItemKinds.Video || kind === ItemKinds.Audio) playable = sha !== undefined && entryOf(sha) !== null;
    else if (kind === ItemKinds.Image) playable = sha !== undefined && imageInfo.has(sha);
    else playable = any;
    if (playable) kept.add(raw.id);
    return playable;
  };
  for (const root of children.get(null) ?? []) keep(root);

  const itemImages = new Map<string, Row[]>();
  for (const r of rows.ItemImage) {
    const itemId = guid(r.ItemId);
    if (!itemId) continue;
    const list = itemImages.get(itemId);
    if (list) list.push(r);
    else itemImages.set(itemId, [r]);
  }

  const items = new Map<string, CatalogItem>();
  // Reachable-from-root order, parents before children; a kept item whose parent is not kept is dropped.
  const queue: Raw[] = (children.get(null) ?? []).filter(r => kept.has(r.id));
  for (let i = 0; i < queue.length; i++) {
    const raw = queue[i]!;
    for (const child of children.get(raw.id) ?? []) if (kept.has(child.id)) queue.push(child);
    const { row } = raw;
    const kind = str(row.Kind) ?? '';
    const name = str(row.Name) ?? '';
    const sha = sources.get(raw.id);
    const entry = (kind === ItemKinds.Video || kind === ItemKinds.Audio) && sha !== undefined ? entryOf(sha) : null;

    const refs: CatalogImageRef[] = [];
    const own = itemImages.get(raw.id) ?? [];
    for (const r of own) {
      const imageSha = lc(r.Sha256);
      const type = str(r.Type);
      if (!imageSha || type === null) continue;
      if (useImage(imageSha) !== null && !refs.some(x => x.type === type && x.ordinal === int(r.Ordinal))) {
        refs.push({ type, ordinal: int(r.Ordinal), imageId: imageSha });
      }
    }
    refs.sort((a, b) => compareOrdinal(a.type, b.type) || a.ordinal - b.ordinal);
    // A picture item shows itself unless a poster was chosen for it.
    if (kind === ItemKinds.Image && own.every(r => str(r.Type) !== 'Primary') && sha !== undefined && useImage(sha) !== null) {
      refs.push({ type: 'Primary', ordinal: 0, imageId: sha });
      refs.sort((a, b) => compareOrdinal(a.type, b.type) || a.ordinal - b.ordinal);
    }

    const created = int(row.DateCreated);
    const item: CatalogItem = {
      id: raw.id,
      libraryId: raw.libraryId,
      parentId: raw.parentId,
      kind,
      name,
      sortName: str(row.SortName) || name.toLowerCase(),
      sortOrder: int(row.SortOrder),
      overview: str(row.Overview),
      year: num(row.Year) === null ? null : int(row.Year),
      premiereDate: num(row.PremiereDate) === null ? null : int(row.PremiereDate),
      officialRating: str(row.OfficialRating),
      communityRating: num(row.CommunityRating),
      genres: stringArray(str(row.Genres)),
      studios: stringArray(str(row.Studios)),
      people: readPeople(str(row.People)),
      providerIds: stringMap(str(row.ProviderIds)),
      extra: entry?.extra ?? [],
      dateCreated: created,
      dateModified: row.DateModified === null || row.DateModified === undefined ? created : int(row.DateModified),
      library: libraryRows.get(raw.libraryId)!,
      parent: null,
      children: [],
      images: refs,
      media: entry?.media ?? null,
      jellyfinType: 'Folder',
      hiddenFromJellyfin: false,
      indexNumber: null,
      parentIndexNumber: null,
      treeOrder: 0,
      series: null,
      season: null,
    };
    // A parent that did not make it into the catalog (not kept) leaves the item unreachable.
    if (raw.parentId !== null && !items.has(raw.parentId)) continue;
    items.set(item.id, item);
  }

  // 未分类 is only published while it holds something playable.
  const unsortedUsed = [...items.values()].some(i => i.libraryId === UNSORTED_LIBRARY_ID);
  const libraries = [...libraryRows.values()].filter(l => l.id !== UNSORTED_LIBRARY_ID || unsortedUsed);
  const libraryById = new Map(libraries.map(l => [l.id, l]));

  const catalog: Catalog = {
    version,
    generatedAt,
    libraries,
    libraryById,
    items,
    images,
    resolve: () => resolve(catalog),
  };
  catalog.resolve();
  return catalog;
}

// ---- CatalogSnapshot.Resolve / MapKind ----

function resolve(catalog: Catalog): void {
  for (const lib of catalog.libraries) lib.rootItems = [];
  for (const item of catalog.items.values()) {
    item.children = [];
    item.parent = null;
  }
  for (const item of [...catalog.items.values()]) {
    const lib = catalog.libraryById.get(item.libraryId);
    if (!lib) {
      catalog.items.delete(item.id);
      continue;
    }
    item.library = lib;
    const parent = item.parentId !== null ? catalog.items.get(item.parentId) : undefined;
    if (parent) {
      item.parent = parent;
      parent.children.push(item);
    } else {
      lib.rootItems.push(item);
    }
  }

  const order = (a: CatalogItem, b: CatalogItem): number =>
    a.sortOrder !== b.sortOrder ? a.sortOrder - b.sortOrder : compareText(a.sortName || a.name, b.sortName || b.name);
  for (const item of catalog.items.values()) item.children.sort(order);
  catalog.libraries.sort((a, b) => (a.sortOrder !== b.sortOrder ? a.sortOrder - b.sortOrder : compareText(a.name, b.name)));
  for (const lib of catalog.libraries) lib.rootItems.sort(order);

  for (const item of catalog.items.values()) mapKind(item);
  // Parents come before children, so what a parent has is complete here.
  for (const item of catalog.items.values()) fillFromMedia(item);

  let tree = 0;
  for (const lib of catalog.libraries) {
    for (const root of lib.rootItems) {
      root.treeOrder = tree++;
      for (const d of descendants(root)) d.treeOrder = tree++;
    }
  }

  for (const lib of catalog.libraries) {
    const all = [...catalog.items.values()].filter(i => i.library === lib);
    lib.dateCreated = all.length === 0 ? 0 : Math.min(...all.map(i => i.dateCreated));
    switch (lib.category) {
      case 'Video': lib.collectionType = all.some(i => i.jellyfinType === 'Series') ? 'tvshows' : 'movies'; break;
      case 'Music': lib.collectionType = 'music'; break;
      case 'Photo': lib.collectionType = 'photos'; break;
      default: lib.collectionType = null;
    }
  }
}

/**
 * A video directly in a Collection shows what it lacks itself from that Collection, which carries the scraped details
 * (MediaCenter puts even a single video in one). As its only video it also takes the pictures: its own is just a frame.
 */
function fillFromMedia(item: CatalogItem): void {
  const media = item.parent;
  if (item.kind !== ItemKinds.Video || media === null || media.kind !== ItemKinds.Collection) return;
  item.overview ??= media.overview;
  if (item.year === null && item.premiereDate === null) {
    item.year = media.year;
    item.premiereDate = media.premiereDate;
  }
  item.officialRating ??= media.officialRating;
  item.communityRating ??= media.communityRating;
  if (item.genres.length === 0) item.genres = media.genres;
  if (item.studios.length === 0) item.studios = media.studios;
  if (item.people.length === 0) item.people = media.people;

  const only = media.children.filter(c => c.kind === ItemKinds.Video).length === 1;
  const own = new Set(item.images.map(i => i.type));
  const taken = media.images.filter(i => (only ? i.type === 'Primary' || !own.has(i.type) : i.type === 'Backdrop' && !own.has(i.type)));
  if (taken.length === 0) return;
  const types = new Set(taken.map(i => i.type));
  item.images = [...item.images.filter(i => !types.has(i.type)), ...taken]
    .sort((a, b) => compareOrdinal(a.type, b.type) || a.ordinal - b.ordinal);
}

function mapKind(item: CatalogItem): void {
  const parent = item.parent;
  item.series = null;
  item.season = null;
  item.indexNumber = null;
  item.parentIndexNumber = null;
  item.hiddenFromJellyfin = false;
  switch (item.kind) {
    case ItemKinds.Collection:
      item.jellyfinType = item.children.some(c => c.kind === ItemKinds.Session) ? 'Series' : parent === null ? 'BoxSet' : 'Folder';
      break;
    case ItemKinds.Session:
      if (parent !== null && parent.kind === ItemKinds.Collection) {
        item.jellyfinType = 'Season';
        item.series = parent;
        item.indexNumber = parent.children.filter(c => c.kind === ItemKinds.Session).indexOf(item) + 1;
      } else {
        item.jellyfinType = 'Folder';
      }
      break;
    case ItemKinds.Video:
      if (parent !== null && parent.kind === ItemKinds.Session) {
        item.jellyfinType = 'Episode';
        item.indexNumber = parent.children.filter(c => c.kind === ItemKinds.Video).indexOf(item) + 1;
        const series = parent.parent;
        if (series !== null && series.kind === ItemKinds.Collection) {
          item.season = parent;
          item.series = series;
          item.parentIndexNumber = series.children.filter(c => c.kind === ItemKinds.Session).indexOf(parent) + 1;
        }
      } else {
        item.jellyfinType = 'Movie';
      }
      break;
    case ItemKinds.Image:
      item.jellyfinType = 'Photo';
      item.hiddenFromJellyfin = parent !== null && parent.kind === ItemKinds.Session;
      break;
    case ItemKinds.Audio:
      item.jellyfinType = 'Audio';
      item.hiddenFromJellyfin = parent !== null && parent.kind === ItemKinds.Session;
      break;
    default:
      item.jellyfinType = 'Folder';
  }
}

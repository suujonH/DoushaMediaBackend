import type { Db, Row } from '../../src/db/db.ts';
import { ensureSchema } from '../../src/db/schema.ts';
import { upsertStatements } from '../../src/sync/apply.ts';
import type { BackendConfig, StorageConfig } from '../../src/sync/config.ts';
import { UNSORTED_LIBRARY_ID } from '../../src/catalog/build.ts';
import type { SyncRows } from '../../src/catalog/build.ts';

export const TEST_STORAGE: StorageConfig = {
  id: 'st-1', kind: 'S3', bucket: 'media', host: 's3.test', region: 'us-east-1', useHttp: true, forcePathStyle: true,
  accessMode: 'Worker', delivery: 'Hmac', hmacTtlSeconds: 3600, cacheControl: null, isDefaultStreaming: true,
};

export const TEST_WORKER_TOKEN = 'worker-token';
export const TEST_CONFIG: BackendConfig = {
  storages: [TEST_STORAGE],
  workers: [{ id: 'w-1', name: 'worker', tokenHash: 'dedd02022dba76562722a9463558e4124c82c5e6a09e925e6b11eec9a7042bf7' }],
  updatedAt: 1,
};

export function emptyRows(): SyncRows {
  return {
    Library: [], Item: [], ItemFile: [], ItemImage: [], File: [], TranscodeOutput: [],
    MediaEdit: [], MediaInfo: [], AudioInfo: [], SubtitleInfo: [], Chapter: [], ImageInfo: [],
  };
}

const sha = (n: number): string => n.toString(16).padStart(2, '0').repeat(32);
const uuid = (n: number): string => `11111111-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;

export const T0 = 1_600_000_000_000;

interface Video { id: string; video: object[]; audio?: object[]; subtitles?: object[]; durationMs?: number; bitrateKey?: string | null }
const manifest = (v: Video): string => JSON.stringify({
  jobId: 'job', sourceSha256: 'ignored', durationMs: v.durationMs ?? 60_000, video: v.video, audio: v.audio ?? [],
  subtitles: v.subtitles ?? [], bitrateKey: v.bitrateKey ?? null, files: [],
});
const h264 = (id: string, height: number, bitRate: number, extra: object = {}): object => ({
  id, codec: 'h264', width: Math.round(height * 16 / 9), height, frameRate: 23.976, bitRate, peakBitRate: bitRate - 1,
  key: `v/${id}.mp4`, playlistKey: `v/${id}.m3u8`, ...extra,
});
const aac = (trackIndex: number, language: string | null, isDefault: boolean): object => ({
  trackIndex, codec: 'aac', channels: 2, bitRate: 128_000, language, title: null, isDefault,
  key: `a/${trackIndex}.m4a`, playlistKey: `a/${trackIndex}.m3u8`,
});

/** A small realistic library; `ids` names the items for assertions (and the shas used). */
export function standardRows(): { rows: SyncRows; ids: Record<string, string> } {
  const rows = emptyRows();
  const ids: Record<string, string> = {
    libUnsorted: UNSORTED_LIBRARY_ID, libMovies: uuid(1), libShows: uuid(2), libPhotos: uuid(3), libMusic: uuid(4), libEmpty: uuid(5),
    movie: uuid(10), noOutput: uuid(11), emptyBox: uuid(12), unknownStorage: uuid(13), badManifest: uuid(14), orphan: uuid(15),
    ghostLibrary: uuid(16), show: uuid(20), season: uuid(21), ep1: uuid(22), ep2: uuid(23), song: uuid(30), photo: uuid(40),
    album: uuid(41), albumPhoto: uuid(42), albumMissing: uuid(43), unsorted: uuid(50),
    shaMovie: sha(0xa1), shaEp1: sha(0xa2), shaEp2: sha(0xa3), shaSong: sha(0xa4), shaUnknownStorage: sha(0xa5), shaBad: sha(0xa6),
    shaNoOutput: sha(0xa7), shaUnsorted: sha(0xa8), shaPhoto: sha(0xb1), shaAlbumPhoto: sha(0xb2), shaAlbumMissing: sha(0xb3),
    shaPoster: sha(0xc1), shaBackdrop: sha(0xc2), shaNoInfo: sha(0xc3),
  };

  const library = (id: string, name: string, category: string, sortOrder: number): void => {
    rows.Library.push({ Id: id, Name: name, Category: category, SortOrder: sortOrder });
  };
  library(ids.libUnsorted!, '未分类', 'Video', 0);
  library(ids.libMovies!, '电影', 'Video', 1);
  library(ids.libShows!, '剧集', 'Video', 2);
  library(ids.libPhotos!, '相册', 'Photo', 3);
  library(ids.libMusic!, '音乐', 'Music', 4);
  library(ids.libEmpty!, '空库', 'Video', 5);

  const item = (id: string, libraryId: string, parentId: string | null, kind: string, name: string, extra: Partial<Row> = {}): void => {
    rows.Item.push({
      Id: id, LibraryId: libraryId, ParentId: parentId, Kind: kind, Name: name, SortName: null, SortOrder: 0, Overview: null, Year: null,
      PremiereDate: null, OfficialRating: null, CommunityRating: null, Genres: null, Studios: null, People: null, ProviderIds: null,
      DateCreated: T0, DateModified: T0 + 1000, Number: null, StreamingStorageId: null, ...extra,
    });
  };
  const source = (itemId: string, fileSha: string): void => {
    rows.ItemFile.push({ ItemId: itemId, Role: 'Source', Sha256: fileSha });
  };
  const output = (fileSha: string, outputId: string | null, extra: Partial<Row>, m: string): void => {
    rows.File.push({ Sha256: fileSha, Uid: 'uid-' + fileSha.slice(0, 4), Size: 1000, LastModified: T0, Mime: 'video/mp4', OutputId: outputId });
    if (outputId === null) return;
    rows.TranscodeOutput.push({
      Id: outputId, Sha256: fileSha, JobId: 'job-' + outputId, StorageId: 'st-1', Prefix: `media/job-${outputId}-1/`, Manifest: m,
      CompletedAt: T0 + 5000, Retired: 0, ...extra,
    });
  };

  // Movie in 电影: two renditions (one without codecs), two audio tracks, one subtitle, chapters, edits, images.
  item(ids.movie!, ids.libMovies!, null, 'Video', 'The Movie', {
    SortOrder: 1, Overview: 'A movie.', Year: 2020, PremiereDate: T0 - 86_400_000, OfficialRating: 'PG-13', CommunityRating: 7.5,
    Genres: '["动作","科幻"]', Studios: '["Acme Pictures"]',
    People: '[{"name":"Jane Doe","role":"Hero","type":"Actor"},{"Name":"John Roe","Type":"Director"},{"role":"nameless"}]',
    ProviderIds: '{"Imdb":"tt0000001"}',
  });
  source(ids.movie!, ids.shaMovie!);
  output(ids.shaMovie!, 'o-movie', {}, manifest({
    id: 'movie',
    durationMs: 7_200_000,
    bitrateKey: 'v/bitrate.json',
    video: [
      h264('1080', 1080, 6_000_000, { codecs: 'avc1.640032' }),
      { id: 'hevc', codec: 'h265', width: 3840, height: 2160, frameRate: 24, bitRate: 9_000_000, peakBitRate: 5_000_000, key: 'v/hevc.mp4', playlistKey: 'v/hevc.m3u8' },
    ],
    audio: [aac(1, 'jpn', false), aac(0, 'eng', true)],
    subtitles: [{ trackIndex: 0, format: 'webvtt', language: 'eng', title: 'English', isDefault: false, isForced: false, key: 's/0.vtt' }],
  }));
  rows.Chapter.push(
    { Sha256: ids.shaMovie, ChapterIndex: 7, Start: 600_000, Cover: null, Tags: '{"title":"Second"}' },
    { Sha256: ids.shaMovie, ChapterIndex: 3, Start: 0, Cover: null, Tags: '{"title":"First"}' },
    { Sha256: ids.shaMovie, ChapterIndex: 9, Start: 1_200_000, Cover: null, Tags: null },
  );
  rows.MediaInfo.push({ Sha256: ids.shaMovie, Container: 'matroska', Tags: '{"publisher":"  Probed Pub  ","title":"x"}' });
  rows.MediaEdit.push(
    { Sha256: ids.shaMovie, Stream: 'audio', TrackIndex: 1, Field: 'language', Value: 'ja' },
    { Sha256: ids.shaMovie, Stream: 'audio', TrackIndex: 1, Field: 'default', Value: '1' },
    { Sha256: ids.shaMovie, Stream: 'audio', TrackIndex: 0, Field: 'default', Value: '0' },
    { Sha256: ids.shaMovie, Stream: 'audio', TrackIndex: 0, Field: 'title', Value: '' },
    { Sha256: ids.shaMovie, Stream: 'subtitle', TrackIndex: 0, Field: 'forced', Value: '1' },
    { Sha256: ids.shaMovie, Stream: 'file', TrackIndex: 0, Field: 'title', Value: 'Edited Title' },
    { Sha256: ids.shaMovie, Stream: 'file', TrackIndex: 0, Field: 'source', Value: 'bluray' },
    { Sha256: ids.shaMovie, Stream: 'file', TrackIndex: 0, Field: 'album', Value: 'Some Album' },
    { Sha256: ids.shaMovie, Stream: 'file', TrackIndex: 0, Field: 'comment', Value: '' },
  );
  rows.ImageInfo.push(
    { Sha256: ids.shaPoster, Format: 'png', Width: 600, Height: 900 },
    { Sha256: ids.shaBackdrop, Format: 'webp', Width: 1920, Height: 1080 },
  );
  rows.ItemImage.push(
    { ItemId: ids.movie, Type: 'Primary', Ordinal: 0, Sha256: ids.shaPoster },
    { ItemId: ids.movie, Type: 'Backdrop', Ordinal: 0, Sha256: ids.shaBackdrop },
    { ItemId: ids.movie, Type: 'Thumb', Ordinal: 0, Sha256: ids.shaNoInfo }, // no ImageInfo: skipped
  );

  // Video without a finished output, a stub container, a video on an unknown storage, a bad manifest.
  item(ids.noOutput!, ids.libMovies!, null, 'Video', 'Not transcoded', { SortOrder: 2 });
  source(ids.noOutput!, ids.shaNoOutput!);
  output(ids.shaNoOutput!, null, {}, '');
  item(ids.emptyBox!, ids.libMovies!, null, 'Collection', 'Empty box', { SortOrder: 3 });
  item(ids.unknownStorage!, ids.libMovies!, null, 'Video', 'On unknown storage', { SortOrder: 4 });
  source(ids.unknownStorage!, ids.shaUnknownStorage!);
  output(ids.shaUnknownStorage!, 'o-unknown', { StorageId: 'nope' }, manifest({ id: 'u', video: [h264('720', 720, 2_000_000)] }));
  item(ids.badManifest!, ids.libMovies!, null, 'Video', 'Broken manifest', { SortOrder: 5 });
  source(ids.badManifest!, ids.shaBad!);
  output(ids.shaBad!, 'o-bad', {}, '{not json');
  item(ids.orphan!, ids.libMovies!, uuid(999), 'Video', 'Orphan', { SortOrder: 6 });
  item(ids.ghostLibrary!, uuid(998), null, 'Video', 'Ghost library', {});

  // Series 剧集: show > season > two episodes; the second episode has a legacy (empty) prefix and default storage.
  item(ids.show!, ids.libShows!, null, 'Collection', 'The Show', { Genres: 'not json', Studios: '[1]', ProviderIds: '{"a":1}' });
  item(ids.season!, ids.libShows!, ids.show!, 'Session', 'Season One');
  item(ids.ep2!, ids.libShows!, ids.season!, 'Video', 'Episode Two', { SortOrder: 2, Number: 2, DateCreated: T0 + 20 });
  item(ids.ep1!, ids.libShows!, ids.season!, 'Video', 'Episode One', { SortOrder: 1, Number: 1, DateCreated: T0 + 10 });
  source(ids.ep1!, ids.shaEp1!);
  source(ids.ep2!, ids.shaEp2!);
  output(ids.shaEp1!, 'o-ep1', {}, manifest({ id: 'e1', video: [h264('720', 720, 2_000_000)], audio: [aac(0, 'eng', true)] }));
  output(ids.shaEp2!, 'o-ep2', { Prefix: '', StorageId: '' }, manifest({ id: 'e2', video: [h264('720', 720, 2_000_000)] }));

  // Music.
  item(ids.song!, ids.libMusic!, null, 'Audio', 'A Song');
  source(ids.song!, ids.shaSong!);
  output(ids.shaSong!, 'o-song', {}, JSON.stringify({ durationMs: 180_000, video: [], audio: [aac(0, null, true)], subtitles: [] }));

  // Photos: a picture without poster, and an album with one known and one unknown picture.
  item(ids.photo!, ids.libPhotos!, null, 'Image', 'Holiday', { SortOrder: 1 });
  source(ids.photo!, ids.shaPhoto!);
  item(ids.album!, ids.libPhotos!, null, 'Session', 'Album', { SortOrder: 2 });
  item(ids.albumPhoto!, ids.libPhotos!, ids.album!, 'Image', 'In album', { SortOrder: 1 });
  source(ids.albumPhoto!, ids.shaAlbumPhoto!);
  item(ids.albumMissing!, ids.libPhotos!, ids.album!, 'Image', 'Not uploaded', { SortOrder: 2 });
  source(ids.albumMissing!, ids.shaAlbumMissing!);
  rows.ImageInfo.push(
    { Sha256: ids.shaPhoto, Format: 'jpeg', Width: 4000, Height: 3000 },
    { Sha256: ids.shaAlbumPhoto, Format: 'mjpeg', Width: 1600, Height: 1200 },
  );
  rows.ItemImage.push({ ItemId: ids.albumPhoto, Type: 'Primary', Ordinal: 0, Sha256: ids.shaPoster });

  // 未分类: a video whose output is retired (the File pointer still decides).
  item(ids.unsorted!, ids.libUnsorted!, null, 'Video', 'Loose Video');
  source(ids.unsorted!, ids.shaUnsorted!);
  output(ids.shaUnsorted!, 'o-unsorted', { Retired: 1 }, manifest({ id: 'x', video: [h264('480', 480, 1_000_000)] }));

  return { rows, ids };
}

export async function seed(db: Db, rows: Partial<SyncRows>): Promise<void> {
  await ensureSchema(db);
  const stmts = Object.entries(rows).flatMap(([table, list]) => upsertStatements(table, list ?? []));
  await db.batch(stmts);
}

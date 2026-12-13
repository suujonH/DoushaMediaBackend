// Synced tables, keys and columns.
// MUST be changed together with SyncSchema in DoushaMediaCenter/Sync/SyncContract.cs
// (same table order, same column order; File has no local-only columns).

export const SYNC_SCHEMA_VERSION = 14;

export interface TableDef {
  key: readonly string[];
  columns: readonly string[];
}

export const SYNC_TABLES: Readonly<Record<string, TableDef>> = {
  File: {
    key: ['Sha256'],
    columns: ['Sha256', 'Uid', 'Size', 'LastModified', 'Mime', 'OutputId'],
  },
  MediaInfo: {
    key: ['Sha256'],
    columns: [
      'Sha256', 'Container', 'Duration', 'Codec', 'Profile', 'PixelFormat', 'Width', 'Height',
      'FrameRateNum', 'FrameRateDen', 'IsVariableFrameRate', 'Interlaced', 'ColorTransfer',
      'BitRate', 'Rotation', 'Language', 'Cover', 'DataStreams', 'Tags',
    ],
  },
  AudioInfo: {
    key: ['Sha256', 'TrackIndex'],
    columns: [
      'Sha256', 'TrackIndex', 'Codec', 'Profile', 'SampleRate', 'Channels', 'ChannelLayout',
      'BitRate', 'Duration', 'IsDefault', 'IsForced', 'Language', 'Tags',
    ],
  },
  SubtitleInfo: {
    key: ['Sha256', 'TrackIndex'],
    columns: [
      'Sha256', 'TrackIndex', 'Format', 'IsDefault', 'IsForced', 'IsHearingImpaired',
      'Language', 'Fonts', 'Tags',
    ],
  },
  ImageInfo: {
    key: ['Sha256'],
    columns: [
      'Sha256', 'Format', 'Width', 'Height', 'BitDepth', 'HasAlpha', 'FrameCount',
      'Orientation', 'ColorSpace', 'Tags',
    ],
  },
  Chapter: {
    key: ['Sha256', 'ChapterIndex'],
    columns: ['Sha256', 'ChapterIndex', 'Start', 'Cover', 'Tags'],
  },
  MediaEdit: {
    key: ['Sha256', 'Stream', 'TrackIndex', 'Field'],
    columns: ['Sha256', 'Stream', 'TrackIndex', 'Field', 'Value'],
  },
  Library: {
    key: ['Id'],
    columns: ['Id', 'Name', 'Category', 'SortOrder'],
  },
  Item: {
    key: ['Id'],
    columns: [
      'Id', 'LibraryId', 'ParentId', 'Kind', 'Name', 'SortName', 'SortOrder', 'Overview', 'Year',
      'PremiereDate', 'OfficialRating', 'CommunityRating', 'Genres', 'Studios', 'People',
      'ProviderIds', 'DateCreated', 'DateModified', 'Number', 'StreamingStorageId',
    ],
  },
  ItemFile: {
    key: ['ItemId', 'Role'],
    columns: ['ItemId', 'Role', 'Sha256'],
  },
  ItemImage: {
    key: ['ItemId', 'Type', 'Ordinal'],
    columns: ['ItemId', 'Type', 'Ordinal', 'Sha256'],
  },
  TranscodeOutput: {
    key: ['Id'],
    columns: ['Id', 'Sha256', 'JobId', 'StorageId', 'Prefix', 'Manifest', 'CompletedAt', 'Retired'],
  },
};

export const q = (name: string): string => '"' + name + '"';

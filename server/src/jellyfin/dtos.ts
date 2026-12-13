// Subsets of the Jellyfin DTOs, ported from DoushaMediaBackend Jellyfin/Dtos.cs. Member names are PascalCase like the
// C# classes; null/undefined members are dropped on output (jellyfinJson). Members that are non-nullable in C#
// (the ones the Kotlin/Swift SDKs require) are required here and are created by the factories below.

export interface QueryResult<T> {
  Items: T[];
  TotalRecordCount: number;
  StartIndex: number;
}

export interface UserItemDataDto {
  PlayedPercentage?: number | null;
  UnplayedItemCount?: number | null;
  PlaybackPositionTicks: number;
  PlayCount: number;
  IsFavorite: boolean;
  LastPlayedDate?: string | null;
  Played: boolean;
  Key: string;
  ItemId: string;
}

export interface NameGuidPair { Name: string; Id: string }

export interface BaseItemPerson { Name: string; Id: string; Role?: string | null; Type?: string | null }

export interface ChapterInfoDto {
  StartPositionTicks: number;
  Name?: string | null;
  ImageTag?: string | null;
  ImageDateModified: string;
}

export interface MediaStreamDto {
  Codec?: string | null;
  CodecTag?: string | null;
  Language?: string | null;
  Title?: string | null;
  DisplayTitle?: string | null;
  IsInterlaced: boolean;
  BitRate?: number | null;
  Channels?: number | null;
  ChannelLayout?: string | null;
  SampleRate?: number | null;
  IsDefault: boolean;
  IsForced: boolean;
  IsHearingImpaired: boolean;
  IsOriginal: boolean;
  Height?: number | null;
  Width?: number | null;
  AverageFrameRate?: number | null;
  RealFrameRate?: number | null;
  Profile?: string | null;
  Type: string;
  AspectRatio?: string | null;
  Index: number;
  IsExternal: boolean;
  DeliveryMethod?: string | null;
  DeliveryUrl?: string | null;
  IsExternalUrl?: boolean | null;
  IsTextSubtitleStream: boolean;
  SupportsExternalStream: boolean;
  Path?: string | null;
  VideoRange?: string | null;
  VideoRangeType?: string | null;
  LocalizedDefault?: string | null;
  LocalizedExternal?: string | null;
}

export interface MediaSourceInfo {
  Protocol: string;
  Id: string;
  Path?: string | null;
  Type: string;
  Container?: string | null;
  Size?: number | null;
  Name?: string | null;
  IsRemote: boolean;
  ETag?: string | null;
  RunTimeTicks?: number | null;
  ReadAtNativeFramerate: boolean;
  IgnoreDts: boolean;
  IgnoreIndex: boolean;
  GenPtsInput: boolean;
  SupportsTranscoding: boolean;
  SupportsDirectStream: boolean;
  SupportsDirectPlay: boolean;
  IsInfiniteStream: boolean;
  RequiresOpening: boolean;
  RequiresClosing: boolean;
  RequiresLooping: boolean;
  SupportsProbing: boolean;
  VideoType?: string | null;
  MediaStreams: MediaStreamDto[];
  MediaAttachments: object[];
  Formats: string[];
  Bitrate?: number | null;
  RequiredHttpHeaders: Record<string, string>;
  TranscodingUrl?: string | null;
  TranscodingSubProtocol: string;
  TranscodingContainer?: string | null;
  DefaultAudioStreamIndex?: number | null;
  DefaultSubtitleStreamIndex?: number | null;
  HasSegments: boolean;
}

export interface BaseItemDto {
  Name: string;
  OriginalTitle?: string | null;
  ServerId: string;
  Id: string;
  Etag?: string | null;
  DateCreated?: string | null;
  SortName?: string | null;
  PremiereDate?: string | null;
  OfficialRating?: string | null;
  CommunityRating?: number | null;
  RunTimeTicks?: number | null;
  ProductionYear?: number | null;
  IndexNumber?: number | null;
  ParentIndexNumber?: number | null;
  IsFolder?: boolean | null;
  ParentId?: string | null;
  Type: string;
  CollectionType?: string | null;
  Overview?: string | null;
  Genres?: string[] | null;
  GenreItems?: NameGuidPair[] | null;
  Studios?: NameGuidPair[] | null;
  People?: BaseItemPerson[] | null;
  ProviderIds?: Record<string, string> | null;
  Tags?: string[] | null;
  Path?: string | null;
  Container?: string | null;
  LocationType?: string | null;
  MediaType?: string | null;
  ChildCount?: number | null;
  RecursiveItemCount?: number | null;
  UserData?: UserItemDataDto | null;
  SeriesName?: string | null;
  SeriesId?: string | null;
  SeasonId?: string | null;
  SeasonName?: string | null;
  SeriesPrimaryImageTag?: string | null;
  DisplayPreferencesId?: string | null;
  PlayAccess?: string | null;
  /** Values are image shas (the catalog's image ids). */
  ImageTags?: Record<string, string> | null;
  BackdropImageTags?: string[] | null;
  ParentBackdropImageTags?: string[] | null;
  ParentBackdropItemId?: string | null;
  ParentThumbItemId?: string | null;
  ParentThumbImageTag?: string | null;
  ParentPrimaryImageItemId?: string | null;
  ParentPrimaryImageTag?: string | null;
  PrimaryImageAspectRatio?: number | null;
  Chapters?: ChapterInfoDto[] | null;
  MediaSources?: MediaSourceInfo[] | null;
  MediaStreams?: MediaStreamDto[] | null;
  VideoType?: string | null;
  Width?: number | null;
  Height?: number | null;
  HasSubtitles?: boolean | null;
  LocalTrailerCount?: number | null;
  CanDelete?: boolean | null;
  CanDownload?: boolean | null;
  IsHD?: boolean | null;
  LockedFields?: string[] | null;
  EnableMediaSourceDisplay?: boolean | null;
  Status?: string | null;
  Artists?: string[] | null;
  Album?: string | null;
}

export interface PlaybackInfoResponse {
  MediaSources: MediaSourceInfo[];
  PlaySessionId?: string | null;
  ErrorCode?: string | null;
}

export interface UserConfigurationDto {
  AudioLanguagePreference?: string | null;
  PlayDefaultAudioTrack: boolean;
  SubtitleLanguagePreference?: string | null;
  DisplayMissingEpisodes: boolean;
  GroupedFolders: string[];
  SubtitleMode: string;
  DisplayCollectionsView: boolean;
  EnableLocalPassword: boolean;
  OrderedViews: string[];
  LatestItemsExcludes: string[];
  MyMediaExcludes: string[];
  HidePlayedInLatest: boolean;
  RememberAudioSelections: boolean;
  RememberSubtitleSelections: boolean;
  EnableNextEpisodeAutoPlay: boolean;
}

export interface UserPolicyDto {
  IsAdministrator: boolean;
  IsHidden: boolean;
  EnableCollectionManagement: boolean;
  EnableSubtitleManagement: boolean;
  EnableLyricManagement: boolean;
  IsDisabled: boolean;
  BlockedTags: string[];
  AllowedTags: string[];
  EnableUserPreferenceAccess: boolean;
  AccessSchedules: object[];
  BlockUnratedItems: string[];
  EnableRemoteControlOfOtherUsers: boolean;
  EnableSharedDeviceControl: boolean;
  EnableRemoteAccess: boolean;
  EnableLiveTvManagement: boolean;
  EnableLiveTvAccess: boolean;
  EnableMediaPlayback: boolean;
  EnableAudioPlaybackTranscoding: boolean;
  EnableVideoPlaybackTranscoding: boolean;
  EnablePlaybackRemuxing: boolean;
  ForceRemoteSourceTranscoding: boolean;
  EnableContentDeletion: boolean;
  EnableContentDeletionFromFolders: string[];
  EnableContentDownloading: boolean;
  EnableSyncTranscoding: boolean;
  EnableMediaConversion: boolean;
  EnabledDevices: string[];
  EnableAllDevices: boolean;
  EnabledChannels: string[];
  EnableAllChannels: boolean;
  EnabledFolders: string[];
  EnableAllFolders: boolean;
  InvalidLoginAttemptCount: number;
  LoginAttemptsBeforeLockout: number;
  MaxActiveSessions: number;
  EnablePublicSharing: boolean;
  BlockedMediaFolders: string[];
  BlockedChannels: string[];
  RemoteClientBitrateLimit: number;
  AuthenticationProviderId: string;
  PasswordResetProviderId: string;
  SyncPlayAccess: string;
}

export interface UserDto {
  Name: string;
  ServerId: string;
  ServerName?: string | null;
  Id: string;
  PrimaryImageTag?: string | null;
  HasPassword: boolean;
  HasConfiguredPassword: boolean;
  HasConfiguredEasyPassword: boolean;
  EnableAutoLogin: boolean;
  LastLoginDate?: string | null;
  LastActivityDate?: string | null;
  Configuration: UserConfigurationDto;
  Policy: UserPolicyDto;
}

export interface SessionInfoDto {
  Id: string;
  UserId: string;
  UserName?: string | null;
  Client?: string | null;
  LastActivityDate: string;
  LastPlaybackCheckIn: string;
  DeviceName?: string | null;
  DeviceId?: string | null;
  ApplicationVersion?: string | null;
  IsActive: boolean;
  SupportsMediaControl: boolean;
  SupportsRemoteControl: boolean;
  HasCustomDeviceName: boolean;
  ServerId?: string | null;
  PlayableMediaTypes: string[];
  SupportedCommands: string[];
  AdditionalUsers: object[];
  NowPlayingQueue: object[];
  NowPlayingQueueFullItems: object[];
}

export interface AuthenticationResult {
  User: UserDto;
  SessionInfo: SessionInfoDto;
  AccessToken: string;
  ServerId: string;
}

// ---- Factories carrying the C# property initializers ----

export function userItemData(init: Partial<UserItemDataDto> & Pick<UserItemDataDto, 'Key' | 'ItemId'>): UserItemDataDto {
  return { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: false, Played: false, ...init };
}

export function mediaStream(init: Partial<MediaStreamDto> & Pick<MediaStreamDto, 'Type' | 'Index'>): MediaStreamDto {
  return {
    IsInterlaced: false, IsDefault: false, IsForced: false, IsHearingImpaired: false, IsOriginal: false,
    IsExternal: false, IsTextSubtitleStream: false, SupportsExternalStream: false, ...init,
  };
}

export function mediaSource(init: Partial<MediaSourceInfo> & Pick<MediaSourceInfo, 'Id' | 'MediaStreams'>): MediaSourceInfo {
  return {
    Protocol: 'Http', Type: 'Default', IsRemote: false, ReadAtNativeFramerate: false, IgnoreDts: false, IgnoreIndex: false,
    GenPtsInput: false, SupportsTranscoding: true, SupportsDirectStream: false, SupportsDirectPlay: false,
    IsInfiniteStream: false, RequiresOpening: false, RequiresClosing: false, RequiresLooping: false, SupportsProbing: false,
    VideoType: 'VideoFile', MediaAttachments: [], Formats: [], RequiredHttpHeaders: {}, TranscodingSubProtocol: 'hls',
    HasSegments: false, ...init,
  };
}

export function userConfiguration(): UserConfigurationDto {
  return {
    PlayDefaultAudioTrack: true, SubtitleLanguagePreference: '', DisplayMissingEpisodes: false, GroupedFolders: [],
    SubtitleMode: 'Default', DisplayCollectionsView: false, EnableLocalPassword: false, OrderedViews: [],
    LatestItemsExcludes: [], MyMediaExcludes: [], HidePlayedInLatest: true, RememberAudioSelections: true,
    RememberSubtitleSelections: true, EnableNextEpisodeAutoPlay: true,
  };
}

export function userPolicy(init: Partial<UserPolicyDto> = {}): UserPolicyDto {
  return {
    IsAdministrator: false, IsHidden: false, EnableCollectionManagement: false, EnableSubtitleManagement: false,
    EnableLyricManagement: false, IsDisabled: false, BlockedTags: [], AllowedTags: [], EnableUserPreferenceAccess: true,
    AccessSchedules: [], BlockUnratedItems: [], EnableRemoteControlOfOtherUsers: false, EnableSharedDeviceControl: false,
    EnableRemoteAccess: true, EnableLiveTvManagement: false, EnableLiveTvAccess: false, EnableMediaPlayback: true,
    EnableAudioPlaybackTranscoding: true, EnableVideoPlaybackTranscoding: true, EnablePlaybackRemuxing: true,
    ForceRemoteSourceTranscoding: false, EnableContentDeletion: false, EnableContentDeletionFromFolders: [],
    EnableContentDownloading: false, EnableSyncTranscoding: false, EnableMediaConversion: false, EnabledDevices: [],
    EnableAllDevices: true, EnabledChannels: [], EnableAllChannels: true, EnabledFolders: [], EnableAllFolders: true,
    InvalidLoginAttemptCount: 0, LoginAttemptsBeforeLockout: -1, MaxActiveSessions: 0, EnablePublicSharing: false,
    BlockedMediaFolders: [], BlockedChannels: [], RemoteClientBitrateLimit: 0,
    AuthenticationProviderId: 'Jellyfin.Server.Implementations.Users.DefaultAuthenticationProvider',
    PasswordResetProviderId: 'Jellyfin.Server.Implementations.Users.DefaultPasswordResetProvider',
    SyncPlayAccess: 'None', ...init,
  };
}

export function sessionInfo(init: Partial<SessionInfoDto> & Pick<SessionInfoDto, 'Id' | 'UserId' | 'LastActivityDate' | 'LastPlaybackCheckIn'>): SessionInfoDto {
  return {
    IsActive: true, SupportsMediaControl: false, SupportsRemoteControl: false, HasCustomDeviceName: false,
    PlayableMediaTypes: ['Audio', 'Video'], SupportedCommands: [], AdditionalUsers: [], NowPlayingQueue: [],
    NowPlayingQueueFullItems: [], ...init,
  };
}

export function userDto(init: Partial<UserDto> & Pick<UserDto, 'Name' | 'ServerId' | 'Id'>): UserDto {
  return {
    HasPassword: false, HasConfiguredPassword: false, HasConfiguredEasyPassword: false, EnableAutoLogin: false,
    Configuration: userConfiguration(), Policy: userPolicy(), ...init,
  };
}

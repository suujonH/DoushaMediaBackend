namespace DoushaMediaBackend.Jellyfin;

// Subsets of the Jellyfin DTOs. Non-nullable members are the ones the Kotlin/Swift SDKs require.
#pragma warning disable CA1819 // arrays in DTOs

public sealed class QueryResult<T>
{
    public required IReadOnlyList<T> Items { get; init; }
    public int TotalRecordCount { get; init; }
    public int StartIndex { get; init; }
}

public sealed class UserItemDataDto
{
    public double? PlayedPercentage { get; set; }
    public int? UnplayedItemCount { get; set; }
    public long PlaybackPositionTicks { get; set; }
    public int PlayCount { get; set; }
    public bool IsFavorite { get; set; }
    public DateTime? LastPlayedDate { get; set; }
    public bool Played { get; set; }
    public required string Key { get; set; }
    public required string ItemId { get; set; }
}

public sealed class NameGuidPair
{
    public required string Name { get; init; }
    public required string Id { get; init; }
}

public sealed class BaseItemPerson
{
    public required string Name { get; init; }
    public required string Id { get; init; }
    public string? Role { get; init; }
    public string? Type { get; init; }
}

public sealed class ChapterInfoDto
{
    public long StartPositionTicks { get; init; }
    public string? Name { get; init; }
    public string? ImageTag { get; init; }
    public DateTime ImageDateModified { get; init; }
}

public sealed class TrickplayInfoDto
{
    public int Width { get; init; }
    public int Height { get; init; }
    public int TileWidth { get; init; }
    public int TileHeight { get; init; }
    public int ThumbnailCount { get; init; }
    public int Interval { get; init; }
    public int Bandwidth { get; init; }
}

public sealed class BaseItemDto
{
    public required string Name { get; set; }
    public string? OriginalTitle { get; set; }
    public required string ServerId { get; set; }
    public required string Id { get; set; }
    public string? Etag { get; set; }
    public DateTime? DateCreated { get; set; }
    public string? SortName { get; set; }
    public DateTime? PremiereDate { get; set; }
    public string? OfficialRating { get; set; }
    public float? CommunityRating { get; set; }
    public long? RunTimeTicks { get; set; }
    public int? ProductionYear { get; set; }
    public int? IndexNumber { get; set; }
    public int? ParentIndexNumber { get; set; }
    public bool? IsFolder { get; set; }
    public string? ParentId { get; set; }
    public required string Type { get; set; }
    public string? CollectionType { get; set; }
    public string? Overview { get; set; }
    public string[]? Genres { get; set; }
    public NameGuidPair[]? GenreItems { get; set; }
    public NameGuidPair[]? Studios { get; set; }
    public BaseItemPerson[]? People { get; set; }
    public Dictionary<string, string>? ProviderIds { get; set; }
    public string[]? Tags { get; set; }
    public string? Path { get; set; }
    public string? Container { get; set; }
    public string? LocationType { get; set; }
    public string? MediaType { get; set; }
    public int? ChildCount { get; set; }
    public int? RecursiveItemCount { get; set; }
    public UserItemDataDto? UserData { get; set; }
    public string? SeriesName { get; set; }
    public string? SeriesId { get; set; }
    public string? SeasonId { get; set; }
    public string? SeasonName { get; set; }
    public string? SeriesPrimaryImageTag { get; set; }
    public string? DisplayPreferencesId { get; set; }
    public string? PlayAccess { get; set; }
    public Dictionary<string, string>? ImageTags { get; set; }
    public string[]? BackdropImageTags { get; set; }
    public string[]? ParentBackdropImageTags { get; set; }
    public string? ParentBackdropItemId { get; set; }
    public string? ParentThumbItemId { get; set; }
    public string? ParentThumbImageTag { get; set; }
    public string? ParentPrimaryImageItemId { get; set; }
    public string? ParentPrimaryImageTag { get; set; }
    public double? PrimaryImageAspectRatio { get; set; }
    public Dictionary<string, Dictionary<string, string>>? ImageBlurHashes { get; set; }
    public ChapterInfoDto[]? Chapters { get; set; }
    public Dictionary<string, Dictionary<string, TrickplayInfoDto>>? Trickplay { get; set; }
    public MediaSourceInfo[]? MediaSources { get; set; }
    public MediaStreamDto[]? MediaStreams { get; set; }
    public string? VideoType { get; set; }
    public int? Width { get; set; }
    public int? Height { get; set; }
    public bool? HasSubtitles { get; set; }
    public int? LocalTrailerCount { get; set; }
    public bool? CanDelete { get; set; }
    public bool? CanDownload { get; set; }
    public bool? IsHD { get; set; }
    public string[]? LockedFields { get; set; }
    public bool? EnableMediaSourceDisplay { get; set; }
    public string? Status { get; set; }
    public string[]? Artists { get; set; }
    public string? Album { get; set; }
}

public sealed class MediaStreamDto
{
    public string? Codec { get; set; }
    public string? CodecTag { get; set; }
    public string? Language { get; set; }
    public string? Title { get; set; }
    public string? DisplayTitle { get; set; }
    public bool IsInterlaced { get; set; }
    public long? BitRate { get; set; }
    public int? Channels { get; set; }
    public string? ChannelLayout { get; set; }
    public int? SampleRate { get; set; }
    public bool IsDefault { get; set; }
    public bool IsForced { get; set; }
    public bool IsHearingImpaired { get; set; }
    public bool IsOriginal { get; set; }
    public int? Height { get; set; }
    public int? Width { get; set; }
    public float? AverageFrameRate { get; set; }
    public float? RealFrameRate { get; set; }
    public string? Profile { get; set; }
    public required string Type { get; set; }
    public string? AspectRatio { get; set; }
    public int Index { get; set; }
    public bool IsExternal { get; set; }
    public string? DeliveryMethod { get; set; }
    public string? DeliveryUrl { get; set; }
    public bool? IsExternalUrl { get; set; }
    public bool IsTextSubtitleStream { get; set; }
    public bool SupportsExternalStream { get; set; }
    public string? Path { get; set; }
    public string? VideoRange { get; set; }
    public string? VideoRangeType { get; set; }
    public string? LocalizedDefault { get; set; }
    public string? LocalizedExternal { get; set; }
}

public sealed class MediaSourceInfo
{
    public string Protocol { get; set; } = "Http";
    public required string Id { get; set; }
    public string? Path { get; set; }
    public string Type { get; set; } = "Default";
    public string? Container { get; set; }
    public long? Size { get; set; }
    public string? Name { get; set; }
    public bool IsRemote { get; set; }
    public string? ETag { get; set; }
    public long? RunTimeTicks { get; set; }
    public bool ReadAtNativeFramerate { get; set; }
    public bool IgnoreDts { get; set; }
    public bool IgnoreIndex { get; set; }
    public bool GenPtsInput { get; set; }
    public bool SupportsTranscoding { get; set; } = true;
    public bool SupportsDirectStream { get; set; }
    public bool SupportsDirectPlay { get; set; }
    public bool IsInfiniteStream { get; set; }
    public bool RequiresOpening { get; set; }
    public bool RequiresClosing { get; set; }
    public bool RequiresLooping { get; set; }
    public bool SupportsProbing { get; set; }
    public string? VideoType { get; set; } = "VideoFile";
    public required MediaStreamDto[] MediaStreams { get; set; }
    public object[] MediaAttachments { get; set; } = [];
    public string[] Formats { get; set; } = [];
    public long? Bitrate { get; set; }
    public Dictionary<string, string> RequiredHttpHeaders { get; set; } = [];
    public string? TranscodingUrl { get; set; }
    public string TranscodingSubProtocol { get; set; } = "hls";
    public string? TranscodingContainer { get; set; }
    public int? DefaultAudioStreamIndex { get; set; }
    public int? DefaultSubtitleStreamIndex { get; set; }
    public bool HasSegments { get; set; }
}

public sealed class PlaybackInfoResponse
{
    public required MediaSourceInfo[] MediaSources { get; init; }
    public string? PlaySessionId { get; init; }
    public string? ErrorCode { get; init; }
}

public sealed class UserConfigurationDto
{
    public string? AudioLanguagePreference { get; set; }
    public bool PlayDefaultAudioTrack { get; set; } = true;
    public string? SubtitleLanguagePreference { get; set; } = "";
    public bool DisplayMissingEpisodes { get; set; }
    public string[] GroupedFolders { get; set; } = [];
    public string SubtitleMode { get; set; } = "Default";
    public bool DisplayCollectionsView { get; set; }
    public bool EnableLocalPassword { get; set; }
    public string[] OrderedViews { get; set; } = [];
    public string[] LatestItemsExcludes { get; set; } = [];
    public string[] MyMediaExcludes { get; set; } = [];
    public bool HidePlayedInLatest { get; set; } = true;
    public bool RememberAudioSelections { get; set; } = true;
    public bool RememberSubtitleSelections { get; set; } = true;
    public bool EnableNextEpisodeAutoPlay { get; set; } = true;
}

public sealed class UserPolicyDto
{
    public bool IsAdministrator { get; set; }
    public bool IsHidden { get; set; }
    public bool EnableCollectionManagement { get; set; }
    public bool EnableSubtitleManagement { get; set; }
    public bool EnableLyricManagement { get; set; }
    public bool IsDisabled { get; set; }
    public string[] BlockedTags { get; set; } = [];
    public string[] AllowedTags { get; set; } = [];
    public bool EnableUserPreferenceAccess { get; set; } = true;
    public object[] AccessSchedules { get; set; } = [];
    public string[] BlockUnratedItems { get; set; } = [];
    public bool EnableRemoteControlOfOtherUsers { get; set; }
    public bool EnableSharedDeviceControl { get; set; }
    public bool EnableRemoteAccess { get; set; } = true;
    public bool EnableLiveTvManagement { get; set; }
    public bool EnableLiveTvAccess { get; set; }
    public bool EnableMediaPlayback { get; set; } = true;
    public bool EnableAudioPlaybackTranscoding { get; set; } = true;
    public bool EnableVideoPlaybackTranscoding { get; set; } = true;
    public bool EnablePlaybackRemuxing { get; set; } = true;
    public bool ForceRemoteSourceTranscoding { get; set; }
    public bool EnableContentDeletion { get; set; }
    public string[] EnableContentDeletionFromFolders { get; set; } = [];
    public bool EnableContentDownloading { get; set; }
    public bool EnableSyncTranscoding { get; set; }
    public bool EnableMediaConversion { get; set; }
    public string[] EnabledDevices { get; set; } = [];
    public bool EnableAllDevices { get; set; } = true;
    public string[] EnabledChannels { get; set; } = [];
    public bool EnableAllChannels { get; set; } = true;
    public string[] EnabledFolders { get; set; } = [];
    public bool EnableAllFolders { get; set; } = true;
    public int InvalidLoginAttemptCount { get; set; }
    public int LoginAttemptsBeforeLockout { get; set; } = -1;
    public int MaxActiveSessions { get; set; }
    public bool EnablePublicSharing { get; set; }
    public string[] BlockedMediaFolders { get; set; } = [];
    public string[] BlockedChannels { get; set; } = [];
    public int RemoteClientBitrateLimit { get; set; }
    public string AuthenticationProviderId { get; set; } = "Jellyfin.Server.Implementations.Users.DefaultAuthenticationProvider";
    public string PasswordResetProviderId { get; set; } = "Jellyfin.Server.Implementations.Users.DefaultPasswordResetProvider";
    public string SyncPlayAccess { get; set; } = "None";
}

public sealed class UserDto
{
    public required string Name { get; init; }
    public required string ServerId { get; init; }
    public string? ServerName { get; init; }
    public required string Id { get; init; }
    public string? PrimaryImageTag { get; init; }
    public bool HasPassword { get; init; }
    public bool HasConfiguredPassword { get; init; }
    public bool HasConfiguredEasyPassword { get; init; }
    public bool EnableAutoLogin { get; init; }
    public DateTime? LastLoginDate { get; init; }
    public DateTime? LastActivityDate { get; init; }
    public UserConfigurationDto Configuration { get; init; } = new();
    public UserPolicyDto Policy { get; init; } = new();
}

public sealed class SessionInfoDto
{
    public required string Id { get; init; }
    public required string UserId { get; init; }
    public string? UserName { get; init; }
    public string? Client { get; init; }
    public DateTime LastActivityDate { get; init; }
    public DateTime LastPlaybackCheckIn { get; init; }
    public string? DeviceName { get; init; }
    public string? DeviceId { get; init; }
    public string? ApplicationVersion { get; init; }
    public bool IsActive { get; init; } = true;
    public bool SupportsMediaControl { get; init; }
    public bool SupportsRemoteControl { get; init; }
    public bool HasCustomDeviceName { get; init; }
    public string? ServerId { get; init; }
    public string[] PlayableMediaTypes { get; init; } = ["Audio", "Video"];
    public string[] SupportedCommands { get; init; } = [];
    public object[] AdditionalUsers { get; init; } = [];
    public object[] NowPlayingQueue { get; init; } = [];
    public object[] NowPlayingQueueFullItems { get; init; } = [];
}

public sealed class AuthenticationResult
{
    public required UserDto User { get; init; }
    public required SessionInfoDto SessionInfo { get; init; }
    public required string AccessToken { get; init; }
    public required string ServerId { get; init; }
}

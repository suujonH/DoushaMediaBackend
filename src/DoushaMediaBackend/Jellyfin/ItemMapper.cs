using System.Security.Cryptography;
using System.Text;
using DoushaMediaBackend.Catalog;
using DoushaMediaBackend.Playback;
using DoushaMediaBackend.State;

namespace DoushaMediaBackend.Jellyfin;

public static class Ids
{
    public static string N(Guid id) => id.ToString("N");

    public static Guid? Parse(string? value) => Guid.TryParse(value, out var g) ? g : null;

    /// <summary>Deterministic id for names (genres, studios, people) so clients get stable ids.</summary>
    public static string ForName(string kind, string name) =>
        new Guid(MD5.HashData(Encoding.UTF8.GetBytes(kind + ":" + name.ToLowerInvariant()))).ToString("N");
}

/// <summary>Per-request view: the catalog snapshot plus the user's play state.</summary>
public sealed class UserView
{
    public UserView(CatalogSnapshot catalog, Guid userId, Dictionary<Guid, UserItemData> data, string serverId)
    {
        Catalog = catalog;
        UserId = userId;
        Data = data;
        ServerId = serverId;
    }

    public CatalogSnapshot Catalog { get; }
    public Guid UserId { get; }
    public Dictionary<Guid, UserItemData> Data { get; }
    public string ServerId { get; }

    public UserItemData? DataOf(Guid id) => Data.GetValueOrDefault(id);

    public bool IsPlayed(CatalogItem item)
    {
        if (!item.IsFolder)
        {
            return DataOf(item.Id)?.Played == true;
        }

        var playable = PlayableDescendants(item).ToList();
        return playable.Count > 0 && playable.All(p => DataOf(p.Id)?.Played == true);
    }

    public bool IsFavorite(CatalogItem item) => DataOf(item.Id)?.IsFavorite == true;

    public bool IsResumable(CatalogItem item) => DataOf(item.Id) is { PlaybackPositionTicks: > 0, Played: false };

    public static IEnumerable<CatalogItem> PlayableDescendants(CatalogItem item) =>
        item.Descendants().Where(d => !d.HiddenFromJellyfin && d.Media is not null);
}

public static class ItemMapper
{
    public static DateTime FromMs(long ms) => DateTimeOffset.FromUnixTimeMilliseconds(ms).UtcDateTime;

    public static string? MediaTypeOf(CatalogItem item) => item.JellyfinType switch
    {
        "Movie" or "Episode" or "Video" => "Video",
        "Audio" => "Audio",
        "Photo" => "Photo",
        _ => null,
    };

    public static BaseItemDto Library(CatalogLibrary lib, UserView view)
    {
        var all = view.Catalog.Items.Values.Where(i => i.Library == lib && !i.HiddenFromJellyfin);
        return new BaseItemDto
        {
            Name = lib.Name,
            ServerId = view.ServerId,
            Id = Ids.N(lib.Id),
            Etag = view.Catalog.Version,
            DateCreated = lib.DateCreated.UtcDateTime,
            SortName = lib.Name,
            Type = "CollectionFolder",
            CollectionType = lib.CollectionType,
            IsFolder = true,
            ChildCount = lib.RootItems.Count(i => !i.HiddenFromJellyfin),
            RecursiveItemCount = all.Count(),
            DisplayPreferencesId = Ids.N(lib.Id),
            PlayAccess = "Full",
            LocationType = "FileSystem",
            Path = "/" + lib.Name,
            ImageTags = [],
            BackdropImageTags = [],
            LockedFields = [],
            EnableMediaSourceDisplay = true,
            CanDelete = false,
            CanDownload = false,
            UserData = new UserItemDataDto { Key = Ids.N(lib.Id), ItemId = Ids.N(lib.Id) },
        };
    }

    public static BaseItemDto Item(CatalogItem item, UserView view, IReadOnlySet<string>? fields = null)
    {
        var catalog = view.Catalog;
        var dto = new BaseItemDto
        {
            Name = item.Name,
            ServerId = view.ServerId,
            Id = Ids.N(item.Id),
            Etag = item.DateModified.ToString(System.Globalization.CultureInfo.InvariantCulture),
            DateCreated = FromMs(item.DateCreated),
            SortName = item.EffectiveSortName,
            PremiereDate = item.PremiereDate is { } p ? FromMs(p) : null,
            OfficialRating = item.OfficialRating,
            CommunityRating = item.CommunityRating is { } r ? (float)r : null,
            ProductionYear = item.Year ?? (item.PremiereDate is { } py ? FromMs(py).Year : null),
            IndexNumber = item.IndexNumber,
            ParentIndexNumber = item.ParentIndexNumber,
            IsFolder = item.IsFolder,
            ParentId = Ids.N(item.Parent?.Id ?? item.LibraryId),
            Type = item.JellyfinType,
            CollectionType = item.JellyfinType == "BoxSet" ? "boxsets" : null,
            MediaType = MediaTypeOf(item),
            LocationType = "FileSystem",
            PlayAccess = "Full",
            DisplayPreferencesId = Ids.N(item.Id),
            CanDelete = false,
            CanDownload = false,
            LocalTrailerCount = 0,
            LockedFields = [],
            EnableMediaSourceDisplay = true,
            Tags = [],
        };

        bool Want(string field) => fields is null || fields.Contains(field);

        {
            dto.Overview = item.Overview;
            dto.Genres = item.Genres;
            dto.GenreItems = item.Genres.Select(g => new NameGuidPair { Name = g, Id = Ids.ForName("genre", g) }).ToArray();
            dto.Studios = item.Studios.Select(s => new NameGuidPair { Name = s, Id = Ids.ForName("studio", s) }).ToArray();
            dto.People = item.People.Select(p => new BaseItemPerson { Name = p.Name, Id = Ids.ForName("person", p.Name), Role = p.Role, Type = p.Type ?? "Actor" }).ToArray();
            dto.ProviderIds = item.ProviderIds;
        }

        if (item.IsFolder)
        {
            var visible = item.VisibleChildren.ToList();
            dto.ChildCount = visible.Count;
            dto.RecursiveItemCount = item.Descendants().Count(d => !d.HiddenFromJellyfin && !d.IsFolder);
            if (item.JellyfinType == "Series")
            {
                dto.Status = "Ended";
            }
        }

        // Images
        var tags = new Dictionary<string, string>();
        foreach (var group in item.Images.Where(i => !i.Type.Equals("Backdrop", StringComparison.OrdinalIgnoreCase)).GroupBy(i => i.Type, StringComparer.OrdinalIgnoreCase))
        {
            tags[Normalize(group.Key)] = group.OrderBy(i => i.Ordinal).First().ImageId;
        }

        dto.ImageTags = tags;
        dto.BackdropImageTags = item.Images.Where(i => i.Type.Equals("Backdrop", StringComparison.OrdinalIgnoreCase)).OrderBy(i => i.Ordinal).Select(i => i.ImageId).ToArray();
        if (tags.TryGetValue("Primary", out var primary) && catalog.Images.TryGetValue(primary, out var img) && img.Height > 0)
        {
            dto.PrimaryImageAspectRatio = (double)img.Width / img.Height;
        }

        // Series / season context for seasons and episodes.
        var series = item.Series;
        if (series is not null)
        {
            dto.SeriesId = Ids.N(series.Id);
            dto.SeriesName = series.Name;
            dto.SeriesPrimaryImageTag = series.ImageId("Primary");
            if (item.Season is { } season)
            {
                dto.SeasonId = Ids.N(season.Id);
                dto.SeasonName = season.Name;
            }

            var backdrops = series.Images.Where(i => i.Type.Equals("Backdrop", StringComparison.OrdinalIgnoreCase)).Select(i => i.ImageId).ToArray();
            if (backdrops.Length > 0)
            {
                dto.ParentBackdropItemId = Ids.N(series.Id);
                dto.ParentBackdropImageTags = backdrops;
            }

            if (series.ImageId("Thumb") is { } thumb)
            {
                dto.ParentThumbItemId = Ids.N(series.Id);
                dto.ParentThumbImageTag = thumb;
            }

            var parentWithPrimary = item.Season?.ImageId("Primary") is not null ? item.Season : series;
            if (parentWithPrimary?.ImageId("Primary") is { } pp)
            {
                dto.ParentPrimaryImageItemId = Ids.N(parentWithPrimary.Id);
                dto.ParentPrimaryImageTag = pp;
            }
        }

        if (item.Media is { } media)
        {
            dto.RunTimeTicks = media.RunTimeTicks;
            dto.Container = "mp4";
            dto.VideoType = media.Video.Count > 0 ? "VideoFile" : null;
            var top = media.Video.OrderByDescending(v => v.Height).ThenByDescending(v => v.BitRate).FirstOrDefault();
            if (top is not null)
            {
                dto.Width = top.Width;
                dto.Height = top.Height;
                dto.IsHD = top.Height >= 720;
            }

            dto.HasSubtitles = media.Subtitles.Count > 0;
            if (Want("MediaSources") || Want("MediaStreams"))
            {
                var streams = MediaStreams(item, null, null);
                dto.MediaStreams = streams;
                dto.MediaSources = [MediaSource(item, streams, null)];
            }

            if (Want("Chapters"))
            {
                dto.Chapters = media.Chapters.Select(c => new ChapterInfoDto
                {
                    StartPositionTicks = c.StartMs * 10_000,
                    Name = c.Name,
                    ImageTag = c.ImageId,
                    ImageDateModified = FromMs(item.DateModified),
                }).ToArray();
            }

            if (Want("Trickplay"))
            {
                dto.Trickplay = Trickplay(item, catalog);
            }

            if (item.JellyfinType == "Audio")
            {
                dto.Album = item.Parent?.Name;
                dto.Artists = item.People.Where(p => p.Type is null or "Artist" or "AlbumArtist").Select(p => p.Name).ToArray();
            }
        }

        dto.UserData = UserData(item, view);
        return dto;
    }

    private static string Normalize(string type) => type.ToLowerInvariant() switch
    {
        "primary" => "Primary",
        "thumb" => "Thumb",
        "logo" => "Logo",
        "banner" => "Banner",
        "art" => "Art",
        "disc" => "Disc",
        _ => type,
    };

    public static UserItemDataDto UserData(CatalogItem item, UserView view)
    {
        var data = view.DataOf(item.Id);
        var dto = new UserItemDataDto
        {
            Key = Ids.N(item.Id),
            ItemId = Ids.N(item.Id),
            IsFavorite = data?.IsFavorite == true,
            PlayCount = data?.PlayCount ?? 0,
            LastPlayedDate = data?.LastPlayedAt is { } l ? FromMs(l) : null,
        };

        if (item.IsFolder)
        {
            var playable = UserView.PlayableDescendants(item).ToList();
            var unplayed = playable.Count(p => view.DataOf(p.Id)?.Played != true);
            dto.UnplayedItemCount = unplayed;
            dto.Played = playable.Count > 0 && unplayed == 0;
            if (playable.Count > 0)
            {
                dto.PlayedPercentage = 100.0 * (playable.Count - unplayed) / playable.Count;
            }
        }
        else
        {
            dto.Played = data?.Played == true;
            dto.PlaybackPositionTicks = data?.PlaybackPositionTicks ?? 0;
            if (item.Media is { DurationMs: > 0 } m && dto.PlaybackPositionTicks > 0)
            {
                dto.PlayedPercentage = Math.Min(100.0, 100.0 * dto.PlaybackPositionTicks / m.RunTimeTicks);
            }
        }

        return dto;
    }

    public static Dictionary<string, Dictionary<string, TrickplayInfoDto>>? Trickplay(CatalogItem item, CatalogSnapshot catalog)
    {
        var media = item.Media;
        if (media is null || media.Trickplay.Count == 0)
        {
            return null;
        }

        var byWidth = new Dictionary<string, TrickplayInfoDto>();
        foreach (var group in media.Trickplay.GroupBy(t => t.Width))
        {
            var first = group.First();
            var interval = Math.Max(1, first.IntervalMs);
            var tileImage = catalog.Images.GetValueOrDefault(first.ImageId);
            var tileHeight = tileImage is null ? first.Width * 9 / 16 : tileImage.Height / Math.Max(1, first.TileRows);
            var count = (int)Math.Ceiling(media.DurationMs / (double)interval);
            var maxTiles = group.Count() * first.TileColumns * first.TileRows;
            byWidth[group.Key.ToString(System.Globalization.CultureInfo.InvariantCulture)] = new TrickplayInfoDto
            {
                Width = first.Width,
                Height = tileHeight,
                TileWidth = first.TileColumns,
                TileHeight = first.TileRows,
                ThumbnailCount = Math.Min(count, maxTiles),
                Interval = interval,
                Bandwidth = tileImage is null ? 0 : (int)Math.Min(int.MaxValue, 8L * 50_000 * 1000 / interval),
            };
        }

        return new() { [Ids.N(item.Id)] = byWidth };
    }

    /// <summary>
    /// Streams of the single HLS source. Index 0 is video (when present), then audio tracks, then subtitles.
    /// </summary>
    public static MediaStreamDto[] MediaStreams(CatalogItem item, VideoRendition? shownVideo, string? accessToken)
    {
        var media = item.Media!;
        var list = new List<MediaStreamDto>();
        var index = 0;
        var video = shownVideo ?? media.Video.OrderByDescending(v => v.Height).ThenByDescending(v => v.BitRate).FirstOrDefault();
        if (video is not null)
        {
            list.Add(new MediaStreamDto
            {
                Type = "Video",
                Index = index++,
                Codec = VideoCodecs.ToClientName(video.Codec),
                CodecTag = video.Codecs.Split('.')[0],
                Profile = video.Codec == VideoCodecs.H265 ? "Main" : "High",
                Width = video.Width,
                Height = video.Height,
                BitRate = video.BitRate,
                AverageFrameRate = (float)video.FrameRate,
                RealFrameRate = (float)video.FrameRate,
                AspectRatio = video.Height > 0 ? $"{video.Width}:{video.Height}" : null,
                IsDefault = true,
                VideoRange = "SDR",
                VideoRangeType = "SDR",
                DisplayTitle = $"{video.Height}p {(video.Codec == VideoCodecs.H265 ? "HEVC" : "H264")}",
            });
        }

        foreach (var a in media.Audio)
        {
            list.Add(new MediaStreamDto
            {
                Type = "Audio",
                Index = index++,
                Codec = a.Codec,
                Language = a.Language,
                Title = a.Title,
                DisplayTitle = string.Join(" - ", new[] { a.Title ?? a.Language, a.Codec.ToUpperInvariant(), ChannelLayout(a.Channels) }.Where(s => !string.IsNullOrEmpty(s))),
                Channels = a.Channels,
                ChannelLayout = ChannelLayout(a.Channels),
                BitRate = a.BitRate,
                SampleRate = 48000,
                IsDefault = a.IsDefault,
            });
        }

        foreach (var s in media.Subtitles)
        {
            var text = s.Format.Equals("webvtt", StringComparison.OrdinalIgnoreCase);
            var streamIndex = index++;
            var ext = text ? "vtt" : "sup";
            var url = $"/Videos/{Ids.N(item.Id)}/{Ids.N(item.Id)}/Subtitles/{streamIndex}/0/Stream.{ext}";
            if (!string.IsNullOrEmpty(accessToken))
            {
                url += "?ApiKey=" + Uri.EscapeDataString(accessToken);
            }

            list.Add(new MediaStreamDto
            {
                Type = "Subtitle",
                Index = streamIndex,
                Codec = text ? "webvtt" : "pgssub",
                Language = s.Language,
                Title = s.Title,
                DisplayTitle = string.Join(" - ", new[] { s.Title ?? s.Language, text ? "WEBVTT" : "PGS", s.IsForced ? "Forced" : null }.Where(x => !string.IsNullOrEmpty(x))),
                IsDefault = s.IsDefault,
                IsForced = s.IsForced,
                IsExternal = true,
                IsTextSubtitleStream = text,
                SupportsExternalStream = true,
                DeliveryMethod = "External",
                DeliveryUrl = url,
                IsExternalUrl = false,
                Path = s.Key,
            });
        }

        return [.. list];
    }

    public static string? ChannelLayout(int channels) => channels switch
    {
        1 => "mono",
        2 => "stereo",
        6 => "5.1",
        8 => "7.1",
        _ => null,
    };

    public static MediaSourceInfo MediaSource(CatalogItem item, MediaStreamDto[] streams, string? transcodingUrl)
    {
        var media = item.Media!;
        var top = media.Video.OrderByDescending(v => v.Height).ThenByDescending(v => v.BitRate).FirstOrDefault();
        var defaultAudio = streams.Where(s => s.Type == "Audio").OrderByDescending(s => s.IsDefault).FirstOrDefault();
        var defaultSub = streams.FirstOrDefault(s => s.Type == "Subtitle" && (s.IsDefault || s.IsForced));
        return new MediaSourceInfo
        {
            Id = Ids.N(item.Id),
            Name = item.Name,
            Path = media.StoragePrefix,
            Container = "mp4",
            Protocol = "Http",
            IsRemote = false,
            ETag = media.SourceSha256,
            RunTimeTicks = media.RunTimeTicks,
            Bitrate = (top?.BitRate ?? 0) + (media.Audio.FirstOrDefault()?.BitRate ?? 0),
            MediaStreams = streams,
            SupportsDirectPlay = false,
            SupportsDirectStream = false,
            SupportsTranscoding = true,
            TranscodingUrl = transcodingUrl,
            TranscodingSubProtocol = "hls",
            TranscodingContainer = "mp4",
            VideoType = top is null ? null : "VideoFile",
            DefaultAudioStreamIndex = defaultAudio?.Index,
            DefaultSubtitleStreamIndex = defaultSub?.Index ?? -1,
        };
    }

    /// <summary>Maps a Jellyfin MediaStream index back to an audio track.</summary>
    public static AudioTrack? AudioByStreamIndex(CatalogMedia media, int? streamIndex)
    {
        if (streamIndex is null)
        {
            return null;
        }

        var offset = media.Video.Count > 0 ? 1 : 0;
        var i = streamIndex.Value - offset;
        return i >= 0 && i < media.Audio.Count ? media.Audio[i] : null;
    }

    public static SubtitleTrack? SubtitleByStreamIndex(CatalogMedia media, int streamIndex)
    {
        var offset = (media.Video.Count > 0 ? 1 : 0) + media.Audio.Count;
        var i = streamIndex - offset;
        return i >= 0 && i < media.Subtitles.Count ? media.Subtitles[i] : null;
    }
}

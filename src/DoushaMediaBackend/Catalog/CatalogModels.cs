namespace DoushaMediaBackend.Catalog;

public static class ItemKinds
{
    public const string Collection = "Collection";
    public const string Session = "Session";
    public const string Video = "Video";
    public const string Image = "Image";
    public const string Audio = "Audio";
}

public sealed class CatalogLibrary
{
    public required Guid Id { get; init; }
    public required string Name { get; init; }
    public required string Category { get; init; }
    public int SortOrder { get; init; }

    /// <summary>Jellyfin CollectionType (movies, tvshows, music, photos) or null for mixed content.</summary>
    public string? CollectionType { get; set; }

    public List<CatalogItem> RootItems { get; } = [];
    public DateTimeOffset DateCreated { get; set; }
}

public sealed record CatalogPerson(string Name, string? Role, string? Type);

/// <summary>A tag the user set on the source file in MediaCenter (发行商, or a field of their own).</summary>
public sealed record CatalogField(string Name, string Value);

public sealed record CatalogImageRef(string Type, int Ordinal, string ImageId);

public sealed class CatalogItem
{
    public required Guid Id { get; init; }
    public required Guid LibraryId { get; init; }
    public Guid? ParentId { get; init; }
    public required string Kind { get; init; }
    public required string Name { get; init; }
    public string? SortName { get; init; }
    public int SortOrder { get; init; }
    public string? Overview { get; init; }
    public int? Year { get; init; }
    public long? PremiereDate { get; init; }
    public string? OfficialRating { get; init; }
    public double? CommunityRating { get; init; }
    public string[] Genres { get; init; } = [];
    public string[] Studios { get; init; } = [];
    public CatalogPerson[] People { get; init; } = [];
    public Dictionary<string, string> ProviderIds { get; init; } = [];
    public CatalogField[] Extra { get; init; } = [];
    public long DateCreated { get; init; }
    public long DateModified { get; init; }

    // Resolved after load.
    public CatalogLibrary Library { get; set; } = null!;
    public CatalogItem? Parent { get; set; }
    public List<CatalogItem> Children { get; } = [];
    public List<CatalogImageRef> Images { get; } = [];
    public CatalogMedia? Media { get; set; }

    /// <summary>Jellyfin BaseItemKind this item is exposed as.</summary>
    public string JellyfinType { get; set; } = "Folder";

    /// <summary>Hidden from the Jellyfin-compatible API (Image/Audio inside a Session).</summary>
    public bool HiddenFromJellyfin { get; set; }

    public int? IndexNumber { get; set; }
    public int? ParentIndexNumber { get; set; }

    /// <summary>Position in a depth-first walk of all libraries (the catalog's own order).</summary>
    public int TreeOrder { get; set; }
    public CatalogItem? Series { get; set; }
    public CatalogItem? Season { get; set; }

    public bool IsFolder => Kind is ItemKinds.Collection or ItemKinds.Session;

    public string EffectiveSortName => string.IsNullOrEmpty(SortName) ? Name : SortName;

    public IEnumerable<CatalogItem> VisibleChildren => Children.Where(c => !c.HiddenFromJellyfin);

    public string? ImageId(string type, int ordinal = 0) =>
        Images.FirstOrDefault(i => string.Equals(i.Type, type, StringComparison.OrdinalIgnoreCase) && i.Ordinal == ordinal)?.ImageId;

    public IEnumerable<CatalogItem> Descendants()
    {
        foreach (var child in Children)
        {
            yield return child;
            foreach (var d in child.Descendants())
            {
                yield return d;
            }
        }
    }
}

public sealed class CatalogMedia
{
    public required string SourceSha256 { get; init; }
    public required long DurationMs { get; init; }
    public required string StoragePrefix { get; init; }
    public string? BitrateKey { get; init; }
    public List<VideoRendition> Video { get; } = [];
    public List<AudioTrack> Audio { get; } = [];
    public List<SubtitleTrack> Subtitles { get; } = [];
    public List<CatalogChapter> Chapters { get; } = [];
    public List<TrickplayTile> Trickplay { get; } = [];

    public long RunTimeTicks => DurationMs * 10_000;
}

public sealed record VideoRendition(string RenditionId, string Codec, string Codecs, int Width, int Height, double FrameRate,
    long BitRate, long PeakBitRate, string Key, string PlaylistKey);

public sealed record AudioTrack(int TrackIndex, string Codec, string Codecs, int Channels, long BitRate, string? Language,
    string? Title, bool IsDefault, string Key, string PlaylistKey);

public sealed record SubtitleTrack(int TrackIndex, string Format, string? Language, string? Title, bool IsDefault, bool IsForced, string Key);

public sealed record CatalogChapter(int ChapterIndex, long StartMs, string? Name, string? ImageId);

public sealed record TrickplayTile(int Width, int TileIndex, int IntervalMs, int TileColumns, int TileRows, string ImageId);

public sealed record CatalogImage(string Id, string Mime, int Width, int Height);

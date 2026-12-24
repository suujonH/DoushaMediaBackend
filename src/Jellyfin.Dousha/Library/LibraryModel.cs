using System;
using System.Collections.Generic;

namespace Jellyfin.Dousha.Library;

internal enum ItemType
{
    Movie,
    Series,
    Season,
    Episode,
    Folder
}

/// <summary>A library as it should be in Jellyfin. Type is null for mixed content.</summary>
internal sealed record WantedLibrary(string SourceId, string Name, int Order, ItemType? Type, IReadOnlyList<Picture> Pictures, IReadOnlyList<WantedItem> Items);

internal sealed record Picture(string Type, int Ordinal, string Sha, int Side);

internal sealed record Person(string Name, string? Role, string? Type);

internal sealed record Chapter(long StartMs, string? Name);

/// <summary>An item as it should be in Jellyfin; its JSON is what the stored content hash covers.</summary>
internal sealed record WantedItem
{
    public required ItemType Type { get; init; }

    public required string Path { get; init; }

    /// <summary>Gets the parent's path; null directly in the library.</summary>
    public string? ParentPath { get; init; }

    /// <summary>Gets the library and all ancestors: a change anywhere above needs a new save.</summary>
    public required string Chain { get; init; }

    public required string Name { get; init; }

    public string? SortName { get; init; }

    public string? Overview { get; init; }

    public int? Year { get; init; }

    public long? PremiereDate { get; init; }

    public string? OfficialRating { get; init; }

    /// <summary>Gets the rating that applies, own or inherited.</summary>
    public string? EffectiveRating { get; init; }

    public double? CommunityRating { get; init; }

    public string[] Genres { get; init; } = [];

    public string[] Studios { get; init; } = [];

    public IReadOnlyList<Person> People { get; init; } = [];

    public IReadOnlyDictionary<string, string> ProviderIds { get; init; } = new Dictionary<string, string>();

    public long DateCreated { get; init; }

    public long DateModified { get; init; }

    public int? IndexNumber { get; init; }

    public int? ParentIndexNumber { get; init; }

    public string? SeriesPath { get; init; }

    public string? SeriesName { get; init; }

    public string? SeasonPath { get; init; }

    public string? SeasonName { get; init; }

    /// <summary>Gets the media of a video, with an empty item id.</summary>
    public MediaEntry? Media { get; init; }

    public IReadOnlyList<Chapter> Chapters { get; init; } = [];

    /// <summary>Gets the pictures; they are tracked apart from the hash.</summary>
    [System.Text.Json.Serialization.JsonIgnore]
    public IReadOnlyList<Picture> Pictures { get; init; } = [];
}

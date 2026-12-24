using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text.Json;

namespace Jellyfin.Dousha.Library;

/// <summary>Turns the mirrored rows into the wanted libraries and items (order: parents before children).</summary>
internal sealed class CatalogReader
{
    internal const string UnsortedLibraryId = "00000000-0000-4000-8000-000000000001";
    private const int DefaultSide = 1280;

    private static readonly JsonSerializerOptions _json = new(JsonSerializerDefaults.Web);

    private readonly DoushaConfig _config;
    private readonly Dictionary<string, string> _sources = new(StringComparer.Ordinal);
    private readonly Dictionary<string, Dictionary<string, object?>> _outputs = new(StringComparer.Ordinal);
    private readonly Dictionary<(string Sha, string Stream, long Track, string Field), string> _edits = new();
    private readonly ILookup<string, Dictionary<string, object?>> _chapters;
    private readonly ILookup<string, Dictionary<string, object?>> _images;
    private readonly Dictionary<string, (MediaEntry Media, Chapter[] Chapters)?> _media = new(StringComparer.Ordinal);

    private CatalogReader(IReadOnlyDictionary<string, List<Dictionary<string, object?>>> rows, DoushaConfig config)
    {
        _config = config;
        foreach (var row in rows["ItemFile"])
        {
            if (Text(row, "Role") == "Source" && Id(row, "ItemId") is { } item && Sha(row, "Sha256") is { } sha)
            {
                _sources.TryAdd(item, sha);
            }
        }

        // File.OutputId decides which transcode plays.
        var outputs = rows["TranscodeOutput"].Where(r => Text(r, "Id") is not null).ToDictionary(r => Text(r, "Id")!, StringComparer.Ordinal);
        foreach (var row in rows["File"])
        {
            if (Sha(row, "Sha256") is { } sha && Text(row, "OutputId") is { } id && outputs.TryGetValue(id, out var output))
            {
                _outputs[sha] = output;
            }
        }

        foreach (var row in rows["MediaEdit"])
        {
            if (Sha(row, "Sha256") is { } sha && Text(row, "Stream") is { } stream && Text(row, "Field") is { } field && Text(row, "Value") is { } value)
            {
                _edits[(sha, stream, Number(row, "TrackIndex") ?? 0, field)] = value;
            }
        }

        _chapters = rows["Chapter"].ToLookup(r => Sha(r, "Sha256") ?? string.Empty, StringComparer.Ordinal);
        _images = rows["ItemImage"].ToLookup(r => Id(r, "ItemId") ?? string.Empty, StringComparer.Ordinal);
    }

    public static IReadOnlyList<WantedLibrary> Read(IReadOnlyDictionary<string, List<Dictionary<string, object?>>> rows, DoushaConfig config)
    {
        var reader = new CatalogReader(rows, config);
        var nodes = new List<Node>();
        foreach (var row in rows["Item"])
        {
            var parent = Text(row, "ParentId");
            if (Id(row, "Id") is { } id && Id(row, "LibraryId") is { } library && (string.IsNullOrEmpty(parent) || Guid.TryParse(parent, out _)))
            {
                nodes.Add(new Node(id, library, string.IsNullOrEmpty(parent) ? null : Guid.Parse(parent).ToString(), Text(row, "Kind") ?? string.Empty, row));
            }
        }

        var children = nodes.ToLookup(n => n.ParentId ?? string.Empty, StringComparer.Ordinal);
        foreach (var node in nodes)
        {
            node.Children = children[node.Id].OrderBy(n => Number(n.Row, "SortOrder") ?? 0)
                .ThenBy(n => Text(n.Row, "SortName") ?? Text(n.Row, "Name"), StringComparer.OrdinalIgnoreCase)
                .ToList();
        }

        var roots = children[string.Empty].ToLookup(n => n.LibraryId, StringComparer.Ordinal);
        var result = new List<WantedLibrary>();
        foreach (var row in rows["Library"].OrderBy(r => Number(r, "SortOrder") ?? 0).ThenBy(r => Text(r, "Name"), StringComparer.OrdinalIgnoreCase))
        {
            if (Id(row, "Id") is not { } id || id == UnsortedLibraryId)
            {
                continue;
            }

            var items = new List<WantedItem>();
            foreach (var root in roots[id].OrderBy(n => Number(n.Row, "SortOrder") ?? 0))
            {
                if (reader.Keep(root))
                {
                    reader.Map(root, null, id, items);
                }
            }

            var series = items.Any(i => i.Type == ItemType.Series);
            var movies = items.Any(i => i.Type == ItemType.Movie);
            var pictures = rows["LibraryImage"]
                .Where(r => Id(r, "LibraryId") == id && Text(r, "Type") is not null && Sha(r, "Sha256") is not null)
                .Select(r => new Picture(Text(r, "Type")!, (int)(Number(r, "Ordinal") ?? 0), Sha(r, "Sha256")!, DefaultSide))
                .OrderBy(p => p.Type, StringComparer.Ordinal).ThenBy(p => p.Ordinal)
                .ToList();
            ItemType? type = series == movies ? null : series ? ItemType.Series : ItemType.Movie;
            result.Add(new WantedLibrary(id, Text(row, "Name") ?? string.Empty, result.Count, type, pictures, items));
        }

        return result;
    }

    /// <summary>Keeps videos with playable media and the containers holding any.</summary>
    private bool Keep(Node node)
    {
        if (node.Kind == "Video")
        {
            return MediaOf(node) is not null;
        }

        if (node.Kind is not ("Collection" or "Session"))
        {
            return false;
        }

        node.Children = node.Children.Where(Keep).ToList();
        return node.Children.Count > 0;
    }

    private void Map(Node node, WantedItem? parent, string libraryId, List<WantedItem> items)
    {
        WantedItem item;
        if (node.Kind == "Video")
        {
            var inSession = node.Parent?.Kind == "Session" && parent?.Type == ItemType.Season;
            item = Create(inSession ? ItemType.Episode : ItemType.Movie, "video", node, parent, libraryId);
            if (node.Parent is { Kind: "Collection" } collection)
            {
                item = Fill(item, collection.Row);
                item = item with { Pictures = Merge(item.Pictures, PicturesOf(collection.Id), false) };
            }

            var (media, chapters) = MediaOf(node)!.Value;
            item = item with { Media = media, Chapters = chapters };
            if (inSession)
            {
                item = item with
                {
                    IndexNumber = (int?)Number(node.Row, "SortOrder"),
                    ParentIndexNumber = parent!.IndexNumber,
                    SeasonPath = parent.Path,
                    SeasonName = parent.Name,
                    SeriesPath = parent.SeriesPath,
                    SeriesName = parent.SeriesName
                };
            }

            items.Add(item);
            return;
        }

        if (node.Kind == "Collection" && !node.Children.Any(c => c.Kind == "Session")
            && node.Children is [{ Kind: "Video" } only])
        {
            // One Movie: the collection's metadata and pictures, the video's identity and media.
            var (media, chapters) = MediaOf(only)!.Value;
            var movie = Fill(Create(ItemType.Movie, "collection", node, parent, libraryId), only.Row);
            items.Add(movie with
            {
                Path = DoushaPath.For("video", only.Id),
                Pictures = Merge(PicturesOf(only.Id), movie.Pictures, true),
                Media = media,
                Chapters = chapters
            });
            return;
        }

        var type = node.Kind == "Collection"
            ? node.Children.Any(c => c.Kind == "Session") ? ItemType.Series : ItemType.Folder
            : node.Parent?.Kind == "Collection" ? ItemType.Season : ItemType.Folder;
        item = Create(type, node.Kind == "Collection" ? "collection" : "session", node, parent, libraryId);
        if (type == ItemType.Season)
        {
            var index = node.Parent!.Children.Where(c => c.Kind == "Session").ToList().IndexOf(node) + 1;
            item = item with
            {
                IndexNumber = (int?)Number(node.Row, "Number") ?? index,
                SeriesPath = parent!.Path,
                SeriesName = parent.Name
            };
        }

        items.Add(item);
        foreach (var child in node.Children)
        {
            child.Parent = node;
            Map(child, item, libraryId, items);
        }
    }

    private WantedItem Create(ItemType type, string kind, Node node, WantedItem? parent, string libraryId)
    {
        var row = node.Row;
        var created = Number(row, "DateCreated") ?? 0;
        var rating = Text(row, "OfficialRating");
        return new WantedItem
        {
            Type = type,
            Path = DoushaPath.For(kind, node.Id),
            ParentPath = parent?.Path,
            Chain = parent is null ? libraryId : parent.Chain + "/" + parent.Path,
            Name = Text(row, "Name") ?? string.Empty,
            SortName = Text(row, "SortName") is { Length: > 0 } sortName ? sortName : null,
            Overview = Text(row, "Overview"),
            Year = (int?)Number(row, "Year"),
            PremiereDate = Number(row, "PremiereDate"),
            OfficialRating = rating,
            EffectiveRating = rating ?? parent?.EffectiveRating,
            CommunityRating = Real(row, "CommunityRating"),
            Genres = Json<string[]>(row, "Genres") ?? [],
            Studios = Json<string[]>(row, "Studios") ?? [],
            People = (Json<List<Person>>(row, "People") ?? []).Where(p => !string.IsNullOrEmpty(p.Name)).ToList(),
            ProviderIds = Json<Dictionary<string, string>>(row, "ProviderIds") ?? [],
            DateCreated = created,
            DateModified = Number(row, "DateModified") ?? created,
            Pictures = PicturesOf(node.Id)
        };
    }

    /// <summary>Takes what the item lacks from another row.</summary>
    private static WantedItem Fill(WantedItem item, Dictionary<string, object?> from)
    {
        var dated = item.Year is not null || item.PremiereDate is not null;
        var rating = item.OfficialRating ?? Text(from, "OfficialRating");
        return item with
        {
            Overview = item.Overview ?? Text(from, "Overview"),
            Year = dated ? item.Year : (int?)Number(from, "Year"),
            PremiereDate = dated ? item.PremiereDate : Number(from, "PremiereDate"),
            OfficialRating = rating,
            EffectiveRating = rating ?? item.EffectiveRating,
            CommunityRating = item.CommunityRating ?? Real(from, "CommunityRating"),
            Genres = item.Genres.Length > 0 ? item.Genres : Json<string[]>(from, "Genres") ?? [],
            Studios = item.Studios.Length > 0 ? item.Studios : Json<string[]>(from, "Studios") ?? [],
            People = item.People.Count > 0 ? item.People : Json<List<Person>>(from, "People") ?? []
        };
    }

    /// <summary>The media's pictures: all it has the video lacks, plus the poster when it is the only video.</summary>
    private static List<Picture> Merge(IReadOnlyList<Picture> own, IReadOnlyList<Picture> media, bool only)
    {
        var types = own.Select(p => p.Type).ToHashSet(StringComparer.Ordinal);
        var taken = media.Where(p => only ? p.Type == "Primary" || !types.Contains(p.Type) : p.Type == "Backdrop" && !types.Contains(p.Type)).ToList();
        return own.Where(p => !taken.Any(t => t.Type == p.Type)).Concat(taken)
            .OrderBy(p => p.Type, StringComparer.Ordinal).ThenBy(p => p.Ordinal).ToList();
    }

    private List<Picture> PicturesOf(string itemId)
        => _images[itemId]
            .Where(r => Text(r, "Type") is not null && Sha(r, "Sha256") is not null)
            .Select(r => new Picture(Text(r, "Type")!, (int)(Number(r, "Ordinal") ?? 0), Sha(r, "Sha256")!, (int)(Number(r, "Side") ?? DefaultSide)))
            .OrderBy(p => p.Type, StringComparer.Ordinal).ThenBy(p => p.Ordinal)
            .ToList();

    private (MediaEntry Media, Chapter[] Chapters)? MediaOf(Node node)
    {
        if (!_sources.TryGetValue(node.Id, out var sha))
        {
            return null;
        }

        if (!_media.TryGetValue(sha, out var media))
        {
            _media[sha] = media = ReadMedia(sha);
        }

        return media;
    }

    private (MediaEntry Media, Chapter[] Chapters)? ReadMedia(string sha)
    {
        if (!_outputs.TryGetValue(sha, out var output) || Json<Manifest>(output, "Manifest") is not { } manifest
            || _config.Find(Text(output, "StorageId")) is not { } storage)
        {
            return null;
        }

        var video = (manifest.Video ?? [])
            .Select(v => v with { Codecs = v.Codecs ?? DefaultCodecs(v.Codec), PeakBitRate = Math.Max(v.PeakBitRate, v.BitRate) })
            .OrderByDescending(v => v.Height).ThenByDescending(v => v.BitRate)
            .ToList();
        var audio = (manifest.Audio ?? [])
            .Select(a => a with
            {
                Codecs = a.Codecs ?? DefaultCodecs(a.Codec),
                Language = Edited(sha, "audio", a.TrackIndex, "language", a.Language),
                Title = Edited(sha, "audio", a.TrackIndex, "title", a.Title),
                IsDefault = Flag(sha, "audio", a.TrackIndex, "default", a.IsDefault)
            })
            .OrderBy(a => a.TrackIndex)
            .ToList();
        var subtitles = (manifest.Subtitles ?? [])
            .Select(s => s with
            {
                Language = Edited(sha, "subtitle", s.TrackIndex, "language", s.Language),
                Title = Edited(sha, "subtitle", s.TrackIndex, "title", s.Title),
                IsDefault = Flag(sha, "subtitle", s.TrackIndex, "default", s.IsDefault),
                IsForced = Flag(sha, "subtitle", s.TrackIndex, "forced", s.IsForced)
            })
            .OrderBy(s => s.TrackIndex)
            .ToList();
        var prefix = Text(output, "Prefix") is { Length: > 0 } text ? text.TrimEnd('/') + "/" : $"media/{sha}/";
        var chapters = _chapters[sha]
            .OrderBy(c => Number(c, "ChapterIndex") ?? 0)
            .Select(c => new Chapter(Number(c, "Start") ?? 0, Title(c)))
            .ToArray();
        return (new MediaEntry(Guid.Empty, storage.Id, prefix, (long)manifest.DurationMs, video, audio, subtitles), chapters);
    }

    private string? Edited(string sha, string stream, int track, string field, string? probed)
        => _edits.TryGetValue((sha, stream, track, field), out var value) ? (value.Length == 0 ? null : value) : probed;

    private bool Flag(string sha, string stream, int track, string field, bool probed)
        => _edits.TryGetValue((sha, stream, track, field), out var value) ? value == "1" : probed;

    private static string? Title(Dictionary<string, object?> chapter)
    {
        var tags = Json<Dictionary<string, JsonElement>>(chapter, "Tags");
        return tags is not null && tags.TryGetValue("title", out var title) && title.ValueKind == JsonValueKind.String ? title.GetString() : null;
    }

    private static string DefaultCodecs(string codec) => codec switch
    {
        "h264" => "avc1.640028",
        "h265" => "hvc1.2.4.L120.90",
        "aac" => "mp4a.40.2",
        _ => codec
    };

    private static string? Text(Dictionary<string, object?> row, string column)
        => row.GetValueOrDefault(column) is { } value ? Convert.ToString(value, CultureInfo.InvariantCulture) : null;

    private static string? Sha(Dictionary<string, object?> row, string column) => Text(row, column)?.ToLowerInvariant();

    private static string? Id(Dictionary<string, object?> row, string column)
        => Guid.TryParse(Text(row, column), out var id) ? id.ToString() : null;

    private static double? Real(Dictionary<string, object?> row, string column)
        => double.TryParse(Text(row, column), NumberStyles.Float, CultureInfo.InvariantCulture, out var value) && double.IsFinite(value) ? value : null;

    private static long? Number(Dictionary<string, object?> row, string column)
        => Real(row, column) is { } value ? (long)value : null;

    private static T? Json<T>(Dictionary<string, object?> row, string column)
        where T : class
    {
        if (Text(row, column) is not { Length: > 0 } text)
        {
            return null;
        }

        try
        {
            return JsonSerializer.Deserialize<T>(text, _json);
        }
        catch (JsonException)
        {
            return null;
        }
    }

    private sealed record Manifest(double DurationMs, List<VideoRendition>? Video, List<AudioRendition>? Audio, List<SubtitleRendition>? Subtitles);

    private sealed class Node(string id, string libraryId, string? parentId, string kind, Dictionary<string, object?> row)
    {
        public string Id { get; } = id;

        public string LibraryId { get; } = libraryId;

        public string? ParentId { get; } = parentId;

        public string Kind { get; } = kind;

        public Dictionary<string, object?> Row { get; } = row;

        public List<Node> Children { get; set; } = [];

        public Node? Parent { get; set; }
    }
}

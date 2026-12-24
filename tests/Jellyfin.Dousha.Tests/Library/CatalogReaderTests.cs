using System;
using System.Collections.Generic;
using System.Linq;
using Jellyfin.Dousha.Library;
using Jellyfin.Dousha.Sync;
using Xunit;

namespace Jellyfin.Dousha.Tests.Library;

public static class CatalogReaderTests
{
    private const string Lib = "10000000-0000-0000-0000-000000000000";

    private static readonly DoushaConfig _config = new(
        [new StorageConfig("s", "b", "h", "r", false, true, StorageAccess.Backend, null, true, "k", "x", null)],
        null,
        new Dictionary<string, string?>());

    [Fact]
    public static void Maps_series_movies_and_folders()
    {
        var rows = Rows();
        rows["Library"].Add(Row(("Id", Lib), ("Name", "A"), ("SortOrder", 0L)));
        rows["Library"].Add(Row(("Id", CatalogReader.UnsortedLibraryId), ("Name", "U")));
        Item(rows, 1, null, "Collection", "Show", ("OfficialRating", "PG"));
        Item(rows, 2, 1, "Session", "Season", ("Number", 2L));
        Item(rows, 3, 2, "Video", "E", ("SortOrder", 5L));
        Item(rows, 4, null, "Collection", "Film", ("Overview", "about"));
        Item(rows, 5, 4, "Video", "file");
        Item(rows, 6, null, "Collection", "Set");
        Item(rows, 7, 6, "Video", "one");
        Item(rows, 8, 6, "Video", "two");
        Item(rows, 9, null, "Collection", "Empty");
        Item(rows, 10, 9, "Image", "photo");
        foreach (var video in new[] { 3, 5, 7, 8 })
        {
            Media(rows, video);
        }

        rows["ItemImage"].Add(Row(("ItemId", Id(4)), ("Type", "Primary"), ("Ordinal", 0L), ("Sha256", "poster")));
        rows["ItemImage"].Add(Row(("ItemId", Id(5)), ("Type", "Primary"), ("Ordinal", 0L), ("Sha256", "frame"), ("Side", 640L)));

        var library = Assert.Single(CatalogReader.Read(rows, _config));
        Assert.Null(library.Type);
        var items = library.Items.ToDictionary(i => i.Name);
        Assert.Equal(["E", "Film", "Season", "Set", "Show", "one", "two"], items.Keys.Order(StringComparer.Ordinal));
        Assert.Equal((ItemType.Series, ItemType.Season, ItemType.Episode), (items["Show"].Type, items["Season"].Type, items["E"].Type));
        Assert.Equal((2, 5, 2, "PG"), (items["Season"].IndexNumber, items["E"].IndexNumber, items["E"].ParentIndexNumber, items["E"].EffectiveRating));
        Assert.Equal((ItemType.Movie, "about", DoushaPath.For("video", Id(5)), "poster"), (items["Film"].Type, items["Film"].Overview, items["Film"].Path, Assert.Single(items["Film"].Pictures).Sha));
        Assert.Equal((ItemType.Folder, ItemType.Movie, items["Set"].Path), (items["Set"].Type, items["one"].Type, items["one"].ParentPath));
    }

    [Fact]
    public static void Applies_edits_to_the_media()
    {
        var rows = Rows();
        rows["Library"].Add(Row(("Id", Lib), ("Name", "A")));
        Item(rows, 1, null, "Video", "v");
        Media(rows, 1);
        rows["MediaEdit"].Add(Row(("Sha256", "sha1"), ("Stream", "audio"), ("TrackIndex", 0L), ("Field", "language"), ("Value", "jpn")));
        rows["Chapter"].Add(Row(("Sha256", "SHA1"), ("ChapterIndex", 0L), ("Start", 100L), ("Tags", """{"title":"Intro"}""")));

        var library = Assert.Single(CatalogReader.Read(rows, _config));
        Assert.Equal(ItemType.Movie, library.Type);
        var item = Assert.Single(library.Items);
        Assert.Equal(("s", "media/x/", 1080), (item.Media!.StorageId, item.Media.Prefix, item.Media.Video[0].Height));
        Assert.Equal("jpn", item.Media.Audio[0].Language);
        Assert.Equal(new Chapter(100, "Intro"), Assert.Single(item.Chapters));
        Assert.Empty(CatalogReader.Read(rows, DoushaConfig.Empty)[0].Items);

        var streams = MediaStreams.Build(item.Media, "dir");
        Assert.Equal([0, 1, 2], streams.Select(s => s.Index));
        Assert.EndsWith(".vtt", streams[2].Path, StringComparison.Ordinal);
    }

    private static Dictionary<string, List<Dictionary<string, object?>>> Rows()
        => SyncTables.All.ToDictionary(t => t.Name, _ => new List<Dictionary<string, object?>>());

    private static Dictionary<string, object?> Row(params (string Column, object? Value)[] values)
        => values.ToDictionary(v => v.Column, v => v.Value);

    private static string Id(int n) => new Guid(n, 0, 0, new byte[8]).ToString();

    private static void Item(Dictionary<string, List<Dictionary<string, object?>>> rows, int id, int? parent, string kind, string name, params (string, object?)[] more)
    {
        var row = Row(("Id", Id(id)), ("LibraryId", Lib), ("ParentId", parent is { } p ? Id(p) : null), ("Kind", kind), ("Name", name));
        foreach (var (column, value) in more)
        {
            row[column] = value;
        }

        rows["Item"].Add(row);
    }

    private static void Media(Dictionary<string, List<Dictionary<string, object?>>> rows, int item)
    {
        var sha = "sha" + item;
        rows["ItemFile"].Add(Row(("ItemId", Id(item)), ("Role", "Source"), ("Sha256", sha)));
        rows["File"].Add(Row(("Sha256", sha), ("OutputId", "o" + item)));
        rows["TranscodeOutput"].Add(Row(("Id", "o" + item), ("Prefix", "media/x"), ("Manifest", """
            {"durationMs":60000,
             "video":[{"id":"720","codec":"h264","width":1280,"height":720,"bitRate":1},{"id":"1080","codec":"h265","width":1920,"height":1080,"bitRate":2}],
             "audio":[{"trackIndex":0,"codec":"aac","channels":2}],
             "subtitles":[{"trackIndex":0,"format":"webvtt","key":"media/x/s.vtt"}]}
            """)));
    }
}

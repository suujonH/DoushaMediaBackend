using System.Globalization;
using System.Text.Json;
using Microsoft.Data.Sqlite;

namespace DoushaMediaBackend.Catalog;

/// <summary>
/// Immutable in-memory view of one catalog.db (everything except image bytes).
/// </summary>
public sealed class CatalogSnapshot
{
    public const int SchemaVersion = 2;

    /// <summary>Oldest catalog still read (v1 has no Item.Extra).</summary>
    public const int MinSchemaVersion = 1;

    public static readonly CatalogSnapshot Empty = new(null);

    private CatalogSnapshot(string? path)
    {
        Path = path;
    }

    /// <summary>Path of the database file, or null for the empty catalog.</summary>
    public string? Path { get; }

    public string Version { get; private set; } = "0";
    public long GeneratedAt { get; private set; }
    public string? MediaBaseUrl { get; private set; }

    public List<CatalogLibrary> Libraries { get; } = [];
    public Dictionary<Guid, CatalogLibrary> LibraryById { get; } = [];
    public Dictionary<Guid, CatalogItem> Items { get; } = [];
    public Dictionary<string, CatalogImage> Images { get; } = new(StringComparer.OrdinalIgnoreCase);

    public static string ConnectionString(string path) => new SqliteConnectionStringBuilder
    {
        DataSource = path,
        Mode = SqliteOpenMode.ReadOnly,
        Pooling = false,
    }.ToString();

    /// <summary>Checks the schema version and the presence of the required tables.</summary>
    public static void Validate(string path)
    {
        using var conn = new SqliteConnection(ConnectionString(path));
        conn.Open();
        var version = Convert.ToInt32(Scalar(conn, "PRAGMA user_version"), CultureInfo.InvariantCulture);
        if (version is < MinSchemaVersion or > SchemaVersion)
        {
            throw new InvalidDataException($"catalog user_version is {version}, expected {MinSchemaVersion}–{SchemaVersion}");
        }

        foreach (var table in new[] { "CatalogInfo", "Library", "Item", "Media", "VideoRendition", "AudioTrack", "SubtitleTrack", "Chapter", "Image", "ItemImage", "Trickplay" })
        {
            if (Scalar(conn, $"SELECT count(*) FROM sqlite_master WHERE type='table' AND name='{table}'") is not long n || n == 0)
            {
                throw new InvalidDataException($"catalog is missing table {table}");
            }
        }
    }

    public static CatalogSnapshot Load(string path)
    {
        Validate(path);
        var snap = new CatalogSnapshot(path);
        using var conn = new SqliteConnection(ConnectionString(path));
        conn.Open();
        snap.Read(conn);
        snap.Resolve();
        return snap;
    }

    private static object? Scalar(SqliteConnection conn, string sql)
    {
        using var cmd = conn.CreateCommand();
        cmd.CommandText = sql;
        return cmd.ExecuteScalar();
    }

    private static IEnumerable<SqliteDataReader> Rows(SqliteConnection conn, string sql)
    {
        using var cmd = conn.CreateCommand();
        cmd.CommandText = sql;
        using var reader = cmd.ExecuteReader();
        while (reader.Read())
        {
            yield return reader;
        }
    }

    private static string? Str(SqliteDataReader r, int i) => r.IsDBNull(i) ? null : r.GetString(i);
    private static long? Long(SqliteDataReader r, int i) => r.IsDBNull(i) ? null : r.GetInt64(i);

    private void Read(SqliteConnection conn)
    {
        foreach (var r in Rows(conn, "SELECT Key, Value FROM CatalogInfo"))
        {
            switch (r.GetString(0))
            {
                case "Version": Version = r.GetString(1); break;
                case "GeneratedAt": GeneratedAt = long.TryParse(r.GetString(1), CultureInfo.InvariantCulture, out var g) ? g : 0; break;
                case "MediaBaseUrl": MediaBaseUrl = string.IsNullOrWhiteSpace(r.GetString(1)) ? null : r.GetString(1); break;
            }
        }

        foreach (var r in Rows(conn, "SELECT Id, Name, Category, SortOrder FROM Library"))
        {
            var lib = new CatalogLibrary { Id = Guid.Parse(r.GetString(0)), Name = r.GetString(1), Category = r.GetString(2), SortOrder = r.GetInt32(3) };
            Libraries.Add(lib);
            LibraryById[lib.Id] = lib;
        }

        var extra = Convert.ToInt32(Scalar(conn, "PRAGMA user_version"), CultureInfo.InvariantCulture) >= 2 ? "Extra" : "NULL";
        foreach (var r in Rows(conn, $"""
            SELECT Id, LibraryId, ParentId, Kind, Name, SortName, SortOrder, Overview, Year, PremiereDate, OfficialRating,
                   CommunityRating, Genres, Studios, People, ProviderIds, DateCreated, DateModified, {extra} FROM Item
            """))
        {
            var item = new CatalogItem
            {
                Id = Guid.Parse(r.GetString(0)),
                LibraryId = Guid.Parse(r.GetString(1)),
                ParentId = r.IsDBNull(2) ? null : Guid.Parse(r.GetString(2)),
                Kind = r.GetString(3),
                Name = r.GetString(4),
                SortName = Str(r, 5),
                SortOrder = r.GetInt32(6),
                Overview = Str(r, 7),
                Year = (int?)Long(r, 8),
                PremiereDate = Long(r, 9),
                OfficialRating = Str(r, 10),
                CommunityRating = r.IsDBNull(11) ? null : r.GetDouble(11),
                Genres = Json<string[]>(Str(r, 12)) ?? [],
                Studios = Json<string[]>(Str(r, 13)) ?? [],
                People = ReadPeople(Str(r, 14)),
                ProviderIds = Json<Dictionary<string, string>>(Str(r, 15)) ?? [],
                DateCreated = r.GetInt64(16),
                DateModified = r.GetInt64(17),
                Extra = ReadExtra(Str(r, 18)),
            };
            Items[item.Id] = item;
        }

        foreach (var r in Rows(conn, "SELECT ItemId, SourceSha256, Duration, StoragePrefix, BitrateKey FROM Media"))
        {
            if (Items.TryGetValue(Guid.Parse(r.GetString(0)), out var item))
            {
                item.Media = new CatalogMedia { SourceSha256 = r.GetString(1), DurationMs = r.GetInt64(2), StoragePrefix = r.GetString(3), BitrateKey = Str(r, 4) };
            }
        }

        foreach (var r in Rows(conn, "SELECT ItemId, RenditionId, Codec, Codecs, Width, Height, FrameRate, BitRate, PeakBitRate, Key, PlaylistKey FROM VideoRendition"))
        {
            MediaOf(r)?.Video.Add(new VideoRendition(r.GetString(1), r.GetString(2), r.GetString(3), r.GetInt32(4), r.GetInt32(5),
                r.GetDouble(6), r.GetInt64(7), r.GetInt64(8), r.GetString(9), r.GetString(10)));
        }

        foreach (var r in Rows(conn, "SELECT ItemId, TrackIndex, Codec, Codecs, Channels, BitRate, Language, Title, IsDefault, Key, PlaylistKey FROM AudioTrack ORDER BY TrackIndex"))
        {
            MediaOf(r)?.Audio.Add(new AudioTrack(r.GetInt32(1), r.GetString(2), r.GetString(3), r.GetInt32(4), r.GetInt64(5), Str(r, 6), Str(r, 7),
                r.GetInt64(8) != 0, r.GetString(9), r.GetString(10)));
        }

        foreach (var r in Rows(conn, "SELECT ItemId, TrackIndex, Format, Language, Title, IsDefault, IsForced, Key FROM SubtitleTrack ORDER BY TrackIndex"))
        {
            MediaOf(r)?.Subtitles.Add(new SubtitleTrack(r.GetInt32(1), r.GetString(2), Str(r, 3), Str(r, 4), r.GetInt64(5) != 0, r.GetInt64(6) != 0, r.GetString(7)));
        }

        foreach (var r in Rows(conn, "SELECT ItemId, ChapterIndex, Start, Name, ImageId FROM Chapter ORDER BY ChapterIndex"))
        {
            MediaOf(r)?.Chapters.Add(new CatalogChapter(r.GetInt32(1), r.GetInt64(2), Str(r, 3), Str(r, 4)));
        }

        foreach (var r in Rows(conn, "SELECT ItemId, Width, TileIndex, IntervalMs, TileColumns, TileRows, ImageId FROM Trickplay ORDER BY Width, TileIndex"))
        {
            MediaOf(r)?.Trickplay.Add(new TrickplayTile(r.GetInt32(1), r.GetInt32(2), r.GetInt32(3), r.GetInt32(4), r.GetInt32(5), r.GetString(6)));
        }

        foreach (var r in Rows(conn, "SELECT Id, Mime, Width, Height FROM Image"))
        {
            Images[r.GetString(0)] = new CatalogImage(r.GetString(0), r.GetString(1), r.GetInt32(2), r.GetInt32(3));
        }

        foreach (var r in Rows(conn, "SELECT ItemId, Type, Ordinal, ImageId FROM ItemImage ORDER BY Type, Ordinal"))
        {
            if (Items.TryGetValue(Guid.Parse(r.GetString(0)), out var item))
            {
                item.Images.Add(new CatalogImageRef(r.GetString(1), r.GetInt32(2), r.GetString(3)));
            }
        }
    }

    private CatalogMedia? MediaOf(SqliteDataReader r) =>
        Items.TryGetValue(Guid.Parse(r.GetString(0)), out var item) ? item.Media : null;

    private static T? Json<T>(string? json)
    {
        if (string.IsNullOrWhiteSpace(json))
        {
            return default;
        }

        try
        {
            return JsonSerializer.Deserialize<T>(json);
        }
        catch (JsonException)
        {
            return default;
        }
    }

    /// <summary>Item.Extra: JSON [{name, value}] in order; empty when absent or unreadable.</summary>
    private static CatalogField[] ReadExtra(string? json)
    {
        if (string.IsNullOrWhiteSpace(json))
        {
            return [];
        }

        try
        {
            return (JsonSerializer.Deserialize<CatalogField[]>(json, new JsonSerializerOptions(JsonSerializerDefaults.Web)) ?? [])
                .Where(f => !string.IsNullOrEmpty(f.Name) && f.Value != null).ToArray();
        }
        catch (JsonException)
        {
            return [];
        }
    }

    private static CatalogPerson[] ReadPeople(string? json)
    {
        if (string.IsNullOrWhiteSpace(json))
        {
            return [];
        }

        try
        {
            using var doc = JsonDocument.Parse(json);
            var list = new List<CatalogPerson>();
            foreach (var p in doc.RootElement.EnumerateArray())
            {
                string? Get(string name)
                {
                    foreach (var prop in p.EnumerateObject())
                    {
                        if (string.Equals(prop.Name, name, StringComparison.OrdinalIgnoreCase) && prop.Value.ValueKind == JsonValueKind.String)
                        {
                            return prop.Value.GetString();
                        }
                    }

                    return null;
                }

                if (Get("name") is { Length: > 0 } n)
                {
                    list.Add(new CatalogPerson(n, Get("role"), Get("type")));
                }
            }

            return [.. list];
        }
        catch (JsonException)
        {
            return [];
        }
    }

    /// <summary>Builds the tree and applies the Jellyfin mapping of ARCHITECTURE §6.</summary>
    private void Resolve()
    {
        foreach (var item in Items.Values)
        {
            if (!LibraryById.TryGetValue(item.LibraryId, out var lib))
            {
                continue;
            }

            item.Library = lib;
            if (item.ParentId is { } pid && Items.TryGetValue(pid, out var parent))
            {
                item.Parent = parent;
                parent.Children.Add(item);
            }
            else
            {
                lib.RootItems.Add(item);
            }
        }

        // Items whose library does not exist are dropped.
        foreach (var orphan in Items.Values.Where(i => i.Library is null).ToList())
        {
            Items.Remove(orphan.Id);
        }

        Comparison<CatalogItem> order = (a, b) =>
        {
            var c = a.SortOrder.CompareTo(b.SortOrder);
            return c != 0 ? c : string.Compare(a.EffectiveSortName, b.EffectiveSortName, StringComparison.CurrentCultureIgnoreCase);
        };
        foreach (var item in Items.Values)
        {
            item.Children.Sort(order);
        }

        Libraries.Sort((a, b) => a.SortOrder != b.SortOrder ? a.SortOrder.CompareTo(b.SortOrder) : string.Compare(a.Name, b.Name, StringComparison.CurrentCultureIgnoreCase));
        foreach (var lib in Libraries)
        {
            lib.RootItems.Sort(order);
        }

        foreach (var item in Items.Values)
        {
            MapKind(item);
        }

        var tree = 0;
        foreach (var lib in Libraries)
        {
            foreach (var root in lib.RootItems)
            {
                root.TreeOrder = tree++;
                foreach (var d in root.Descendants())
                {
                    d.TreeOrder = tree++;
                }
            }
        }

        foreach (var lib in Libraries)
        {
            var all = Items.Values.Where(i => i.Library == lib).ToList();
            lib.DateCreated = all.Count == 0 ? DateTimeOffset.UnixEpoch : DateTimeOffset.FromUnixTimeMilliseconds(all.Min(i => i.DateCreated));
            lib.CollectionType = lib.Category switch
            {
                "Video" => all.Any(i => i.JellyfinType == "Series") ? "tvshows" : "movies",
                "Music" => "music",
                "Photo" => "photos",
                _ => null,
            };
        }
    }

    private static void MapKind(CatalogItem item)
    {
        var parent = item.Parent;
        switch (item.Kind)
        {
            case ItemKinds.Collection:
                item.JellyfinType = item.Children.Any(c => c.Kind == ItemKinds.Session) ? "Series" : parent is null ? "BoxSet" : "Folder";
                break;
            case ItemKinds.Session:
                if (parent is { Kind: ItemKinds.Collection })
                {
                    item.JellyfinType = "Season";
                    item.Series = parent;
                    item.IndexNumber = parent.Children.Where(c => c.Kind == ItemKinds.Session).ToList().IndexOf(item) + 1;
                }
                else
                {
                    item.JellyfinType = "Folder";
                }

                break;
            case ItemKinds.Video:
                if (parent is { Kind: ItemKinds.Session })
                {
                    item.JellyfinType = "Episode";
                    item.IndexNumber = parent.Children.Where(c => c.Kind == ItemKinds.Video).ToList().IndexOf(item) + 1;
                    if (parent.Parent is { Kind: ItemKinds.Collection } series)
                    {
                        item.Season = parent;
                        item.Series = series;
                        item.ParentIndexNumber = series.Children.Where(c => c.Kind == ItemKinds.Session).ToList().IndexOf(parent) + 1;
                    }
                }
                else
                {
                    item.JellyfinType = "Movie";
                }

                break;
            case ItemKinds.Image:
                item.JellyfinType = "Photo";
                item.HiddenFromJellyfin = parent is { Kind: ItemKinds.Session };
                break;
            case ItemKinds.Audio:
                item.JellyfinType = "Audio";
                item.HiddenFromJellyfin = parent is { Kind: ItemKinds.Session };
                break;
            default:
                item.JellyfinType = "Folder";
                break;
        }
    }

    /// <summary>Reads the bytes of an image from the database file.</summary>
    public (byte[] Data, string Mime)? ReadImage(string imageId)
    {
        if (Path is null || !Images.TryGetValue(imageId, out var meta))
        {
            return null;
        }

        using var conn = new SqliteConnection(ConnectionString(Path));
        conn.Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT Data FROM Image WHERE Id = $id";
        cmd.Parameters.AddWithValue("$id", meta.Id);
        return cmd.ExecuteScalar() is byte[] data ? (data, meta.Mime) : null;
    }
}

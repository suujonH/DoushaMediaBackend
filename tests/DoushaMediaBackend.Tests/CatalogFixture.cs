using Microsoft.Data.Sqlite;

namespace DoushaMediaBackend.Tests;

/// <summary>Builds a tiny catalog.db with the ARCHITECTURE §6 schema.</summary>
public static class CatalogFixture
{
    public const string Schema = """
        CREATE TABLE CatalogInfo (Key TEXT NOT NULL PRIMARY KEY, Value TEXT NOT NULL) WITHOUT ROWID;
        CREATE TABLE Library (Id TEXT NOT NULL PRIMARY KEY, Name TEXT NOT NULL, Category TEXT NOT NULL, SortOrder INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;
        CREATE TABLE Item (
            Id TEXT NOT NULL PRIMARY KEY, LibraryId TEXT NOT NULL REFERENCES Library (Id) ON DELETE CASCADE,
            ParentId TEXT REFERENCES Item (Id) ON DELETE CASCADE, Kind TEXT NOT NULL, Name TEXT NOT NULL, SortName TEXT,
            SortOrder INTEGER NOT NULL DEFAULT 0, Overview TEXT, Year INTEGER, PremiereDate INTEGER, OfficialRating TEXT,
            CommunityRating REAL, Genres TEXT, Studios TEXT, People TEXT, ProviderIds TEXT,
            Extra TEXT, DateCreated INTEGER NOT NULL, DateModified INTEGER NOT NULL) WITHOUT ROWID;
        CREATE INDEX Item_Parent ON Item (ParentId, SortOrder);
        CREATE INDEX Item_Library ON Item (LibraryId, SortOrder);
        CREATE TABLE Media (ItemId TEXT NOT NULL PRIMARY KEY REFERENCES Item (Id) ON DELETE CASCADE, SourceSha256 TEXT NOT NULL,
            Duration INTEGER NOT NULL, StoragePrefix TEXT NOT NULL, BitrateKey TEXT) WITHOUT ROWID;
        CREATE TABLE VideoRendition (ItemId TEXT NOT NULL REFERENCES Item (Id) ON DELETE CASCADE, RenditionId TEXT NOT NULL,
            Codec TEXT NOT NULL, Codecs TEXT NOT NULL, Width INTEGER NOT NULL, Height INTEGER NOT NULL, FrameRate REAL NOT NULL,
            BitRate INTEGER NOT NULL, PeakBitRate INTEGER NOT NULL, Key TEXT NOT NULL, PlaylistKey TEXT NOT NULL,
            PRIMARY KEY (ItemId, RenditionId)) WITHOUT ROWID;
        CREATE TABLE AudioTrack (ItemId TEXT NOT NULL REFERENCES Item (Id) ON DELETE CASCADE, TrackIndex INTEGER NOT NULL,
            Codec TEXT NOT NULL, Codecs TEXT NOT NULL, Channels INTEGER NOT NULL, BitRate INTEGER NOT NULL, Language TEXT, Title TEXT,
            IsDefault INTEGER NOT NULL, Key TEXT NOT NULL, PlaylistKey TEXT NOT NULL, PRIMARY KEY (ItemId, TrackIndex)) WITHOUT ROWID;
        CREATE TABLE SubtitleTrack (ItemId TEXT NOT NULL REFERENCES Item (Id) ON DELETE CASCADE, TrackIndex INTEGER NOT NULL,
            Format TEXT NOT NULL, Language TEXT, Title TEXT, IsDefault INTEGER NOT NULL, IsForced INTEGER NOT NULL, Key TEXT NOT NULL,
            PRIMARY KEY (ItemId, TrackIndex)) WITHOUT ROWID;
        CREATE TABLE Image (Id TEXT NOT NULL PRIMARY KEY, Mime TEXT NOT NULL, Width INTEGER NOT NULL, Height INTEGER NOT NULL, Data BLOB NOT NULL) WITHOUT ROWID;
        CREATE TABLE Chapter (ItemId TEXT NOT NULL REFERENCES Item (Id) ON DELETE CASCADE, ChapterIndex INTEGER NOT NULL, Start INTEGER NOT NULL,
            Name TEXT, ImageId TEXT REFERENCES Image (Id) ON DELETE SET NULL, PRIMARY KEY (ItemId, ChapterIndex)) WITHOUT ROWID;
        CREATE TABLE ItemImage (ItemId TEXT NOT NULL REFERENCES Item (Id) ON DELETE CASCADE, Type TEXT NOT NULL, Ordinal INTEGER NOT NULL DEFAULT 0,
            ImageId TEXT NOT NULL REFERENCES Image (Id), PRIMARY KEY (ItemId, Type, Ordinal)) WITHOUT ROWID;
        CREATE TABLE Trickplay (ItemId TEXT NOT NULL REFERENCES Item (Id) ON DELETE CASCADE, Width INTEGER NOT NULL, TileIndex INTEGER NOT NULL,
            IntervalMs INTEGER NOT NULL, TileColumns INTEGER NOT NULL, TileRows INTEGER NOT NULL, ImageId TEXT NOT NULL REFERENCES Image (Id),
            PRIMARY KEY (ItemId, Width, TileIndex)) WITHOUT ROWID;
        PRAGMA user_version = 2;
        """;

    public static readonly Guid MovieLib = Guid.Parse("11111111-0000-0000-0000-000000000001");
    public static readonly Guid ShowLib = Guid.Parse("11111111-0000-0000-0000-000000000002");
    public static readonly Guid Movie = Guid.Parse("22222222-0000-0000-0000-000000000001");
    public static readonly Guid Series = Guid.Parse("22222222-0000-0000-0000-000000000002");
    public static readonly Guid Season1 = Guid.Parse("22222222-0000-0000-0000-000000000003");
    public static readonly Guid Season2 = Guid.Parse("22222222-0000-0000-0000-000000000004");
    public static readonly Guid Ep1 = Guid.Parse("22222222-0000-0000-0000-000000000005");
    public static readonly Guid Ep2 = Guid.Parse("22222222-0000-0000-0000-000000000006");
    public static readonly Guid Ep3 = Guid.Parse("22222222-0000-0000-0000-000000000007");
    public static readonly Guid SessionPhoto = Guid.Parse("22222222-0000-0000-0000-000000000008");
    public static readonly Guid SessionSong = Guid.Parse("22222222-0000-0000-0000-000000000009");

    public const string PosterId = "aa00000000000000000000000000000000000000000000000000000000000001";
    public const string BackdropId = "aa00000000000000000000000000000000000000000000000000000000000002";
    public const string TileId = "aa00000000000000000000000000000000000000000000000000000000000003";
    public static readonly byte[] PosterBytes = [0x89, 0x50, 0x4E, 0x47, 1, 2, 3];

    public static string N(Guid g) => g.ToString("N");

    public static void Create(string path, string version = "1")
    {
        if (File.Exists(path))
        {
            File.Delete(path);
        }

        using var conn = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = path, Pooling = false }.ToString());
        conn.Open();
        Exec(conn, Schema);
        Exec(conn, $"INSERT INTO CatalogInfo VALUES ('Version', '{version}'), ('GeneratedAt', '1700000000000')");
        Exec(conn, $"INSERT INTO Library VALUES ('{MovieLib}', '电影', 'Video', 0), ('{ShowLib}', '剧集', 'Video', 1)");

        void Item(Guid id, Guid lib, Guid? parent, string kind, string name, int order, long created, string? genres = null) =>
            Exec(conn, "INSERT INTO Item (Id, LibraryId, ParentId, Kind, Name, SortOrder, Overview, Year, Genres, People, ProviderIds, DateCreated, DateModified) VALUES ($id, $lib, $p, $k, $n, $o, 'overview', 2020, $g, '[{\"name\":\"Actor A\",\"role\":\"Hero\",\"type\":\"Actor\"}]', '{\"Tmdb\":\"1\"}', $c, $c)",
                ("$id", id.ToString()), ("$lib", lib.ToString()), ("$p", parent?.ToString()), ("$k", kind), ("$n", name), ("$o", order), ("$g", genres ?? "[\"Drama\"]"), ("$c", created));

        Item(Movie, MovieLib, null, "Video", "Big Movie", 0, 1000);
        Item(Series, ShowLib, null, "Collection", "A Show", 0, 1000);
        Item(Season1, ShowLib, Series, "Session", "Season One", 0, 1000);
        Item(Season2, ShowLib, Series, "Session", "Season Two", 1, 1000);
        Item(Ep1, ShowLib, Season1, "Video", "Pilot", 0, 2000);
        Item(SessionPhoto, ShowLib, Season1, "Image", "Still", 1, 2000);
        Item(Ep2, ShowLib, Season1, "Video", "Second", 2, 3000);
        Item(SessionSong, ShowLib, Season1, "Audio", "Theme", 3, 3000);
        Item(Ep3, ShowLib, Season2, "Video", "Third", 0, 4000);
        Exec(conn, $"UPDATE Item SET Studios = '[\"Studio S\"]', Extra = '[{{\"name\":\"发行商\",\"value\":\"Studio S\"}},{{\"name\":\"出品年份\",\"value\":\"2023\"}}]' WHERE Id = '{Movie}'");

        Exec(conn, "INSERT INTO Image VALUES ($id, 'image/png', 400, 600, $d)", ("$id", PosterId), ("$d", PosterBytes));
        Exec(conn, "INSERT INTO Image VALUES ($id, 'image/jpeg', 1280, 720, $d)", ("$id", BackdropId), ("$d", new byte[] { 0xFF, 0xD8, 1 }));
        Exec(conn, "INSERT INTO Image VALUES ($id, 'image/jpeg', 3200, 1800, $d)", ("$id", TileId), ("$d", new byte[] { 0xFF, 0xD8, 2 }));
        Exec(conn, $"INSERT INTO ItemImage VALUES ('{Movie}', 'Primary', 0, '{PosterId}'), ('{Movie}', 'Backdrop', 0, '{BackdropId}'), ('{Series}', 'Primary', 0, '{PosterId}'), ('{SessionPhoto}', 'Primary', 0, '{PosterId}')");

        foreach (var (id, minutes) in new[] { (Movie, 100), (Ep1, 20), (Ep2, 20), (Ep3, 20) })
        {
            var sha = new string('0', 63) + (id == Movie ? "1" : "2");
            var prefix = $"media/{sha}/";
            Exec(conn, "INSERT INTO Media VALUES ($id, $sha, $d, $p, NULL)", ("$id", id.ToString()), ("$sha", sha), ("$d", minutes * 60_000L), ("$p", prefix));
            Exec(conn, $"""
                INSERT INTO VideoRendition VALUES
                ('{id}', '1080-h265', 'h265', 'hvc1.2.4.L120.90', 1920, 1080, 23.976, 4000000, 8000000, '{prefix}video/1080-h265.mp4', '{prefix}video/1080-h265.m3u8'),
                ('{id}', '720-h264', 'h264', 'avc1.64001f', 1280, 720, 23.976, 3000000, 6000000, '{prefix}video/720-h264.mp4', '{prefix}video/720-h264.m3u8'),
                ('{id}', '480-h264', 'h264', 'avc1.64001e', 854, 480, 23.976, 1000000, 2000000, '{prefix}video/480-h264.mp4', '{prefix}video/480-h264.m3u8')
                """);
            Exec(conn, $"""
                INSERT INTO AudioTrack VALUES
                ('{id}', 0, 'aac', 'mp4a.40.2', 2, 192000, 'jpn', NULL, 1, '{prefix}audio/0.mp4', '{prefix}audio/0.m3u8'),
                ('{id}', 1, 'aac', 'mp4a.40.2', 6, 384000, 'eng', 'Commentary', 0, '{prefix}audio/1.mp4', '{prefix}audio/1.m3u8')
                """);
            Exec(conn, $"INSERT INTO SubtitleTrack VALUES ('{id}', 0, 'webvtt', 'chi', NULL, 1, 0, '{prefix}subs/0.vtt')");
        }

        Exec(conn, $"INSERT INTO Media VALUES ('{SessionSong}', 'abc', 180000, 'media/abc/', NULL)");
        Exec(conn, $"INSERT INTO AudioTrack VALUES ('{SessionSong}', 0, 'aac', 'mp4a.40.2', 2, 192000, 'jpn', NULL, 1, 'media/abc/audio/0.mp4', 'media/abc/audio/0.m3u8')");
        Exec(conn, $"INSERT INTO Chapter VALUES ('{Movie}', 0, 0, 'Opening', '{PosterId}'), ('{Movie}', 1, 600000, 'Middle', NULL)");
        Exec(conn, $"INSERT INTO Trickplay VALUES ('{Movie}', 320, 0, 10000, 10, 10, '{TileId}'), ('{Movie}', 320, 1, 10000, 10, 10, '{TileId}')");
    }

    private static void Exec(SqliteConnection conn, string sql, params (string, object?)[] args)
    {
        using var cmd = conn.CreateCommand();
        cmd.CommandText = sql;
        foreach (var (name, value) in args)
        {
            cmd.Parameters.AddWithValue(name, value ?? DBNull.Value);
        }

        cmd.ExecuteNonQuery();
    }
}

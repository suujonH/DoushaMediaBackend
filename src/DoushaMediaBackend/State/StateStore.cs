using System.Globalization;
using System.Security.Cryptography;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.Options;

namespace DoushaMediaBackend.State;

public sealed record UserRecord(Guid Id, string Name, string? PasswordHash, bool IsAdmin, long CreatedAt, long? LastLoginAt, long? LastActivityAt)
{
    public bool HasPassword => !string.IsNullOrEmpty(PasswordHash);
}

public sealed record TokenRecord(string Token, Guid UserId, string? DeviceId, string? DeviceName, string? Client, string? AppVersion, long CreatedAt, long LastSeenAt);

public sealed class UserItemData
{
    public Guid ItemId { get; init; }
    public long PlaybackPositionTicks { get; set; }
    public int PlayCount { get; set; }
    public bool Played { get; set; }
    public bool IsFavorite { get; set; }
    public long? LastPlayedAt { get; set; }
}

/// <summary>
/// Backend-owned state.db: users, access tokens, play state and display preferences.
/// </summary>
public sealed class StateStore
{
    private readonly string _connectionString;

    public StateStore(IOptions<DoushaOptions> options)
    {
        var dir = options.Value.ResolveDataDir();
        Directory.CreateDirectory(dir);
        _connectionString = new SqliteConnectionStringBuilder { DataSource = Path.Combine(dir, "state.db"), Mode = SqliteOpenMode.ReadWriteCreate }.ToString();
        Migrate();
        ServerId = GetOrCreateServerId();
    }

    /// <summary>Stable server id (Jellyfin "N" format).</summary>
    public string ServerId { get; }

    private SqliteConnection Open()
    {
        var conn = new SqliteConnection(_connectionString);
        conn.Open();
        return conn;
    }

    private static SqliteCommand Cmd(SqliteConnection conn, string sql, params (string Name, object? Value)[] args)
    {
        var cmd = conn.CreateCommand();
        cmd.CommandText = sql;
        foreach (var (name, value) in args)
        {
            cmd.Parameters.AddWithValue(name, value ?? DBNull.Value);
        }

        return cmd;
    }

    private void Migrate()
    {
        using var conn = Open();
        using var cmd = Cmd(conn, """
            PRAGMA journal_mode=WAL;
            CREATE TABLE IF NOT EXISTS Meta (Key TEXT NOT NULL PRIMARY KEY, Value TEXT NOT NULL) WITHOUT ROWID;
            CREATE TABLE IF NOT EXISTS User (
                Id TEXT NOT NULL PRIMARY KEY, Name TEXT NOT NULL UNIQUE COLLATE NOCASE, PasswordHash TEXT,
                IsAdmin INTEGER NOT NULL, CreatedAt INTEGER NOT NULL, LastLoginAt INTEGER, LastActivityAt INTEGER) WITHOUT ROWID;
            CREATE TABLE IF NOT EXISTS Token (
                Token TEXT NOT NULL PRIMARY KEY, UserId TEXT NOT NULL REFERENCES User (Id) ON DELETE CASCADE,
                DeviceId TEXT, DeviceName TEXT, Client TEXT, AppVersion TEXT, CreatedAt INTEGER NOT NULL, LastSeenAt INTEGER NOT NULL) WITHOUT ROWID;
            CREATE TABLE IF NOT EXISTS UserData (
                UserId TEXT NOT NULL, ItemId TEXT NOT NULL, PositionTicks INTEGER NOT NULL DEFAULT 0, PlayCount INTEGER NOT NULL DEFAULT 0,
                Played INTEGER NOT NULL DEFAULT 0, IsFavorite INTEGER NOT NULL DEFAULT 0, LastPlayedAt INTEGER,
                PRIMARY KEY (UserId, ItemId)) WITHOUT ROWID;
            CREATE TABLE IF NOT EXISTS DisplayPreferences (
                UserId TEXT NOT NULL, PrefId TEXT NOT NULL, Client TEXT NOT NULL, Json TEXT NOT NULL,
                PRIMARY KEY (UserId, PrefId, Client)) WITHOUT ROWID;
            """);
        cmd.ExecuteNonQuery();
    }

    private string GetOrCreateServerId()
    {
        using var conn = Open();
        using (var get = Cmd(conn, "SELECT Value FROM Meta WHERE Key = 'ServerId'"))
        {
            if (get.ExecuteScalar() is string id)
            {
                return id;
            }
        }

        var created = Guid.NewGuid().ToString("N");
        using var set = Cmd(conn, "INSERT INTO Meta (Key, Value) VALUES ('ServerId', $v)", ("$v", created));
        set.ExecuteNonQuery();
        return created;
    }

    private static long Now() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    // ---- Users ----

    private static UserRecord ReadUser(SqliteDataReader r) => new(
        Guid.Parse(r.GetString(0)), r.GetString(1), r.IsDBNull(2) ? null : r.GetString(2), r.GetInt64(3) != 0, r.GetInt64(4),
        r.IsDBNull(5) ? null : r.GetInt64(5), r.IsDBNull(6) ? null : r.GetInt64(6));

    private const string UserColumns = "Id, Name, PasswordHash, IsAdmin, CreatedAt, LastLoginAt, LastActivityAt";

    public List<UserRecord> GetUsers()
    {
        using var conn = Open();
        using var cmd = Cmd(conn, $"SELECT {UserColumns} FROM User ORDER BY Name");
        using var r = cmd.ExecuteReader();
        var list = new List<UserRecord>();
        while (r.Read())
        {
            list.Add(ReadUser(r));
        }

        return list;
    }

    public bool HasUsers()
    {
        using var conn = Open();
        using var cmd = Cmd(conn, "SELECT count(*) FROM User");
        return (long)cmd.ExecuteScalar()! > 0;
    }

    /// <summary>True once an administrator exists (the first-run wizard is then closed).</summary>
    public bool HasAdmin()
    {
        using var conn = Open();
        using var cmd = Cmd(conn, "SELECT count(*) FROM User WHERE IsAdmin = 1");
        return (long)cmd.ExecuteScalar()! > 0;
    }

    public UserRecord? GetUser(Guid id)
    {
        using var conn = Open();
        using var cmd = Cmd(conn, $"SELECT {UserColumns} FROM User WHERE Id = $id", ("$id", id.ToString("N")));
        using var r = cmd.ExecuteReader();
        return r.Read() ? ReadUser(r) : null;
    }

    public UserRecord? GetUserByName(string name)
    {
        using var conn = Open();
        using var cmd = Cmd(conn, $"SELECT {UserColumns} FROM User WHERE Name = $n", ("$n", name));
        using var r = cmd.ExecuteReader();
        return r.Read() ? ReadUser(r) : null;
    }

    public UserRecord CreateUser(string name, string? password, bool isAdmin)
    {
        var user = new UserRecord(Guid.NewGuid(), name, string.IsNullOrEmpty(password) ? null : HashPassword(password), isAdmin, Now(), null, null);
        using var conn = Open();
        using var cmd = Cmd(conn, "INSERT INTO User (Id, Name, PasswordHash, IsAdmin, CreatedAt) VALUES ($id, $n, $p, $a, $c)",
            ("$id", user.Id.ToString("N")), ("$n", name), ("$p", user.PasswordHash), ("$a", isAdmin ? 1 : 0), ("$c", user.CreatedAt));
        cmd.ExecuteNonQuery();
        return user;
    }

    public void SetPassword(Guid userId, string? password)
    {
        using var conn = Open();
        using var cmd = Cmd(conn, "UPDATE User SET PasswordHash = $p WHERE Id = $id",
            ("$p", string.IsNullOrEmpty(password) ? null : HashPassword(password)), ("$id", userId.ToString("N")));
        cmd.ExecuteNonQuery();
    }

    public void SetAdmin(Guid userId, bool isAdmin)
    {
        using var conn = Open();
        using var cmd = Cmd(conn, "UPDATE User SET IsAdmin = $a WHERE Id = $id", ("$a", isAdmin ? 1 : 0), ("$id", userId.ToString("N")));
        cmd.ExecuteNonQuery();
    }

    public static string HashPassword(string password)
    {
        const int iterations = 100_000;
        var salt = RandomNumberGenerator.GetBytes(16);
        var hash = Rfc2898DeriveBytes.Pbkdf2(password, salt, iterations, HashAlgorithmName.SHA256, 32);
        return string.Create(CultureInfo.InvariantCulture, $"pbkdf2-sha256${iterations}${Convert.ToBase64String(salt)}${Convert.ToBase64String(hash)}");
    }

    public static bool VerifyPassword(UserRecord user, string? password)
    {
        if (!user.HasPassword)
        {
            return string.IsNullOrEmpty(password);
        }

        var parts = user.PasswordHash!.Split('$');
        if (parts.Length != 4 || parts[0] != "pbkdf2-sha256" || !int.TryParse(parts[1], CultureInfo.InvariantCulture, out var iterations))
        {
            return false;
        }

        var salt = Convert.FromBase64String(parts[2]);
        var expected = Convert.FromBase64String(parts[3]);
        var actual = Rfc2898DeriveBytes.Pbkdf2(password ?? "", salt, iterations, HashAlgorithmName.SHA256, expected.Length);
        return CryptographicOperations.FixedTimeEquals(actual, expected);
    }

    // ---- Tokens ----

    public TokenRecord CreateToken(Guid userId, string? deviceId, string? deviceName, string? client, string? appVersion)
    {
        var token = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(16));
        var now = Now();
        using var conn = Open();
        using var tx = conn.BeginTransaction();
        if (!string.IsNullOrEmpty(deviceId))
        {
            // One token per user and device, as Jellyfin does.
            using var del = Cmd(conn, "DELETE FROM Token WHERE UserId = $u AND DeviceId = $d", ("$u", userId.ToString("N")), ("$d", deviceId));
            del.Transaction = tx;
            del.ExecuteNonQuery();
        }

        using (var ins = Cmd(conn, "INSERT INTO Token (Token, UserId, DeviceId, DeviceName, Client, AppVersion, CreatedAt, LastSeenAt) VALUES ($t, $u, $d, $n, $c, $v, $now, $now)",
                   ("$t", token), ("$u", userId.ToString("N")), ("$d", deviceId), ("$n", deviceName), ("$c", client), ("$v", appVersion), ("$now", now)))
        {
            ins.Transaction = tx;
            ins.ExecuteNonQuery();
        }

        using (var upd = Cmd(conn, "UPDATE User SET LastLoginAt = $now, LastActivityAt = $now WHERE Id = $u", ("$now", now), ("$u", userId.ToString("N"))))
        {
            upd.Transaction = tx;
            upd.ExecuteNonQuery();
        }

        tx.Commit();
        return new TokenRecord(token, userId, deviceId, deviceName, client, appVersion, now, now);
    }

    public TokenRecord? GetToken(string token)
    {
        using var conn = Open();
        using var cmd = Cmd(conn, "SELECT Token, UserId, DeviceId, DeviceName, Client, AppVersion, CreatedAt, LastSeenAt FROM Token WHERE Token = $t", ("$t", token));
        using var r = cmd.ExecuteReader();
        return r.Read() ? ReadToken(r) : null;
    }

    public List<TokenRecord> GetTokens(Guid? userId)
    {
        using var conn = Open();
        using var cmd = userId is null
            ? Cmd(conn, "SELECT Token, UserId, DeviceId, DeviceName, Client, AppVersion, CreatedAt, LastSeenAt FROM Token ORDER BY LastSeenAt DESC")
            : Cmd(conn, "SELECT Token, UserId, DeviceId, DeviceName, Client, AppVersion, CreatedAt, LastSeenAt FROM Token WHERE UserId = $u ORDER BY LastSeenAt DESC", ("$u", userId.Value.ToString("N")));
        using var r = cmd.ExecuteReader();
        var list = new List<TokenRecord>();
        while (r.Read())
        {
            list.Add(ReadToken(r));
        }

        return list;
    }

    private static TokenRecord ReadToken(SqliteDataReader r) => new(r.GetString(0), Guid.Parse(r.GetString(1)),
        r.IsDBNull(2) ? null : r.GetString(2), r.IsDBNull(3) ? null : r.GetString(3), r.IsDBNull(4) ? null : r.GetString(4),
        r.IsDBNull(5) ? null : r.GetString(5), r.GetInt64(6), r.GetInt64(7));

    public void TouchToken(string token)
    {
        using var conn = Open();
        using var cmd = Cmd(conn, """
            UPDATE Token SET LastSeenAt = $now WHERE Token = $t;
            UPDATE User SET LastActivityAt = $now WHERE Id = (SELECT UserId FROM Token WHERE Token = $t);
            """, ("$now", Now()), ("$t", token));
        cmd.ExecuteNonQuery();
    }

    public void DeleteToken(string token)
    {
        using var conn = Open();
        using var cmd = Cmd(conn, "DELETE FROM Token WHERE Token = $t", ("$t", token));
        cmd.ExecuteNonQuery();
    }

    // ---- User data ----

    public Dictionary<Guid, UserItemData> GetUserData(Guid userId)
    {
        using var conn = Open();
        using var cmd = Cmd(conn, "SELECT ItemId, PositionTicks, PlayCount, Played, IsFavorite, LastPlayedAt FROM UserData WHERE UserId = $u", ("$u", userId.ToString("N")));
        using var r = cmd.ExecuteReader();
        var map = new Dictionary<Guid, UserItemData>();
        while (r.Read())
        {
            if (Guid.TryParse(r.GetString(0), out var itemId))
            {
                map[itemId] = new UserItemData
                {
                    ItemId = itemId,
                    PlaybackPositionTicks = r.GetInt64(1),
                    PlayCount = r.GetInt32(2),
                    Played = r.GetInt64(3) != 0,
                    IsFavorite = r.GetInt64(4) != 0,
                    LastPlayedAt = r.IsDBNull(5) ? null : r.GetInt64(5),
                };
            }
        }

        return map;
    }

    /// <summary>Reads, changes and writes the play state of one or more items in one transaction.</summary>
    public void UpdateUserData(Guid userId, IEnumerable<Guid> itemIds, Action<UserItemData> change)
    {
        using var conn = Open();
        using var tx = conn.BeginTransaction();
        foreach (var itemId in itemIds)
        {
            var data = new UserItemData { ItemId = itemId };
            using (var get = Cmd(conn, "SELECT PositionTicks, PlayCount, Played, IsFavorite, LastPlayedAt FROM UserData WHERE UserId = $u AND ItemId = $i",
                       ("$u", userId.ToString("N")), ("$i", itemId.ToString("N"))))
            {
                get.Transaction = tx;
                using var r = get.ExecuteReader();
                if (r.Read())
                {
                    data.PlaybackPositionTicks = r.GetInt64(0);
                    data.PlayCount = r.GetInt32(1);
                    data.Played = r.GetInt64(2) != 0;
                    data.IsFavorite = r.GetInt64(3) != 0;
                    data.LastPlayedAt = r.IsDBNull(4) ? null : r.GetInt64(4);
                }
            }

            change(data);
            using var put = Cmd(conn, """
                INSERT INTO UserData (UserId, ItemId, PositionTicks, PlayCount, Played, IsFavorite, LastPlayedAt) VALUES ($u, $i, $p, $c, $pl, $f, $l)
                ON CONFLICT (UserId, ItemId) DO UPDATE SET PositionTicks = $p, PlayCount = $c, Played = $pl, IsFavorite = $f, LastPlayedAt = $l
                """,
                ("$u", userId.ToString("N")), ("$i", itemId.ToString("N")), ("$p", data.PlaybackPositionTicks), ("$c", data.PlayCount),
                ("$pl", data.Played ? 1 : 0), ("$f", data.IsFavorite ? 1 : 0), ("$l", data.LastPlayedAt));
            put.Transaction = tx;
            put.ExecuteNonQuery();
        }

        tx.Commit();
    }

    // ---- Display preferences ----

    public string? GetDisplayPreferences(Guid userId, string prefId, string client)
    {
        using var conn = Open();
        using var cmd = Cmd(conn, "SELECT Json FROM DisplayPreferences WHERE UserId = $u AND PrefId = $p AND Client = $c",
            ("$u", userId.ToString("N")), ("$p", prefId), ("$c", client));
        return cmd.ExecuteScalar() as string;
    }

    public void SetDisplayPreferences(Guid userId, string prefId, string client, string json)
    {
        using var conn = Open();
        using var cmd = Cmd(conn, """
            INSERT INTO DisplayPreferences (UserId, PrefId, Client, Json) VALUES ($u, $p, $c, $j)
            ON CONFLICT (UserId, PrefId, Client) DO UPDATE SET Json = $j
            """, ("$u", userId.ToString("N")), ("$p", prefId), ("$c", client), ("$j", json));
        cmd.ExecuteNonQuery();
    }
}

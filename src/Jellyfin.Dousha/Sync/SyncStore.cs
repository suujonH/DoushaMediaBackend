using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.Data.Sqlite;

namespace Jellyfin.Dousha.Sync;

/// <summary>The mirror of the manager's tables and the sync lease.</summary>
public sealed class SyncStore
{
    internal const long LeaseMs = 300_000;
    private const int MaxPushChanges = 2000;

    private readonly DoushaDatabase _database;

    public SyncStore(DoushaDatabase database)
    {
        _database = database;
        using var connection = database.Open();
        foreach (var table in SyncTables.All)
        {
            var columns = Columns(table);
            DoushaDatabase.Execute(connection, $"CREATE TABLE IF NOT EXISTS \"{table.Name}\" ({columns}, PRIMARY KEY ({Quote(table.Key)})) WITHOUT ROWID");
            DoushaDatabase.Execute(connection, $"CREATE TABLE IF NOT EXISTS \"Snap_{table.Name}\" ({columns})");
        }

        DoushaDatabase.Execute(connection, "CREATE TABLE IF NOT EXISTS SyncMeta (Key TEXT NOT NULL PRIMARY KEY, Value TEXT NOT NULL) WITHOUT ROWID");
        DoushaDatabase.Execute(connection, "CREATE TABLE IF NOT EXISTS SyncLease (Id INTEGER NOT NULL PRIMARY KEY, CenterId TEXT NOT NULL, Token TEXT NOT NULL, ExpiresAt INTEGER NOT NULL)");
    }

    /// <summary>Raised after the mirrored rows changed.</summary>
    public event EventHandler? Applied;

    internal Func<long> Clock { get; set; } = () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    internal (string Token, long ExpiresAt, long AppliedSeq, int SchemaVersion) AcquireLease(string centerId, string? token)
    {
        using var connection = _database.Open();
        using var transaction = connection.BeginTransaction();
        var now = Clock();
        var (holder, current, expiresAt) = ReadLease(connection, transaction);
        if (holder is not null && expiresAt > now && holder != centerId)
        {
            throw new SyncException(409, "同步租约被占用", Holder(holder, expiresAt));
        }

        if (holder != centerId || token is null || token != current)
        {
            token = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(24));
        }

        DoushaDatabase.Execute(
            connection,
            "INSERT OR REPLACE INTO SyncLease (Id, CenterId, Token, ExpiresAt) VALUES (1, $center, $token, $expires)",
            transaction,
            ("$center", centerId),
            ("$token", token),
            ("$expires", now + LeaseMs));
        var result = (token, now + LeaseMs, ReadNumber(connection, transaction, "AppliedSeq"), (int)ReadNumber(connection, transaction, "SchemaVersion"));
        transaction.Commit();
        return result;
    }

    /// <summary>Checks and extends the lease; throws 409 otherwise.</summary>
    internal void RequireLease(string? token)
    {
        using var connection = _database.Open();
        var now = Clock();
        var changed = DoushaDatabase.Execute(
            connection,
            "UPDATE SyncLease SET ExpiresAt = $next WHERE Id = 1 AND Token = $token AND ExpiresAt > $now",
            null,
            ("$next", now + LeaseMs),
            ("$token", token ?? string.Empty),
            ("$now", now));
        if (changed != 1)
        {
            var (holder, _, expiresAt) = ReadLease(connection, null);
            throw new SyncException(409, "同步租约无效", Holder(holder ?? string.Empty, expiresAt));
        }
    }

    /// <summary>Applies a push; a 412 answer carries the applied sequence.</summary>
    internal (bool Ok, long AppliedSeq) Push(long baseSeq, long upToSeq, JsonElement changes)
    {
        if (changes.ValueKind != JsonValueKind.Array)
        {
            throw SyncException.BadRequest("changes 格式错误");
        }

        if (changes.GetArrayLength() > MaxPushChanges)
        {
            throw SyncException.BadRequest("changes 过多");
        }

        if (upToSeq < baseSeq)
        {
            throw SyncException.BadRequest("upToSeq 不能小于 baseSeq");
        }

        using var connection = _database.Open();
        using var transaction = connection.BeginTransaction();
        var applied = ReadNumber(connection, transaction, "AppliedSeq");
        if (applied != baseSeq)
        {
            return (false, applied);
        }

        var parsed = changes.EnumerateArray().Select(ParseChange).ToList();
        foreach (var table in SyncTables.All)
        {
            foreach (var change in parsed.Where(c => c.Table == table && c.Row is null))
            {
                var where = string.Join(" AND ", table.Key.Select((k, i) => $"\"{k}\" = $p{i}"));
                DoushaDatabase.Execute(connection, $"DELETE FROM \"{table.Name}\" WHERE {where}", transaction, Values(change.Key));
            }
        }

        foreach (var table in SyncTables.All)
        {
            Insert(connection, transaction, table, table.Name, parsed.Where(c => c.Table == table && c.Row is not null).Select(c => c.Row!));
        }

        WriteMeta(connection, transaction, "AppliedSeq", upToSeq);
        transaction.Commit();
        Applied?.Invoke(this, EventArgs.Empty);
        return (true, upToSeq);
    }

    /// <summary>Collects one snapshot part; the last one swaps everything in within the same transaction.</summary>
    internal long Snapshot(long part, bool last, long upToSeq, JsonElement tables)
    {
        if (tables.ValueKind != JsonValueKind.Object)
        {
            throw SyncException.BadRequest("请求体格式错误");
        }

        var parsed = new List<(SyncTable Table, List<object?[]> Rows)>();
        foreach (var property in tables.EnumerateObject())
        {
            var table = SyncTables.Find(property.Name) ?? throw SyncException.BadRequest($"未知的表 {property.Name}");
            if (property.Value.ValueKind != JsonValueKind.Array)
            {
                throw SyncException.BadRequest($"{table.Name} 的行格式错误");
            }

            var rows = property.Value.EnumerateArray()
                .Select((r, i) => SyncTables.ParseRow(table, r) ?? throw SyncException.BadRequest($"{table.Name} 的第 {i + 1} 行格式错误"))
                .ToList();
            parsed.Add((table, rows));
        }

        using var connection = _database.Open();
        using var transaction = connection.BeginTransaction();
        if (part == 0)
        {
            foreach (var table in SyncTables.All)
            {
                DoushaDatabase.Execute(connection, $"DELETE FROM \"Snap_{table.Name}\"", transaction);
            }
        }
        else if (ReadNumber(connection, transaction, "SnapshotNext") != part)
        {
            throw SyncException.BadRequest("快照分片顺序错误");
        }

        foreach (var (table, rows) in parsed)
        {
            Insert(connection, transaction, table, "Snap_" + table.Name, rows);
        }

        if (last)
        {
            foreach (var table in SyncTables.All)
            {
                var columns = Columns(table);
                DoushaDatabase.Execute(connection, $"DELETE FROM \"{table.Name}\"", transaction);
                DoushaDatabase.Execute(connection, $"INSERT OR REPLACE INTO \"{table.Name}\" ({columns}) SELECT {columns} FROM \"Snap_{table.Name}\"", transaction);
                DoushaDatabase.Execute(connection, $"DELETE FROM \"Snap_{table.Name}\"", transaction);
            }

            WriteMeta(connection, transaction, "AppliedSeq", upToSeq);
            WriteMeta(connection, transaction, "SchemaVersion", SyncTables.SchemaVersion);
            DoushaDatabase.Execute(connection, "DELETE FROM SyncMeta WHERE Key = 'SnapshotNext'", transaction);
        }
        else
        {
            WriteMeta(connection, transaction, "SnapshotNext", part + 1);
        }

        var applied = ReadNumber(connection, transaction, "AppliedSeq");
        transaction.Commit();
        if (last)
        {
            Applied?.Invoke(this, EventArgs.Empty);
        }

        return applied;
    }

    /// <summary>All mirrored rows, read consistently. Values are string, long, double or null.</summary>
    internal Dictionary<string, List<Dictionary<string, object?>>> ReadAll()
    {
        using var connection = _database.Open();
        using var transaction = connection.BeginTransaction(deferred: true);
        var result = new Dictionary<string, List<Dictionary<string, object?>>>(StringComparer.Ordinal);
        foreach (var table in SyncTables.All)
        {
            using var command = connection.CreateCommand();
            command.Transaction = transaction;
            command.CommandText = $"SELECT {Columns(table)} FROM \"{table.Name}\"";
            using var reader = command.ExecuteReader();
            var rows = result[table.Name] = [];
            while (reader.Read())
            {
                var row = new Dictionary<string, object?>(StringComparer.Ordinal);
                for (var i = 0; i < table.Columns.Length; i++)
                {
                    row[table.Columns[i]] = reader.IsDBNull(i) ? null : reader.GetValue(i);
                }

                rows.Add(row);
            }
        }

        return result;
    }

    private static (SyncTable Table, object[] Key, object?[]? Row) ParseChange(JsonElement item, int index)
    {
        var error = SyncException.BadRequest($"第 {index + 1} 条变更格式错误");
        if (item.ValueKind != JsonValueKind.Object
            || !item.TryGetProperty("table", out var name) || name.ValueKind != JsonValueKind.String
            || SyncTables.Find(name.GetString()) is not { } table
            || !item.TryGetProperty("key", out var key) || key.ValueKind != JsonValueKind.Array || key.GetArrayLength() != table.Key.Length
            || !item.TryGetProperty("op", out var op) || op.ValueKind != JsonValueKind.String)
        {
            throw error;
        }

        var keys = key.EnumerateArray()
            .Select(k => k.ValueKind is JsonValueKind.String or JsonValueKind.Number && SyncTables.TryScalar(k, out var v) ? v! : throw error)
            .ToArray();
        return op.GetString() switch
        {
            "D" => (table, keys, null),
            "U" when item.TryGetProperty("row", out var row) && SyncTables.ParseRow(table, row) is { } values => (table, keys, values),
            _ => throw error
        };
    }

    private static void Insert(SqliteConnection connection, SqliteTransaction transaction, SyncTable table, string target, IEnumerable<object?[]> rows)
    {
        var parameters = string.Join(", ", table.Columns.Select((_, i) => "$p" + i.ToString(CultureInfo.InvariantCulture)));
        var sql = $"INSERT OR REPLACE INTO \"{target}\" ({Columns(table)}) VALUES ({parameters})";
        foreach (var row in rows)
        {
            DoushaDatabase.Execute(connection, sql, transaction, Values(row));
        }
    }

    private static (string Name, object? Value)[] Values(object?[] values)
        => values.Select((v, i) => ("$p" + i.ToString(CultureInfo.InvariantCulture), v)).ToArray();

    private static string Quote(string[] names) => "\"" + string.Join("\", \"", names) + "\"";

    private static string Columns(SyncTable table) => Quote(table.Columns);

    private static Dictionary<string, object> Holder(string holder, long expiresAt)
        => new() { ["holder"] = holder, ["expiresAt"] = expiresAt };

    private static (string? Holder, string? Token, long ExpiresAt) ReadLease(SqliteConnection connection, SqliteTransaction? transaction)
    {
        using var command = connection.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = "SELECT CenterId, Token, ExpiresAt FROM SyncLease WHERE Id = 1";
        using var reader = command.ExecuteReader();
        return reader.Read() ? (reader.GetString(0), reader.GetString(1), reader.GetInt64(2)) : (null, null, 0);
    }

    private static long ReadNumber(SqliteConnection connection, SqliteTransaction transaction, string key)
    {
        using var command = connection.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = "SELECT Value FROM SyncMeta WHERE Key = $key";
        command.Parameters.AddWithValue("$key", key);
        return long.TryParse(command.ExecuteScalar() as string, CultureInfo.InvariantCulture, out var value) ? value : 0;
    }

    private static void WriteMeta(SqliteConnection connection, SqliteTransaction transaction, string key, long value)
        => DoushaDatabase.Execute(
            connection,
            "INSERT OR REPLACE INTO SyncMeta (Key, Value) VALUES ($key, $value)",
            transaction,
            ("$key", key),
            ("$value", value.ToString(CultureInfo.InvariantCulture)));
}

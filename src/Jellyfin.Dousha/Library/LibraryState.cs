using System;
using System.Collections.Generic;
using System.Text.Json;
using Microsoft.Data.Sqlite;

namespace Jellyfin.Dousha.Library;

internal sealed record StoredLibrary(string Name, string Folder);

internal sealed record StoredItem(string Library, int Depth, ItemType Type, string Hash, string? Rating, MediaEntry? Media);

/// <summary>What has been applied to Jellyfin.</summary>
public sealed class LibraryState
{
    private readonly DoushaDatabase _database;

    public LibraryState(DoushaDatabase database)
    {
        _database = database;
        Run("CREATE TABLE IF NOT EXISTS DoushaLibrary (Id TEXT NOT NULL PRIMARY KEY, Name TEXT NOT NULL, Folder TEXT NOT NULL)");
        Run("CREATE TABLE IF NOT EXISTS DoushaItem (Id TEXT NOT NULL PRIMARY KEY, Library TEXT NOT NULL, Depth INTEGER NOT NULL, Type TEXT NOT NULL, Hash TEXT NOT NULL, Rating TEXT, Media TEXT)");
        Run("CREATE TABLE IF NOT EXISTS DoushaImage (Owner TEXT NOT NULL, Type TEXT NOT NULL, Signature TEXT NOT NULL, PRIMARY KEY (Owner, Type))");
    }

    internal Dictionary<string, StoredLibrary> Libraries()
    {
        var result = new Dictionary<string, StoredLibrary>(StringComparer.Ordinal);
        Read("SELECT Id, Name, Folder FROM DoushaLibrary", r => result[r.GetString(0)] = new StoredLibrary(r.GetString(1), r.GetString(2)));
        return result;
    }

    internal void Set(string sourceId, StoredLibrary library)
        => Run("INSERT OR REPLACE INTO DoushaLibrary (Id, Name, Folder) VALUES ($id, $name, $folder)", ("$id", sourceId), ("$name", library.Name), ("$folder", library.Folder));

    internal void RemoveLibrary(string sourceId) => Run("DELETE FROM DoushaLibrary WHERE Id = $id", ("$id", sourceId));

    internal Dictionary<Guid, StoredItem> Items()
    {
        var result = new Dictionary<Guid, StoredItem>();
        Read("SELECT Id, Library, Depth, Type, Hash, Rating, Media FROM DoushaItem", r => result[Guid.Parse(r.GetString(0))] = new StoredItem(
            r.GetString(1),
            r.GetInt32(2),
            Enum.Parse<ItemType>(r.GetString(3)),
            r.GetString(4),
            r.IsDBNull(5) ? null : r.GetString(5),
            r.IsDBNull(6) ? null : JsonSerializer.Deserialize<MediaEntry>(r.GetString(6))));
        return result;
    }

    internal void Set(Guid id, StoredItem item)
        => Run(
            "INSERT OR REPLACE INTO DoushaItem (Id, Library, Depth, Type, Hash, Rating, Media) VALUES ($id, $library, $depth, $type, $hash, $rating, $media)",
            ("$id", id.ToString("N")),
            ("$library", item.Library),
            ("$depth", item.Depth),
            ("$type", item.Type.ToString()),
            ("$hash", item.Hash),
            ("$rating", item.Rating),
            ("$media", item.Media is null ? null : JsonSerializer.Serialize(item.Media)));

    internal void RemoveItem(Guid id)
    {
        Run("DELETE FROM DoushaItem WHERE Id = $id", ("$id", id.ToString("N")));
        RemovePictures(id);
    }

    internal Dictionary<string, string> Pictures(Guid owner)
    {
        var result = new Dictionary<string, string>(StringComparer.Ordinal);
        Read("SELECT Type, Signature FROM DoushaImage WHERE Owner = $owner", r => result[r.GetString(0)] = r.GetString(1), ("$owner", owner.ToString("N")));
        return result;
    }

    internal void SetPictures(Guid owner, string type, string? signature)
    {
        if (signature is null)
        {
            Run("DELETE FROM DoushaImage WHERE Owner = $owner AND Type = $type", ("$owner", owner.ToString("N")), ("$type", type));
        }
        else
        {
            Run("INSERT OR REPLACE INTO DoushaImage (Owner, Type, Signature) VALUES ($owner, $type, $signature)", ("$owner", owner.ToString("N")), ("$type", type), ("$signature", signature));
        }
    }

    internal void RemovePictures(Guid owner) => Run("DELETE FROM DoushaImage WHERE Owner = $owner", ("$owner", owner.ToString("N")));

    private void Run(string sql, params (string Name, object? Value)[] values)
    {
        using var connection = _database.Open();
        DoushaDatabase.Execute(connection, sql, null, values);
    }

    private void Read(string sql, Action<SqliteDataReader> row, params (string Name, object Value)[] values)
    {
        using var connection = _database.Open();
        using var command = connection.CreateCommand();
        command.CommandText = sql;
        foreach (var (name, value) in values)
        {
            command.Parameters.AddWithValue(name, value);
        }

        using var reader = command.ExecuteReader();
        while (reader.Read())
        {
            row(reader);
        }
    }
}

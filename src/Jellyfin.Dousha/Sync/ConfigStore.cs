using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Jellyfin.Dousha.Sync;

/// <summary>The pushed configuration, kept in dousha.db. It holds credentials: never log or return it.</summary>
public sealed class ConfigStore : IDoushaConfigStore
{
    private readonly DoushaDatabase _database;
    private volatile DoushaConfig _current;

    public ConfigStore(DoushaDatabase database)
    {
        _database = database;
        using var connection = database.Open();
        DoushaDatabase.Execute(connection, "CREATE TABLE IF NOT EXISTS Config (Id INTEGER NOT NULL PRIMARY KEY, Value TEXT NOT NULL)");
        using var command = connection.CreateCommand();
        command.CommandText = "SELECT Value FROM Config WHERE Id = 1";
        _current = command.ExecuteScalar() is string json ? JsonSerializer.Deserialize<DoushaConfig>(json) ?? DoushaConfig.Empty : DoushaConfig.Empty;
    }

    public event EventHandler? Changed;

    public DoushaConfig Current => _current;

    internal void Save(DoushaConfig config)
    {
        using (var connection = _database.Open())
        {
            DoushaDatabase.Execute(connection, "INSERT OR REPLACE INTO Config (Id, Value) VALUES (1, $value)", null, ("$value", JsonSerializer.Serialize(config)));
        }

        _current = config;
        Changed?.Invoke(this, EventArgs.Empty);
    }

    internal static DoushaConfig Parse(JsonElement body)
    {
        if (body.ValueKind != JsonValueKind.Object || !body.TryGetProperty("storages", out var list) || list.ValueKind != JsonValueKind.Array)
        {
            throw SyncException.BadRequest("配置格式错误");
        }

        var storages = new List<StorageConfig>();
        foreach (var storage in list.EnumerateArray().Select(ParseStorage).OfType<StorageConfig>())
        {
            storages.Add(storage.IsDefault && storages.Any(s => s.IsDefault) ? storage with { IsDefault = false } : storage);
        }

        WorkerConfig? worker = null;
        if (body.TryGetProperty("worker", out var w) && Text(w, "url") is { } url && Text(w, "secret") is { } secret)
        {
            worker = new WorkerConfig(url.TrimEnd('/'), secret);
        }

        var libraries = new Dictionary<string, string?>(StringComparer.OrdinalIgnoreCase);
        if (body.TryGetProperty("libraries", out var entries) && entries.ValueKind == JsonValueKind.Array)
        {
            foreach (var entry in entries.EnumerateArray())
            {
                if (Text(entry, "id") is { } id)
                {
                    libraries[id.ToLowerInvariant()] = Text(entry, "imageStorageId");
                }
            }
        }

        return new DoushaConfig(storages, worker, libraries);
    }

    private static StorageConfig? ParseStorage(JsonElement raw)
    {
        var accessText = Text(raw, "accessMode");
        if (Text(raw, "id") is not { } id || Text(raw, "bucket") is not { } bucket
            || accessText is not ("Backend" or "Worker"))
        {
            return null;
        }

        var access = accessText == "Backend" ? StorageAccess.Backend : StorageAccess.Worker;
        var region = Text(raw, "region")?.Trim() ?? "us-east-1";
        var endpoint = Regex.Replace(Text(raw, "endpoint")?.Trim() ?? string.Empty, "^https?://|/+$", string.Empty, RegexOptions.IgnoreCase);
        var ttl = raw.TryGetProperty("hmacTtlSeconds", out var t) && t.ValueKind == JsonValueKind.Number && t.TryGetInt32(out var seconds) && seconds > 0
            ? seconds
            : (int?)null;
        var keys = access == StorageAccess.Backend;
        return new StorageConfig(
            id,
            bucket,
            endpoint.Length > 0 ? endpoint : $"s3.{region}.amazonaws.com",
            region,
            Flag(raw, "useHttp") == true,
            Flag(raw, "forcePathStyle") ?? true,
            access,
            ttl,
            Flag(raw, "isDefaultStreaming") == true,
            keys ? Text(raw, "accessKeyId") : null,
            keys ? Text(raw, "secretAccessKey") : null,
            keys ? Text(raw, "sessionToken") : null);
    }

    private static string? Text(JsonElement value, string name)
        => value.ValueKind == JsonValueKind.Object && value.TryGetProperty(name, out var property)
            && property.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(property.GetString())
            ? property.GetString()
            : null;

    private static bool? Flag(JsonElement value, string name)
        => value.TryGetProperty(name, out var property) && property.ValueKind is JsonValueKind.True or JsonValueKind.False
            ? property.GetBoolean()
            : null;
}

using System;
using System.Collections.Generic;
using System.Text.Json;

namespace Jellyfin.Dousha.Sync;

internal sealed record SyncTable(string Name, string[] Key, string[] Columns);

/// <summary>Synced tables. Must match SyncSchema in the manager (same table order, same column order).</summary>
internal static class SyncTables
{
    public const int SchemaVersion = 15;

    public static readonly IReadOnlyList<SyncTable> All =
    [
        new("File", ["Sha256"], ["Sha256", "Uid", "Size", "LastModified", "Mime", "OutputId"]),
        new("MediaInfo", ["Sha256"], [
            "Sha256", "Container", "Duration", "Codec", "Profile", "PixelFormat", "Width", "Height",
            "FrameRateNum", "FrameRateDen", "IsVariableFrameRate", "Interlaced", "ColorTransfer",
            "BitRate", "Rotation", "Language", "Cover", "DataStreams", "Tags"]),
        new("AudioInfo", ["Sha256", "TrackIndex"], [
            "Sha256", "TrackIndex", "Codec", "Profile", "SampleRate", "Channels", "ChannelLayout",
            "BitRate", "Duration", "IsDefault", "IsForced", "Language", "Tags"]),
        new("SubtitleInfo", ["Sha256", "TrackIndex"], [
            "Sha256", "TrackIndex", "Format", "IsDefault", "IsForced", "IsHearingImpaired", "Language", "Fonts", "Tags"]),
        new("ImageInfo", ["Sha256"], [
            "Sha256", "Format", "Width", "Height", "BitDepth", "HasAlpha", "FrameCount", "Orientation", "ColorSpace", "Tags"]),
        new("Chapter", ["Sha256", "ChapterIndex"], ["Sha256", "ChapterIndex", "Start", "Cover", "Tags"]),
        new("MediaEdit", ["Sha256", "Stream", "TrackIndex", "Field"], ["Sha256", "Stream", "TrackIndex", "Field", "Value"]),
        new("Library", ["Id"], ["Id", "Name", "Category", "SortOrder"]),
        new("Item", ["Id"], [
            "Id", "LibraryId", "ParentId", "Kind", "Name", "SortName", "SortOrder", "Overview", "Year",
            "PremiereDate", "OfficialRating", "CommunityRating", "Genres", "Studios", "People",
            "ProviderIds", "DateCreated", "DateModified", "Number", "StreamingStorageId"]),
        new("ItemFile", ["ItemId", "Role"], ["ItemId", "Role", "Sha256"]),
        new("ItemImage", ["ItemId", "Type", "Ordinal"], ["ItemId", "Type", "Ordinal", "Sha256", "Side"]),
        new("LibraryImage", ["LibraryId", "Type", "Ordinal"], ["LibraryId", "Type", "Ordinal", "Sha256"]),
        new("TranscodeOutput", ["Id"], ["Id", "Sha256", "JobId", "StorageId", "Prefix", "Manifest", "CompletedAt", "Retired"]),
    ];

    public static SyncTable? Find(string? name)
    {
        foreach (var table in All)
        {
            if (string.Equals(table.Name, name, StringComparison.Ordinal))
            {
                return table;
            }
        }

        return null;
    }

    /// <summary>The values of a row in column order, or null when it is malformed.</summary>
    public static object?[]? ParseRow(SyncTable table, JsonElement value)
    {
        if (value.ValueKind != JsonValueKind.Object)
        {
            return null;
        }

        var row = new object?[table.Columns.Length];
        for (var i = 0; i < row.Length; i++)
        {
            if (value.TryGetProperty(table.Columns[i], out var cell) && !TryScalar(cell, out row[i]))
            {
                return null;
            }

            if (row[i] is null && Array.IndexOf(table.Key, table.Columns[i]) >= 0)
            {
                return null;
            }
        }

        return row;
    }

    public static bool TryScalar(JsonElement value, out object? result)
    {
        result = value.ValueKind switch
        {
            JsonValueKind.String => value.GetString(),
            JsonValueKind.Number => value.TryGetInt64(out var integer) ? (object)integer : value.GetDouble(),
            JsonValueKind.True => 1L,
            JsonValueKind.False => 0L,
            _ => null
        };
        return value.ValueKind is JsonValueKind.String or JsonValueKind.Number or JsonValueKind.True or JsonValueKind.False or JsonValueKind.Null;
    }
}

using System;
using System.Collections.Generic;
using System.Linq;

namespace Jellyfin.Dousha.Playback;

public static class VideoCodecs
{
    public const string H264 = "h264";
    public const string H265 = "h265";

    /// <summary>Maps a Jellyfin/client codec name to h264 / h265, or null.</summary>
    public static string? FromClientName(string? name) => name?.Trim().ToLowerInvariant() switch
    {
        "h264" or "avc" or "avc1" or "x264" => H264,
        "h265" or "hevc" or "hvc1" or "hev1" or "x265" => H265,
        _ => null,
    };

    /// <summary>Parses a comma separated codec list such as <c>hevc,h264</c>; null or empty means unknown.</summary>
    public static IReadOnlySet<string>? Parse(string? list)
        => string.IsNullOrWhiteSpace(list)
            ? null
            : list.Split(',', StringSplitOptions.RemoveEmptyEntries).Select(FromClientName).OfType<string>().ToHashSet(StringComparer.Ordinal);

    public static string ToClientName(string codec) => codec == H265 ? "hevc" : codec;

    /// <summary>
    /// Picks one codec: H.265 when the client plays it, else H.264; unknown clients get H.264.
    /// Mixing hvc1 and avc1 variants in one adaptive set is not reliable, so only one codec is handed out.
    /// </summary>
    public static string? Choose(IEnumerable<string> available, IReadOnlySet<string>? client)
    {
        var have = available.Select(a => a.ToLowerInvariant()).ToHashSet();
        string[] order = client is null ? [H264, H265] : [H265, H264];
        foreach (var codec in order)
        {
            if (have.Contains(codec) && (client is null || client.Contains(codec)))
            {
                return codec;
            }
        }

        // Nothing the client declared: fall back to the most compatible codec there is.
        return have.Contains(H264) ? H264 : have.FirstOrDefault();
    }
}

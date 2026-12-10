using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;
using DoushaMediaBackend.Catalog;

namespace DoushaMediaBackend.Playback;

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
    {
        if (string.IsNullOrWhiteSpace(list))
        {
            return null;
        }

        var set = new HashSet<string>(StringComparer.Ordinal);
        foreach (var part in list.Split(',', StringSplitOptions.RemoveEmptyEntries))
        {
            if (FromClientName(part) is { } c)
            {
                set.Add(c);
            }
        }

        return set;
    }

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

public static partial class HlsPlaylists
{
    /// <summary>Renditions handed to a client: one codec, at most the bit rate limit (else the lowest one), highest first.</summary>
    public static List<VideoRendition> SelectRenditions(IEnumerable<VideoRendition> all, IReadOnlySet<string>? clientCodecs, long? maxBitrate, long audioBitrate = 0)
    {
        var list = all.ToList();
        var codec = VideoCodecs.Choose(list.Select(r => r.Codec), clientCodecs);
        var candidates = list.Where(r => string.Equals(r.Codec, codec, StringComparison.OrdinalIgnoreCase)).ToList();
        if (maxBitrate is > 0)
        {
            var fitting = candidates.Where(r => r.BitRate + audioBitrate <= maxBitrate.Value).ToList();
            candidates = fitting.Count > 0 ? fitting : candidates.OrderBy(r => r.BitRate).Take(1).ToList();
        }

        return candidates.OrderByDescending(r => r.Height).ThenByDescending(r => r.BitRate).ToList();
    }

    /// <summary>Writes a master playlist with one audio group (every track, the selected one default) and the given video variants.</summary>
    public static string BuildMaster(IReadOnlyList<VideoRendition> video, IReadOnlyList<AudioTrack> audio, int? selectedAudioTrack,
        Func<VideoRendition, string> videoUri, Func<AudioTrack, string> audioUri)
    {
        var sb = new StringBuilder();
        sb.Append("#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-INDEPENDENT-SEGMENTS\n");
        var selected = audio.FirstOrDefault(a => a.TrackIndex == selectedAudioTrack) ?? audio.FirstOrDefault(a => a.IsDefault) ?? audio.FirstOrDefault();

        if (video.Count == 0)
        {
            // Audio only: each track is its own variant.
            foreach (var a in audio.OrderByDescending(a => a == selected))
            {
                sb.Append(CultureInfo.InvariantCulture, $"#EXT-X-STREAM-INF:BANDWIDTH={a.BitRate},CODECS=\"{a.Codecs}\"\n");
                sb.Append(audioUri(a)).Append('\n');
            }

            return sb.ToString();
        }

        foreach (var a in audio)
        {
            var on = a == selected ? "YES" : "NO";
            var name = Quote(a.Title ?? LanguageName(a.Language) ?? $"Audio {a.TrackIndex + 1}");
            sb.Append(CultureInfo.InvariantCulture, $"#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"audio\",NAME=\"{name}\"");
            if (!string.IsNullOrEmpty(a.Language))
            {
                sb.Append(",LANGUAGE=\"").Append(Quote(a.Language)).Append('"');
            }

            sb.Append(CultureInfo.InvariantCulture, $",DEFAULT={on},AUTOSELECT={on},CHANNELS=\"{a.Channels}\",URI=\"{audioUri(a)}\"\n");
        }

        var audioRate = selected?.BitRate ?? 0;
        foreach (var v in video)
        {
            var codecs = selected is null ? v.Codecs : $"{v.Codecs},{selected.Codecs}";
            sb.Append(CultureInfo.InvariantCulture,
                $"#EXT-X-STREAM-INF:BANDWIDTH={Math.Max(v.PeakBitRate, v.BitRate) + audioRate},AVERAGE-BANDWIDTH={v.BitRate + audioRate},CODECS=\"{codecs}\",RESOLUTION={v.Width}x{v.Height},FRAME-RATE={v.FrameRate.ToString("0.###", CultureInfo.InvariantCulture)}");
            if (selected is not null)
            {
                sb.Append(",AUDIO=\"audio\"");
            }

            sb.Append('\n').Append(videoUri(v)).Append('\n');
        }

        return sb.ToString();
    }

    /// <summary>Rewrites the URIs of a media playlist (segment lines and URI="..." attributes) to absolute URLs.</summary>
    public static string RewriteMedia(string playlist, string playlistKey, Func<string, string> urlForKey)
    {
        var dir = playlistKey.Contains('/') ? playlistKey[..(playlistKey.LastIndexOf('/') + 1)] : "";
        string Resolve(string uri)
        {
            if (uri.Contains("://", StringComparison.Ordinal))
            {
                return uri;
            }

            var query = uri.IndexOf('?');
            var path = query >= 0 ? uri[..query] : uri;
            return urlForKey(Combine(dir, Uri.UnescapeDataString(path)));
        }

        var sb = new StringBuilder(playlist.Length * 2);
        foreach (var raw in playlist.Replace("\r\n", "\n", StringComparison.Ordinal).Split('\n'))
        {
            var line = raw.TrimEnd();
            if (line.Length == 0)
            {
                continue;
            }

            if (line.StartsWith('#'))
            {
                sb.Append(UriAttribute().Replace(line, m => "URI=\"" + Resolve(m.Groups[1].Value) + "\""));
            }
            else
            {
                sb.Append(Resolve(line.Trim()));
            }

            sb.Append('\n');
        }

        return sb.ToString();
    }

    /// <summary>Joins a key directory and a relative path, resolving "." and "..".</summary>
    public static string Combine(string dir, string relative)
    {
        if (relative.StartsWith('/'))
        {
            return relative.TrimStart('/');
        }

        var parts = new List<string>(dir.Split('/', StringSplitOptions.RemoveEmptyEntries));
        foreach (var part in relative.Split('/'))
        {
            if (part == "..")
            {
                if (parts.Count > 0)
                {
                    parts.RemoveAt(parts.Count - 1);
                }
            }
            else if (part.Length > 0 && part != ".")
            {
                parts.Add(part);
            }
        }

        return string.Join('/', parts);
    }

    private static string Quote(string s) => s.Replace("\"", "'", StringComparison.Ordinal);

    private static string? LanguageName(string? code)
    {
        if (string.IsNullOrEmpty(code))
        {
            return null;
        }

        try
        {
            var culture = CultureInfo.GetCultures(CultureTypes.NeutralCultures)
                .FirstOrDefault(c => string.Equals(c.ThreeLetterISOLanguageName, code, StringComparison.OrdinalIgnoreCase)
                                     || string.Equals(c.TwoLetterISOLanguageName, code, StringComparison.OrdinalIgnoreCase));
            return culture?.NativeName ?? code;
        }
        catch (CultureNotFoundException)
        {
            return code;
        }
    }

    [GeneratedRegex("URI=\"([^\"]*)\"", RegexOptions.CultureInvariant)]
    private static partial Regex UriAttribute();
}
